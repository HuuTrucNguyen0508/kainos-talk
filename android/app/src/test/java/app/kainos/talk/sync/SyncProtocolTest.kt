package app.kainos.talk.sync

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SyncProtocolTest {
    /** The vectors the desktop's tests check too. Unit tests run from android/app. */
    private val vectors = JSONObject(File("../../protocol/sms-sync-vectors.json").readText())

    @Test
    fun pictureFramesMatchTheDesktop() {
        val vectors = JSONObject(File("../../protocol/picture-messaging.json").readText())
        val request = vectors.getJSONObject("request")
        val id = request.getString("id")
        assertEquals(
            PcFrame.SendPicture(id, "sms|t:42", "+33612345678", request.getString("jpeg"), "À demain 📷"),
            SyncProtocol.parse(request.toString()),
        )
        for (result in listOf(PictureResult.Sent, PictureResult.Unknown)) {
            val expected = vectors.getJSONObject(result.status)
            val actual = JSONObject(SyncProtocol.pictureResult(id, result))
            for (field in listOf("t", "id", "status", "error")) assertEquals(expected.get(field), actual.get(field))
        }
    }

    @Test
    fun pairingCodesMatchTheDesktop() {
        val pairing = vectors.getJSONArray("pairing")
        for (i in 0 until pairing.length()) {
            val v = pairing.getJSONObject(i)
            assertEquals(
                v.getString("code"),
                SyncProtocol.pairingCode(v.getString("pcFingerprint"), v.getString("phoneFingerprint"), v.getString("phoneNonce"), v.getString("pcNonce")),
            )
        }
    }

    @Test
    fun frameHashesMatchTheDesktop() {
        val hashes = vectors.getJSONArray("frameHash")
        for (i in 0 until hashes.length()) {
            val v = hashes.getJSONObject(i)
            assertEquals(v.getString("frame"), v.getString("hash"), SyncProtocol.frameHash(v.getString("frame")))
        }
    }

    @Test
    fun senderKindMatchesTheVectors() {
        val cases = vectors.getJSONArray("senderKind")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val v = cases.getJSONObject(i)
            val address = v.getString("address")
            assertEquals(
                "\"$address\" contact=${v.getBoolean("isContact")} group=${v.getBoolean("isGroup")}",
                v.getString("sender"),
                senderKind(address, v.getBoolean("isContact"), v.getBoolean("isGroup")).wire,
            )
        }
    }

    @Test
    fun tailscaleAddressesAreToldApart() {
        val addresses = vectors.getJSONObject("addresses")
        val tailnet = addresses.getJSONArray("tailnet")
        for (i in 0 until tailnet.length()) assertTrue(tailnet.getString(i), SyncProtocol.isTailnetAddress(tailnet.getString(i)))
        val not = addresses.getJSONArray("notTailnet")
        for (i in 0 until not.length()) assertEquals(not.getString(i), false, SyncProtocol.isTailnetAddress(not.getString(i)))
    }

    @Test
    fun aWelcomeKeepsOnlyThePcsTailscaleAddresses() {
        assertEquals(
            PcFrame.Welcome("PC", tailnet = listOf("100.101.102.103", "fd7a:115c:a1e0::1234")),
            SyncProtocol.parse("""{"t":"welcome","name":"PC","tailnet":["100.101.102.103","192.168.1.20","8.8.8.8",5,"100.101.102.103","fd7a:115c:a1e0::1234"]}"""),
        )
        assertEquals(PcFrame.Welcome("PC"), SyncProtocol.parse("""{"t":"welcome","name":"PC","tailnet":"100.101.102.103"}"""))
    }

    @Test
    fun aWelcomeCarriesWhatThePcHolds() {
        assertEquals(PcFrame.Welcome("PC"), SyncProtocol.parse("""{"t":"welcome","name":"PC"}"""))
        assertEquals(
            PcFrame.Welcome("PC", mapOf("sms|0|s:mum" to "b6dd71f0d853d309", "sms|0|s:read" to "")),
            SyncProtocol.parse("""{"t":"welcome","name":"PC","conversations":{"sms|0|s:mum":"b6dd71f0d853d309","sms|0|s:read":"","bad":5},"mails":{"protonmail|0|h":"e3b0c44298fc1c14"}}"""),
        )
    }

    @Test
    fun onlyLocalAddressesAreLocal() {
        val addresses = vectors.getJSONObject("addresses")
        val local = addresses.getJSONArray("local")
        for (i in 0 until local.length()) assertTrue(local.getString(i), SyncProtocol.isLocalAddress(local.getString(i)))
        val remote = addresses.getJSONArray("remote")
        for (i in 0 until remote.length()) assertEquals(remote.getString(i), false, SyncProtocol.isLocalAddress(remote.getString(i)))
        assertEquals(false, SyncProtocol.isLocalAddress("192.168.01.1"))
        assertEquals(false, SyncProtocol.isLocalAddress("192.168.1.300"))
    }

    @Test
    fun pcFramesAreCheckedBeforeUse() {
        assertEquals(PcFrame.Reply("r1", "sms|0|s:mum", "On my way"), SyncProtocol.parse("""{"t":"reply","id":"r1","key":"sms|0|s:mum","text":"On my way"}"""))
        assertEquals(PcFrame.Paired("d"), SyncProtocol.parse("""{"t":"paired","deviceId":"d"}"""))
        assertEquals(PcFrame.Ping, SyncProtocol.parse("""{"t":"ping"}"""))
        assertEquals("the phone no longer carries mail", PcFrame.Unknown("mailAction"), SyncProtocol.parse("""{"t":"mailAction","id":"m1","key":"protonmail|0|h","action":"archive"}"""))
        assertNull(SyncProtocol.parse("""{"t":"reply","id":"r1","key":"k"}"""))
        assertNull(SyncProtocol.parse("""{"t":"reply","id":5,"key":"k","text":"x"}"""))
        assertNull(SyncProtocol.parse("not json"))
        assertEquals(PcFrame.Unknown("format-disk"), SyncProtocol.parse("""{"t":"format-disk"}"""))
        assertNull(SyncProtocol.parse("""{"t":5}"""))
        assertNull(SyncProtocol.parse("""{"x":1}"""))
    }

    @Test
    fun conversationFramesCarryWhatTheDesktopChecks() {
        val frame = JSONObject(
            SyncProtocol.conversation(
                SyncConversation(
                    key = "sms|0|s:mum",
                    title = "Mum",
                    isGroup = false,
                    unread = 1,
                    lastActivityMs = 5,
                    canReply = true,
                    messages = (1..250).map { SyncMessage("$it", if (it % 2 == 0) null else "Mum", "text $it", it.toLong(), it % 2 == 0, "incoming", null) },
                ),
            ),
        )
        assertEquals("conversation", frame.getString("t"))
        val conversation = frame.getJSONObject("conversation")
        assertEquals("sms" to "SMS", conversation.getString("source") to conversation.getString("sourceLabel"))
        assertEquals("a conversation nobody classified is a person", "person", conversation.getString("sender"))
        val messages = conversation.getJSONArray("messages")
        assertEquals(SyncProtocol.MAX_MESSAGES, messages.length())
        assertEquals("250", messages.getJSONObject(messages.length() - 1).getString("id"))
        assertTrue(messages.getJSONObject(0).isNull("media"))
        assertEquals("""{"t":"replyResult","id":"r","ok":false,"error":"notification gone"}""", SyncProtocol.replyResult("r", "notification gone"))
    }

    @Test
    fun everyConversationFrameSaysWhoItComesFrom() {
        fun line(sender: SenderKind) = SyncProtocol.conversation(
            SyncConversation("sms|t:1", "36679", isGroup = false, unread = 0, lastActivityMs = 1, canReply = true, messages = emptyList(), sender = sender),
        )
        assertTrue(line(SenderKind.SERVICE), line(SenderKind.SERVICE).contains(""""sender":"service""""))
        assertEquals("service", JSONObject(line(SenderKind.SERVICE)).getJSONObject("conversation").getString("sender"))
        assertTrue(line(SenderKind.PERSON), line(SenderKind.PERSON).contains(""""sender":"person""""))
        assertEquals("person", JSONObject(line(SenderKind.PERSON)).getJSONObject("conversation").getString("sender"))
    }

    @Test
    fun callFramesMatchWhatThePcParses() {
        val calls = vectors.getJSONArray("callFrames")
        assertEquals(3, calls.length())
        for (i in 0 until calls.length()) {
            val v = calls.getJSONObject(i)
            val c = v.optJSONObject("call")
            val call = c?.let {
                LiveCall(
                    id = it.getString("id"),
                    phase = CallPhase.entries.single { phase -> phase.wire == it.getString("phase") },
                    incoming = it.getString("direction") == "incoming",
                    number = it.optString("number").takeUnless { _ -> it.isNull("number") },
                    name = it.optString("name").takeUnless { _ -> it.isNull("name") },
                    key = it.optString("key").takeUnless { _ -> it.isNull("key") },
                    sinceMs = it.getLong("sinceMs"),
                )
            }
            assertJsonEquals(v.getString("frame"), SyncProtocol.call(call))
        }
        val logs = vectors.getJSONArray("callLogFrames")
        assertEquals(2, logs.length())
        for (i in 0 until logs.length()) {
            val v = logs.getJSONObject(i)
            val entries = v.getJSONArray("calls")
            val log = (0 until entries.length()).map { j ->
                val e = entries.getJSONObject(j)
                CallEntry(
                    id = e.getString("id"),
                    kind = CallKind.entries.single { kind -> kind.wire == e.getString("kind") },
                    number = e.optString("number").takeUnless { e.isNull("number") },
                    name = e.optString("name").takeUnless { e.isNull("name") },
                    key = e.optString("key").takeUnless { e.isNull("key") },
                    timeMs = e.getLong("timeMs"),
                    seconds = e.getLong("seconds"),
                )
            }
            assertJsonEquals(v.getString("frame"), SyncProtocol.callLog(log))
        }
    }

    @Test
    fun callActionsFromThePcParse() {
        val expected = listOf(
            PcFrame.Answer("a1", "c1"),
            PcFrame.HangUp("a2", "c1", CallPhase.RINGING),
            PcFrame.Dial("a3", "+33 6 12 34 56 78", null),
            PcFrame.Dial("a4", null, "sms|0|s:mum"),
        )
        val frames = vectors.getJSONArray("pcCallFrames")
        assertEquals(expected, (0 until frames.length()).map { SyncProtocol.parse(frames.getJSONObject(it).getString("frame")) })
        assertNull(SyncProtocol.parse("""{"t":"dial","id":"x","number":null,"key":null}"""))
        assertNull(SyncProtocol.parse("""{"t":"dial","id":"x","number":"1","key":"k"}"""))
        assertNull(SyncProtocol.parse("""{"t":"answer","id":"x"}"""))
        assertNull(SyncProtocol.parse("""{"t":"hangUp","id":"x","call":"c","phase":"held"}"""))
    }

    @Test
    fun transferFramesMatchTheVectorsExactly() {
        val cases = vectors.getJSONArray("transferFrames")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val v = cases.getJSONObject(i)
            val from = v.getString("from")
            val frame = v.getString("frame")
            val p = v.getJSONObject("parsed")
            val type = p.getString("t")
            if (from == "either" || from == "phone") {
                val built = when (type) {
                    "clip" -> SyncProtocol.clip(p.getString("text"))
                    "shareText" -> SyncProtocol.shareText(p.getString("text"))
                    "fileOffer" -> SyncProtocol.fileOffer(
                        p.getString("id"),
                        p.getString("name"),
                        p.getLong("size"),
                        p.optString("mime").takeUnless { p.isNull("mime") },
                    )
                    "fileChunk" -> SyncProtocol.fileChunk(p.getString("id"), p.getString("data"))
                    "fileEnd" -> SyncProtocol.fileEnd(p.getString("id"))
                    "fileResult" -> SyncProtocol.fileResult(
                        p.getString("id"),
                        p.optString("error").takeUnless { p.isNull("error") },
                    )
                    "fileCancel" -> SyncProtocol.fileCancel(p.getString("id"))
                    else -> error("unexpected vector type: $type")
                }
                assertEquals("vector $i ($type) built frame", frame, built)
            }
            if (from == "either") {
                val expected: PcFrame = when (type) {
                    "clip" -> PcFrame.Clip(p.getString("text"))
                    "fileOffer" -> PcFrame.FileOffer(
                        p.getString("id"),
                        p.getString("name"),
                        p.getLong("size"),
                        p.optString("mime").takeUnless { p.isNull("mime") },
                    )
                    "fileChunk" -> PcFrame.FileChunk(p.getString("id"), p.getString("data"))
                    "fileEnd" -> PcFrame.FileEnd(p.getString("id"))
                    "fileResult" -> PcFrame.FileResult(
                        p.getString("id"),
                        p.getBoolean("ok"),
                        p.optString("error").takeUnless { p.isNull("error") },
                    )
                    "fileCancel" -> PcFrame.FileCancel(p.getString("id"))
                    else -> error("unexpected pc vector type: $type")
                }
                assertEquals("vector $i ($type) parsed frame", expected, SyncProtocol.parse(frame))
            } else if (from == "phone") {
                assertNull("phone-only frame $type must not parse from PC", SyncProtocol.parse(frame))
            }
        }
    }

    @Test
    fun invalidTransferFramesAreRejected() {
        val invalid = vectors.getJSONArray("invalidTransferFrames")
        assertTrue(invalid.length() > 0)
        for (i in 0 until invalid.length()) {
            val frame = invalid.getString(i)
            assertNull("invalid vector $i should be rejected", SyncProtocol.parse(frame))
        }
        assertNull(SyncProtocol.parse("""{"t":"fileResult","id":"f1","ok":true,"error":"unexpected"}"""))
        assertNull(SyncProtocol.parse("""{"t":"fileResult","id":"f1","ok":false,"error":null}"""))
        assertNull(SyncProtocol.parse("""{"t":"fileOffer","id":"","name":"a.txt","size":1,"mime":null}"""))
        assertNull(SyncProtocol.parse("""{"t":"fileEnd","id":""}"""))
        assertNull(SyncProtocol.parse("""{"t":"fileCancel","id":""}"""))
    }

    @Test
    fun safeFileNameMatchesTheVectors() {
        val cases = vectors.getJSONArray("fileNames")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val v = cases.getJSONObject(i)
            assertEquals("fileName vector $i", v.getString("saved"), SyncProtocol.safeFileName(v.getString("offered")))
        }
    }

    @Test
    fun pairingCommitMatchesTheDesktop() {
        val commits = vectors.getJSONArray("pairingCommit")
        assertTrue(commits.length() > 0)
        for (i in 0 until commits.length()) {
            val v = commits.getJSONObject(i)
            assertEquals(v.getString("nonce"), v.getString("commit"), SyncProtocol.commit(v.getString("nonce")))
        }
    }

    @Test
    fun protocol7FramesMatchTheVectorsExactly() {
        assertEquals(7, SyncProtocol.MIN_VERSION)
        assertEquals(7, SyncProtocol.VERSION)
        assertEquals(listOf("battery", "ring", "files", "contacts", "sendPicture"), SyncProtocol.PHONE_CAPS)
        val cases = vectors.getJSONArray("protocol7Frames")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val v = cases.getJSONObject(i)
            val from = v.getString("from")
            val frame = v.getString("frame")
            val p = v.getJSONObject("parsed")
            val type = p.getString("t")
            when (from) {
                "phone" -> {
                    val built = when (type) {
                        "pair" -> SyncProtocol.pair(p.getString("device"), p.getString("commit"))
                        "pairNonce" -> SyncProtocol.pairNonce(p.getString("nonce"))
                        "hello" -> {
                            val caps = p.getJSONArray("caps")
                            val capList = (0 until caps.length()).map { caps.getString(it) }
                            SyncProtocol.hello(p.getString("deviceId"), capList)
                        }
                        "battery" -> SyncProtocol.battery(p.getInt("level"), p.getBoolean("charging"))
                        else -> error("unexpected phone vector type: $type")
                    }
                    assertEquals("vector $i ($type) built frame", frame, built)
                    assertNull("phone-only frame $type must not parse from PC", SyncProtocol.parse(frame))
                }
                "pc" -> {
                    val expected: PcFrame = when (type) {
                        "ring" -> PcFrame.Ring(p.getString("id"))
                        else -> error("unexpected pc vector type: $type")
                    }
                    assertEquals("vector $i ($type) parsed frame", expected, SyncProtocol.parse(frame))
                }
                else -> error("unexpected vector direction: $from")
            }
        }
        assertEquals(
            """{"t":"hello","v":7,"deviceId":"5f1c2a","caps":["battery","ring","files","contacts","sendPicture"]}""",
            SyncProtocol.hello("5f1c2a"),
        )
    }

    @Test
    fun invalidProtocol7FramesAreRejected() {
        val invalid = vectors.getJSONArray("invalidProtocol7Frames")
        assertTrue(invalid.length() > 0)
        for (i in 0 until invalid.length()) {
            val frame = invalid.getString(i)
            assertNull("invalid protocol 7 vector $i should be rejected", SyncProtocol.parse(frame))
        }
        assertNull(SyncProtocol.parse("""{"t":"ring","id":""}"""))
        assertNull(SyncProtocol.parse("""{"t":"ring","id":42}"""))
        assertNull(SyncProtocol.parse("""{"t":"ring","id":"${"a".repeat(101)}"}"""))
    }

    @Test
    fun filesFramesMatchTheVectorsExactly() {
        val cases = vectors.getJSONArray("filesFrames")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val v = cases.getJSONObject(i)
            val from = v.getString("from")
            val frame = v.getString("frame")
            val p = v.getJSONObject("parsed")
            val type = p.getString("t")
            when (from) {
                "phone" -> {
                    val built = when (type) {
                        "browseResult" -> {
                            val pathArray = p.getJSONArray("path")
                            val entriesArray = p.getJSONArray("entries")
                            val result = BrowseResult(
                                ok = p.getBoolean("ok"),
                                error = p.optString("error").takeUnless { p.isNull("error") },
                                path = (0 until pathArray.length()).map { pathArray.getString(it) },
                                parent = p.optString("parent").takeUnless { p.isNull("parent") },
                                entries = (0 until entriesArray.length()).map { j ->
                                    val e = entriesArray.getJSONObject(j)
                                    BrowseEntry(
                                        ref = e.getString("ref"),
                                        name = e.getString("name"),
                                        dir = e.getBoolean("dir"),
                                        size = if (e.isNull("size")) null else e.getLong("size"),
                                        mtimeMs = if (e.isNull("mtimeMs")) null else e.getLong("mtimeMs"),
                                        mime = e.optString("mime").takeUnless { e.isNull("mime") },
                                    )
                                },
                                total = p.getInt("total"),
                            )
                            SyncProtocol.browseResult(p.getString("id"), result)
                        }
                        "fileOffer" -> SyncProtocol.fileOffer(
                            p.getString("id"), p.getString("name"), p.getLong("size"),
                            p.getString("mime"), p.getString("fetch"),
                        )
                        "fetchFailed" -> SyncProtocol.fetchFailed(p.getString("id"), p.getString("error"))
                        else -> error("unexpected phone files vector type: $type")
                    }
                    assertEquals("files vector $i ($type) built frame", frame, built)
                    if (type == "fileOffer") {
                        assertEquals(
                            PcFrame.FileOffer(p.getString("id"), p.getString("name"), p.getLong("size"), p.getString("mime"), p.getString("fetch")),
                            SyncProtocol.parse(frame),
                        )
                    } else {
                        assertNull("phone-only frame $type must not parse from PC", SyncProtocol.parse(frame))
                    }
                }
                "pc" -> {
                    val expected: PcFrame = when (type) {
                        "browse" -> PcFrame.Browse(
                            id = p.getString("id"),
                            ref = p.optString("ref").takeUnless { p.isNull("ref") },
                            offset = p.getInt("offset"),
                        )
                        "fetch" -> PcFrame.Fetch(
                            id = p.getString("id"),
                            ref = p.getString("ref"),
                        )
                        else -> error("unexpected pc files vector type: $type")
                    }
                    assertEquals("files vector $i ($type) parsed frame", expected, SyncProtocol.parse(frame))
                }
                else -> error("unexpected vector direction: $from")
            }
        }
    }

    @Test
    fun browseResultNullsOutOfRangeMetadata() {
        val entry = BrowseEntry("r1:file", "file", false, Long.MAX_VALUE, Long.MAX_VALUE, null)
        val result = BrowseResult(ok = true, entries = listOf(entry, entry.copy(size = -1, mtimeMs = -1)), total = 2)
        val entries = JSONObject(SyncProtocol.browseResult("b1", result)).getJSONArray("entries")
        for (i in 0 until entries.length()) {
            assertTrue(entries.getJSONObject(i).isNull("size"))
            assertTrue(entries.getJSONObject(i).isNull("mtimeMs"))
        }
    }

    @Test
    fun invalidFilesFramesAreRejected() {
        val invalid = vectors.getJSONArray("invalidFilesFrames")
        assertTrue(invalid.length() > 0)
        for (i in 0 until invalid.length()) {
            val frame = invalid.getString(i)
            assertNull("invalid files vector $i should be rejected", SyncProtocol.parse(frame))
        }
        assertNull(SyncProtocol.parse("""{"t":"browse","id":"","ref":null,"offset":0}"""))
        assertNull(SyncProtocol.parse("""{"t":"browse","id":"b1","offset":0}"""))
        assertNull(SyncProtocol.parse("""{"t":"browse","id":"b1","ref":"${"a".repeat(1001)}","offset":0}"""))
        assertNull(SyncProtocol.parse("""{"t":"fetch","id":"","ref":"r1:doc"}"""))
        assertNull(SyncProtocol.parse("""{"t":"fetch","id":"g1","ref":""}"""))
        assertNull(SyncProtocol.parse("""{"t":"fetch","id":"g1","ref":"${"a".repeat(1001)}"}"""))
    }

    @Test
    fun contactsFramesMatchTheVectorsExactly() {
        val cases = vectors.getJSONArray("contactsFrames")
        assertTrue(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val v = cases.getJSONObject(i)
            val from = v.getString("from")
            val frame = v.getString("frame")
            val p = v.getJSONObject("parsed")
            val type = p.getString("t")
            when (from) {
                "phone" -> {
                    val built = when (type) {
                        "contactsResult" -> {
                            val contactsArray = p.getJSONArray("contacts")
                            val result = ContactsResult(
                                ok = p.getBoolean("ok"),
                                error = p.optString("error").takeUnless { p.isNull("error") },
                                contacts = (0 until contactsArray.length()).map { j ->
                                    val c = contactsArray.getJSONObject(j)
                                    val numbersArray = c.getJSONArray("numbers")
                                    ContactEntry(
                                        name = c.getString("name"),
                                        numbers = (0 until numbersArray.length()).map { k ->
                                            val n = numbersArray.getJSONObject(k)
                                            ContactNumber(
                                                number = n.getString("number"),
                                                label = n.optString("label").takeUnless { n.isNull("label") },
                                            )
                                        },
                                    )
                                },
                            )
                            SyncProtocol.contactsResult(p.getString("id"), result)
                        }
                        else -> error("unexpected phone contacts vector type: $type")
                    }
                    assertEquals("contacts vector $i ($type) built frame", frame, built)
                    assertNull("phone-only frame $type must not parse from PC", SyncProtocol.parse(frame))
                }
                "pc" -> {
                    val expected: PcFrame = when (type) {
                        "findContacts" -> PcFrame.FindContacts(
                            id = p.getString("id"),
                            query = p.getString("query"),
                        )
                        else -> error("unexpected pc contacts vector type: $type")
                    }
                    assertEquals("contacts vector $i ($type) parsed frame", expected, SyncProtocol.parse(frame))
                }
                else -> error("unexpected vector direction: $from")
            }
        }
    }

    @Test
    fun invalidContactsFramesAreRejected() {
        val invalid = vectors.getJSONArray("invalidContactsFrames")
        assertTrue(invalid.length() > 0)
        for (i in 0 until invalid.length()) {
            val frame = invalid.getString(i)
            assertNull("invalid contacts vector $i should be rejected", SyncProtocol.parse(frame))
        }
        assertNull(SyncProtocol.parse("""{"t":"findContacts","id":"c1","query":"\u00a0\t "}"""))
    }

    @Test
    fun contactsResultClampsLimitsAndDropsMalformedEntries() {
        val tooManyNumbers = (1..15).map { ContactNumber("06 00 00 00 ${it.toString().padStart(2, '0')}", "") }
        val overlong = "+3361234567" + " ".repeat(29) + "8"
        val exactFit = "+3361234567" + " ".repeat(28) + "8"
        val dirtyContacts = listOf(
            ContactEntry("", listOf(ContactNumber("123", null))),
            ContactEntry("No numbers", emptyList()),
            ContactEntry("Only empty number", listOf(ContactNumber("", "Mobile"))),
            ContactEntry("Only overlong number", listOf(ContactNumber(overlong, "Mobile"))),
            ContactEntry(
                "n".repeat(250),
                listOf(ContactNumber(overlong, "Mobile"), ContactNumber(exactFit, "l".repeat(55))),
            ),
            ContactEntry("Many numbers", tooManyNumbers),
        ) + (1..25).map { ContactEntry("Person $it", listOf(ContactNumber("06000000$it", "Mobile"))) }

        val okFrame = JSONObject(SyncProtocol.contactsResult("c1", ContactsResult(ok = true, error = "ignored", contacts = dirtyContacts)))
        assertTrue(okFrame.getBoolean("ok"))
        assertTrue(okFrame.isNull("error"))
        val contacts = okFrame.getJSONArray("contacts")
        assertEquals(SyncProtocol.MAX_CONTACTS, contacts.length())
        val clamped = contacts.getJSONObject(0)
        assertEquals(SyncProtocol.MAX_CONTACT_NAME, clamped.getString("name").length)
        val clampedNumbers = clamped.getJSONArray("numbers")
        assertEquals(1, clampedNumbers.length())
        val clampedNum = clampedNumbers.getJSONObject(0)
        assertEquals(exactFit, clampedNum.getString("number"))
        assertEquals(SyncProtocol.MAX_CONTACT_LABEL, clampedNum.getString("label").length)
        val cappedNumbers = contacts.getJSONObject(1).getJSONArray("numbers")
        assertEquals(SyncProtocol.MAX_CONTACT_NUMBERS, cappedNumbers.length())
        assertTrue(cappedNumbers.getJSONObject(0).isNull("label"))

        val errFrame = JSONObject(SyncProtocol.contactsResult("c2", ContactsResult(ok = false, error = "e".repeat(250), contacts = dirtyContacts)))
        assertEquals(false, errFrame.getBoolean("ok"))
        assertEquals(SyncProtocol.MAX_CONTACTS_ERROR, errFrame.getString("error").length)
        assertEquals(0, errFrame.getJSONArray("contacts").length())

        val fallbackErr = JSONObject(SyncProtocol.contactsResult("c3", ContactsResult(ok = false, error = "")))
        assertEquals("failed", fallbackErr.getString("error"))
    }

    @Test
    fun unknownFramesAreIgnored() {
        val unknown = vectors.getJSONArray("unknownFrames")
        assertTrue(unknown.length() > 0)
        for (i in 0 until unknown.length()) {
            val frame = unknown.getString(i)
            assertEquals(PcFrame.Unknown(JSONObject(frame).getString("t")), SyncProtocol.parse(frame))
        }
    }

    @Test
    fun aWelcomeParsesVersionAndCapabilities() {
        assertEquals(
            PcFrame.Welcome("PC", v = 6, caps = emptySet()),
            SyncProtocol.parse("""{"t":"welcome","name":"PC"}"""),
        )
        assertEquals(
            PcFrame.Welcome("PC", v = 7, caps = setOf("battery", "ring")),
            SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7,"caps":["battery","ring"]}"""),
        )
        assertEquals(
            PcFrame.Welcome("PC", v = 9, caps = setOf("battery", "future")),
            SyncProtocol.parse("""{"t":"welcome","name":"PC","v":9,"caps":["battery","future"]}"""),
        )
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":"7"}"""))
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7.5}"""))
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":0}"""))
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7,"caps":"battery"}"""))
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7,"caps":[1]}"""))
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7,"caps":[""]}"""))
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7,"caps":["${"a".repeat(41)}"]}"""))
        val tooManyCaps = (1..21).joinToString(",") { "\"c$it\"" }
        assertNull(SyncProtocol.parse("""{"t":"welcome","name":"PC","v":7,"caps":[$tooManyCaps]}"""))
    }

    /** org.json on the JVM does not keep key order, so frames compare as JSON values. */
    private fun assertJsonEquals(expected: String, actual: String) = assertEquals(actual, plain(JSONObject(expected)), plain(JSONObject(actual)))

    private fun plain(value: Any?): Any? = when (value) {
        is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
        is org.json.JSONArray -> (0 until value.length()).map { plain(value.get(it)) }
        JSONObject.NULL -> null
        is Number -> value.toLong()
        else -> value
    }
}
