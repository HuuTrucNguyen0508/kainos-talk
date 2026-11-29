package app.kainos.talk.ui

import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import app.kainos.talk.sync.PairingState
import app.kainos.talk.sync.SharedFolders
import app.kainos.talk.sync.SyncClient
import app.kainos.talk.sync.SyncStatus
import app.kainos.talk.ui.talk.TalkApp
import app.kainos.talk.ui.theme.KainosTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Drives the app through a fake hub and a fake sync the way a user would, and checks what they were asked. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xhdpi")
class TalkUiTest {
    @get:Rule
    val compose = createComposeRule()

    private val hub = FakeTalkHub()
    private val sync = FakeSync()

    private fun start() = compose.setContent { KainosTheme { TalkApp(hub, sync) } }

    @Test
    fun withoutNotificationAccessTheSetupStepsShowThenConnectToPc() {
        hub.accessState.value = hub.accessState.value.copy(listenerGranted = false)
        start()
        compose.onNodeWithText("Answer your texts from your computer").assertIsDisplayed()
        compose.onNodeWithText("Open App info").assertExists()
        compose.onNodeWithText("Already allowed? Skip this step").performClick()
        compose.onNodeWithText("Open notification access").assertExists()

        hub.accessState.value = hub.accessState.value.copy(listenerGranted = true)
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Connect to studio-desktop").assertIsDisplayed()
    }

    @Test
    fun pairsWithThePickedComputerAndCanForgetIt() {
        start()
        compose.onNodeWithContentDescription("Connect to studio-desktop").performClick()
        compose.onNodeWithContentDescription("Code 4 8 2 1 9 3").assertExists()
        assertEquals(listOf("studio-desktop"), sync.pairedWith)
        compose.onNodeWithText("Codes match").performClick()
        assertEquals(listOf(true), sync.confirmations)
        compose.onNodeWithText("Now press Connect on the computer.").assertExists()
        sync.status.value = SyncStatus.Connected("studio-desktop")
        sync.pairing.value = PairingState.Idle
        compose.waitForIdle()
        compose.onNodeWithText("Connected. Your texts show on this computer.").assertExists()
        compose.onNodeWithText("Folders the PC can open").assertExists()
        compose.onNodeWithText("Your computer sees only the folders you add here.").assertExists()
        compose.onNodeWithText("Add folder").assertExists()
        compose.onNodeWithText("Allow file notifications").assertExists()
        compose.onNodeWithText("Forget this computer").performScrollTo().performClick()
        assertTrue(sync.forgotten)
        compose.onNodeWithContentDescription("Connect to studio-desktop").assertExists()
    }

    @Test
    fun pairedScreenListsSharedFoldersAndRemovesOne() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val store = SharedFolders(app)
        store.add(Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ADCIM%2FCamera"))
        store.add(Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ADocuments"))
        sync.status.value = SyncStatus.Connected("studio-desktop")

        start()
        compose.onNodeWithText("Folders the PC can open").assertExists()
        compose.onNodeWithText("Camera").assertExists()
        compose.onNodeWithText("Documents").assertExists()

        compose.onNodeWithContentDescription("Remove Camera").performScrollTo().performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Camera").assertCountEquals(0)
        compose.onNodeWithText("Documents").assertExists()
        assertEquals(listOf("Documents"), store.list().map { it.name })
    }

    @Test
    fun pairingCodeSurvivesScreenRecreationAndCancelAfterConfirmReturnsToList() {
        var generation by mutableIntStateOf(0)
        compose.setContent {
            key(generation) {
                KainosTheme { TalkApp(hub, sync) }
            }
        }
        compose.onNodeWithContentDescription("Connect to studio-desktop").performClick()
        compose.onNodeWithContentDescription("Code 4 8 2 1 9 3").assertExists()
        compose.onNodeWithText("Codes match").performClick()
        compose.onNodeWithText("Now press Connect on the computer.").assertExists()

        // Simulate full composition disposal and recreation (rotation or theme switch).
        generation++
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Code 4 8 2 1 9 3").assertExists()
        compose.onNodeWithText("Now press Connect on the computer.").assertExists()

        compose.onNodeWithText("Cancel").performClick()
        assertEquals(listOf(true, false), sync.confirmations)
        compose.onNodeWithContentDescription("Connect to studio-desktop").assertExists()
        compose.onAllNodesWithText(SyncClient.CODE_MISMATCH_MESSAGE).assertCountEquals(0)
    }

    @Test
    fun cancelWhileContactingReturnsToListWithoutWarning() {
        sync.pairing.value = PairingState.Connecting("studio-desktop")
        start()
        compose.onNodeWithText("Contacting studio-desktop…").assertIsDisplayed()
        compose.onNodeWithText("Cancel").performClick()
        assertEquals(listOf(false), sync.confirmations)
        compose.onNodeWithContentDescription("Connect to studio-desktop").assertExists()
        compose.onAllNodesWithText(SyncClient.CODE_MISMATCH_MESSAGE).assertCountEquals(0)
    }

    @Test
    fun theyDontMatchShowsWarningOnConnectScreen() {
        start()
        compose.onNodeWithContentDescription("Connect to studio-desktop").performClick()
        compose.onNodeWithText("They don't match").performClick()
        assertEquals(listOf(false), sync.confirmations)
        compose.onNodeWithText(SyncClient.CODE_MISMATCH_MESSAGE).assertIsDisplayed()
        compose.onNodeWithContentDescription("Connect to studio-desktop").assertExists()
    }

    @Test
    fun warnsWhenNotificationsStopArriving() {
        hub.listening.value = false
        start()
        compose.onAllNodesWithText("Kainos Talk stopped receiving notifications").assertCountEquals(0)
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithText("Kainos Talk stopped receiving notifications").assertExists()
        compose.onNodeWithText("Open notification access").assertExists()
        compose.onAllNodesWithText("Autostart").assertCountEquals(0)
    }

    @Test
    fun onXiaomiTheStoppedWarningOffersAutostart() {
        hub.listening.value = false
        hub.accessState.value = hub.accessState.value.copy(autostartSettings = Intent("autostart"))
        start()
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithText("Autostart").assertExists()
    }

    @Test
    fun asksToRunInTheBackgroundWithAutostartOnXiaomi() {
        hub.accessState.value = hub.accessState.value.copy(runsInBackground = false, autostartSettings = Intent("autostart"))
        start()
        compose.onNodeWithText("Let Kainos Talk run in the background").assertExists()
        compose.onNodeWithText("Allow").assertExists()
        compose.onNodeWithText("Autostart").assertExists()
        hub.accessState.value = hub.accessState.value.copy(runsInBackground = true)
        compose.waitForIdle()
        compose.onAllNodesWithText("Let Kainos Talk run in the background").assertCountEquals(0)
    }
}
