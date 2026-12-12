package app.kainos.talk.sync

import android.app.Activity
import android.app.Application
import android.graphics.Bitmap
import android.os.Looper
import android.telephony.SmsManager
import androidx.core.content.FileProvider
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowSubscriptionManager
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Base64
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PictureSenderTest {
    private val context get() = ApplicationProvider.getApplicationContext<Application>()
    private val manager get() = shadowOf(context.getSystemService(SmsManager::class.java).createForSubscriptionId(1))
    private val sms = FakeSmsStore(canSend = true)
    private val to = "+33612345678"
    private val caption = "À demain 📷"

    @Before fun registerProvider() {
        ShadowSubscriptionManager.setDefaultSmsSubscriptionId(1)
        manager.clearLastSentMultimediaMessageParams()
        val provider = context.packageManager.resolveContentProvider("${context.packageName}.mms", android.content.pm.PackageManager.GET_META_DATA)!!
        Robolectric.buildContentProvider(FileProvider::class.java).create(provider)
    }

    private fun request(): PcFrame.SendPicture {
        val jpeg = ByteArrayOutputStream()
        Bitmap.createBitmap(20, 10, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.JPEG, 85, jpeg)
        return PcFrame.SendPicture(UUID.randomUUID().toString(), null, to, Base64.getEncoder().encodeToString(jpeg.toByteArray()), caption)
    }

    /** Exercise Android's own decoder from the Robolectric SDK. Production uses only public APIs. */
    @Test fun androidParsesTheActualSendRequestAndBothParts() {
        val jpeg = ByteArray(270_000) { it.toByte() }
        val parser = Class.forName("com.google.android.mms.pdu.PduParser")
        for (text in listOf("", caption)) {
            val pdu = MmsPdu.encode("T123456", to, jpeg, text)
            val decoder = parser.getConstructor(ByteArray::class.java, Boolean::class.javaPrimitiveType).newInstance(pdu, false)
            fun Any.get(method: String) = javaClass.getMethod(method).invoke(this)!!
            val message = decoder.get("parse")
            assertEquals("SendReq", message.javaClass.simpleName)
            assertEquals("T123456", String(message.get("getTransactionId") as ByteArray))
            assertEquals(to, (message.get("getTo") as Array<*>).single()!!.get("getString"))
            val body = message.get("getBody")
            fun part(i: Int) = body.javaClass.getMethod("getPart", Int::class.javaPrimitiveType).invoke(body, i)!!
            assertEquals(if (text.isEmpty()) 1 else 2, body.get("getPartsNum"))
            assertEquals("image/jpeg", String(part(0).get("getContentType") as ByteArray))
            assertArrayEquals(jpeg, part(0).get("getData") as ByteArray)
            if (text.isNotEmpty()) {
                assertEquals("text/plain", String(part(1).get("getContentType") as ByteArray))
                assertEquals(106, part(1).get("getCharset"))
                assertEquals(text, String(part(1).get("getData") as ByteArray))
            }
        }
    }

    @Test fun carrierLimitIncludesTheCaptionAndCanRequireResizing() {
        val frame = request()
        val out = ByteArrayOutputStream()
        val image = Bitmap.createBitmap(1500, 900, Bitmap.Config.ARGB_8888)
        image.compress(Bitmap.CompressFormat.JPEG, 85, out)
        val jpeg = out.toByteArray()
        val original = MmsPdu.encode(frame.id, frame.to, jpeg, frame.caption)
        assertArrayEquals(original, fitMms(frame, jpeg, 0))
        assertArrayEquals(original, fitMms(frame, jpeg, original.size))
        val smaller = requireNotNull(fitMms(frame, jpeg, original.size / 2))
        assertTrue(smaller.size <= original.size / 2)
        assertTrue(smaller.takeLast(frame.caption.toByteArray().size).toByteArray().contentEquals(frame.caption.toByteArray()))
        assertNull(fitMms(frame, jpeg, 100))
    }

    @Test fun successRequiresTheCallbackAndTheTemporaryPduIsRemoved() = runBlocking {
        val frame = request()
        val sender = PictureSender(context, sms, 1000)
        val pending = async(start = CoroutineStart.UNDISPATCHED) { sender.send(frame) }
        val call = manager.lastSentMultimediaMessageParams
        assertFalse(pending.isCompleted)
        assertEquals("content", call.contentUri.scheme)
        val bytes = context.contentResolver.openInputStream(call.contentUri)!!.use { it.readBytes() }
        assertArrayEquals(MmsPdu.encode(frame.id, to, Base64.getDecoder().decode(frame.jpeg), caption), bytes)
        call.sentIntent!!.send(Activity.RESULT_OK)
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(PictureResult.Sent, pending.await())
        manager.clearLastSentMultimediaMessageParams()
        assertEquals(PictureResult.Unknown, sender.send(frame))
        assertNull(manager.lastSentMultimediaMessageParams)
        assertTrue(File(context.cacheDir, "outgoing-mms").listFiles()!!.isEmpty())
    }

    @Test fun timeoutsAndCarrierErrorsNeverSendAnSmsOrRetry() = runBlocking {
        val sender = PictureSender(context, sms, 100)
        val pending = async(start = CoroutineStart.UNDISPATCHED) { sender.send(request()) }
        manager.lastSentMultimediaMessageParams.sentIntent!!.send(SmsManager.MMS_ERROR_DATA_DISABLED)
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(pending.await().error.orEmpty().contains("mobile data"))
        assertEquals(PictureResult.Unknown, sender.send(request()))
        assertTrue(sms.sent.isEmpty())
        assertNull(manager.lastSentTextMessageParams)
        assertTrue(File(context.cacheDir, "outgoing-mms").listFiles()!!.isEmpty())
    }

    @Test fun invalidJpegNoPermissionAndStaleRecipientStopBeforeHandoff() = runBlocking {
        val sender = PictureSender(context, sms)
        val frame = request()
        assertTrue(sender.send(frame.copy(jpeg = "/9j/2Q==")).error.orEmpty().contains("JPEG"))
        assertTrue(sender.send(frame.copy(key = "sms|t:42")).error.orEmpty().contains("number"))
        assertTrue(PictureSender(context, FakeSmsStore()).send(frame).error.orEmpty().contains("SMS access"))
        ShadowSubscriptionManager.setDefaultSmsSubscriptionId(-1)
        assertTrue(sender.send(frame).error.orEmpty().contains("default SMS SIM"))
        assertNull(manager.lastSentMultimediaMessageParams)
    }

    @Test fun pictureRequestsAreBoundedAndOnlyNegotiatedChatsShareANumber() {
        val frame = request()
        val json = JSONObject().put("t", "sendPicture").put("id", frame.id).put("key", JSONObject.NULL)
            .put("to", to).put("caption", caption).put("jpeg", frame.jpeg)
        assertEquals(frame, SyncProtocol.parse(json.toString()))
        for ((key, bad) in listOf("id" to "", "key" to "notice", "to" to "123", "to" to "01234567,89",
            "jpeg" to "a".repeat(360001), "caption" to "c".repeat(1001))) {
            assertNull(SyncProtocol.parse(JSONObject(json.toString()).put(key, bad).toString()))
        }
        assertNull(SyncProtocol.parse(SyncProtocol.pictureResult(frame.id, PictureResult.Sent)))
        val c = SyncConversation("sms|t:42", "Jo", false, 1, 0, true, emptyList(), pictureTo = to)
        assertFalse(SyncProtocol.conversation(c).contains(to))
        assertTrue(SyncProtocol.conversation(c, true).contains(to))
        assertFalse(SyncProtocol.conversation(c.copy(isGroup = true), true).contains(to))
    }
}
