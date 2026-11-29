package app.kainos.talk.sync

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.IBinder
import app.kainos.talk.R
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Rings the phone loudly on `ring` from the PC until stopped or the timer expires. */
interface RingControl {
    val isRinging: Boolean

    /** Starts or restarts ringing for [pcName]. Returns null once playback starts. */
    suspend fun ring(pcName: String): String?

    fun stop()
}

object NoRinger : RingControl {
    override val isRinging: Boolean = false
    override suspend fun ring(pcName: String): String = "ringing is not available"
    override fun stop() = Unit
}

internal interface RingOutput {
    /** Begins ringing. On Android, playback can wait for foreground service promotion. */
    fun start(pcName: String): String?

    /** Refreshes notification and ensures playback stays active without overwriting saved volume. */
    fun restart(pcName: String): String?

    /** Stops playback, restores saved alarm volume, hides the notification, and stops the service. */
    fun stop()
}

internal fun interface RingTimer {
    /** Schedules [onExpire] after [delayMs] and returns a cancel callback. */
    fun schedule(delayMs: Long, onExpire: () -> Unit): () -> Unit
}

/**
 * Pure state and 30 s auto-stop timer for ringing, testable on the JVM without Android.
 * Only `Idle -> Ringing` calls [RingOutput.start] (saving original alarm volume); a second `ring`
 * while already ringing calls [RingOutput.restart] and resets the 30 s deadline.
 */
internal class RingController(
    private val output: RingOutput,
    private val timer: RingTimer,
    private val clock: () -> Long = System::currentTimeMillis,
    private val durationMs: Long = DURATION_MS,
    private val lock: Any = Any(),
) {
    private data class Active(
        val generation: Long,
        val stopAtMs: Long,
        val cancelTimer: () -> Unit,
    )

    private var generation = 0L
    private var active: Active? = null

    val isRinging: Boolean get() = synchronized(lock) { active != null }

    internal val stopAtMs: Long? get() = synchronized(lock) { active?.stopAtMs }

    fun ring(pcName: String): String? = synchronized(lock) {
        val now = clock()
        val existing = active
        val error = if (existing == null) output.start(pcName) else output.restart(pcName)
        if (error != null) {
            if (existing == null) output.stop() else stopLocked()
            return error
        }
        existing?.cancelTimer?.invoke()
        val gen = ++generation
        val deadline = now + durationMs
        var cancel: () -> Unit = {}
        active = Active(gen, deadline) { cancel() }
        cancel = timer.schedule(durationMs) { onTimerExpired(gen) }
        null
    }

    fun stop() = synchronized(lock) { stopLocked() }

    private fun onTimerExpired(gen: Long) = synchronized(lock) {
        if (active?.generation == gen) stopLocked()
    }

    private fun stopLocked() {
        val current = active ?: return
        active = null
        current.cancelTimer()
        output.stop()
    }

    companion object {
        const val DURATION_MS = 30_000L
    }
}

internal fun dndBlocksAlarms(filter: Int, priorityCategories: Int): Boolean =
    filter == NotificationManager.INTERRUPTION_FILTER_NONE ||
        (filter == NotificationManager.INTERRUPTION_FILTER_PRIORITY &&
            priorityCategories and NotificationManager.Policy.PRIORITY_CATEGORY_ALARMS == 0)

private const val DND_ERROR = "Do not disturb is blocking alarms"

private fun Context.alarmsBlockedByDnd(): Boolean {
    val manager = getSystemService(NotificationManager::class.java) ?: return false
    val filter = manager.currentInterruptionFilter
    val categories = if (filter == NotificationManager.INTERRUPTION_FILTER_PRIORITY) {
        manager.consolidatedNotificationPolicy.priorityCategories
    } else {
        0
    }
    return dndBlocksAlarms(filter, categories)
}

/** The alarm volume before a ring, and the level the ring raised it to. */
internal data class SavedAlarmVolume(val original: Int, val raisedTo: Int)

/**
 * Turns the alarm volume up for a ring and back down after, surviving a force-stop: what it saved
 * is on disk until restored. It never fights the user: a volume changed since the ring raised it is
 * theirs, and the saved one is dropped. One accepted restore ends it, even if the system clamps it.
 */
internal class AlarmVolumeOverride(
    private val saved: () -> SavedAlarmVolume?,
    private val save: (SavedAlarmVolume?) -> Boolean,
    private val currentVolume: () -> Int,
    /** False when the system would not take it (Do not disturb blocking alarms, or an error). */
    private val setVolume: (Int) -> Boolean,
) {
    fun raise(max: Int): Boolean {
        val before = saved()
        // A ring while ringing keeps the volume from before the first.
        val original = before?.original ?: currentVolume()
        if (!save(SavedAlarmVolume(original, max))) return false
        if (!setVolume(max)) {
            // Nothing was turned up: nothing to restore later.
            if (before == null) save(null)
            return false
        }
        // The system may have set it lower than asked: restore checks against what it set.
        val raised = currentVolume()
        return raised == max || save(SavedAlarmVolume(original, raised))
    }

    fun restore(): Boolean {
        val volume = saved() ?: return true
        if (currentVolume() != volume.raisedTo) return save(null)
        // Kept for the next start or ring when refused now, or ignored without a word (the volume
        // still where the ring left it).
        if (!setVolume(volume.original)) return false
        if (volume.original != volume.raisedTo && currentVolume() == volume.raisedTo) return false
        return save(null)
    }
}

private fun alarmVolumeOverride(context: Context, audio: AudioManager): AlarmVolumeOverride {
    val prefs = context.getSharedPreferences("ring_phone", Context.MODE_PRIVATE)
    val originalKey = "original_alarm_volume"
    val raisedKey = "raised_alarm_volume"
    return AlarmVolumeOverride(
        saved = {
            val original = prefs.getInt(originalKey, -1)
            val raised = prefs.getInt(raisedKey, -1)
            if (original >= 0 && raised >= 0) SavedAlarmVolume(original, raised) else null
        },
        save = { volume ->
            // Commit to disk before turning up the volume, in case the process is killed.
            val edit = prefs.edit()
            if (volume == null) edit.remove(originalKey).remove(raisedKey) else edit.putInt(originalKey, volume.original).putInt(raisedKey, volume.raisedTo)
            edit.commit()
        },
        currentVolume = { audio.getStreamVolume(AudioManager.STREAM_ALARM) },
        setVolume = { volume ->
            !context.alarmsBlockedByDnd() && runCatching { audio.setStreamVolume(AudioManager.STREAM_ALARM, volume, 0) }.isSuccess
        },
    )
}

class PhoneRinger(
    context: Context,
    private val scope: CoroutineScope,
    durationMs: Long = RingController.DURATION_MS,
) : RingControl {
    private val appContext = context.applicationContext ?: context
    private val output = AndroidRingOutput(appContext) {
        if (activeRinger === this) activeRinger = null
    }
    private val controller = RingController(
        output = output,
        timer = RingTimer { delayMs, onExpire ->
            val job = scope.launch(Dispatchers.Default) {
                delay(delayMs)
                onExpire()
            }
            return@RingTimer { job.cancel() }
        },
        durationMs = durationMs,
        lock = lock,
    )

    override val isRinging: Boolean get() = controller.isRinging

    override suspend fun ring(pcName: String): String? {
        val pending = synchronized(lock) {
            if (activeRinger !== this) activeRinger?.stop()
            if (!controller.isRinging) restoreAlarmVolume(appContext)
            if (appContext.alarmsBlockedByDnd()) {
                controller.stop()
                RingNotification.show(appContext, pcName, DND_ERROR)
                return DND_ERROR
            }

            activeRinger = this
            controller.ring(pcName)?.let { error ->
                if (error == DND_ERROR) RingNotification.show(appContext, pcName, error)
                return error
            }
            output.pending
        }
        return pending?.result?.await()
    }

    override fun stop() = controller.stop()

    private fun finishStart(request: PendingRing) = synchronized(lock) {
        if (output.pending !== request) return@synchronized
        output.pending = null
        val error = output.startPlayback()
        if (error != null) {
            controller.stop()
            if (error == DND_ERROR) RingNotification.show(appContext, request.pcName, error)
        }
        request.result.complete(error)
    }

    companion object {
        private val lock = Any()
        private var activeRinger: PhoneRinger? = null

        internal fun restoreAlarmVolume(context: Context) = synchronized(lock) {
            if (activeRinger == null) {
                context.getSystemService(AudioManager::class.java)?.let {
                    alarmVolumeOverride(context, it).restore()
                }
            }
        }

        internal fun stopActive(context: Context) = synchronized(lock) {
            val active = activeRinger
            if (active != null) return@synchronized active.stop()
            RingNotification.cancel(context)
            // A notification left from a ring whose restore was refused (Do not disturb): retry it.
            restoreAlarmVolume(context)
        }

        internal fun serviceStarted(service: RingService, pcName: String, startId: Int) = synchronized(lock) {
            val active = activeRinger
            if (active?.output?.service === service) return@synchronized
            val request = active?.output?.pending
            val promoted = runCatching { service.promote(request?.pcName ?: pcName) }.isSuccess
            if (request == null || !promoted) {
                if (promoted) service.stopForeground(Service.STOP_FOREGROUND_REMOVE)
                service.stopSelf(startId)
            }
            if (active != null && request != null) {
                if (promoted) {
                    active.output.service = service
                } else {
                    RingNotification.show(service, request.pcName)
                }
                active.scope.launch(Dispatchers.IO) { active.finishStart(request) }
            }
        }

        internal fun serviceDestroyed(service: RingService) = synchronized(lock) {
            val active = activeRinger
            if (active?.output?.service === service) active.stop()
        }
    }
}

private class PendingRing(var pcName: String) {
    val result = CompletableDeferred<String?>()
}

private class AndroidRingOutput(
    private val context: Context,
    private val onStop: () -> Unit,
) : RingOutput {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val volume = audio?.let { alarmVolumeOverride(context, it) }
    private var player: MediaPlayer? = null
    private var focusRequest: AudioFocusRequest? = null
    var pending: PendingRing? = null
    var service: RingService? = null

    override fun start(pcName: String): String? {
        pending = PendingRing(pcName)
        if (runCatching { context.startForegroundService(RingService.startIntent(context, pcName)) }.getOrNull() != null) {
            RingNotification.cancel(context)
            return null
        }
        pending = null
        RingNotification.show(context, pcName)
        return startPlayback()
    }

    override fun restart(pcName: String): String? {
        pending?.pcName = pcName
        val currentService = service
        if (currentService != null) currentService.promote(pcName)
        else if (pending == null) RingNotification.show(context, pcName)
        if (pending != null || runCatching { player?.isPlaying == true }.getOrDefault(false)) return null
        releasePlayer()
        return startPlayback()
    }

    fun startPlayback(): String? {
        if (context.alarmsBlockedByDnd()) return DND_ERROR
        val manager = audio ?: return "alarm audio is not available"
        val max = manager.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        if (volume?.raise(max) != true) return "could not set alarm volume"

        val attrs = alarmAttributes()
        if (focusRequest == null) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .build()
            // Keep playing without focus if Android denies it. The alarm is how the user finds the phone.
            if (runCatching { manager.requestAudioFocus(request) }.getOrNull() == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                focusRequest = request
            }
        }
        player = startPlayer(attrs) ?: return "could not play alarm sound"
        return null
    }

    override fun stop() {
        pending?.result?.complete("ring stopped before playback")
        pending = null
        releasePlayer()
        focusRequest?.let { request ->
            runCatching { audio?.abandonAudioFocusRequest(request) }
            focusRequest = null
        }
        volume?.restore()
        val currentService = service
        service = null
        currentService?.stopForeground(Service.STOP_FOREGROUND_REMOVE)
        currentService?.stopSelf()
        RingNotification.cancel(context)
        onStop()
    }

    private fun alarmAttributes(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    private fun alarmCandidates(): List<Uri> = listOfNotNull(
        runCatching { RingtoneManager.getActualDefaultRingtoneUri(context, RingtoneManager.TYPE_ALARM) }.getOrNull(),
        runCatching { RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) }.getOrNull(),
        runCatching { RingtoneManager.getActualDefaultRingtoneUri(context, RingtoneManager.TYPE_RINGTONE) }.getOrNull(),
        runCatching { RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE) }.getOrNull(),
    ).distinct()

    private fun startPlayer(attrs: AudioAttributes): MediaPlayer? {
        for (uri in alarmCandidates()) {
            val mp = MediaPlayer()
            val ok = runCatching {
                mp.setAudioAttributes(attrs)
                mp.setDataSource(context, uri)
                mp.isLooping = true
                mp.prepare()
                mp.start()
            }.isSuccess
            if (ok) return mp
            runCatching { mp.release() }
        }
        return null
    }

    private fun releasePlayer() {
        player?.let { mp ->
            player = null
            runCatching { if (mp.isPlaying) mp.stop() }
            runCatching { mp.release() }
        }
    }
}

/** High-priority silent notification with a Stop button while the phone rings for the PC. */
internal object RingNotification {
    const val CHANNEL_ID = "ring_phone"
    const val CHANNEL_NAME = "Ring phone"
    const val NOTIFICATION_ID = 2001
    const val ACTION_STOP = "app.kainos.talk.action.STOP_RING"
    private const val STOP_REQUEST_CODE = 2001

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH).apply {
            setSound(null, null)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannel(channel)
    }

    fun build(context: Context, pcName: String, error: String? = null): Notification {
        ensureChannel(context)
        val stopIntent = PendingIntent.getBroadcast(
            context,
            STOP_REQUEST_CODE,
            Intent(context, StopRingReceiver::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val label = pcName.ifBlank { "your PC" }
        return Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_ring_phone)
            .setContentTitle("Ringing from $label")
            .setContentText(error ?: "Tap Stop to silence")
            .setCategory(Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setTimeoutAfter(if (error == null) 0 else RingController.DURATION_MS)
            .setContentIntent(stopIntent)
            .setDeleteIntent(stopIntent)
            .addAction(Notification.Action.Builder(null, "Stop", stopIntent).build())
            .build()
    }

    fun show(context: Context, pcName: String, error: String? = null) {
        if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, build(context, pcName, error))
    }

    fun cancel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.cancel(NOTIFICATION_ID)
    }
}

/**
 * Short-lived foreground service (`mediaPlayback`) active only during the 30 s ring window so
 * alarm playback works with the screen off on Android 13-16 and HyperOS.
 */
class RingService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        PhoneRinger.serviceStarted(this, intent?.getStringExtra(EXTRA_PC_NAME).orEmpty(), startId)
        return START_NOT_STICKY
    }

    internal fun promote(pcName: String) {
        startForeground(
            FOREGROUND_NOTIFICATION_ID,
            RingNotification.build(this, pcName),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
        )
    }

    override fun onDestroy() {
        PhoneRinger.serviceDestroyed(this)
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_PC_NAME = "pc_name"
        private const val FOREGROUND_NOTIFICATION_ID = 2002

        fun startIntent(context: Context, pcName: String): Intent =
            Intent(context, RingService::class.java).putExtra(EXTRA_PC_NAME, pcName)
    }
}

/** Stops [PhoneRinger] when the user taps Stop or dismisses the ringing notification. */
class StopRingReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != RingNotification.ACTION_STOP) return
        PhoneRinger.stopActive(context.applicationContext ?: context)
    }
}
