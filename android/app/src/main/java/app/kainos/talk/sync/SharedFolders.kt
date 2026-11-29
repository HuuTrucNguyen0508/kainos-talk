package app.kainos.talk.sync

import android.content.Context
import android.content.Intent
import android.content.UriPermission
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONArray
import org.json.JSONObject

/** One SAF folder the user explicitly allowed the paired PC to browse and read. */
data class SharedFolder(
    val rootId: String,
    val name: String,
    val treeUri: Uri,
)

/**
 * Persisted ordered list of folders the PC can open. Kept apart from the pairing so forgetting
 * the PC does not drop the user's choices. Each added folder receives a short monotonic `rootId`
 * (`r1`, `r2`, …) that is never reused after removal. A folder whose persistable read permission
 * Android revoked counts as no longer shared.
 */
class SharedFolders(context: Context) {
    private val context = context.applicationContext
    private val prefs = this.context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /** Currently accessible shared folders, in the order they were added. */
    fun list(): List<SharedFolder> = synchronized(FOLDER_GRANTS_LOCK) {
        activeRecords().map { SharedFolder(it.rootId, it.name, Uri.parse(it.treeUri)) }
    }

    /** Looks up one shared folder by [rootId], returning null if removed or no longer permitted. */
    fun find(rootId: String): SharedFolder? = synchronized(FOLDER_GRANTS_LOCK) {
        activeRecords().firstOrNull { it.rootId == rootId }
            ?.let { SharedFolder(it.rootId, it.name, Uri.parse(it.treeUri)) }
    }

    /**
     * Takes persistable read permission on [treeUri] and adds it to the shared list. Re-adding a
     * folder that is already actively shared refreshes its name without assigning a new id.
     */
    fun add(treeUri: Uri): SharedFolder = synchronized(FOLDER_GRANTS_LOCK) {
        val records = activeRecords().toMutableList()
        context.contentResolver.takePersistableUriPermission(treeUri, READ_FLAG)
        val name = queryFolderName(treeUri)
        val uriString = treeUri.toString()
        val existingIndex = records.indexOfFirst { it.treeUri == uriString }
        if (existingIndex >= 0) {
            val existing = records[existingIndex]
            if (existing.name != name) {
                records[existingIndex] = existing.copy(name = name)
                saveRecords(records, currentNextId(records))
            }
            return@synchronized SharedFolder(existing.rootId, name, treeUri)
        }
        val next = currentNextId(records)
        val rootId = "r$next"
        records += SharedFolderRecord(rootId, name, uriString)
        saveRecords(records, next + 1)
        SharedFolder(rootId, name, treeUri)
    }

    /** Removes [rootId] and releases its persistable read permission unless [SaveFolder] still uses it. */
    fun remove(rootId: String): Boolean = synchronized(FOLDER_GRANTS_LOCK) {
        val records = activeRecords()
        val removed = records.firstOrNull { it.rootId == rootId } ?: return@synchronized false
        saveRecords(records.filterNot { it.rootId == rootId }, currentNextId(records))
        val uri = Uri.parse(removed.treeUri)
        if (SaveFolder(context).tree() != uri) {
            runCatching { context.contentResolver.releasePersistableUriPermission(uri, READ_FLAG) }
        }
        true
    }

    internal fun isShared(tree: Uri): Boolean = synchronized(FOLDER_GRANTS_LOCK) {
        activeRecords().any { it.treeUri == tree.toString() }
    }

    // SaveFolder can take a read grant too. Discard revoked shares before taking it.
    internal fun discardRevokedShares() {
        synchronized(FOLDER_GRANTS_LOCK) { activeRecords() }
    }

    private fun activeRecords(): List<SharedFolderRecord> {
        val records = parseSharedFolderRecords(prefs.getString(KEY_FOLDERS, null))
        if (records.isEmpty()) return records
        val held = context.contentResolver.persistedUriPermissions.readUris()
        val active = records.filter { Uri.parse(it.treeUri) in held }
        if (active.size != records.size) saveRecords(active, currentNextId(records))
        return active
    }

    private fun queryFolderName(treeUri: Uri): String {
        val treeDocId = runCatching { DocumentsContract.getTreeDocumentId(treeUri) }.getOrNull()
        val queried = treeDocId?.let { id ->
            runCatching {
                val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, id)
                context.contentResolver.query(docUri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
                    ?.use { c -> if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null }
            }.getOrNull()
        }
        return cleanBrowseName(queried) ?: fallbackFolderName(treeDocId)
    }

    private fun currentNextId(records: List<SharedFolderRecord>): Int =
        nextRootIdNumber(prefs.getInt(KEY_NEXT_ID, 1), records)

    private fun saveRecords(records: List<SharedFolderRecord>, nextId: Int) {
        prefs.edit()
            .putString(KEY_FOLDERS, serializeSharedFolderRecords(records))
            .putInt(KEY_NEXT_ID, nextId)
            .commit()
    }

    companion object {
        internal const val PREFS_NAME = "shared-folders"
        private const val KEY_FOLDERS = "folders"
        private const val KEY_NEXT_ID = "nextId"
        private const val READ_FLAG = Intent.FLAG_GRANT_READ_URI_PERMISSION
    }
}

internal data class SharedFolderRecord(
    val rootId: String,
    val name: String,
    val treeUri: String,
)

internal fun serializeSharedFolderRecords(records: List<SharedFolderRecord>): String =
    JSONArray().apply {
        for (record in records) {
            put(
                JSONObject()
                    .put("rootId", record.rootId)
                    .put("name", record.name)
                    .put("treeUri", record.treeUri),
            )
        }
    }.toString()

internal fun parseSharedFolderRecords(raw: String?): List<SharedFolderRecord> {
    if (raw.isNullOrBlank()) return emptyList()
    val array = runCatching { JSONArray(raw) }.getOrNull() ?: return emptyList()
    return buildList(array.length()) {
        for (i in 0 until array.length()) {
            val o = array.optJSONObject(i) ?: continue
            val rootId = o.optString("rootId", "").takeIf { it.isNotEmpty() } ?: continue
            val name = cleanBrowseName(o.optString("name", "")) ?: continue
            val treeUri = o.optString("treeUri", "").takeIf { it.isNotEmpty() } ?: continue
            add(SharedFolderRecord(rootId, name, treeUri))
        }
    }
}

internal fun nextRootIdNumber(storedNext: Int, records: List<SharedFolderRecord>): Int {
    val maxExisting = records.maxOfOrNull { it.rootId.removePrefix("r").toIntOrNull() ?: 0 } ?: 0
    return maxOf(1, storedNext, maxExisting + 1)
}

/** Validates a file or folder name for `browseResult`: 1..255 chars, no `/` or NUL. */
internal fun cleanBrowseName(raw: String?): String? {
    val cleaned = raw?.replace("\u0000", "")?.trim() ?: return null
    if (cleaned.isEmpty() || '/' in cleaned) return null
    return cleaned.take(SyncProtocol.MAX_FILE_NAME)
}

/** Last readable segment of a SAF tree document ID when the provider returns no display name. */
internal fun fallbackFolderName(treeDocumentId: String?): String {
    if (treeDocumentId.isNullOrBlank()) return "Folder"
    val last = treeDocumentId.split('/', ':').lastOrNull { it.isNotBlank() }
    return cleanBrowseName(last) ?: "Folder"
}

internal val FOLDER_GRANTS_LOCK = Any()

internal fun List<UriPermission>.readUris(): Set<Uri> =
    filter { it.isReadPermission }.mapTo(HashSet()) { it.uri }
