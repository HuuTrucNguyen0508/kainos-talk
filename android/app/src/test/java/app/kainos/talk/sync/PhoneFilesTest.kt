package app.kainos.talk.sync

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.util.concurrent.TimeUnit

/** Pure JVM tests for ref parsing, sorting, paging, ancestry, and tree-boundary safety (no Robolectric). */
class PhoneFilesTest {
    @Test
    fun parsesRefsAtFirstColonAndRejectsMalformedOnes() {
        assertEquals(FileRef("r1", "primary:DCIM"), parseFileRef("r1:primary:DCIM"))
        assertEquals(FileRef("r12", "primary:DCIM/Camera/IMG.jpg"), parseFileRef("r12:primary:DCIM/Camera/IMG.jpg"))
        assertEquals("r1:primary:DCIM", FileRef("r1", "primary:DCIM").format())

        assertNull(parseFileRef(""))
        assertNull(parseFileRef("r1"))
        assertNull(parseFileRef(":primary:DCIM"))
        assertNull(parseFileRef("r1:"))
        assertNull(parseFileRef("r1:bad\u0000doc"))
        assertNull(parseFileRef("r1:${"a".repeat(SyncProtocol.MAX_BROWSE_REF)}"))
    }

    @Test
    fun sortsFoldersByNameThenFilesNewestFirstWithUntimedLastAndTiesByName() {
        val mixed = listOf(
            BrowseEntry("r1:f3", "zebra.txt", dir = false, size = 10, mtimeMs = 1, mime = "text/plain"),
            BrowseEntry("r1:d2", "notes", dir = true, size = null, mtimeMs = 999, mime = null),
            BrowseEntry("r1:f-null-b", "Beta-untimed.txt", dir = false, size = 12, mtimeMs = null, mime = "text/plain"),
            BrowseEntry("r1:f1", "Alpha.jpg", dir = false, size = 20, mtimeMs = 3, mime = "image/jpeg"),
            BrowseEntry("r1:d1", "Camera", dir = true, size = null, mtimeMs = 4, mime = null),
            BrowseEntry("r1:f-tie-b", "delta.txt", dir = false, size = 15, mtimeMs = 3, mime = "text/plain"),
            BrowseEntry("r1:f-tie-a", "Charlie.txt", dir = false, size = 16, mtimeMs = 3, mime = "text/plain"),
            BrowseEntry("r1:f2", "beta.txt", dir = false, size = 30, mtimeMs = 5, mime = "text/plain"),
            BrowseEntry("r1:f-zero", "epoch.txt", dir = false, size = 1, mtimeMs = 0, mime = "text/plain"),
            BrowseEntry("r1:f-null-a", "alpha-untimed.txt", dir = false, size = 11, mtimeMs = null, mime = "text/plain"),
        )
        val (sorted, total) = sortAndPage(mixed, offset = 0)
        assertEquals(10, total)
        assertEquals(
            listOf(
                "Camera",
                "notes",
                "beta.txt",
                "Alpha.jpg",
                "Charlie.txt",
                "delta.txt",
                "zebra.txt",
                "epoch.txt",
                "alpha-untimed.txt",
                "Beta-untimed.txt",
            ),
            sorted.map { it.name },
        )
    }

    @Test
    fun newestFileAlphabeticallyLastLandsOnPage1AndEveryFileAppearsOnceAcrossPages() {
        val older = (1..500).map { i ->
            BrowseEntry(
                ref = "r1:old-$i",
                name = "a-photo-${i.toString().padStart(3, '0')}.jpg",
                dir = false,
                size = i.toLong(),
                mtimeMs = 1_000L + i,
                mime = "image/jpeg",
            )
        }
        val newest = BrowseEntry(
            ref = "r1:newest",
            name = "zzz-today.jpg",
            dir = false,
            size = 42L,
            mtimeMs = 9_999_999L,
            mime = "image/jpeg",
        )
        val all = older + newest

        val (page1, total1) = sortAndPage(all, offset = 0)
        val (page2, total2) = sortAndPage(all, offset = 500)
        val (pastEnd, total3) = sortAndPage(all, offset = 1000)

        assertEquals(501, total1)
        assertEquals(501, total2)
        assertEquals(501, total3)
        assertEquals(500, page1.size)
        assertEquals(1, page2.size)
        assertEquals(emptyList<BrowseEntry>(), pastEnd)

        assertEquals("zzz-today.jpg", page1.first().name)
        assertEquals("a-photo-002.jpg", page1.last().name)
        assertEquals("a-photo-001.jpg", page2.single().name)

        val combined = page1 + page2
        assertEquals(all.size, combined.size)
        assertEquals(all.map { it.ref }.toSet(), combined.map { it.ref }.toSet())
    }

    @Test
    fun folderOrderUsesMetadataToBreakOtherwiseIdenticalTies() {
        val folder = BrowseEntry("r1:d", "Camera", dir = true, size = null, mtimeMs = null, mime = null)
        val entries = listOf(
            folder,
            folder.copy(mtimeMs = 1L),
            folder.copy(size = 1L),
            folder.copy(mime = "text/plain"),
        )
        for (left in entries) {
            for (right in entries) {
                assertEquals(left == right, BROWSE_ENTRY_ORDER.compare(left, right) == 0)
            }
        }
    }

    @Test
    fun laterPagesKeepTheirOrderWhenAFileChangesAndReopeningRefreshes() {
        val access = FakeDocumentTreeAccess()
        val engine = PhoneFilesEngine(access, pageSize = 2)
        val ref = "r1:primary:DCIM"
        val file = access.docs.getValue("primary:DCIM/a.jpg")

        val first = engine.browse(ref, offset = 0)
        access.docs[file.documentId] = file.copy(mtimeMs = 500L)
        val second = engine.browse(ref, offset = 2)

        assertTrue(first.ok && second.ok)
        assertEquals(3, first.total)
        assertEquals(first.total, second.total)
        assertEquals(listOf("Camera", "z.txt", "a.jpg"), (first.entries + second.entries).map { it.name })

        val refreshed = engine.browse(ref, offset = 0)
        assertEquals(listOf("Camera", "a.jpg"), refreshed.entries.map { it.name })
        assertEquals(listOf("z.txt"), engine.browse(ref, offset = 2).entries.map { it.name })
    }

    @Test
    fun expiredListingsAndRevokedAccessAreCheckedOnLaterPages() {
        val access = FakeDocumentTreeAccess()
        var now = 0L
        val engine = PhoneFilesEngine(access, pageSize = 2, nowNanos = { now })
        val ref = "r1:primary:DCIM"
        val file = access.docs.getValue("primary:DCIM/a.jpg")

        engine.browse(ref, offset = 0)
        access.docs[file.documentId] = file.copy(mtimeMs = 500L)
        now += TimeUnit.MINUTES.toNanos(5)
        assertEquals("z.txt", engine.browse(ref, offset = 2).entries.single().name)

        access.docs.remove("primary:DCIM")
        assertEquals(FOLDER_NO_LONGER_SHARED, engine.browse(ref, offset = 2).error)
    }

    @Test
    fun resolvesAncestryFromSharedRootWithoutLeakingParentsAboveIt() {
        assertEquals(
            listOf("primary:DCIM"),
            resolveAncestry("primary:DCIM", "primary:DCIM", providerPath = null),
        )
        // Provider path includes volume root above the shared root: slice at treeDocId.
        assertEquals(
            listOf("primary:DCIM", "primary:DCIM/Camera", "primary:DCIM/Camera/Trips"),
            resolveAncestry(
                treeDocId = "primary:DCIM",
                documentId = "primary:DCIM/Camera/Trips",
                providerPath = listOf("primary:", "primary:DCIM", "primary:DCIM/Camera", "primary:DCIM/Camera/Trips"),
            ),
        )
        // Fallback when provider does not implement findDocumentPath.
        assertEquals(
            listOf("primary:DCIM", "primary:DCIM/Camera", "primary:DCIM/Camera/Trips"),
            resolveAncestry("primary:DCIM", "primary:DCIM/Camera/Trips", providerPath = null),
        )
        // Opaque non-hierarchical IDs fall back directly to [treeDocId, documentId].
        assertEquals(
            listOf("opaque-root", "opaque-child-42"),
            resolveAncestry("opaque-root", "opaque-child-42", providerPath = null),
        )
    }

    @Test
    fun browsesTreeRefusesOutsideRefsAndFetchesFilesOnly() = runBlocking {
        val access = FakeDocumentTreeAccess()
        val engine = PhoneFilesEngine(access, pageSize = 2)

        // Top level lists shared folders sorted by name with empty path and null parent.
        val top = engine.browse(ref = null, offset = 0)
        assertTrue(top.ok)
        assertNull(top.error)
        assertEquals(emptyList<String>(), top.path)
        assertNull(top.parent)
        assertEquals(2, top.total)
        assertEquals(listOf("DCIM", "Documents"), top.entries.map { it.name })
        assertEquals(listOf("r1:primary:DCIM", "r2:primary:Documents"), top.entries.map { it.ref })
        assertTrue(top.entries.all { it.dir && it.size == null && it.mime == null })

        // Shared root has path = [root.name] and parent = null; pages at pageSize = 2 (folders first, then newest file).
        val dcimPage1 = engine.browse("r1:primary:DCIM", offset = 0)
        assertTrue(dcimPage1.ok)
        assertEquals(listOf("DCIM"), dcimPage1.path)
        assertNull(dcimPage1.parent)
        assertEquals(3, dcimPage1.total)
        assertEquals(listOf("Camera", "z.txt"), dcimPage1.entries.map { it.name })

        val dcimPage2 = engine.browse("r1:primary:DCIM", offset = 2)
        assertTrue(dcimPage2.ok)
        assertEquals(3, dcimPage2.total)
        assertEquals(listOf("a.jpg"), dcimPage2.entries.map { it.name })

        // Nested subfolder has path from shared root down and parent pointing one level up.
        val trips = engine.browse("r1:primary:DCIM/Camera/Trips", offset = 0)
        assertTrue(trips.ok)
        assertEquals(listOf("DCIM", "Camera", "Trips"), trips.path)
        assertEquals("r1:primary:DCIM/Camera", trips.parent)
        assertEquals(1, trips.total)
        assertEquals("IMG_2026.jpg", trips.entries.single().name)

        // Unknown / removed root answers "folder no longer shared".
        val missingRoot = engine.browse("r99:primary:DCIM", offset = 0)
        assertFalse(missingRoot.ok)
        assertEquals("folder no longer shared", missingRoot.error)
        assertEquals(FetchResult.Error("folder no longer shared"), engine.openForFetch("r99:primary:DCIM/a.jpg"))

        // Ref outside its shared tree is refused on both browse and fetch.
        val escapedBrowse = engine.browse("r1:primary:Secret", offset = 0)
        assertFalse(escapedBrowse.ok)
        assertEquals("not in shared folder", escapedBrowse.error)
        val escapedFetch = engine.openForFetch("r1:primary:Secret/passwords.txt")
        assertEquals(FetchResult.Error("not in shared folder"), escapedFetch)

        // Browsing a file fails cleanly; fetching a folder fails cleanly.
        val browseFile = engine.browse("r1:primary:DCIM/a.jpg", offset = 0)
        assertFalse(browseFile.ok)
        assertEquals("not a folder", browseFile.error)
        val fetchDir = engine.openForFetch("r1:primary:DCIM/Camera")
        assertEquals(FetchResult.Error("can't download a folder"), fetchDir)

        // Fetching an oversized file fails before opening.
        val tooBig = engine.openForFetch("r2:primary:Documents/huge.iso")
        assertEquals(FetchResult.Error("file is too large"), tooBig)

        // Fetching a valid file inside the tree succeeds with expected bytes and metadata.
        val fetched = engine.openForFetch("r1:primary:DCIM/Camera/Trips/IMG_2026.jpg")
        assertTrue(fetched is FetchResult.Ready)
        val outgoing = (fetched as FetchResult.Ready).file
        outgoing.use {
            assertEquals("IMG_2026.jpg", it.name)
            assertEquals(4L, it.size)
            assertEquals("image/jpeg", it.mime)
            assertArrayEquals(byteArrayOf(1, 2, 3, 4), it.stream.readBytes())
        }
    }

    @Test
    fun aRootMustRemainADirectoryAndCannotBeFetched() = runBlocking {
        val access = FakeDocumentTreeAccess()
        val engine = PhoneFilesEngine(access)
        assertEquals("can't download a folder", engine.validateFetch("r1:primary:DCIM"))

        val root = access.docs.getValue("primary:DCIM")
        access.docs[root.documentId] = root.copy(isDir = false)
        assertEquals(listOf("Documents"), engine.browse(null, 0).entries.map { it.name })
        assertEquals(FOLDER_NO_LONGER_SHARED, engine.browse("r1:primary:DCIM/Camera", 0).error)
        assertEquals(FetchResult.Error(FOLDER_NO_LONGER_SHARED), engine.openForFetch("r1:primary:DCIM"))
    }

    private class FakeDocumentTreeAccess : DocumentTreeAccess {
        private val roots = listOf(
            SharedRootInfo("r2", "Documents", "primary:Documents"),
            SharedRootInfo("r1", "DCIM", "primary:DCIM"),
        )
        val docs = mutableMapOf(
            "primary:DCIM" to DocMeta("primary:DCIM", "DCIM", isDir = true, size = null, mtimeMs = 200L, mime = null),
            "primary:DCIM/Camera" to DocMeta("primary:DCIM/Camera", "Camera", isDir = true, size = null, mtimeMs = 201L, mime = null),
            "primary:DCIM/Camera/Trips" to DocMeta("primary:DCIM/Camera/Trips", "Trips", isDir = true, size = null, mtimeMs = 202L, mime = null),
            "primary:DCIM/Camera/Trips/IMG_2026.jpg" to DocMeta("primary:DCIM/Camera/Trips/IMG_2026.jpg", "IMG_2026.jpg", isDir = false, size = 4L, mtimeMs = 203L, mime = "image/jpeg"),
            "primary:DCIM/a.jpg" to DocMeta("primary:DCIM/a.jpg", "a.jpg", isDir = false, size = 10L, mtimeMs = 204L, mime = "image/jpeg"),
            "primary:DCIM/z.txt" to DocMeta("primary:DCIM/z.txt", "z.txt", isDir = false, size = 5L, mtimeMs = 205L, mime = "text/plain"),
            "primary:Documents" to DocMeta("primary:Documents", "Documents", isDir = true, size = null, mtimeMs = 100L, mime = null),
            "primary:Documents/huge.iso" to DocMeta("primary:Documents/huge.iso", "huge.iso", isDir = false, size = SyncProtocol.MAX_FILE_SIZE + 1, mtimeMs = 101L, mime = "application/octet-stream"),
            // Exists on storage, but outside any shared folder!
            "primary:Secret" to DocMeta("primary:Secret", "Secret", isDir = true, size = null, mtimeMs = 300L, mime = null),
            "primary:Secret/passwords.txt" to DocMeta("primary:Secret/passwords.txt", "passwords.txt", isDir = false, size = 8L, mtimeMs = 301L, mime = "text/plain"),
        )
        private val children = mapOf(
            "primary:DCIM" to listOf(
                docs.getValue("primary:DCIM/z.txt"),
                docs.getValue("primary:DCIM/Camera"),
                docs.getValue("primary:DCIM/a.jpg"),
                // Malformed provider row with `/` in name must be skipped cleanly.
                DocMeta("primary:DCIM/bad", "bad/name", isDir = false, size = 1L, mtimeMs = 0L, mime = null),
            ),
            "primary:DCIM/Camera/Trips" to listOf(
                docs.getValue("primary:DCIM/Camera/Trips/IMG_2026.jpg"),
            ),
        )
        private val bytes = mapOf(
            "primary:DCIM/Camera/Trips/IMG_2026.jpg" to byteArrayOf(1, 2, 3, 4),
        )

        override fun listRoots(): List<SharedRootInfo> = roots
        override fun findRoot(rootId: String): SharedRootInfo? = roots.firstOrNull { it.rootId == rootId }
        override fun isInsideTree(rootId: String, treeDocId: String, documentId: String): Boolean =
            documentId == treeDocId || documentId.startsWith("$treeDocId/")
        override fun stat(rootId: String, documentId: String): DocMeta? = docs[documentId]
        override fun listChildren(rootId: String, documentId: String): List<DocMeta>? =
            children[documentId]?.map { docs[it.documentId] ?: it }
        override fun findDocumentPath(rootId: String, documentId: String): List<String>? = null
        override suspend fun openFile(rootId: String, documentId: String, meta: DocMeta): OutgoingFile? {
            val content = bytes[documentId] ?: return null
            return OutgoingFile(meta.name, content.size.toLong(), meta.mime, ByteArrayInputStream(content))
        }
    }
}
