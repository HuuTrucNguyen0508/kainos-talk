package app.kainos.talk.sync

import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.BatteryManager
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import app.kainos.talk.ui.FakeTalkHub
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SyncBatteryTest {
    private fun identity(name: String) =
        Pkcs12Identity(javaClass.classLoader!!.getResourceAsStream("sync/$name")!!, "kainos-test")

    private fun batteryIntent(level: Int, scale: Int = 100, status: Int = BatteryManager.BATTERY_STATUS_DISCHARGING): Intent =
        Intent(Intent.ACTION_BATTERY_CHANGED)
            .putExtra(BatteryManager.EXTRA_LEVEL, level)
            .putExtra(BatteryManager.EXTRA_SCALE, scale)
            .putExtra(BatteryManager.EXTRA_STATUS, status)

    @Test
    fun parsesLevelScaleAndChargingState() {
        assertNull(batteryStatusFromIntent(null))
        assertNull(batteryStatusFromIntent(Intent(Intent.ACTION_BATTERY_CHANGED)))
        assertNull(batteryStatusFromIntent(batteryIntent(level = 50, scale = 0)))
        assertNull(batteryStatusFromIntent(batteryIntent(level = -1, scale = 100)))

        assertEquals(BatteryStatus(82, true), batteryStatusFromIntent(batteryIntent(82, 100, BatteryManager.BATTERY_STATUS_CHARGING)))
        assertEquals(BatteryStatus(100, true), batteryStatusFromIntent(batteryIntent(100, 100, BatteryManager.BATTERY_STATUS_FULL)))
        assertEquals(BatteryStatus(0, false), batteryStatusFromIntent(batteryIntent(0, 100, BatteryManager.BATTERY_STATUS_DISCHARGING)))
        assertEquals(BatteryStatus(50, false), batteryStatusFromIntent(batteryIntent(1, 2, BatteryManager.BATTERY_STATUS_NOT_CHARGING)))
        assertEquals(BatteryStatus(100, false), batteryStatusFromIntent(batteryIntent(120, 100, BatteryManager.BATTERY_STATUS_DISCHARGING)))
    }

    @Test
    fun batteryStatusFlowReadsStickyBroadcastDeduplicatesAndUnregistersOnCancel() = runBlocking {
        val app = ApplicationProvider.getApplicationContext<Application>()
        @Suppress("DEPRECATION")
        app.sendStickyBroadcast(batteryIntent(64, 100, BatteryManager.BATTERY_STATUS_DISCHARGING))

        val seen = CopyOnWriteArrayList<BatteryStatus>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val initialReceivers = shadowOf(app).registeredReceivers.size
        val job = scope.launch {
            batteryStatusFlow(app).collect { seen.add(it) }
        }
        try {
            withTimeout(3_000) {
                while (seen.isEmpty()) kotlinx.coroutines.delay(10)
            }
            assertEquals(listOf(BatteryStatus(64, false)), seen)
            assertEquals(initialReceivers + 1, shadowOf(app).registeredReceivers.size)

            // Same level/charging (e.g. temperature-only broadcast) must not emit again.
            app.sendBroadcast(batteryIntent(64, 100, BatteryManager.BATTERY_STATUS_DISCHARGING).putExtra(BatteryManager.EXTRA_TEMPERATURE, 310))
            shadowOf(Looper.getMainLooper()).idle()
            // A real change emits once.
            app.sendBroadcast(batteryIntent(65, 100, BatteryManager.BATTERY_STATUS_CHARGING))
            shadowOf(Looper.getMainLooper()).idle()
            withTimeout(3_000) {
                while (seen.size < 2) kotlinx.coroutines.delay(10)
            }
            assertEquals(listOf(BatteryStatus(64, false), BatteryStatus(65, true)), seen)
        } finally {
            job.cancel()
            job.join()
            scope.cancel()
        }
        assertEquals(initialReceivers, shadowOf(app).registeredReceivers.size)
    }

    private class BatteryTestPc(
        identity: Pkcs12Identity,
        private val welcomeLine: String,
    ) : AutoCloseable {
        private val tls = SSLContext.getInstance("TLSv1.3").apply { init(identity.keyManagers(), null, null) }.socketFactory
        private val server = ServerSocket(0)
        val port get() = server.localPort
        val frames = LinkedBlockingQueue<JSONObject>()
        private val writerRef = java.util.concurrent.atomic.AtomicReference<java.io.BufferedWriter?>(null)

        init {
            Thread {
                while (!server.isClosed) {
                    val raw = runCatching { server.accept() }.getOrNull() ?: break
                    Thread {
                        runCatching {
                            val socket = (tls.createSocket(raw, null, raw.port, false) as SSLSocket).apply { useClientMode = false }
                            val reader = socket.inputStream.bufferedReader(Charsets.UTF_8)
                            val writer = socket.outputStream.bufferedWriter(Charsets.UTF_8)
                            val hello = JSONObject(reader.readLine() ?: return@Thread)
                            frames.put(hello)
                            writer.write(welcomeLine + "\n")
                            writer.flush()
                            writerRef.set(writer)
                            reader.forEachLine { frames.put(JSONObject(it)) }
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
    fun sendsBatteryOnlyWhenPcSupportsBatteryAndIgnoresUnknownFrames() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pcIdentity = identity("impostor.p12")
        val phoneIdentity = identity("phone.p12")
        val battery = MutableStateFlow(BatteryStatus(73, false))

        // 1. PC with "battery" cap gets battery right after welcome and on every change; unknown frames keep link open.
        BatteryTestPc(pcIdentity, """{"t":"welcome","name":"PC","v":7,"caps":["battery","ring"]}""").use { pc ->
            SyncSettings(context).save(PairedPc("127.0.0.1", pcIdentity.fingerprint, "phone-1", "PC"))
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val client = SyncClient(
                context = context,
                hub = FakeTalkHub(),
                sms = FakeSmsStore(),
                scope = scope,
                identity = phoneIdentity,
                port = pc.port,
                lanAvailable = MutableStateFlow(true),
                battery = battery,
            )
            try {
                client.start()
                val hello = pc.nextFrame { it.getString("t") == "hello" }
                assertEquals(7, hello.getInt("v"))
                val caps = hello.getJSONArray("caps")
                assertEquals(SyncProtocol.PHONE_CAPS, (0 until caps.length()).map { caps.getString(it) })

                val initial = pc.nextFrame { it.getString("t") == "battery" }
                assertEquals(73, initial.getInt("level"))
                assertEquals(false, initial.getBoolean("charging"))

                // Unknown frames must be ignored without closing the connection.
                pc.send("""{"t":"somethingNew","x":1}""")
                pc.send("""{"t":"notes","items":[]}""")
                pc.send("""{"t":"ping"}""")
                pc.nextFrame { it.getString("t") == "pong" }

                // Battery change emits a new frame.
                battery.value = BatteryStatus(74, true)
                val updated = pc.nextFrame { it.getString("t") == "battery" }
                assertEquals(74, updated.getInt("level"))
                assertEquals(true, updated.getBoolean("charging"))
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }

        // 2. PC without "battery" cap gets no battery frame even as battery changes.
        BatteryTestPc(pcIdentity, """{"t":"welcome","name":"PC","v":7,"caps":["ring"]}""").use { pc ->
            SyncSettings(context).save(PairedPc("127.0.0.1", pcIdentity.fingerprint, "phone-1", "PC"))
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val client = SyncClient(
                context = context,
                hub = FakeTalkHub(),
                sms = FakeSmsStore(),
                scope = scope,
                identity = phoneIdentity,
                port = pc.port,
                lanAvailable = MutableStateFlow(true),
                battery = battery,
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }
                battery.value = BatteryStatus(75, false)
                pc.send("""{"t":"ping"}""")
                val seen = mutableListOf<String>()
                while (true) {
                    val f = pc.nextFrame { true }
                    val t = f.getString("t")
                    seen.add(t)
                    if (t == "pong") break
                }
                assertTrue("battery must not be sent when PC lacks battery cap: $seen", "battery" !in seen)
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }
}
