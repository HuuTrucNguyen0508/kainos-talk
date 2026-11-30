package app.kainos.talk.sync

import android.content.Context
import android.provider.DocumentsContract
import java.util.Locale
import java.util.concurrent.TimeUnit

internal const val FOLDER_NO_LONGER_SHARED = "folder no longer shared"

/** Result of resolving and opening a file ref requested by the PC's `fetch` frame. */
sealed interface FetchResult {
    data class Ready(val file: OutgoingFile) : FetchResult
    data class Error(val message: String) : FetchResult
}

/** Browses and opens files inside the folders the user chose to share with the PC. */
interface PhoneFileBrowser {
    fun browse(ref: String?, offset: Int): BrowseResult
    fun validateFetch(ref: String): String?
    suspend fun openForFetch(ref: String): FetchResult
}

/** Parsed wire ref `<rootId>:<documentId>` (split at the first `:`). */
data class FileRef(val rootId: String, val documentId: String) {
    fun format(): String = "$rootId:$documentId"
}

/** Parses `<rootId>:<documentId>` at the first `:`; returns null on malformed or oversized refs. */
internal fun parseFileRef(ref: String): FileRef? {
    if (ref.isEmpty() || ref.length > SyncProtocol.MAX_BROWSE_REF || '\u0000' in ref) return null
    val colon = ref.indexOf(':')
    if (colon <= 0 || colon == ref.lastIndex) return null
    return FileRef(ref.substring(0, colon), ref.substring(colon + 1))
}

internal val BROWSE_ENTRY_ORDER: Comparator<BrowseEntry> =
    compareByDescending<BrowseEntry> { it.dir }
        .thenByDescending { if (it.dir) null else it.mtimeMs }
        .thenBy { it.name.lowercase(Locale.ROOT) }
        .thenBy { it.name }
        .thenBy { it.ref }
        .thenBy { it.mtimeMs }
        .thenBy { it.size }
        .thenBy { it.mime }

/**
 * Sorts folders first by name, then files newest first (files with no time last, ties by name),
 * and returns the page plus total count.
 */
internal fun sortAndPage(
    entries: List<BrowseEntry>,
    offset: Int,
    pageSize: Int = SyncProtocol.MAX_BROWSE_ENTRIES,
): Pair<List<BrowseEntry>, Int> {
    return pageOf(entries.sortedWith(BROWSE_ENTRY_ORDER), offset, pageSize)
}

private fun pageOf(sorted: List<BrowseEntry>, offset: Int, pageSize: Int): Pair<List<BrowseEntry>, Int> {
    val total = sorted.size
    val start = offset.coerceAtLeast(0)
    val page = if (start >= total) emptyList() else sorted.subList(start, start + minOf(pageSize, total - start))
    return page to total
}

/**
 * Resolves the document ID chain from [treeDocId] down to [documentId] (inclusive). Uses the
 * provider's path when it contains [treeDocId], slicing off anything above the shared root, and
 * falls back to hierarchical `treeDocId/...` segments or `[treeDocId, documentId]`.
 */
internal fun resolveAncestry(treeDocId: String, documentId: String, providerPath: List<String>?): List<String> {
    if (documentId == treeDocId) return listOf(treeDocId)
    if (providerPath != null) {
        val rootIndex = providerPath.indexOf(treeDocId)
        if (rootIndex >= 0) {
            val sliced = providerPath.subList(rootIndex, providerPath.size)
            if (sliced.size >= 2 && sliced.last() == documentId) return sliced
        }
    }
    val prefix = "$treeDocId/"
    if (documentId.startsWith(prefix)) {
        val segments = documentId.removePrefix(prefix).split('/').filter { it.isNotEmpty() }
        if (segments.isNotEmpty()) {
            return buildList(segments.size + 1) {
                add(treeDocId)
                var current = treeDocId
                for (segment in segments) {
                    current = "$current/$segment"
                    add(current)
                }
            }
        }
    }
    return listOf(treeDocId, documentId)
}

internal data class SharedRootInfo(
    val rootId: String,
    val name: String,
    val treeDocId: String,
)

internal data class DocMeta(
    val documentId: String,
    val name: String,
    val isDir: Boolean,
    val size: Long?,
    val mtimeMs: Long?,
    val mime: String?,
)

/** Minimal storage boundary behind [PhoneFilesEngine] so sorting, paging, ancestry and safety rules stay pure JVM. */
internal interface DocumentTreeAccess {
    fun listRoots(): List<SharedRootInfo>
    fun findRoot(rootId: String): SharedRootInfo?
    fun isInsideTree(rootId: String, treeDocId: String, documentId: String): Boolean
    fun stat(rootId: String, documentId: String): DocMeta?
    fun listChildren(rootId: String, documentId: String): List<DocMeta>?
    fun findDocumentPath(rootId: String, documentId: String): List<String>?
    suspend fun openFile(rootId: String, documentId: String, meta: DocMeta): OutgoingFile?
}

/** Pure browse and fetch logic enforced over [access]. */
internal class PhoneFilesEngine(
    private val access: DocumentTreeAccess,
    private val pageSize: Int = SyncProtocol.MAX_BROWSE_ENTRIES,
    private val nowNanos: () -> Long = System::nanoTime,
) : PhoneFileBrowser {
    private data class FolderListing(val ref: FileRef, val entries: List<BrowseEntry>, val readAt: Long)

    private val listingLifetime = TimeUnit.MINUTES.toNanos(5)
    private var listing: FolderListing? = null

    @Synchronized
    override fun browse(ref: String?, offset: Int): BrowseResult {
        if (offset <= 0) listing = null
        if (ref == null) {
            val rootEntries = access.listRoots().mapNotNull { root ->
                val formatted = FileRef(root.rootId, root.treeDocId).format()
                val meta = access.stat(root.rootId, root.treeDocId)
                if (meta?.isDir != true) return@mapNotNull null
                val name = cleanBrowseName(root.name)
                if (formatted.length > SyncProtocol.MAX_BROWSE_REF || name == null) return@mapNotNull null
                BrowseEntry(
                    ref = formatted,
                    name = name,
                    dir = true,
                    size = null,
                    mtimeMs = meta.mtimeMs,
                    mime = null,
                )
            }
            val (page, total) = sortAndPage(rootEntries, offset, pageSize)
            return BrowseResult(ok = true, path = emptyList(), parent = null, entries = page, total = total)
        }

        val parsed = parseFileRef(ref) ?: return BrowseResult.error("invalid folder reference")
        val root = access.findRoot(parsed.rootId) ?: return BrowseResult.error(FOLDER_NO_LONGER_SHARED)
        val isRoot = parsed.documentId == root.treeDocId
        if (!isRoot && !access.isInsideTree(root.rootId, root.treeDocId, parsed.documentId)) {
            return BrowseResult.error("not in shared folder")
        }

        val rootMeta = access.stat(root.rootId, root.treeDocId)
        if (rootMeta?.isDir != true) return BrowseResult.error(FOLDER_NO_LONGER_SHARED)
        val meta = if (isRoot) rootMeta else access.stat(root.rootId, parsed.documentId)
            ?: return BrowseResult.error("folder not found")
        if (!meta.isDir) return BrowseResult.error("not a folder")

        val cached = listing?.takeIf { it.ref == parsed && nowNanos() - it.readAt < listingLifetime }
        val current = cached ?: readListing(parsed)?.also { listing = it }
            ?: return BrowseResult.error(if (isRoot) FOLDER_NO_LONGER_SHARED else "could not read folder")
        val (page, total) = pageOf(current.entries, offset, pageSize)

        val (path, parent) = if (isRoot) {
            listOf(root.name) to null
        } else {
            val chain = resolveAncestry(root.treeDocId, parsed.documentId, access.findDocumentPath(root.rootId, parsed.documentId))
            val parentRef = FileRef(root.rootId, chain[chain.size - 2]).format()
            val names = buildList(chain.size) {
                add(root.name)
                for (docId in chain.drop(1)) {
                    val segmentName = if (docId == parsed.documentId) {
                        cleanBrowseName(meta.name) ?: fallbackFolderName(docId)
                    } else {
                        cleanBrowseName(access.stat(root.rootId, docId)?.name) ?: fallbackFolderName(docId)
                    }
                    add(segmentName)
                }
            }
            names to parentRef
        }

        return BrowseResult(ok = true, path = path, parent = parent, entries = page, total = total)
    }

    private fun readListing(ref: FileRef): FolderListing? {
        val children = access.listChildren(ref.rootId, ref.documentId) ?: return null
        val entries = children.mapNotNull { child ->
            val childRef = FileRef(ref.rootId, child.documentId).format()
            val name = cleanBrowseName(child.name)
            if (childRef.length > SyncProtocol.MAX_BROWSE_REF || name == null) return@mapNotNull null
            BrowseEntry(
                ref = childRef,
                name = name,
                dir = child.isDir,
                size = if (child.isDir) null else child.size?.takeIf { it >= 0L },
                mtimeMs = child.mtimeMs?.takeIf { it >= 0L },
                mime = if (child.isDir) null else child.mime?.takeIf { it.isNotBlank() }?.take(SyncProtocol.MAX_MIME),
            )
        }
        return FolderListing(ref, entries.sortedWith(BROWSE_ENTRY_ORDER), nowNanos())
    }

    override fun validateFetch(ref: String): String? =
        (resolveFetch(ref) as? FetchTarget.Error)?.message

    override suspend fun openForFetch(ref: String): FetchResult = when (val target = resolveFetch(ref)) {
        is FetchTarget.Error -> FetchResult.Error(target.message)
        is FetchTarget.File -> {
            val opened = access.openFile(target.rootId, target.meta.documentId, target.meta)
            when {
                opened == null -> FetchResult.Error(
                    if (access.findRoot(target.rootId) == null) FOLDER_NO_LONGER_SHARED else "could not open file",
                )
                opened.size !in 0L..SyncProtocol.MAX_FILE_SIZE -> {
                    opened.close()
                    FetchResult.Error("file is too large")
                }
                else -> FetchResult.Ready(opened)
            }
        }
    }

    private sealed interface FetchTarget {
        data class File(val rootId: String, val meta: DocMeta) : FetchTarget
        data class Error(val message: String) : FetchTarget
    }

    private fun resolveFetch(ref: String): FetchTarget {
        val parsed = parseFileRef(ref) ?: return FetchTarget.Error("invalid file reference")
        val root = access.findRoot(parsed.rootId) ?: return FetchTarget.Error(FOLDER_NO_LONGER_SHARED)
        if (access.stat(root.rootId, root.treeDocId)?.isDir != true) return FetchTarget.Error(FOLDER_NO_LONGER_SHARED)
        if (parsed.documentId == root.treeDocId) return FetchTarget.Error("can't download a folder")
        if (!access.isInsideTree(root.rootId, root.treeDocId, parsed.documentId)) {
            return FetchTarget.Error("not in shared folder")
        }

        val meta = access.stat(root.rootId, parsed.documentId) ?: return FetchTarget.Error("file not found")
        if (meta.isDir) return FetchTarget.Error("can't download a folder")
        if (meta.size != null && meta.size > SyncProtocol.MAX_FILE_SIZE) return FetchTarget.Error("file is too large")
        return FetchTarget.File(root.rootId, meta)
    }
}

/** Reads shared SAF folders and opens files within them for the paired PC. */
class PhoneFiles(
    context: Context,
    folders: SharedFolders = SharedFolders(context),
    fileSource: OutgoingFileSource = ContentResolverFileSource(context),
) : PhoneFileBrowser {
    private val engine = PhoneFilesEngine(AndroidDocumentTreeAccess(context.applicationContext, folders, fileSource))

    override fun browse(ref: String?, offset: Int): BrowseResult = engine.browse(ref, offset)
    override fun validateFetch(ref: String): String? = engine.validateFetch(ref)
    override suspend fun openForFetch(ref: String): FetchResult = engine.openForFetch(ref)
}

private class AndroidDocumentTreeAccess(
    private val context: Context,
    private val folders: SharedFolders,
    private val fileSource: OutgoingFileSource,
) : DocumentTreeAccess {
    private val resolver = context.contentResolver

    override fun listRoots(): List<SharedRootInfo> =
        folders.list().mapNotNull { folder -> toRootInfo(folder) }

    override fun findRoot(rootId: String): SharedRootInfo? =
        folders.find(rootId)?.let(::toRootInfo)

    override fun isInsideTree(rootId: String, treeDocId: String, documentId: String): Boolean {
        if (documentId == treeDocId) return true
        val folder = folders.find(rootId) ?: return false
        val rootDocUri = DocumentsContract.buildDocumentUriUsingTree(folder.treeUri, treeDocId)
        val targetDocUri = DocumentsContract.buildDocumentUriUsingTree(folder.treeUri, documentId)
        return runCatching { DocumentsContract.isChildDocument(resolver, rootDocUri, targetDocUri) }.getOrDefault(false)
    }

    override fun stat(rootId: String, documentId: String): DocMeta? {
        val folder = folders.find(rootId) ?: return null
        val docUri = DocumentsContract.buildDocumentUriUsingTree(folder.treeUri, documentId)
        return runCatching {
            resolver.query(docUri, STAT_PROJECTION, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) return@use null
                val name = cursor.getStringOrNull(0) ?: fallbackFolderName(documentId)
                val mime = cursor.getStringOrNull(1)
                val size = cursor.getLongOrNull(2)?.takeIf { it >= 0L }
                val mtime = cursor.getLongOrNull(3)?.takeIf { it >= 0L }
                val isDir = mime == DocumentsContract.Document.MIME_TYPE_DIR
                DocMeta(documentId, name, isDir, if (isDir) null else size, mtime, if (isDir) null else mime)
            }
        }.getOrNull()
    }

    override fun listChildren(rootId: String, documentId: String): List<DocMeta>? {
        val folder = folders.find(rootId) ?: return null
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(folder.treeUri, documentId)
        return runCatching {
            resolver.query(childrenUri, CHILD_PROJECTION, null, null, null)?.use { cursor ->
                val idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                val nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
                val sizeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                val mtimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                if (idIdx < 0 || nameIdx < 0) return@use emptyList()
                buildList {
                    while (cursor.moveToNext()) {
                        val docId = cursor.getStringOrNull(idIdx)?.takeIf { it.isNotEmpty() } ?: continue
                        val name = cursor.getStringOrNull(nameIdx) ?: continue
                        val mime = cursor.getStringOrNull(mimeIdx)
                        val isDir = mime == DocumentsContract.Document.MIME_TYPE_DIR
                        val size = cursor.getLongOrNull(sizeIdx)?.takeIf { it >= 0L }
                        val mtime = cursor.getLongOrNull(mtimeIdx)?.takeIf { it >= 0L }
                        add(DocMeta(docId, name, isDir, if (isDir) null else size, mtime, if (isDir) null else mime))
                    }
                }
            }
        }.getOrNull()
    }

    override fun findDocumentPath(rootId: String, documentId: String): List<String>? {
        val folder = folders.find(rootId) ?: return null
        val docUri = DocumentsContract.buildDocumentUriUsingTree(folder.treeUri, documentId)
        return runCatching { DocumentsContract.findDocumentPath(resolver, docUri)?.path }.getOrNull()
    }

    override suspend fun openFile(rootId: String, documentId: String, meta: DocMeta): OutgoingFile? {
        val folder = folders.find(rootId) ?: return null
        val docUri = DocumentsContract.buildDocumentUriUsingTree(folder.treeUri, documentId)
        val knownSize = meta.size?.takeIf { it >= 0L }
        if (knownSize != null) {
            if (knownSize > SyncProtocol.MAX_FILE_SIZE) return null
            val stream = runCatching { resolver.openInputStream(docUri) }.getOrNull() ?: return null
            val safeName = SyncProtocol.safeFileName(meta.name).take(SyncProtocol.MAX_FILE_NAME)
            val safeMime = meta.mime?.takeIf { it.isNotBlank() }?.take(SyncProtocol.MAX_MIME)
            return OutgoingFile(safeName, knownSize, safeMime, stream)
        }
        return fileSource.open(docUri)
    }

    private fun toRootInfo(folder: SharedFolder): SharedRootInfo? {
        val treeDocId = runCatching { DocumentsContract.getTreeDocumentId(folder.treeUri) }.getOrNull()
            ?.takeIf { it.isNotEmpty() } ?: return null
        return SharedRootInfo(folder.rootId, folder.name, treeDocId)
    }

    private fun android.database.Cursor.getStringOrNull(index: Int): String? =
        if (index >= 0 && !isNull(index)) getString(index) else null

    private fun android.database.Cursor.getLongOrNull(index: Int): Long? =
        if (index >= 0 && !isNull(index)) getLong(index) else null

    private companion object {
        val STAT_PROJECTION = arrayOf(
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )
        val CHILD_PROJECTION = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )
    }
}
