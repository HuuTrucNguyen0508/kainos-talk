package app.kainos.talk.sync

import android.app.NotificationManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Pure JVM tests for [RingController] state, volume-save invariants, and 30 s timer logic. */
class PhoneRingerTest {
    @Test
    fun dndBlocksAlarmsInTotalSilenceAndWhenPriorityDisallowsAlarms() {
        val alarms = NotificationManager.Policy.PRIORITY_CATEGORY_ALARMS
        val media = NotificationManager.Policy.PRIORITY_CATEGORY_MEDIA
        assertTrue(dndBlocksAlarms(NotificationManager.INTERRUPTION_FILTER_NONE, alarms))
        assertTrue(dndBlocksAlarms(NotificationManager.INTERRUPTION_FILTER_PRIORITY, media))
        assertFalse(dndBlocksAlarms(NotificationManager.INTERRUPTION_FILTER_PRIORITY, media or alarms))
        assertFalse(dndBlocksAlarms(NotificationManager.INTERRUPTION_FILTER_ALARMS, 0))
        assertFalse(dndBlocksAlarms(NotificationManager.INTERRUPTION_FILTER_ALL, 0))
    }

    /** A phone's alarm stream and the ringer's saved volume, which outlives the process. */
    private class FakeAlarm(var volume: Int) {
        var saved: SavedAlarmVolume? = null
        var canSave = true
        var accepts = true
        /** What the system makes of a level it is given: e.g. no alarm volume below 1. */
        var clamp: (Int) -> Int = { it }
        fun override() = AlarmVolumeOverride(
            saved = { saved },
            save = {
                if (canSave) saved = it
                canSave
            },
            currentVolume = { volume },
            setVolume = {
                if (accepts) volume = clamp(it)
                accepts
            },
        )
    }

    @Test
    fun aRepeatedRingKeepsTheOriginalVolumeForAProcessStartedAfterAForceStop() {
        val alarm = FakeAlarm(volume = 2)
        assertTrue(alarm.override().raise(7))
        assertTrue(alarm.override().raise(7))
        assertEquals(7, alarm.volume)
        assertEquals(SavedAlarmVolume(2, 7), alarm.saved)

        assertTrue(alarm.override().restore())
        assertEquals(2, alarm.volume)
        assertNull(alarm.saved)
        alarm.volume = 3
        assertTrue(alarm.override().restore())
        assertEquals(3, alarm.volume)
    }

    @Test
    fun aVolumeTheUserChangedAfterTheRingIsLeftAlone() {
        val alarm = FakeAlarm(volume = 2)
        assertTrue(alarm.override().raise(7))
        alarm.volume = 4
        assertTrue(alarm.override().restore())
        assertEquals(4, alarm.volume)
        assertNull(alarm.saved)
    }

    @Test
    fun aRestoreTheSystemClampsStillEndsIt() {
        val alarm = FakeAlarm(volume = 0)
        alarm.clamp = { maxOf(it, 1) }
        assertTrue(alarm.override().raise(7))
        assertTrue(alarm.override().restore())
        assertEquals(1, alarm.volume)
        assertNull("not kept to force the volume back at every start", alarm.saved)
    }

    @Test
    fun aRestoreTheSystemIgnoresIsKeptAndARaiseItLowersIsTracked() {
        val alarm = FakeAlarm(volume = 2)
        alarm.clamp = { minOf(it, 6) }
        assertTrue(alarm.override().raise(7))
        assertEquals(SavedAlarmVolume(2, 6), alarm.saved)
        alarm.clamp = { 6 }
        assertFalse(alarm.override().restore())
        assertEquals(SavedAlarmVolume(2, 6), alarm.saved)
        alarm.clamp = { it }
        assertTrue(alarm.override().restore())
        assertEquals(2, alarm.volume)
        assertNull(alarm.saved)
    }

    @Test
    fun aRaiseTheSystemRefusesLeavesNothingSaved() {
        val alarm = FakeAlarm(volume = 2)
        alarm.accepts = false
        assertFalse(alarm.override().raise(7))
        assertNull(alarm.saved)
    }

    @Test
    fun aVolumeIsRaisedOnlyOnceSavedAndKeptUntilARestoreIsTaken() {
        val alarm = FakeAlarm(volume = 2)
        alarm.canSave = false
        assertFalse(alarm.override().raise(7))
        assertEquals(2, alarm.volume)
        alarm.canSave = true
        assertTrue(alarm.override().raise(7))
        alarm.accepts = false
        assertFalse(alarm.override().restore())
        assertEquals(7, alarm.volume)
        assertEquals(SavedAlarmVolume(2, 7), alarm.saved)
        alarm.accepts = true
        assertTrue(alarm.override().restore())
        assertEquals(2, alarm.volume)
        assertNull(alarm.saved)
    }

    private class FakeOutput : RingOutput {
        val events = mutableListOf<String>()
        var onStop: () -> Unit = {}
        var nextStartError: String? = null
        var nextRestartError: String? = null

        override fun start(pcName: String): String? {
            events.add("start:$pcName")
            return nextStartError
        }

        override fun restart(pcName: String): String? {
            events.add("restart:$pcName")
            return nextRestartError
        }

        override fun stop() {
            events.add("stop")
            onStop()
        }
    }

    private class FakeTimer {
        data class Entry(
            val id: Int,
            val delayMs: Long,
            val fireAtMs: Long,
            var cancelled: Boolean = false,
            val action: () -> Unit,
        )

        var nowMs = 1_000L
        private var nextId = 1
        val entries = mutableListOf<Entry>()

        val timer = RingTimer { delayMs, onExpire ->
            val entry = Entry(nextId++, delayMs, nowMs + delayMs, action = onExpire)
            entries.add(entry)
            return@RingTimer { entry.cancelled = true }
        }

        fun advanceBy(ms: Long) {
            nowMs += ms
            entries.filter { !it.cancelled && it.fireAtMs <= nowMs }.forEach { entry ->
                entry.cancelled = true
                entry.action()
            }
        }
    }

    @Test
    fun ringsForThirtySecondsThenStopsAutomatically() {
        val output = FakeOutput()
        val fakeTimer = FakeTimer()
        val controller = RingController(output, fakeTimer.timer, clock = { fakeTimer.nowMs })

        assertFalse(controller.isRinging)
        assertNull(controller.stopAtMs)

        assertNull(controller.ring("Work Laptop"))
        assertTrue(controller.isRinging)
        assertEquals(31_000L, controller.stopAtMs)
        assertEquals(listOf("start:Work Laptop"), output.events)

        fakeTimer.advanceBy(29_999L)
        assertTrue(controller.isRinging)
        assertEquals(listOf("start:Work Laptop"), output.events)

        fakeTimer.advanceBy(1L)
        assertFalse(controller.isRinging)
        assertNull(controller.stopAtMs)
        assertEquals(listOf("start:Work Laptop", "stop"), output.events)
    }

    @Test
    fun manualStopCancelsTimerAndIsIdempotent() {
        val output = FakeOutput()
        val fakeTimer = FakeTimer()
        val controller = RingController(output, fakeTimer.timer, clock = { fakeTimer.nowMs })

        assertNull(controller.ring("Desk PC"))
        fakeTimer.advanceBy(5_000L)
        controller.stop()
        assertFalse(controller.isRinging)
        assertNull(controller.stopAtMs)
        assertTrue(fakeTimer.entries.single().cancelled)

        // Calling stop again does nothing; advancing past the original 30 s does not stop again.
        controller.stop()
        fakeTimer.advanceBy(30_000L)
        assertEquals(listOf("start:Desk PC", "stop"), output.events)
    }

    @Test
    fun ringQueuedDuringStopKeepsItsPlaybackAndStopAction() {
        val output = FakeOutput()
        val fakeTimer = FakeTimer()
        val ownerLock = Any()
        val controller = RingController(output, fakeTimer.timer, lock = ownerLock)
        val stopEntered = CountDownLatch(1)
        val finishStop = CountDownLatch(1)
        val secondRingRequested = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(2)
        var active: RingController? = null

        fun ring(name: String) = synchronized(ownerLock) {
            active = controller
            controller.ring(name)
        }

        output.onStop = {
            stopEntered.countDown()
            check(finishStop.await(5, TimeUnit.SECONDS))
            active = null
        }

        try {
            assertNull(ring("First PC"))
            val firstTimer = fakeTimer.entries.single()
            val stopping = pool.submit { controller.stop() }
            assertTrue(stopEntered.await(5, TimeUnit.SECONDS))
            val ringing = pool.submit<String?> {
                secondRingRequested.countDown()
                ring("Second PC")
            }
            assertTrue(secondRingRequested.await(5, TimeUnit.SECONDS))
            finishStop.countDown()
            stopping.get(5, TimeUnit.SECONDS)
            assertNull(ringing.get(5, TimeUnit.SECONDS))

            firstTimer.action()
            assertTrue(controller.isRinging)
            synchronized(ownerLock) { active?.stop() }
            assertFalse(controller.isRinging)
            assertEquals(listOf("start:First PC", "stop", "start:Second PC", "stop"), output.events)
        } finally {
            finishStop.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun secondRingRestartsThirtySecondTimerWithoutCallingStartAgain() {
        val output = FakeOutput()
        val fakeTimer = FakeTimer()
        val controller = RingController(output, fakeTimer.timer, clock = { fakeTimer.nowMs })

        assertNull(controller.ring("Desk PC"))
        val firstTimer = fakeTimer.entries.last()

        fakeTimer.advanceBy(20_000L)
        assertNull(controller.ring("Desk PC"))
        assertTrue("first timer must be cancelled on restart", firstTimer.cancelled)
        assertEquals(51_000L, controller.stopAtMs)
        assertEquals(listOf("start:Desk PC", "restart:Desk PC"), output.events)

        // Even if the stale first timer callback ran due to a race, it must be ignored.
        firstTimer.action()
        assertTrue(controller.isRinging)
        assertEquals(listOf("start:Desk PC", "restart:Desk PC"), output.events)

        // 15 s later (t = 36 s, past the original 31 s deadline): still ringing.
        fakeTimer.advanceBy(15_000L)
        assertTrue(controller.isRinging)

        // 15 s more (t = 51 s, new 30 s deadline): stops once.
        fakeTimer.advanceBy(15_000L)
        assertFalse(controller.isRinging)
        assertEquals(listOf("start:Desk PC", "restart:Desk PC", "stop"), output.events)
    }

    @Test
    fun startFailureReturnsErrorStaysIdleAndSchedulesNoTimer() {
        val output = FakeOutput().apply { nextStartError = "could not play alarm sound" }
        val fakeTimer = FakeTimer()
        val controller = RingController(output, fakeTimer.timer, clock = { fakeTimer.nowMs })

        assertEquals("could not play alarm sound", controller.ring("Desk PC"))
        assertFalse(controller.isRinging)
        assertNull(controller.stopAtMs)
        assertTrue(fakeTimer.entries.isEmpty())
    }

    @Test
    fun restartFailureStopsCurrentRingAndReturnsError() {
        val output = FakeOutput()
        val fakeTimer = FakeTimer()
        val controller = RingController(output, fakeTimer.timer, clock = { fakeTimer.nowMs })

        assertNull(controller.ring("Desk PC"))
        output.nextRestartError = "could not play alarm sound"
        assertEquals("could not play alarm sound", controller.ring("Desk PC"))
        assertFalse(controller.isRinging)
        assertEquals(listOf("start:Desk PC", "restart:Desk PC", "stop"), output.events)

        // A later ring starts cleanly again.
        output.nextStartError = null
        assertNull(controller.ring("Desk PC"))
        assertTrue(controller.isRinging)
        assertEquals(listOf("start:Desk PC", "restart:Desk PC", "stop", "start:Desk PC"), output.events)
    }
}
