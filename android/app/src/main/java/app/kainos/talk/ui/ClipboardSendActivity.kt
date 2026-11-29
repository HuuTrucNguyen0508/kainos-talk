package app.kainos.talk.ui

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipDescription
import android.content.ClipboardManager
import android.widget.Toast
import app.kainos.talk.R
import app.kainos.talk.sync.OutboxResult
import app.kainos.talk.sync.SyncClient
import app.kainos.talk.talkGraph

/** What the clipboard Quick Settings tile should do with the current primary clip. */
internal sealed interface ClipDecision {
    /** Clipboard has no clip at all or only empty text. */
    data object Empty : ClipDecision

    /** Clipboard has an item (such as a URI or intent), but no literal text. */
    data object NoText : ClipDecision

    /** Ordinary non-empty text: send in one tap. */
    data class Send(val text: String) : ClipDecision

    /** Sensitive text (password or code): ask the user before sending. */
    data class ConfirmSensitive(val text: String) : ClipDecision
}

/**
 * Decides whether a clipboard entry should be sent immediately, confirmed first, or rejected.
 *
 * Reads literal text (`ClipData.Item.text`) rather than `coerceToText` so URI and intent clips
 * are not flattened into strings; files go through the share target instead.
 */
internal fun clipToSend(hasItem: Boolean, text: CharSequence?, sensitive: Boolean): ClipDecision {
    if (!hasItem) return ClipDecision.Empty
    if (text == null) return ClipDecision.NoText
    val value = text.toString()
    if (value.isEmpty()) return ClipDecision.Empty
    return if (sensitive) ClipDecision.ConfirmSensitive(value) else ClipDecision.Send(value)
}

internal fun clipResultMessage(result: OutboxResult): String = when (result) {
    OutboxResult.QUEUED -> "Sent to PC"
    OutboxResult.UNCHANGED -> "Already on PC"
    OutboxResult.NOT_CONNECTED -> "PC is not connected"
    OutboxResult.TOO_LONG -> "Clipboard text is too long"
    OutboxResult.EMPTY -> "Clipboard is empty"
}

/**
 * See-through activity opened by [ClipboardTileService]. Reads the clipboard once its window has
 * focus (Android blocks background clipboard reads), asks first if the clip is marked sensitive,
 * sends literal text to the paired PC, toasts the outcome, and closes. The manifest keeps it
 * through rotation: recreated, it would read the clipboard again and might send what replaced it.
 */
class ClipboardSendActivity : Activity() {
    private var handled = false
    private var confirmDialog: AlertDialog? = null

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || handled) return
        handled = true
        handleClipboard()
    }

    override fun onDestroy() {
        confirmDialog?.setOnDismissListener(null)
        confirmDialog?.dismiss()
        confirmDialog = null
        super.onDestroy()
    }

    private fun handleClipboard() {
        val sync = talkGraph().sync
        if (!sync.isConnected) {
            toast("PC is not connected")
            finish()
            return
        }
        val manager = getSystemService(ClipboardManager::class.java)
        val clip = manager?.primaryClip
        val hasItem = clip != null && clip.itemCount > 0
        val text = if (hasItem) clip.getItemAt(0).text else null
        val sensitive = clip?.description?.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false) == true

        when (val decision = clipToSend(hasItem, text, sensitive)) {
            ClipDecision.Empty -> {
                toast("Clipboard is empty")
                finish()
            }
            ClipDecision.NoText -> {
                toast("Clipboard holds no text")
                finish()
            }
            is ClipDecision.Send -> {
                sendText(sync, decision.text)
                finish()
            }
            is ClipDecision.ConfirmSensitive -> {
                showSensitiveConfirm(sync, decision.text)
            }
        }
    }

    private fun showSensitiveConfirm(sync: SyncClient, text: String) {
        if (isFinishing || isDestroyed) return
        var sent = false
        confirmDialog = AlertDialog.Builder(this, R.style.Theme_KainosTalk_Dialog)
            .setTitle("Send to PC?")
            .setMessage("The clipboard holds something marked sensitive, such as a password or a code.")
            .setPositiveButton("Send to PC") { dialog, _ ->
                if (!sent) {
                    sent = true
                    sendText(sync, text)
                }
                dialog.dismiss()
                finish()
            }
            .setNegativeButton("Cancel") { dialog, _ ->
                dialog.dismiss()
                finish()
            }
            .setOnCancelListener {
                finish()
            }
            .setOnDismissListener {
                confirmDialog = null
                if (!isFinishing && !isDestroyed) finish()
            }
            .show()
    }

    private fun sendText(sync: SyncClient, text: String) {
        toast(clipResultMessage(sync.sendClip(text)))
    }

    private fun toast(message: String) {
        Toast.makeText(applicationContext, message, Toast.LENGTH_SHORT).show()
    }
}
