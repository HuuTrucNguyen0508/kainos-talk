package app.kainos.talk.sync

import org.json.JSONArray
import org.json.JSONObject
import app.kainos.talk.core.SMS_SOURCE
import java.security.MessageDigest

/**
 * SMS sync with Kainos Talk on the PC: JSON frames, one per line, over TLS on the local
 * network or the user's Tailscale network. The PC is the server (desktop/src/main/sms-sync.ts); this phone is the client.
 * `protocol/sms-sync-vectors.json` at the repo root holds test vectors both sides check.
 */
object SyncProtocol {
    /**
     * 2: each side proves itself with its own certificate (mutual TLS); no shared secret.
     * 3: every source the phone reads (chats and mail), not only texts. The phone now sends
     *    texts only, still as `conversation` frames with source "sms"; nothing changed on the wire.
     * 4: the welcome lists what the PC still holds, so a reconnect sends only what changed.
     * 5: phone calls (`call`, `callLog`, `answer`, `hangUp`, `dial`). An older PC closes the
     *    connection on a frame type it does not know, so both apps update together.
     * 6: clipboard sync, shared text/links, and two-way file transfers (`clip`, `shareText`,
     *    `fileOffer`, `fileChunk`, `fileEnd`, `fileResult`, `fileCancel`).
     * 7: pairing nonce commitment (`pair` commit + `pairNonce`), version range and capabilities
     *    (`hello.caps`, `welcome.v`/`caps`), additive unknown frames, `battery`, and `ring`.
     */
    const val MIN_VERSION = 7
    const val VERSION = 7
    const val PORT = 48090

    const val CAP_BATTERY = "battery"
    const val CAP_RING = "ring"
    const val CAP_FILES = "files"
    const val CAP_CONTACTS = "contacts"
    const val CAP_PICTURE = "sendPicture"
    const val MAX_PICTURE_BYTES = 270_000
    const val MAX_CAPTION = 1000
    val PHONE_CAPS: List<String> = listOf(CAP_BATTERY, CAP_RING, CAP_FILES, CAP_CONTACTS, CAP_PICTURE)
    const val MAX_CAPS = 20
    const val MAX_CAP_LENGTH = 40

    /** mDNS service type of a PC running Kainos Talk. */
    const val SERVICE_TYPE = "_kainos-talk._tcp."

    /** Conversations sent per sync, newest first, and messages per conversation. */
    const val MAX_CONVERSATIONS = 100
    const val MAX_MESSAGES = 200

    /** Call log entries sent, newest first. */
    const val MAX_CALL_LOG = 100

    /** Protocol 6 limits for clipboard, share text, and file transfers. */
    const val MAX_CLIP_CHARS = 100_000
    const val MAX_TRANSFER_ID = 100
    const val MAX_FILE_NAME = 255
    const val MAX_MIME = 255
    const val MAX_FILE_ERROR = 100
    const val MAX_FILE_SIZE = 2L * 1024 * 1024 * 1024 // 2 GiB
    const val MAX_CHUNK_BYTES = 262_144 // 256 KiB
    const val MAX_CHUNK_BASE64 = 349_528 // ceil(262_144 / 3) * 4

    /** Phone file browsing limits (`files` capability). */
    const val MAX_BROWSE_REF = 1000
    const val MAX_BROWSE_ENTRIES = 500
    const val MAX_BROWSE_ERROR = 100

    /** Contact search limits (`contacts` capability). */
    const val MAX_CONTACTS = 20
    const val MAX_CONTACT_NAME = 200
    const val MAX_CONTACT_NUMBERS = 10
    const val MAX_CONTACT_NUMBER = 40
    const val MAX_CONTACT_LABEL = 40
    const val MAX_CONTACTS_QUERY = 100
    const val MAX_CONTACTS_ERROR = 200

    /**
     * The 6-digit code both screens show while pairing. It covers both devices' certificates and
     * nonces; the phone commits to its nonce with [commit] before learning the PC's, so a device
     * in the middle cannot steer either code.
     */
    fun pairingCode(pcFingerprint: String, phoneFingerprint: String, phoneNonce: String, pcNonce: String): String {
        val digest = sha256("${pcFingerprint.uppercase()}:${phoneFingerprint.uppercase()}:$phoneNonce:$pcNonce".toByteArray(Charsets.UTF_8))
        val first = ((digest[0].toLong() and 0xFF) shl 24) or ((digest[1].toLong() and 0xFF) shl 16) or
            ((digest[2].toLong() and 0xFF) shl 8) or (digest[3].toLong() and 0xFF)
        return (first % 1_000_000).toString().padStart(6, '0')
    }

    /** Lower-case hex SHA-256 of [nonce]'s UTF-8 bytes, sent in `pair` before the PC picks its nonce. */
    fun commit(nonce: String): String = sha256(nonce.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    /**
     * What the PC holds of a conversation: the first 8 bytes of the SHA-256 of the frame
     * line it came in (UTF-8, no newline), in lower-case hex. Equal hashes mean the PC already has
     * this exact frame; a different one only means it is sent again.
     */
    fun frameHash(frame: String): String = sha256(frame.toByteArray(Charsets.UTF_8)).take(8).joinToString("") { "%02x".format(it) }

    /** SHA-256 of a DER certificate, upper-case hex without separators. */
    fun certFingerprint(der: ByteArray): String = sha256(der).joinToString("") { "%02X".format(it) }

    /**
     * Private, link-local and loopback address literals: the only ones this phone connects to.
     * A host name is never local here, so nothing is looked up in DNS.
     */
    fun isLocalAddress(address: String): Boolean {
        val ip = unmapped(address)
        if (isIpv4(ip)) {
            val (a, b) = ip.split('.').map { it.toInt() }
            return a == 10 || a == 127 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254) || isTailnetAddress(ip)
        }
        if (isIpv6(ip)) {
            val lower = ip.lowercase()
            return lower == "::1" || Regex("^f[cd][0-9a-f]{2}:").containsMatchIn(lower) || Regex("^fe[89ab][0-9a-f]:").containsMatchIn(lower)
        }
        return false
    }

    /** An address Tailscale hands out: 100.64.0.0/10, or fd7a:115c:a1e0::/48. */
    fun isTailnetAddress(address: String): Boolean {
        val ip = unmapped(address)
        if (isIpv4(ip)) {
            val (a, b) = ip.split('.').map { it.toInt() }
            return a == 100 && b in 64..127
        }
        return isIpv6(ip) && ip.lowercase().startsWith("fd7a:115c:a1e0:")
    }

    /** At most this many Tailscale addresses are kept from a welcome. */
    const val MAX_TAILNET_ADDRESSES = 4

    private fun unmapped(address: String): String =
        if (address.startsWith("::ffff:") && isIpv4(address.removePrefix("::ffff:"))) address.removePrefix("::ffff:") else address

    private fun isIpv4(text: String): Boolean {
        val parts = text.split('.')
        return parts.size == 4 && parts.all { it.isNotEmpty() && it.length <= 3 && it.all(Char::isDigit) && it.toInt() <= 255 && (it == "0" || !it.startsWith("0")) }
    }

    private fun isIpv6(text: String): Boolean =
        text.contains(':') && text.count { it == ':' } <= 7 && text.all { it.isDigit() || it in 'a'..'f' || it in 'A'..'F' || it == ':' } &&
            text.split("::").size <= 2

    private fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

    // --- Frames this phone sends ---

    fun pair(device: String, commit: String): String =
        jsonObject("t" to "pair", "v" to VERSION, "device" to device.take(100), "commit" to commit)

    fun pairNonce(nonce: String): String = jsonObject("t" to "pairNonce", "nonce" to nonce)

    fun hello(deviceId: String, caps: List<String> = PHONE_CAPS): String =
        jsonObject("t" to "hello", "v" to VERSION, "deviceId" to deviceId, "caps" to caps)

    /** The user saw the same code on both screens. */
    fun pairConfirm(): String = frame("pairConfirm") {}

    /** Phone battery state: percentage 0..100 and whether it is charging. */
    fun battery(level: Int, charging: Boolean): String =
        jsonObject("t" to "battery", "level" to level.coerceIn(0, 100), "charging" to charging)

    fun conversation(c: SyncConversation, includePictureTo: Boolean = false): String = frame("conversation") {
        put(
            "conversation",
            JSONObject()
                .put("source", SMS_SOURCE)
                .put("sourceLabel", "SMS")
                .put("key", c.key)
                .put("title", c.title.take(500))
                .put("isGroup", c.isGroup)
                .put("sender", c.sender.wire)
                .put("unread", c.unread)
                .put("lastActivityMs", c.lastActivityMs)
                .put("canReply", c.canReply)
                .apply { if (includePictureTo && !c.isGroup && c.canReply) put("pictureTo", c.pictureTo) }
                .put(
                    "messages",
                    JSONArray().apply {
                        c.messages.takeLast(MAX_MESSAGES).forEach { m ->
                            put(
                                JSONObject()
                                    .put("id", m.id)
                                    .put("sender", m.sender?.take(500) ?: JSONObject.NULL)
                                    .put("text", m.text.take(10_000))
                                    .put("timeMs", m.timeMs)
                                    .put("outgoing", m.outgoing)
                                    .put("status", m.status)
                                    .put("media", m.media ?: JSONObject.NULL)
                                    .put("image", m.image ?: JSONObject.NULL),
                            )
                        }
                    },
                ),
        )
    }

    fun removed(key: String): String = frame("removed") { put("key", key) }

    fun replyResult(id: String, error: String?): String = frame("replyResult") {
        put("id", id)
        put("ok", error == null)
        put("error", error ?: JSONObject.NULL)
    }

    fun pong(): String = frame("pong") {}

    /** The call on this phone now, or null once it ended. */
    fun call(call: LiveCall?): String = frame("call") {
        put(
            "call",
            call?.let {
                JSONObject()
                    .put("id", it.id)
                    .put("phase", it.phase.wire)
                    .put("direction", if (it.incoming) "incoming" else "outgoing")
                    .put("number", it.number?.take(40) ?: JSONObject.NULL)
                    .put("name", it.name?.take(500) ?: JSONObject.NULL)
                    .put("key", it.key ?: JSONObject.NULL)
                    .put("sinceMs", it.sinceMs)
            } ?: JSONObject.NULL,
        )
    }

    fun callLog(calls: List<CallEntry>): String = frame("callLog") {
        put(
            "calls",
            JSONArray().apply {
                calls.take(MAX_CALL_LOG).forEach {
                    put(
                        JSONObject()
                            .put("id", it.id)
                            .put("kind", it.kind.wire)
                            .put("number", it.number?.take(40) ?: JSONObject.NULL)
                            .put("name", it.name?.take(500) ?: JSONObject.NULL)
                            .put("key", it.key ?: JSONObject.NULL)
                            .put("timeMs", it.timeMs)
                            .put("seconds", it.seconds),
                    )
                }
            },
        )
    }

    /** A picture the PC asked for, as JPEG in base64, or why it is missing. */
    fun image(id: String, jpeg: ByteArray?, error: String?): String = frame("image") {
        put("id", id)
        put("mime", if (jpeg != null) "image/jpeg" else JSONObject.NULL)
        put("data", jpeg?.let { java.util.Base64.getEncoder().encodeToString(it) } ?: JSONObject.NULL)
        put("error", if (jpeg == null) (error ?: "not found") else JSONObject.NULL)
    }

    /** Clipboard text sent to the PC. */
    fun clip(text: String): String = jsonObject("t" to "clip", "text" to text)

    /** Text or a link shared from the Android share sheet. */
    fun shareText(text: String): String = jsonObject("t" to "shareText", "text" to text)

    /** Announces a file transfer; chunks follow, then [fileEnd]. */
    fun fileOffer(id: String, name: String, size: Long, mime: String?, fetch: String? = null): String {
        val fields = listOf("t" to "fileOffer", "id" to id, "name" to name, "size" to size, "mime" to mime)
        return jsonObject(*(if (fetch == null) fields else fields + ("fetch" to fetch)).toTypedArray())
    }

    fun fetchFailed(id: String, error: String): String =
        jsonObject("t" to "fetchFailed", "id" to id, "error" to error.take(MAX_FILE_ERROR))

    /** Next bytes of an open file transfer, encoded as base64. */
    fun fileChunk(id: String, data: String): String = jsonObject("t" to "fileChunk", "id" to id, "data" to data)

    /** Next bytes of an open file transfer. */
    fun fileChunk(id: String, bytes: ByteArray, length: Int = bytes.size): String {
        val slice = if (length == bytes.size) bytes else bytes.copyOf(length)
        return fileChunk(id, java.util.Base64.getEncoder().encodeToString(slice))
    }

    /** Marks the last chunk sent for [id]. */
    fun fileEnd(id: String): String = jsonObject("t" to "fileEnd", "id" to id)

    /** How a received file transfer ended; null [error] means success. */
    fun fileResult(id: String, error: String?): String =
        jsonObject("t" to "fileResult", "id" to id, "ok" to (error == null), "error" to error?.take(MAX_FILE_ERROR))

    /** Stops an in-flight file transfer in either direction. */
    fun fileCancel(id: String): String = jsonObject("t" to "fileCancel", "id" to id)

    /** Result of a PC `browse` request: shared folders or one folder's children, or an error. */
    fun browseResult(id: String, result: BrowseResult): String = jsonObject(
        "t" to "browseResult",
        "id" to id,
        "ok" to result.ok,
        "error" to if (result.ok) null else (result.error?.take(MAX_BROWSE_ERROR) ?: "failed"),
        "path" to if (result.ok) result.path else emptyList<String>(),
        "parent" to if (result.ok) result.parent else null,
        "entries" to if (result.ok) {
            result.entries.take(MAX_BROWSE_ENTRIES).map { e ->
                JsonFields(
                    "ref" to e.ref.take(MAX_BROWSE_REF),
                    "name" to e.name,
                    "dir" to e.dir,
                    "size" to if (e.dir) null else e.size?.takeIf { it in 0L..9_007_199_254_740_991L },
                    "mtimeMs" to e.mtimeMs?.takeIf { it in 0L..8_640_000_000_000_000L },
                    "mime" to if (e.dir) null else e.mime?.take(MAX_MIME),
                )
            }
        } else {
            emptyList<JsonFields>()
        },
        "total" to if (result.ok) result.total.coerceAtLeast(0) else 0,
    )

    /** Result of a PC `findContacts` request: matching contacts or a short plain error. */
    fun contactsResult(id: String, result: ContactsResult): String {
        val safeContacts = if (result.ok) {
            result.contacts.mapNotNull { contact ->
                val name = truncateText(contact.name, MAX_CONTACT_NAME)
                if (name.isEmpty()) return@mapNotNull null
                val numbers = contact.numbers.mapNotNull number@{ entry ->
                    val number = entry.number
                    if (number.length !in 1..MAX_CONTACT_NUMBER || number.isBlank()) return@number null
                    val label = entry.label?.let { truncateText(it, MAX_CONTACT_LABEL) }?.takeIf { it.isNotEmpty() }
                    JsonFields("number" to number, "label" to label)
                }.take(MAX_CONTACT_NUMBERS)
                if (numbers.isEmpty()) return@mapNotNull null
                JsonFields("name" to name, "numbers" to numbers)
            }.take(MAX_CONTACTS)
        } else {
            emptyList()
        }
        val error = if (result.ok) {
            null
        } else {
            result.error?.let { truncateText(it, MAX_CONTACTS_ERROR) }?.takeIf { it.isNotEmpty() } ?: "failed"
        }
        return jsonObject(
            "t" to "contactsResult",
            "id" to id,
            "ok" to result.ok,
            "error" to error,
            "contacts" to safeContacts,
        )
    }

    /** Truncates [value] to at most [max] UTF-16 code units without splitting a trailing surrogate pair. */
    internal fun truncateText(value: String, max: Int): String {
        if (value.length <= max) return value
        val end = if (max > 0 && value[max - 1].isHighSurrogate()) max - 1 else max
        return value.substring(0, end)
    }

    /**
     * Turns an untrusted offered filename into a safe single file name before collision numbering:
     * keeps only what follows the last `/` or `\`, drops control characters, trims spaces, and
     * replaces empty, `.` or `..` with `file`.
     */
    fun safeFileName(offered: String): String {
        val sep = maxOf(offered.lastIndexOf('/'), offered.lastIndexOf('\\'))
        val base = (if (sep >= 0) offered.substring(sep + 1) else offered)
            .filterNot { it.isISOControl() }
            .trim()
        return if (base.isEmpty() || base == "." || base == "..") "file" else base
    }

    private inline fun frame(type: String, fill: JSONObject.() -> Unit): String = JSONObject().put("t", type).apply(fill).toString()

    private class JsonFields(vararg val fields: Pair<String, Any?>)

    /** Deterministic JSON object preserving key order and leaving `/` unescaped. */
    private fun jsonObject(vararg fields: Pair<String, Any?>): String = buildString {
        appendJsonObject(fields)
    }

    private fun StringBuilder.appendJsonObject(fields: Array<out Pair<String, Any?>>) {
        append('{')
        fields.forEachIndexed { index, (key, value) ->
            if (index > 0) append(',')
            appendJsonString(key)
            append(':')
            appendJsonValue(value)
        }
        append('}')
    }

    private fun StringBuilder.appendJsonValue(value: Any?) {
        when (value) {
            null -> append("null")
            is Boolean -> append(if (value) "true" else "false")
            is Int, is Long -> append(value.toString())
            is String -> appendJsonString(value)
            is JsonFields -> appendJsonObject(value.fields)
            is List<*> -> {
                append('[')
                value.forEachIndexed { index, item ->
                    if (index > 0) append(',')
                    appendJsonValue(item)
                }
                append(']')
            }
            else -> error("unsupported JSON field type: ${value.javaClass.name}")
        }
    }

    private fun StringBuilder.appendJsonString(value: String) {
        append('"')
        for (ch in value) {
            when (ch) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\b' -> append("\\b")
                '\u000C' -> append("\\f")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                else -> if (ch.code < 0x20) append("\\u%04x".format(ch.code)) else append(ch)
            }
        }
        append('"')
    }

    fun pictureResult(id: String, result: PictureResult): String = jsonObject(
        "t" to "pictureResult", "id" to id, "status" to result.status, "error" to result.error,
    )

    // --- Frames the PC sends: untrusted input ---

    fun parse(line: String): PcFrame? {
        val o = try {
            JSONObject(line)
        } catch (_: Exception) {
            return null
        }
        fun text(name: String, max: Int = 10_000): String? = o.optString(name, "").takeIf { o.has(name) && o.get(name) is String && it.length <= max }
        fun wholeLong(name: String, range: LongRange): Long? {
            val v = o.opt(name)
            val n = when (v) {
                is Int -> v.toLong()
                is Long -> v
                else -> return null
            }
            return n.takeIf { it in range }
        }
        val type = o.opt("t") as? String ?: return null
        return when (type) {
            "pairCode" -> text("nonce", 100)?.let { PcFrame.PairCode(it) }
            "paired" -> text("deviceId", 100)?.let { PcFrame.Paired(it) }
            "pairRefused" -> PcFrame.PairRefused
            "welcome" -> {
                val version = if (!o.has("v")) 6 else wholeLong("v", 1L..Int.MAX_VALUE.toLong())?.toInt() ?: return null
                val caps = parseCaps(o) ?: return null
                PcFrame.Welcome(text("name", 200) ?: "", held(o.optJSONObject("conversations")), tailnet(o.optJSONArray("tailnet")), version, caps)
            }
            "denied" -> PcFrame.Denied(text("reason", 200) ?: "")
            "reply" -> {
                val id = text("id", 100)
                val key = text("key", 500)
                val body = text("text", 5000)
                if (id != null && key != null && body != null) PcFrame.Reply(id, key, body) else null
            }
            "read" -> text("key", 500)?.let { PcFrame.Read(it) }
            "send" -> {
                val id = text("id", 100)
                val to = text("to", 40)
                val body = text("text", 5000)
                if (id != null && to != null && body != null) PcFrame.Send(id, to, body) else null
            }
            "sendPicture" -> {
                val id = text("id", 36)?.takeIf { PICTURE_ID.matches(it) } ?: return null
                val to = text("to", 16)?.takeIf { pictureNumber(it) == it } ?: return null
                val key = if (o.has("key") && o.isNull("key")) null else {
                    text("key", 25)?.takeIf { Regex("sms[|]t:[0-9]{1,19}").matches(it) } ?: return null
                }
                val caption = text("caption", MAX_CAPTION) ?: return null
                val jpeg = text("jpeg", MAX_PICTURE_BYTES / 3 * 4)?.takeIf { it.isNotEmpty() } ?: return null
                PcFrame.SendPicture(id, key, to, jpeg, caption)
            }
            "ping" -> PcFrame.Ping
            "getImage" -> text("id", 100)?.let { PcFrame.GetImage(it) }
            "answer" -> {
                val id = text("id", 100)
                val call = text("call", 100)
                if (id != null && call != null) PcFrame.Answer(id, call) else null
            }
            "hangUp" -> {
                val id = text("id", 100)
                val call = text("call", 100)
                val phase = CallPhase.entries.firstOrNull { it.wire == text("phase", 20) }
                if (id != null && call != null && phase != null) PcFrame.HangUp(id, call, phase) else null
            }
            "dial" -> {
                val id = text("id", 100)
                val number = text("number", 40)
                val key = text("key", 500)
                if (id != null && (number == null) != (key == null)) PcFrame.Dial(id, number, key) else null
            }
            "clip" -> text("text", MAX_CLIP_CHARS)?.takeIf { it.isNotEmpty() }?.let { PcFrame.Clip(it) }
            "fileOffer" -> {
                val id = text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                val name = text("name", MAX_FILE_NAME)?.takeIf { it.isNotEmpty() }
                val size = wholeLong("size", 0L..MAX_FILE_SIZE)
                val hasMime = o.has("mime")
                val mime = if (hasMime && o.isNull("mime")) null else text("mime", MAX_MIME)
                val mimeValid = hasMime && (o.isNull("mime") || mime != null)
                val fetch = text("fetch", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                if (o.has("fetch") && fetch == null) return null
                if (id != null && name != null && size != null && mimeValid) PcFrame.FileOffer(id, name, size, mime, fetch) else null
            }
            "fileChunk" -> {
                val id = text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                val data = text("data", MAX_CHUNK_BASE64)
                if (id != null && data != null) PcFrame.FileChunk(id, data) else null
            }
            "fileEnd" -> text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }?.let { PcFrame.FileEnd(it) }
            "fileResult" -> {
                val id = text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                val ok = o.opt("ok") as? Boolean
                val hasError = o.has("error")
                val error = if (hasError && o.isNull("error")) null else text("error", MAX_FILE_ERROR)
                val errorValid = hasError && when (ok) {
                    true -> o.isNull("error")
                    false -> error != null
                    null -> false
                }
                if (id != null && ok != null && errorValid) PcFrame.FileResult(id, ok, error) else null
            }
            "fileCancel" -> text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }?.let { PcFrame.FileCancel(it) }
            "ring" -> text("id", 100)?.takeIf { it.isNotEmpty() }?.let { PcFrame.Ring(it) }
            "browse" -> {
                val id = text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                val hasRef = o.has("ref")
                val ref = if (hasRef && o.isNull("ref")) null else text("ref", MAX_BROWSE_REF)?.takeIf { it.isNotEmpty() }
                val refValid = hasRef && (o.isNull("ref") || ref != null)
                val offset = wholeLong("offset", 0L..Int.MAX_VALUE.toLong())?.toInt()
                if (id != null && refValid && offset != null) PcFrame.Browse(id, ref, offset) else null
            }
            "fetch" -> {
                val id = text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                val ref = text("ref", MAX_BROWSE_REF)?.takeIf { it.isNotEmpty() }
                if (id != null && ref != null) PcFrame.Fetch(id, ref) else null
            }
            "findContacts" -> {
                val id = text("id", MAX_TRANSFER_ID)?.takeIf { it.isNotEmpty() }
                val query = text("query", MAX_CONTACTS_QUERY)?.takeIf { q ->
                    q.any { !it.isWhitespace() && !Character.isSpaceChar(it) }
                }
                if (id != null && query != null) PcFrame.FindContacts(id, query) else null
            }
            // These frame types are valid only from the phone to the PC.
            "hello", "pair", "pairNonce", "pairConfirm", "battery", "conversation", "removed",
            "replyResult", "pong", "call", "callLog", "image", "shareText", "browseResult", "fetchFailed",
            "contactsResult", "pictureResult" -> null
            else -> PcFrame.Unknown(type)
        }
    }

    /** Optional capability list from a welcome: up to [MAX_CAPS] strings, each 1..[MAX_CAP_LENGTH] chars. */
    private fun parseCaps(o: JSONObject): Set<String>? {
        if (!o.has("caps")) return emptySet()
        val a = o.opt("caps") as? JSONArray ?: return null
        if (a.length() > MAX_CAPS) return null
        val result = LinkedHashSet<String>(a.length())
        for (i in 0 until a.length()) {
            val item = a.opt(i) as? String ?: return null
            if (item.isEmpty() || item.length > MAX_CAP_LENGTH) return null
            result.add(item)
        }
        return result
    }

    /** The PC's Tailscale addresses from a welcome; anything that isn't one is left out. */
    private fun tailnet(a: JSONArray?): List<String> {
        if (a == null) return emptyList()
        return (0 until a.length()).mapNotNull { i -> (a.opt(i) as? String)?.takeIf { it.length <= 45 && isTailnetAddress(it) } }
            .distinct()
            .take(MAX_TAILNET_ADDRESSES)
    }

    /** A welcome's key-to-hash map; a malformed entry is left out. */
    private fun held(o: JSONObject?): Map<String, String> {
        if (o == null) return emptyMap()
        return buildMap {
            for (key in o.keys()) {
                val hash = o.opt(key)
                if (key.length <= 500 && hash is String && hash.length <= 64) put(key, hash)
            }
        }
    }
}

data class SyncMessage(
    val id: String,
    val sender: String?,
    val text: String,
    val timeMs: Long,
    val outgoing: Boolean,
    val status: String,
    val media: String?,
    /** A picture the PC can ask for with `getImage`, such as "mms-part:12". */
    val image: String? = null,
)

data class SyncConversation(
    val key: String,
    val title: String,
    val isGroup: Boolean,
    val unread: Int,
    val lastActivityMs: Long,
    val canReply: Boolean,
    val messages: List<SyncMessage>,
    /** The other people's phone numbers (inbox conversations). Kept on the phone; not sent. */
    val numbers: List<String> = emptyList(),
    /** Whether the PC files this under people or notices; conversations without an SMS address are people. */
    val sender: SenderKind = SenderKind.PERSON,
    val pictureTo: String? = null,
)

/** Matching phone numbers written differently ("+33 6 12…", "06 12…"): their last nine digits. */
object PhoneNumbers {
    private val NUMBER = Regex("\\+?[0-9][0-9 ().-]{6,}[0-9]")

    fun key(raw: String?): String? {
        val digits = raw?.filter(Char::isDigit) ?: return null
        return if (digits.length >= 7) digits.takeLast(9) else null
    }

    /** The first thing in [text] that looks like a phone number, such as a title "Sam, +33 6 39…". */
    fun find(text: String?): String? = text?.let { NUMBER.find(it)?.value }?.takeIf { key(it) != null }
}

sealed interface PcFrame {
    data class Unknown(val type: String) : PcFrame
    data class PairCode(val nonce: String) : PcFrame
    data class Paired(val deviceId: String) : PcFrame
    data object PairRefused : PcFrame
    /**
     * The PC accepted this phone. [conversations] is what it still holds from an earlier
     * connection: each key with the [SyncProtocol.frameHash] of the frame it holds.
     * [tailnet]: the PC's Tailscale addresses, tried when it isn't on this phone's Wi-Fi.
     * [v]: the PC's protocol version (missing in pre-7 welcomes, parsed as 6).
     * [caps]: optional features the PC supports in protocol 7+.
     */
    data class Welcome(
        val name: String,
        val conversations: Map<String, String> = emptyMap(),
        val tailnet: List<String> = emptyList(),
        val v: Int = 6,
        val caps: Set<String> = emptySet(),
    ) : PcFrame
    data class Denied(val reason: String) : PcFrame
    data class Reply(val id: String, val key: String, val text: String) : PcFrame
    data class Read(val key: String) : PcFrame

    /** A new text to a number, typed on the PC. */
    data class Send(val id: String, val to: String, val text: String) : PcFrame
    data class SendPicture(val id: String, val key: String?, val to: String, val jpeg: String, val caption: String) : PcFrame
    data object Ping : PcFrame

    /** The PC wants a picture from a message to show it. */
    data class GetImage(val id: String) : PcFrame

    /**
     * Answer the ringing call [call]. Each call action names the call and the phase the PC showed,
     * so a call that changed meanwhile is left alone; each is answered with a `replyResult` of its id.
     */
    data class Answer(val id: String, val call: String) : PcFrame

    /** End the call [call], or decline it while it rings, as long as it is still in [phase]. */
    data class HangUp(val id: String, val call: String, val phase: CallPhase) : PcFrame

    /** Call [number], or the one number of the text conversation [key]: exactly one is set. */
    data class Dial(val id: String, val number: String?, val key: String?) : PcFrame

    /** Clipboard text copied on the PC. */
    data class Clip(val text: String) : PcFrame

    /** The PC is about to stream a file. */
    data class FileOffer(val id: String, val name: String, val size: Long, val mime: String?, val fetch: String? = null) : PcFrame

    /** Next base64-encoded chunk of the open file transfer. */
    data class FileChunk(val id: String, val data: String) : PcFrame

    /** Last chunk was sent for [id]. */
    data class FileEnd(val id: String) : PcFrame

    /** How a file this phone sent ended on the PC. */
    data class FileResult(val id: String, val ok: Boolean, val error: String?) : PcFrame

    /** The PC stopped a transfer in flight. */
    data class FileCancel(val id: String) : PcFrame

    /** The PC asked the phone to ring loudly so the user can find it. */
    data class Ring(val id: String) : PcFrame

    /** The PC asked to list shared folders ([ref] null) or one folder's children from [offset]. */
    data class Browse(val id: String, val ref: String?, val offset: Int) : PcFrame

    /** The PC asked to download the file at [ref] over the normal phone-to-PC file transfer. */
    data class Fetch(val id: String, val ref: String) : PcFrame

    /** The PC asked to search the phone's contacts by name, nickname, or number. */
    data class FindContacts(val id: String, val query: String) : PcFrame
}

/** One phone number belonging to a contact returned in a `contactsResult` frame. */
data class ContactNumber(
    val number: String,
    val label: String? = null,
)

/** One contact returned in a `contactsResult` frame. */
data class ContactEntry(
    val name: String,
    val numbers: List<ContactNumber>,
)

/** Payload of a `contactsResult` frame: either matching contacts or a short plain error. */
data class ContactsResult(
    val ok: Boolean,
    val error: String? = null,
    val contacts: List<ContactEntry> = emptyList(),
) {
    companion object {
        fun ok(contacts: List<ContactEntry>): ContactsResult = ContactsResult(ok = true, contacts = contacts)
        fun error(message: String): ContactsResult = ContactsResult(ok = false, error = message)
    }
}

/** One entry returned inside a `browseResult` frame. */
data class BrowseEntry(
    val ref: String,
    val name: String,
    val dir: Boolean,
    val size: Long?,
    val mtimeMs: Long?,
    val mime: String?,
)

/** Payload of a `browseResult` frame: either a folder listing or a short plain error. */
data class BrowseResult(
    val ok: Boolean,
    val error: String? = null,
    val path: List<String> = emptyList(),
    val parent: String? = null,
    val entries: List<BrowseEntry> = emptyList(),
    val total: Int = 0,
) {
    companion object {
        fun error(message: String): BrowseResult = BrowseResult(ok = false, error = message)
    }
}

/** Android tells a normal app only ringing and off the hook, so a call placed is active at once. */
enum class CallPhase(val wire: String) { RINGING("ringing"), ACTIVE("active") }

/** The call on this phone right now. */
data class LiveCall(
    val id: String,
    val phase: CallPhase,
    val incoming: Boolean,
    /** Null for a hidden number, or a call placed on the phone before its number is known. */
    val number: String?,
    /** The saved contact's name. */
    val name: String?,
    /** The text conversation with this number, when there is one. */
    val key: String?,
    val sinceMs: Long,
)

enum class CallKind(val wire: String) { INCOMING("incoming"), OUTGOING("outgoing"), MISSED("missed"), DECLINED("declined") }

/** One line of the call log. */
data class CallEntry(
    val id: String,
    val kind: CallKind,
    val number: String?,
    val name: String?,
    val key: String?,
    val timeMs: Long,
    /** How long it lasted; 0 for a call nobody answered. */
    val seconds: Long,
)
