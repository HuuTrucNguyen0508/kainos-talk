package app.kainos.talk.ui

import app.kainos.talk.sync.OutboxResult
import org.junit.Assert.assertEquals
import org.junit.Test

class ClipboardSendDecisionTest {
    @Test
    fun ordinaryTextSendsImmediately() {
        assertEquals(ClipDecision.Send("hello world"), clipToSend(hasItem = true, text = "hello world", sensitive = false))
    }

    @Test
    fun charSequenceIsConvertedToPlainString() {
        val sequence: CharSequence = StringBuilder("https://example.com")
        assertEquals(ClipDecision.Send("https://example.com"), clipToSend(hasItem = true, text = sequence, sensitive = false))
    }

    @Test
    fun sensitiveTextRequiresConfirmation() {
        assertEquals(ClipDecision.ConfirmSensitive("correct-horse-battery"), clipToSend(hasItem = true, text = "correct-horse-battery", sensitive = true))
    }

    @Test
    fun missingClipOrEmptyTextIsEmptyEvenWhenMarkedSensitive() {
        assertEquals(ClipDecision.Empty, clipToSend(hasItem = false, text = null, sensitive = false))
        assertEquals(ClipDecision.Empty, clipToSend(hasItem = false, text = "ignored", sensitive = true))
        assertEquals(ClipDecision.Empty, clipToSend(hasItem = true, text = "", sensitive = false))
        assertEquals(ClipDecision.Empty, clipToSend(hasItem = true, text = "", sensitive = true))
    }

    @Test
    fun nonTextClipItemReportsNoTextWithoutPrompting() {
        assertEquals(ClipDecision.NoText, clipToSend(hasItem = true, text = null, sensitive = false))
        assertEquals(ClipDecision.NoText, clipToSend(hasItem = true, text = null, sensitive = true))
    }

    @Test
    fun outboxResultsMapToExpectedToasts() {
        assertEquals("Sent to PC", clipResultMessage(OutboxResult.QUEUED))
        assertEquals("Already on PC", clipResultMessage(OutboxResult.UNCHANGED))
        assertEquals("PC is not connected", clipResultMessage(OutboxResult.NOT_CONNECTED))
        assertEquals("Clipboard text is too long", clipResultMessage(OutboxResult.TOO_LONG))
        assertEquals("Clipboard is empty", clipResultMessage(OutboxResult.EMPTY))
    }
}
