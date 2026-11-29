package app.kainos.talk.sync

import android.content.Context
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import app.kainos.talk.ui.FakeTalkHub
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.ServerSocket
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SyncFilesTest {
    private fun identity(name: String) =
        Pkcs12Identity(javaClass.classLoader!!.getResourceAsStream("sync/$name")!!, "kainos-test")

    private class FilesTestPc(
        identity: Pkcs12Identity,
        private val welcomeLine: String,
    ) : AutoCloseable {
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
                                writer.write(welcomeLine + "\n")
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
    fun syncClientAnswersBrowseAndFetchOverOrdinaryTransferAndClosesOnMalformedFrame() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pcIdentity = identity("impostor.p12")
        val phoneIdentity = identity("phone.p12")
        val payload = "Hello from phone files!".toByteArray(Charsets.UTF_8)
        val opened = java.util.concurrent.atomic.AtomicInteger()
        val closed = java.util.concurrent.atomic.AtomicInteger()
        val shared = java.util.concurrent.atomic.AtomicBoolean(true)
        val validating = CountDownLatch(1)
        val resumeValidation = CountDownLatch(1)
        val aborting = CountDownLatch(1)
        val resumeAbort = CountDownLatch(1)
        val lanAvailable = MutableStateFlow(true)
        val fakeBrowser = object : PhoneFileBrowser {
            override fun browse(ref: String?, offset: Int): BrowseResult = when (ref) {
                null -> BrowseResult(
                    ok = true,
                    path = emptyList(),
                    parent = null,
                    entries = listOf(BrowseEntry("r1:primary:DCIM", "DCIM", dir = true, size = null, mtimeMs = 1000L, mime = null)),
                    total = 1,
                )
                "r1:primary:DCIM" -> BrowseResult(
                    ok = true,
                    path = listOf("DCIM"),
                    parent = null,
                    entries = listOf(BrowseEntry("r1:primary:DCIM/hello.txt", "hello.txt", dir = false, size = payload.size.toLong(), mtimeMs = 2000L, mime = "text/plain")),
                    total = 1,
                )
                else -> BrowseResult.error(FOLDER_NO_LONGER_SHARED)
            }

            override fun validateFetch(ref: String): String? = when (ref) {
                "r1:primary:DCIM/hello.txt" -> null
                "r1:primary:DCIM/late.txt" -> {
                    validating.countDown()
                    check(resumeValidation.await(5, TimeUnit.SECONDS))
                    null
                }
                "r1:primary:DCIM" -> "can't download a folder"
                else -> FOLDER_NO_LONGER_SHARED
            }

            override suspend fun openForFetch(ref: String): FetchResult {
                opened.incrementAndGet()
                if (!shared.get()) return FetchResult.Error(FOLDER_NO_LONGER_SHARED)
                return FetchResult.Ready(
                    OutgoingFile("hello.txt", payload.size.toLong(), "text/plain", ByteArrayInputStream(payload)) {
                        closed.incrementAndGet()
                    },
                )
            }
        }

        FilesTestPc(pcIdentity, """{"t":"welcome","name":"PC","v":7,"caps":["battery","ring","files"]}""").use { pc ->
            SyncSettings(context).save(PairedPc("127.0.0.1", pcIdentity.fingerprint, "phone-1", "PC"))
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val client = SyncClient(
                context = context,
                hub = FakeTalkHub(),
                sms = FakeSmsStore(),
                scope = scope,
                identity = phoneIdentity,
                port = pc.port,
                lanAvailable = lanAvailable,
                phoneFiles = fakeBrowser,
                incomingFiles = IncomingFileSink { _, _ ->
                    object : IncomingFileHandle {
                        override val output = ByteArrayOutputStream()
                        override fun commit(): SavedFile = error("the upload should be aborted")
                        override fun abort() {
                            aborting.countDown()
                            resumeAbort.await(5, TimeUnit.SECONDS)
                        }
                    }
                },
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }

                pc.send("""{"t":"browse","id":"b1","ref":null,"offset":0}""")
                val top = pc.nextFrame { it.getString("t") == "browseResult" && it.getString("id") == "b1" }
                assertTrue(top.getBoolean("ok"))
                assertEquals(1, top.getInt("total"))
                assertEquals("DCIM", top.getJSONArray("entries").getJSONObject(0).getString("name"))

                pc.send("""{"t":"browse","id":"b2","ref":"r9:gone","offset":0}""")
                val gone = pc.nextFrame { it.getString("t") == "browseResult" && it.getString("id") == "b2" }
                assertFalse(gone.getBoolean("ok"))
                assertEquals("folder no longer shared", gone.getString("error"))

                // Fetching a folder fails with replyResult error.
                pc.send("""{"t":"fetch","id":"f-dir","ref":"r1:primary:DCIM"}""")
                val dirRes = pc.nextFrame { it.getString("t") == "replyResult" && it.getString("id") == "f-dir" }
                assertFalse(dirRes.getBoolean("ok"))
                assertEquals("can't download a folder", dirRes.getString("error"))

                // Fetching a file answers replyResult ok first, then streams fileOffer -> fileChunk -> fileEnd.
                pc.send("""{"t":"fetch","id":"f1","ref":"r1:primary:DCIM/hello.txt"}""")
                val order = mutableListOf<String>()
                var transferId: String? = null
                val received = ByteArrayOutputStream()
                while (true) {
                    val frame = pc.nextFrame {
                        val t = it.getString("t")
                        t == "replyResult" || t == "fileOffer" || t == "fileChunk" || t == "fileEnd"
                    }
                    val t = frame.getString("t")
                    order += t
                    when (t) {
                        "replyResult" -> {
                            assertEquals("f1", frame.getString("id"))
                            assertTrue(frame.getBoolean("ok"))
                        }
                        "fileOffer" -> {
                            assertEquals("f1", frame.getString("fetch"))
                            transferId = frame.getString("id")
                            assertEquals("hello.txt", frame.getString("name"))
                            assertEquals(payload.size.toLong(), frame.getLong("size"))
                            assertEquals("text/plain", frame.getString("mime"))
                        }
                        "fileChunk" -> {
                            assertEquals(transferId, frame.getString("id"))
                            received.write(Base64.getDecoder().decode(frame.getString("data")))
                        }
                        "fileEnd" -> {
                            assertEquals(transferId, frame.getString("id"))
                            break
                        }
                    }
                }
                assertEquals(listOf("replyResult", "fileOffer", "fileChunk", "fileEnd"), order)
                assertArrayEquals(payload, received.toByteArray())

                // The first transfer is waiting for fileResult. The queued fetch is acked without opening it.
                pc.send("""{"t":"fetch","id":"f2","ref":"r1:primary:DCIM/hello.txt"}""")
                assertTrue(pc.nextFrame { it.getString("t") == "replyResult" && it.getString("id") == "f2" }.getBoolean("ok"))
                assertEquals(1, opened.get())
                assertEquals(0, closed.get())
                shared.set(false)
                pc.send(SyncProtocol.fileResult(transferId!!, null))
                val failed = pc.nextFrame { it.getString("t") == "fetchFailed" }
                assertEquals("f2", failed.getString("id"))
                assertEquals(FOLDER_NO_LONGER_SHARED, failed.getString("error"))
                assertEquals(2, opened.get())
                assertEquals(1, closed.get())

                pc.send("""{"t":"fetch","id":"late","ref":"r1:primary:DCIM/late.txt"}""")
                assertTrue(validating.await(5, TimeUnit.SECONDS))
                val nextOffline = async(start = CoroutineStart.UNDISPATCHED) {
                    withTimeout(5_000) {
                        client.status.first { it is SyncStatus.Offline }
                    }
                }

                lanAvailable.value = false
                // Block incoming-file cleanup after the outbox closes so the fetch can still reply.
                pc.send("""{"t":"fileOffer","id":"upload","name":"upload.txt","size":1,"mime":null}""")
                pc.send("""{"t":"browse","id":"bad","ref":null,"offset":-1}""")
                assertTrue(aborting.await(5, TimeUnit.SECONDS))
                resumeValidation.countDown()
                assertTrue(pc.nextFrame { it.optString("id") == "late" }.getBoolean("ok"))
                resumeAbort.countDown()
                assertEquals(SyncStatus.Offline("PC", "Waiting for Wi-Fi or Ethernet"), nextOffline.await())
                assertTrue("malformed browse should close the link", pc.disconnected.await(5, TimeUnit.SECONDS))
                assertEquals(2, opened.get())
            } finally {
                resumeValidation.countDown()
                resumeAbort.countDown()
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }

    @Test
    fun cancellingAnUnknownSizeCopyStopsReadingAndRemovesTheCacheFile() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val uri = Uri.parse("content://test.files/unknown.bin")
        val before = context.cacheDir.list().orEmpty().toSet()
        var reads = 0
        var closed = false
        launch(Dispatchers.IO) {
            val copy = this
            val input = object : InputStream() {
                override fun read(): Int = error("expected a buffered read")

                override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                    reads++
                    if (reads > 1) return -1
                    copy.cancel()
                    buffer[offset] = 42
                    return 1
                }

                override fun close() {
                    closed = true
                }
            }
            shadowOf(context.contentResolver).registerInputStream(uri, input)
            ContentResolverFileSource(context).open(uri)?.use {
                error("a cancelled copy returned an open file")
            }
        }.join()

        assertEquals(1, reads)
        assertTrue(closed)
        assertEquals(before, context.cacheDir.list().orEmpty().toSet())
    }

    @Test
    fun syncClientIgnoresBrowseAndFetchWhenPcDoesNotAdvertiseFilesCapability() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pcIdentity = identity("impostor.p12")
        val phoneIdentity = identity("phone.p12")
        var browseCalls = 0
        var fetchCalls = 0
        val spyBrowser = object : PhoneFileBrowser {
            override fun browse(ref: String?, offset: Int): BrowseResult {
                browseCalls++
                return BrowseResult(ok = true)
            }
            override fun validateFetch(ref: String): String? {
                fetchCalls++
                return "should not run"
            }
            override suspend fun openForFetch(ref: String): FetchResult {
                fetchCalls++
                return FetchResult.Error("should not run")
            }
        }

        FilesTestPc(pcIdentity, """{"t":"welcome","name":"PC","v":7,"caps":["battery","ring"]}""").use { pc ->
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
                phoneFiles = spyBrowser,
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }

                pc.send("""{"t":"browse","id":"b1","ref":null,"offset":0}""")
                pc.send("""{"t":"fetch","id":"f1","ref":"r1:primary:DCIM/a.jpg"}""")
                pc.send("""{"t":"ping"}""")

                val seen = mutableListOf<String>()
                while (true) {
                    val f = pc.nextFrame { true }
                    val t = f.getString("t")
                    seen += t
                    if (t == "pong") break
                }
                assertTrue("browseResult must not be sent without files cap: $seen", "browseResult" !in seen)
                assertTrue("replyResult must not be sent without files cap: $seen", "replyResult" !in seen)
                assertEquals(0, browseCalls)
                assertEquals(0, fetchCalls)
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }
}
