package app.kainos.talk.sync

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import app.kainos.talk.ui.FakeTalkHub
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SyncRingTest {
    private fun identity(name: String) =
        Pkcs12Identity(javaClass.classLoader!!.getResourceAsStream("sync/$name")!!, "kainos-test")

    private class RingTestPc(identity: Pkcs12Identity) : AutoCloseable {
        private val tls = SSLContext.getInstance("TLSv1.3").apply { init(identity.keyManagers(), null, null) }.socketFactory
        private val server = ServerSocket(0)
        val port get() = server.localPort
        val frames = LinkedBlockingQueue<JSONObject>()
        val disconnected = CountDownLatch(1)
        private val writerRef = AtomicReference<java.io.BufferedWriter?>(null)

        init {
            Thread {
                while (!server.isClosed) {
                    val raw = runCatching { server.accept() }.getOrNull() ?: break
                    Thread {
                        runCatching {
                            val socket = (tls.createSocket(raw, null, raw.port, false) as SSLSocket).apply { useClientMode = false }
                            socket.use {
                                val reader = socket.inputStream.bufferedReader(Charsets.UTF_8)
                                val writer = socket.outputStream.bufferedWriter(Charsets.UTF_8)
                                frames.put(JSONObject(reader.readLine() ?: return@Thread))
                                writerRef.set(writer)
                                writer.write("""{"t":"welcome","name":"My Laptop","v":7,"caps":["battery","ring"]}""" + "\n")
                                writer.flush()
                                reader.forEachLine { frames.put(JSONObject(it)) }
                                disconnected.countDown()
                            }
                        }
                    }.apply { isDaemon = true }.start()
                }
            }.apply { isDaemon = true }.start()
        }

        fun send(line: String) {
            val w = writerRef.get() ?: error("no active connection")
            synchronized(w) {
                w.write(line + "\n")
                w.flush()
            }
        }

        fun nextFrame(timeoutSec: Long = 5, match: (JSONObject) -> Boolean): JSONObject {
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(timeoutSec)
            while (true) {
                val left = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
                check(left > 0) { "timed out waiting for frame" }
                val f = frames.poll(left, TimeUnit.MILLISECONDS) ?: continue
                if (match(f)) return f
            }
        }

        override fun close() = server.close()
    }

    @Test
    fun syncClientAnswersRingsAcrossUnknownFramesAndClosesOnMalformedRing() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pcIdentity = identity("impostor.p12")
        val phoneIdentity = identity("phone.p12")
        val ringCalls = CopyOnWriteArrayList<String>()
        val nextError = AtomicReference<String?>(null)
        val fakeRinger = object : RingControl {
            override var isRinging: Boolean = false
            override suspend fun ring(pcName: String): String? {
                ringCalls.add(pcName)
                val err = nextError.get()
                if (err == null) isRinging = true
                return err
            }
            override fun stop() {
                isRinging = false
            }
        }

        RingTestPc(pcIdentity).use { pc ->
            SyncSettings(context).save(PairedPc("127.0.0.1", pcIdentity.fingerprint, "phone-1", "Old Name"))
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val client = SyncClient(
                context = context,
                hub = FakeTalkHub(),
                sms = FakeSmsStore(),
                scope = scope,
                identity = phoneIdentity,
                port = pc.port,
                lanAvailable = MutableStateFlow(true),
                ringer = fakeRinger,
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }

                pc.send("""{"t":"somethingNew","x":1}""")
                pc.send("""{"t":"mailAction","id":"old","action":"archive"}""")
                pc.send("""{"t":"ring","id":"r-1"}""")
                val okResult = pc.nextFrame { it.getString("t") == "replyResult" && it.getString("id") == "r-1" }
                assertTrue(okResult.getBoolean("ok"))
                assertTrue(okResult.isNull("error"))
                assertEquals(listOf("My Laptop"), ringCalls)

                nextError.set("Do not disturb is blocking alarms")
                pc.send("""{"t":"ring","id":"r-2"}""")
                val errResult = pc.nextFrame { it.getString("t") == "replyResult" && it.getString("id") == "r-2" }
                assertFalse(errResult.getBoolean("ok"))
                assertEquals("Do not disturb is blocking alarms", errResult.getString("error"))

                pc.send("""{"t":"ring"}""")
                assertTrue("malformed ring should close this link", pc.disconnected.await(5, TimeUnit.SECONDS))
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }

    @Test
    fun blockedAlarmReturnsAnErrorAndStillPostsTheNotification() = runBlocking {
        val app = ApplicationProvider.getApplicationContext<Application>()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        shadowOf(manager).setNotificationPolicyAccessGranted(true)
        shadowOf(manager).setConsolidatedNotificationPolicy(NotificationManager.Policy(0, 0, 0))
        manager.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_PRIORITY)
        val ringer = PhoneRinger(app, this)

        assertEquals("Do not disturb is blocking alarms", ringer.ring("My Laptop"))
        assertFalse(ringer.isRinging)
        val notification = shadowOf(manager).allNotifications.single()
        assertEquals("Do not disturb is blocking alarms", notification.extras.getString(Notification.EXTRA_TEXT))
    }

    @Test
    fun ringNotificationBuildsHighPriorityAlarmWithStopActionAndReceiverCancelsIt() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)

        RingNotification.show(app, "My Laptop")

        val channel = manager.getNotificationChannel(RingNotification.CHANNEL_ID)
        assertNotNull(channel)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)

        val posted = shadowOf(manager).allNotifications
        assertEquals(1, posted.size)
        val notification = posted.single()
        assertEquals("Ringing from My Laptop", notification.extras.getString(Notification.EXTRA_TITLE))
        assertEquals(Notification.CATEGORY_ALARM, notification.category)
        assertEquals(1, notification.actions?.size)
        assertEquals("Stop", notification.actions[0].title.toString())

        StopRingReceiver().onReceive(app, Intent(app, StopRingReceiver::class.java).setAction(RingNotification.ACTION_STOP))
        assertEquals(0, shadowOf(manager).allNotifications.size)
    }
}
