package app.kainos.talk.sync

import android.Manifest
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.CursorWrapper
import android.database.MatrixCursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.Looper
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.telephony.TelephonyManager
import androidx.test.core.app.ApplicationProvider
import app.kainos.talk.ui.FakeTalkHub
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SyncContactsTest {
    private fun identity(name: String) =
        Pkcs12Identity(javaClass.classLoader!!.getResourceAsStream("sync/$name")!!, "kainos-test")

    private class ContactsTestPc(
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

        fun findContacts(id: String) = send("""{"t":"findContacts","id":"$id","query":"$id"}""")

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

    private class FakeContactsProvider : ContentProvider() {
        var lastUri: Uri? = null
        var lastSortOrder: String? = null
        var onQuery: ((CancellationSignal?) -> Cursor?)? = null

        override fun onCreate(): Boolean = true
        override fun query(
            uri: Uri,
            projection: Array<out String>?,
            selection: String?,
            selectionArgs: Array<out String>?,
            sortOrder: String?,
        ): Cursor? = query(uri, projection, selection, selectionArgs, sortOrder, null)

        override fun query(
            uri: Uri,
            projection: Array<out String>?,
            selection: String?,
            selectionArgs: Array<out String>?,
            sortOrder: String?,
            cancellationSignal: CancellationSignal?,
        ): Cursor? {
            lastUri = uri
            lastSortOrder = sortOrder
            return onQuery?.invoke(cancellationSignal)
        }

        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
    }

    @Test
    fun phoneContactsReturnsNotAllowedWithoutPermissionAndQueriesAndClosesCursorWithPermission() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val provider = Robolectric.setupContentProvider(FakeContactsProvider::class.java, ContactsContract.AUTHORITY)
        shadowOf(app.getSystemService(TelephonyManager::class.java)).setSimCountryIso("fr")
        val contacts = PhoneContacts(app)

        // Without READ_CONTACTS: immediate error, no provider query.
        shadowOf(app).denyPermissions(Manifest.permission.READ_CONTACTS)
        assertEquals(ContactsResult.error("contacts not allowed"), contacts.find("mar", CancellationSignal()))
        assertNull(provider.lastUri)

        // With READ_CONTACTS: queries CONTENT_FILTER_URI with encoded query, resolves labels, closes cursor.
        shadowOf(app).grantPermissions(Manifest.permission.READ_CONTACTS)
        val closed = AtomicBoolean(false)
        provider.onQuery = {
            object : MatrixCursor(
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER,
                    ContactsContract.CommonDataKinds.Phone.TYPE,
                    ContactsContract.CommonDataKinds.Phone.LABEL,
                ),
            ) {
                override fun close() {
                    closed.set(true)
                    super.close()
                }
            }.apply {
                addRow(arrayOf<Any?>(2L, "Marie Dupont", "06 12 34 56 78", ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE, null))
                addRow(arrayOf<Any?>(2L, "Marie Dupont", "+33 6 12 34 56 78", ContactsContract.CommonDataKinds.Phone.TYPE_HOME, null))
                addRow(arrayOf<Any?>(2L, "Marie Dupont", "+33 1 23 45 67 89", ContactsContract.CommonDataKinds.Phone.TYPE_CUSTOM, "Office"))
                addRow(arrayOf<Any?>(1L, "Marc Été", "+33612345679", ContactsContract.CommonDataKinds.Phone.TYPE_CUSTOM, "   "))
                addRow(arrayOf<Any?>(1L, "Marc Été", "+33611111111", null, null))
            }
        }

        val ok = contacts.find(" mar/1 ", CancellationSignal())
        assertEquals(
            Uri.withAppendedPath(ContactsContract.CommonDataKinds.Phone.CONTENT_FILTER_URI, Uri.encode("mar/1")),
            provider.lastUri,
        )
        assertTrue("cursor must be closed after read", closed.get())
        assertTrue(ok.ok)
        assertNull(ok.error)
        assertEquals(listOf("Marc Été", "Marie Dupont"), ok.contacts.map { it.name })
        assertEquals(listOf(null, null), ok.contacts[0].numbers.map { it.label })
        assertEquals(2, ok.contacts[1].numbers.size)
        assertEquals("06 12 34 56 78", ok.contacts[1].numbers[0].number)
        assertEquals("Mobile", ok.contacts[1].numbers[0].label)
        assertEquals("Office", ok.contacts[1].numbers[1].label)

        // Cursor is closed even when reading a row throws.
        val closedOnError = AtomicBoolean(false)
        provider.onQuery = {
            val base = MatrixCursor(
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER,
                    ContactsContract.CommonDataKinds.Phone.TYPE,
                    ContactsContract.CommonDataKinds.Phone.LABEL,
                ),
            )
            object : CursorWrapper(base) {
                override fun moveToNext(): Boolean = throw IllegalStateException("provider died")
                override fun close() {
                    closedOnError.set(true)
                    super.close()
                }
            }
        }
        val boom = contacts.find("mar", CancellationSignal())
        assertTrue("cursor must be closed on exception", closedOnError.get())
        assertFalse(boom.ok)
        assertEquals("could not read contacts", boom.error)
        assertTrue(boom.contacts.isEmpty())

        // SecurityException from provider also maps to "contacts not allowed".
        provider.onQuery = { throw SecurityException("revoked") }
        assertEquals(ContactsResult.error("contacts not allowed"), contacts.find("mar", CancellationSignal()))
    }

    @Test
    fun phoneContactsStopsReadingAfterTheTwentiethEligibleContact() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val provider = Robolectric.setupContentProvider(FakeContactsProvider::class.java, ContactsContract.AUTHORITY)
        shadowOf(app).grantPermissions(Manifest.permission.READ_CONTACTS)
        val cursor = MatrixCursor(arrayOf(Phone.CONTACT_ID, Phone.DISPLAY_NAME, Phone.NUMBER)).apply {
            addRow(arrayOf<Any?>(0L, "A", "1".repeat(41)))
            for (id in 1L..30L) {
                val name = "Person ${id.toString().padStart(2, '0')}"
                addRow(arrayOf<Any?>(id, name, "+12125550123"))
                addRow(arrayOf<Any?>(id, name, "+13125550123"))
            }
        }
        var reads = 0
        provider.onQuery = {
            object : CursorWrapper(cursor) {
                override fun moveToNext(): Boolean {
                    reads++
                    return super.moveToNext()
                }
            }
        }

        val result = PhoneContacts(app).find("person", CancellationSignal())

        assertTrue(result.ok)
        val sortOrder = provider.lastSortOrder.orEmpty()
        assertTrue(sortOrder.startsWith(Phone.DISPLAY_NAME))
        assertTrue(sortOrder.contains(Phone.CONTACT_ID))
        assertEquals((1..20).map { "Person ${it.toString().padStart(2, '0')}" }, result.contacts.map { it.name })
        assertEquals(2, result.contacts.last().numbers.size)
        assertEquals(42, reads)
        assertTrue(cursor.isClosed)
    }

    @Test
    fun malformedFrameCancelsBlockedProviderQueryAndReconnectsWithoutReply() = runBlocking {
        val entered = CountDownLatch(1)
        val canceled = CountDownLatch(1)
        val release = CountDownLatch(1)
        val context = ApplicationProvider.getApplicationContext<Application>()
        val provider = Robolectric.setupContentProvider(FakeContactsProvider::class.java, ContactsContract.AUTHORITY)
        shadowOf(context).grantPermissions(Manifest.permission.READ_CONTACTS)
        provider.onQuery = { signal ->
            signal?.setOnCancelListener { canceled.countDown() }
            entered.countDown()
            check(release.await(10, TimeUnit.SECONDS))
            MatrixCursor(arrayOf(Phone.CONTACT_ID, Phone.DISPLAY_NAME, Phone.NUMBER))
        }
        withContactsSession(context, PhoneContacts(context)) { pc ->
            try {
                pc.findContacts("c1")
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                pc.send("""{"t":"findContacts","id":"bad","query":"   "}""")
                assertTrue("provider query must be canceled on teardown", canceled.await(5, TimeUnit.SECONDS))
                release.countDown()

                assertTrue(pc.disconnected.await(5, TimeUnit.SECONDS))
                val next = pc.nextFrame { it.getString("t") in setOf("hello", "contactsResult") }
                assertEquals("hello", next.getString("t"))
            } finally {
                release.countDown()
            }
        }
    }

    @Test
    fun overlappingRequestsCancelTheActiveLookupAndOnlyStartTheNewestPendingOne() = runBlocking {
        val entered = CountDownLatch(1)
        val canceled = CountDownLatch(1)
        val release = CountDownLatch(1)
        val queries = LinkedBlockingQueue<String>()
        val contacts = ContactSearch { query, signal ->
            queries.add(query)
            if (query == "first") {
                signal.setOnCancelListener { canceled.countDown() }
                entered.countDown()
                check(release.await(10, TimeUnit.SECONDS))
            }
            ContactsResult.ok(emptyList())
        }

        withContactsSession(ApplicationProvider.getApplicationContext(), contacts) { pc ->
            try {
                pc.findContacts("first")
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                pc.findContacts("second")
                assertTrue("new request must cancel the running lookup", canceled.await(5, TimeUnit.SECONDS))
                pc.findContacts("third")
                pc.send("""{"t":"ping"}""")
                pc.nextFrame { it.getString("t") == "pong" }
                assertEquals(listOf("first"), queries.toList())
                release.countDown()

                val reply = pc.nextFrame { it.getString("t") == "contactsResult" }
                assertEquals("third", reply.getString("id"))
                assertTrue(reply.getBoolean("ok"))
                assertEquals(listOf("first", "third"), queries.toList())
            } finally {
                release.countDown()
            }
        }
    }

    private suspend fun withContactsSession(
        context: Context,
        contacts: ContactSearch,
        test: (ContactsTestPc) -> Unit,
    ) {
        val pcIdentity = identity("impostor.p12")
        val welcome = """{"t":"welcome","name":"PC","v":7,"caps":["contacts"]}"""
        ContactsTestPc(pcIdentity, welcome).use { pc ->
            SyncSettings(context).save(PairedPc("127.0.0.1", pcIdentity.fingerprint, "phone-1", "PC"))
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val client = SyncClient(
                context = context,
                hub = FakeTalkHub(),
                sms = FakeSmsStore(),
                scope = scope,
                identity = identity("phone.p12"),
                port = pc.port,
                lanAvailable = MutableStateFlow(true),
                contacts = contacts,
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }
                pc.nextFrame { it.getString("t") == "hello" }
                test(pc)
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }

    @Test
    fun syncClientAnswersFindContactsOffMainThreadHandlesErrorsAndClosesOnMalformedFrame() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pcIdentity = identity("impostor.p12")
        val phoneIdentity = identity("phone.p12")
        val ranOnMain = AtomicBoolean(true)
        val fakeContacts = ContactSearch { query, _ ->
            ranOnMain.set(Looper.myLooper() == Looper.getMainLooper())
            when (query) {
                "mar" -> ContactsResult.ok(
                    listOf(
                        ContactEntry(
                            "Marie Dupont",
                            listOf(ContactNumber("06 12 34 56 78", "Mobile")),
                        ),
                    ),
                )
                "denied" -> ContactsResult.error("contacts not allowed")
                "boom" -> error("unexpected failure")
                else -> ContactsResult.ok(emptyList())
            }
        }

        ContactsTestPc(pcIdentity, """{"t":"welcome","name":"PC","v":7,"caps":["battery","ring","contacts"]}""").use { pc ->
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
                contacts = fakeContacts,
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }

                pc.send("""{"t":"findContacts","id":"c1","query":"mar"}""")
                val ok = pc.nextFrame { it.getString("t") == "contactsResult" && it.getString("id") == "c1" }
                assertFalse("findContacts must run off the main thread", ranOnMain.get())
                assertTrue(ok.getBoolean("ok"))
                assertTrue(ok.isNull("error"))
                assertEquals("Marie Dupont", ok.getJSONArray("contacts").getJSONObject(0).getString("name"))

                pc.send("""{"t":"findContacts","id":"c2","query":"denied"}""")
                val denied = pc.nextFrame { it.getString("t") == "contactsResult" && it.getString("id") == "c2" }
                assertFalse(denied.getBoolean("ok"))
                assertEquals("contacts not allowed", denied.getString("error"))
                assertEquals(0, denied.getJSONArray("contacts").length())

                pc.send("""{"t":"findContacts","id":"c3","query":"boom"}""")
                val boom = pc.nextFrame { it.getString("t") == "contactsResult" && it.getString("id") == "c3" }
                assertFalse(boom.getBoolean("ok"))
                assertEquals("could not read contacts", boom.getString("error"))
                assertEquals(0, boom.getJSONArray("contacts").length())

                // Malformed findContacts closes the link.
                pc.send("""{"t":"findContacts","id":"c4","query":"   "}""")
                assertTrue("malformed findContacts should close the link", pc.disconnected.await(5, TimeUnit.SECONDS))
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun syncClientIgnoresFindContactsWhenPcDoesNotAdvertiseContactsCapability() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pcIdentity = identity("impostor.p12")
        val phoneIdentity = identity("phone.p12")
        var calls = 0
        val scheduler = TestCoroutineScheduler()
        val spyContacts = ContactSearch { _, _ ->
            calls++
            ContactsResult.ok(emptyList())
        }

        ContactsTestPc(pcIdentity, """{"t":"welcome","name":"PC","v":7,"caps":["battery","ring","files"]}""").use { pc ->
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
                contacts = spyContacts,
                contactsDispatcher = StandardTestDispatcher(scheduler),
            )
            try {
                client.start()
                withTimeout(5_000) { client.status.first { it is SyncStatus.Connected } }

                pc.send("""{"t":"findContacts","id":"c1","query":"mar"}""")
                pc.send("""{"t":"ping"}""")

                val seen = mutableListOf<String>()
                while (true) {
                    val f = pc.nextFrame { true }
                    val t = f.getString("t")
                    seen += t
                    if (t == "pong") break
                }
                assertTrue("contactsResult must not be sent without contacts cap: $seen", "contactsResult" !in seen)
                scheduler.runCurrent()
                assertEquals(0, calls)
            } finally {
                scope.cancel()
                SyncSettings(context).clear()
            }
        }
    }
}
