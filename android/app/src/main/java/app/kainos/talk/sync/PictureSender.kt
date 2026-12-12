package app.kainos.talk.sync

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import androidx.core.content.FileProvider
import androidx.core.graphics.scale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.Base64
import java.util.UUID

internal val PICTURE_ID = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

internal fun pictureNumber(raw: String): String? {
    if (raw.length > 40 || !SmsInbox.isPhoneNumber(raw)) return null
    return raw.filter { it == '+' || it in '0'..'9' }.takeIf { it.count(Char::isDigit) in 7..15 }
}

sealed class PictureResult(val status: String, val error: String?) {
    data object Sent : PictureResult("sent", null)
    class Failed(reason: String) : PictureResult("failed", reason)
    data object Unknown : PictureResult("unknown", "Android did not confirm the MMS.")
}

internal class PictureSender(
    private val context: Context,
    private val sms: SmsStore,
    private val timeoutMs: Long = 120_000,
) {
    companion object {
        /** A killed process may leave one file behind. Run before the first send of this process. */
        fun clearStaleFiles(context: Context) {
            File(context.cacheDir, "outgoing-mms").listFiles()?.forEach { it.delete() }
        }
    }

    private val sending = Mutex()
    private val recent = linkedSetOf<String>()

    suspend fun send(frame: PcFrame.SendPicture): PictureResult {
        if (!sending.tryLock()) return PictureResult.Failed("Another MMS is in progress.")
        try {
            if (frame.id in recent) return PictureResult.Unknown
            if (!sms.canSend()) return PictureResult.Failed("Allow SMS access on the phone.")
            if (frame.key != null && sms.pictureAddressOf(frame.key) != frame.to) {
                return PictureResult.Failed("The conversation no longer has this one number.")
            }
            val jpeg = decodePicture(frame.jpeg) ?: return PictureResult.Failed("Invalid or oversized JPEG.")
            val subscription = SubscriptionManager.getDefaultSmsSubscriptionId()
            if (!SubscriptionManager.isValidSubscriptionId(subscription)) {
                return PictureResult.Failed("Choose a default SMS SIM on the phone.")
            }
            val manager = context.getSystemService(SmsManager::class.java).createForSubscriptionId(subscription)
            val limit = manager.carrierConfigValues.getInt(SmsManager.MMS_CONFIG_MAX_MESSAGE_SIZE)
            val bytes = fitMms(frame, jpeg, limit)
                ?: return PictureResult.Failed("Picture too large for this carrier. Try a smaller picture or a shorter caption.")
            recent.add(frame.id)
            if (recent.size > 64) recent.remove(recent.first())
            return sendPdu(manager, bytes)
        } catch (e: CancellationException) {
            throw e
        } catch (_: SecurityException) {
            return PictureResult.Failed("Check SMS permissions on the phone.")
        } catch (_: UnsupportedOperationException) {
            return PictureResult.Failed("This phone does not support MMS.")
        } catch (_: IOException) {
            return PictureResult.Failed("Could not prepare the MMS on the phone.")
        } catch (_: Exception) {
            return PictureResult.Unknown
        } finally {
            sending.unlock()
        }
    }

    private fun decodePicture(data: String): ByteArray? {
        val bytes = try {
            Base64.getDecoder().decode(data)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (bytes.size !in 4..SyncProtocol.MAX_PICTURE_BYTES) return null
        if (bytes[bytes.lastIndex - 1] != 0xff.toByte() || bytes.last() != 0xd9.toByte()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outMimeType != "image/jpeg" || bounds.outWidth !in 1..1600 || bounds.outHeight !in 1..1600) return null
        val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
        bitmap.recycle()
        return bytes
    }

    private suspend fun sendPdu(manager: SmsManager, bytes: ByteArray): PictureResult {
        val folder = File(context.cacheDir, "outgoing-mms")
        folder.mkdirs()
        val file = File.createTempFile("send-", ".pdu", folder)
        try {
            file.writeBytes(bytes)
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.mms", file)
            try {
                return awaitResult(manager, uri)
            } finally {
                context.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } finally {
            file.delete()
        }
    }

    private suspend fun awaitResult(manager: SmsManager, uri: Uri): PictureResult {
        val result = CompletableDeferred<Int>()
        val action = "${context.packageName}.MMS_SENT.${UUID.randomUUID()}"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.action == action) result.complete(resultCode)
            }
        }
        context.registerReceiver(receiver, IntentFilter(action), Context.RECEIVER_NOT_EXPORTED)
        try {
            val callback = PendingIntent.getBroadcast(
                context, 0, Intent(action).setPackage(context.packageName),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT,
            )
            try {
                // Android's MMS broker grants the phone/carrier service read access to this URI.
                manager.sendMultimediaMessage(context, uri, null, null, callback)
                val code = withTimeoutOrNull(timeoutMs) { result.await() } ?: return PictureResult.Unknown
                return outcome(code)
            } finally {
                callback.cancel()
            }
        } finally {
            context.unregisterReceiver(receiver)
        }
    }

    private fun outcome(code: Int): PictureResult = when (code) {
        Activity.RESULT_OK -> PictureResult.Sent
        SmsManager.MMS_ERROR_DATA_DISABLED, SmsManager.MMS_ERROR_NO_DATA_NETWORK ->
            PictureResult.Failed("MMS needs mobile data on the phone.")
        SmsManager.MMS_ERROR_INVALID_SUBSCRIPTION_ID, SmsManager.MMS_ERROR_INACTIVE_SUBSCRIPTION ->
            PictureResult.Failed("Choose an active SMS SIM on the phone.")
        SmsManager.MMS_ERROR_INVALID_APN, SmsManager.MMS_ERROR_CONFIGURATION_ERROR,
        SmsManager.MMS_ERROR_MMS_DISABLED_BY_CARRIER -> PictureResult.Failed("Check the carrier’s MMS settings on the phone.")
        SmsManager.MMS_ERROR_HTTP_FAILURE, SmsManager.MMS_ERROR_UNABLE_CONNECT_MMS ->
            PictureResult.Failed("The phone could not reach the MMS service.")
        else -> PictureResult.Failed("Android reported MMS error $code.")
    }
}

/** The carrier limit covers the entire request, including the UTF-8 caption and headers. */
internal fun fitMms(frame: PcFrame.SendPicture, jpeg: ByteArray, limit: Int): ByteArray? {
    fun encode(image: ByteArray) = MmsPdu.encode(frame.id, frame.to, image, frame.caption)
    val original = encode(jpeg)
    if (limit <= 0 || original.size <= limit) return original
    val image = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size) ?: return null
    try {
        for (longest in listOf(1200, 900, 640, 480, 320)) {
            val scale = minOf(1.0, longest.toDouble() / maxOf(image.width, image.height))
            val bitmap = image.scale(
                maxOf(1, (image.width * scale).toInt()), maxOf(1, (image.height * scale).toInt()), true,
            )
            try {
                val out = ByteArrayOutputStream()
                if (bitmap.compress(Bitmap.CompressFormat.JPEG, 70, out)) {
                    val pdu = encode(out.toByteArray())
                    if (pdu.size <= limit) return pdu
                }
            } finally {
                if (bitmap !== image) bitmap.recycle()
            }
        }
        return null
    } finally {
        image.recycle()
    }
}
