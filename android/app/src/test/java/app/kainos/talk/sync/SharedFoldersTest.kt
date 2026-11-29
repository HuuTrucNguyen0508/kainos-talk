package app.kainos.talk.sync

import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import app.kainos.talk.ui.RobolectricTalkApp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = RobolectricTalkApp::class)
class SharedFoldersTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val cameraUri = Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ADCIM%2FCamera")
    private val docsUri = Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ADocuments")

    @Test
    fun addsPersistsInOrderNeverReusesIdsAndReleasesPermissionOnRemove() {
        val store = SharedFolders(app)
        assertEquals(emptyList<SharedFolder>(), store.list())

        val first = store.add(cameraUri)
        val second = store.add(docsUri)
        assertEquals("r1", first.rootId)
        assertEquals("Camera", first.name)
        assertEquals(cameraUri, first.treeUri)
        assertEquals("r2", second.rootId)
        assertEquals("Documents", second.name)
        assertEquals(listOf(first, second), store.list())
        assertEquals(first, store.find("r1"))
        assertEquals(second, store.find("r2"))
        assertTrue(app.contentResolver.persistedUriPermissions.any { it.uri == cameraUri && it.isReadPermission })

        // Re-adding an already shared folder does not duplicate it or mint a new rootId.
        val again = store.add(cameraUri)
        assertEquals(first, again)
        assertEquals(listOf(first, second), store.list())

        // Removing drops it, releases permission, and a later add gets a fresh id (never r1).
        assertTrue(store.remove("r1"))
        assertFalse(store.remove("r1"))
        assertNull(store.find("r1"))
        assertEquals(listOf(second), store.list())
        assertFalse(app.contentResolver.persistedUriPermissions.any { it.uri == cameraUri && it.isReadPermission })

        val readded = store.add(cameraUri)
        assertEquals("r3", readded.rootId)
        assertNotEquals(first.rootId, readded.rootId)
        assertEquals(listOf(second, readded), store.list())
    }

    @Test
    fun folderWhosePermissionWasRevokedCountsAsNoLongerShared() {
        val store = SharedFolders(app)
        val added = store.add(cameraUri)
        assertEquals(listOf(added), store.list())

        app.contentResolver.releasePersistableUriPermission(cameraUri, Intent.FLAG_GRANT_READ_URI_PERMISSION)

        assertEquals(emptyList<SharedFolder>(), store.list())
        assertNull(store.find(added.rootId))

        // Restoring Android's read grant alone cannot revive an old sharing record.
        app.contentResolver.takePersistableUriPermission(cameraUri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        assertNull(store.find(added.rootId))

        // Re-adding after revocation mints a fresh id so stale PC refs fail cleanly.
        val restored = store.add(cameraUri)
        assertEquals("r2", restored.rootId)
        assertEquals(listOf(restored), store.list())
    }

    @Test
    fun removingSharedFolderKeepsPermissionIfSaveFolderUsesSameTree() {
        val saveFolder = SaveFolder(app)
        saveFolder.choose(docsUri)
        val store = SharedFolders(app)
        val shared = store.add(docsUri)

        assertTrue(store.remove(shared.rootId))
        assertNull(store.find(shared.rootId))
        assertEquals(docsUri, saveFolder.tree())
    }
    @Test
    fun choosingASaveFolderCannotReviveARevokedShare() {
        val store = SharedFolders(app)
        val added = store.add(cameraUri)
        app.contentResolver.releasePersistableUriPermission(cameraUri, Intent.FLAG_GRANT_READ_URI_PERMISSION)

        SaveFolder(app).choose(cameraUri)

        assertNull(store.find(added.rootId))
        assertEquals(cameraUri, SaveFolder(app).tree())
    }

    @Test
    fun switchingToDownloadsKeepsReadPermissionForAnActiveShare() {
        val saveFolder = SaveFolder(app)
        val store = SharedFolders(app)
        saveFolder.choose(docsUri)
        val shared = store.add(docsUri)

        saveFolder.useDownloads()

        assertNull(saveFolder.tree())
        assertEquals(shared, store.find(shared.rootId))
    }

}
