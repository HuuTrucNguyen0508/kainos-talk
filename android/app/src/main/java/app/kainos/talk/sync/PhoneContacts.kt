package app.kainos.talk.sync

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.OperationCanceledException
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.telephony.PhoneNumberUtils
import android.telephony.TelephonyManager
import java.text.Collator
import java.util.Locale

internal const val CONTACTS_NOT_ALLOWED = "contacts not allowed"

fun interface ContactSearch {
    fun find(query: String, cancellation: CancellationSignal): ContactsResult
}

internal data class ContactRow(
    val contactId: Long,
    val name: String?,
    val number: String?,
    val label: String?,
)

/**
 * Names in the phone's language order, ignoring case but not accents, so "Élodie" comes before
 * "Emma" and not after "Zoé" as a plain character comparison would put it.
 */
private fun contactOrder(locale: Locale = Locale.getDefault()): Comparator<ContactEntry> {
    val collator = Collator.getInstance(locale).apply { strength = Collator.SECONDARY }
    return compareBy<ContactEntry, String>(collator) { it.name }
        .thenBy { it.name }
        .thenBy { it.numbers.first().number }
}

private fun cleanContactText(raw: String?, max: Int): String? {
    val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return SyncProtocol.truncateText(trimmed, max).trim().takeIf { it.isNotEmpty() }
}

private fun fullNumberDigits(number: String): String =
    number.filter(Char::isDigit).ifEmpty { number.filterNot(Char::isWhitespace) }

private val PLAIN_NUMBER = Regex("""\+?[0-9\p{Zs}()./-]+""")

/**
 * The key under which two ways of writing one number merge: [toE164] (region-aware) for a plain
 * number, else all its digits, because E.164 drops an extension ("… ext. 12", "…#12", ";ext=12")
 * and would merge it with the number without one.
 */
internal fun contactNumberKey(number: String, toE164: (String) -> String?): String =
    (if (PLAIN_NUMBER.matches(number.trim())) toE164(number) else null) ?: fullNumberDigits(number)

/** The provider orders rows by name and contact ID, so each contact's rows are consecutive. */
internal fun assembleContacts(
    rows: Sequence<ContactRow>,
    numberKey: (String) -> String = ::fullNumberDigits,
    locale: Locale = Locale.getDefault(),
): List<ContactEntry> {
    val order = contactOrder(locale)
    val contacts = mutableListOf<ContactEntry>()
    var contactId: Long? = null
    var name: String? = null
    val numbers = linkedMapOf<String, ContactNumber>()
    fun finishContact() {
        val contactName = name ?: return
        if (numbers.isNotEmpty()) contacts += ContactEntry(contactName, numbers.values.toList())
    }

    for (row in rows) {
        if (row.contactId != contactId) {
            finishContact()
            if (contacts.size == SyncProtocol.MAX_CONTACTS) return contacts.sortedWith(order)
            contactId = row.contactId
            name = null
            numbers.clear()
        }
        if (name == null) name = cleanContactText(row.name, SyncProtocol.MAX_CONTACT_NAME)
        val number = row.number?.takeIf { it.length <= SyncProtocol.MAX_CONTACT_NUMBER && it.isNotBlank() }
            ?: continue
        val key = numberKey(number)
        val existing = numbers[key]
        if (existing == null && numbers.size < SyncProtocol.MAX_CONTACT_NUMBERS) {
            numbers[key] = ContactNumber(number, cleanContactText(row.label, SyncProtocol.MAX_CONTACT_LABEL))
        } else if (existing != null && existing.label == null) {
            val label = cleanContactText(row.label, SyncProtocol.MAX_CONTACT_LABEL)
            if (label != null) numbers[key] = existing.copy(label = label)
        }
    }
    finishContact()
    return contacts.sortedWith(order)
}

class PhoneContacts(context: Context) : ContactSearch {
    private val appContext = context.applicationContext

    override fun find(query: String, cancellation: CancellationSignal): ContactsResult {
        if (appContext.checkSelfPermission(Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
            return ContactsResult.error(CONTACTS_NOT_ALLOWED)
        }
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return ContactsResult.ok(emptyList())

        val uri = Uri.withAppendedPath(Phone.CONTENT_FILTER_URI, Uri.encode(trimmed))
        return try {
            val telephony = appContext.getSystemService(TelephonyManager::class.java)
            val country = listOf(telephony?.simCountryIso, telephony?.networkCountryIso, Locale.getDefault().country)
                .firstOrNull { !it.isNullOrBlank() }.orEmpty().uppercase(Locale.ROOT)
            val contacts = appContext.contentResolver.query(uri, PROJECTION, null, null, SORT_ORDER, cancellation)
                ?.use { cursor ->
                    assembleContacts(rows(cursor, cancellation), { number ->
                        contactNumberKey(number) { PhoneNumberUtils.formatNumberToE164(it, country) }
                    })
                }.orEmpty()
            ContactsResult.ok(contacts)
        } catch (_: SecurityException) {
            ContactsResult.error(CONTACTS_NOT_ALLOWED)
        } catch (e: OperationCanceledException) {
            throw e
        } catch (_: Exception) {
            ContactsResult.error("could not read contacts")
        }
    }

    private fun rows(cursor: Cursor, cancellation: CancellationSignal): Sequence<ContactRow> = sequence {
        val idIdx = cursor.getColumnIndex(Phone.CONTACT_ID)
        val nameIdx = cursor.getColumnIndex(Phone.DISPLAY_NAME)
        val numberIdx = cursor.getColumnIndex(Phone.NUMBER)
        val typeIdx = cursor.getColumnIndex(Phone.TYPE)
        val labelIdx = cursor.getColumnIndex(Phone.LABEL)
        if (idIdx < 0 || nameIdx < 0 || numberIdx < 0) return@sequence

        val resources = appContext.resources
        while (true) {
            cancellation.throwIfCanceled()
            if (!cursor.moveToNext()) break
            if (cursor.isNull(idIdx)) continue
            val label = if (typeIdx >= 0 && !cursor.isNull(typeIdx)) {
                runCatching {
                    Phone.getTypeLabel(resources, cursor.getInt(typeIdx), cursor.getStringOrNull(labelIdx))?.toString()
                }.getOrNull()
            } else {
                null
            }
            yield(ContactRow(cursor.getLong(idIdx), cursor.getStringOrNull(nameIdx), cursor.getStringOrNull(numberIdx), label))
        }
    }

    private fun Cursor.getStringOrNull(index: Int): String? =
        if (index >= 0 && !isNull(index)) getString(index) else null

    private companion object {
        val SORT_ORDER = "${Phone.DISPLAY_NAME} COLLATE LOCALIZED, ${Phone.CONTACT_ID}, " +
            "${Phone.IS_SUPER_PRIMARY} DESC, ${Phone.IS_PRIMARY} DESC"
        val PROJECTION = arrayOf(Phone.CONTACT_ID, Phone.DISPLAY_NAME, Phone.NUMBER, Phone.TYPE, Phone.LABEL)
    }
}
