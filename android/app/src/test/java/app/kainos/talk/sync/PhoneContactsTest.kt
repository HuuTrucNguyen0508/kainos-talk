package app.kainos.talk.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure JVM tests for contact grouping, deduplication, ordering, and protocol limits (no Robolectric). */
class PhoneContactsTest {
    @Test
    fun groupsRowsByContactIdAndKeepsDistinctPeopleWithTheSameNameSeparate() {
        val rows = listOf(
            ContactRow(contactId = 2, name = "Marie Dupont", number = "06 12 34 56 78", label = "Mobile"),
            ContactRow(contactId = 2, name = "Marie Dupont", number = "+33 1 23 45 67 89", label = "Work"),
            ContactRow(contactId = 1, name = "Marc Été", number = "+33612345679", label = ""),
            ContactRow(contactId = 3, name = "Marie Dupont", number = "06 99 88 77 66", label = "Home"),
        )

        val result = assembleContacts(rows.asSequence())

        assertEquals(
            listOf(
                ContactEntry(
                    name = "Marc Été",
                    numbers = listOf(ContactNumber("+33612345679", null)),
                ),
                ContactEntry(
                    name = "Marie Dupont",
                    numbers = listOf(
                        ContactNumber("06 12 34 56 78", "Mobile"),
                        ContactNumber("+33 1 23 45 67 89", "Work"),
                    ),
                ),
                ContactEntry(
                    name = "Marie Dupont",
                    numbers = listOf(ContactNumber("06 99 88 77 66", "Home")),
                ),
            ),
            result,
        )
    }

    @Test
    fun deduplicatesSameNumberWrittenDifferentlyPerContact() {
        val rows = listOf(
            // Same number in 3 formats for contact 1: first formatting stays, missing label gets filled from duplicate.
            ContactRow(contactId = 1, name = "Alice", number = "06 12 34 56 78", label = null),
            ContactRow(contactId = 1, name = "Alice", number = "0612345678", label = "Mobile"),
            ContactRow(contactId = 1, name = "Alice", number = "06-12-34-56-78", label = "Work"),
            // Short numbers also dedupe when only their formatting differs.
            ContactRow(contactId = 1, name = "Alice", number = "36 31", label = "Office"),
            ContactRow(contactId = 1, name = "Alice", number = "3631", label = "Other"),
            // Different contact sharing the same number keeps its own copy.
            ContactRow(contactId = 2, name = "Bob", number = "06 12 34 56 78", label = "Home"),
        )

        val result = assembleContacts(rows.asSequence())

        assertEquals(
            listOf(
                ContactEntry(
                    name = "Alice",
                    numbers = listOf(
                        ContactNumber("06 12 34 56 78", "Mobile"),
                        ContactNumber("36 31", "Office"),
                    ),
                ),
                ContactEntry(
                    name = "Bob",
                    numbers = listOf(ContactNumber("06 12 34 56 78", "Home")),
                ),
            ),
            result,
        )
    }

    @Test
    fun dropsContactsWithoutNumbersOrNamesAndNormalisesBlankLabels() {
        val rows = listOf(
            ContactRow(contactId = 1, name = "No Number", number = null, label = "Mobile"),
            ContactRow(contactId = 1, name = "No Number", number = "   ", label = "Work"),
            ContactRow(contactId = 2, name = "   ", number = "06 11 22 33 44", label = "Mobile"),
            ContactRow(contactId = 3, name = null, number = "06 11 22 33 44", label = "   "),
            ContactRow(contactId = 3, name = "  Clara  ", number = "06 55 66 77 88", label = "  Work  "),
        )

        val result = assembleContacts(rows.asSequence())

        assertEquals(
            listOf(
                ContactEntry(
                    name = "Clara",
                    numbers = listOf(
                        ContactNumber("06 11 22 33 44", null),
                        ContactNumber("06 55 66 77 88", "Work"),
                    ),
                ),
            ),
            result,
        )
    }

    @Test
    fun cutsTo20ContactsAnd10UniqueNumbers() {
        val rows = mutableListOf<ContactRow>()
        // Simulate the provider grouping rows and sorting the 25 contacts by name.
        val names = (25 downTo 1).map { i ->
            val tag = i.toString().padStart(2, '0')
            if (i % 2 == 0) "person $tag" else "Person $tag"
        }
        names.forEachIndexed { idx, name ->
            rows += ContactRow(contactId = idx.toLong() + 1, name = name, number = "06 00 00 00 ${idx.toString().padStart(2, '0')}", label = null)
        }
        // Contact 1 ("Person 01", id = 25) gets duplicates plus 12 distinct numbers: dedupe happens before the 10-number cut.
        val firstId = 25L
        rows += ContactRow(contactId = firstId, name = "Person 01", number = "0600000024", label = "Dup of first")
        for (n in 1..12) {
            rows += ContactRow(
                contactId = firstId,
                name = "Person 01",
                number = "07 00 00 00 ${n.toString().padStart(2, '0')}",
                label = "L$n",
            )
            // Duplicate of each added number should not consume slots.
            rows += ContactRow(
                contactId = firstId,
                name = "Person 01",
                number = "07000000${n.toString().padStart(2, '0')}",
                label = "Dup $n",
            )
        }

        val result = assembleContacts(rows.asSequence().sortedBy { it.name.orEmpty().lowercase() })

        assertEquals(SyncProtocol.MAX_CONTACTS, result.size)
        assertEquals("Person 01", result.first().name)
        assertEquals("person 20", result.last().name)
        assertEquals(SyncProtocol.MAX_CONTACT_NUMBERS, result.first().numbers.size)
        assertEquals("06 00 00 00 24", result.first().numbers.first().number)
        assertEquals("Dup of first", result.first().numbers.first().label)
        assertEquals("07 00 00 00 09", result.first().numbers.last().number)
    }

    @Test
    fun keepsDistinctAreaCodesWithTheSameTrailingDigits() {
        val numbers = listOf("+1 212 555 0123", "+1 312 555 0123")
        val rows = numbers.map { ContactRow(1, "Alice", it, null) }

        assertEquals(numbers, assembleContacts(rows.asSequence()).single().numbers.map { it.number })
    }

    @Test
    fun dropsAnOverlongNumberWithoutChangingItsDigits() {
        val overlong = "+3361234567" + " ".repeat(29) + "8"
        assertEquals(emptyList<ContactEntry>(), assembleContacts(sequenceOf(ContactRow(1, "Alice", overlong, null))))
    }

    @Test
    fun truncatesLongFieldsWithoutSplittingSurrogatePairs() {
        val longName = "a".repeat(SyncProtocol.MAX_CONTACT_NAME - 1) + "😀"
        val number = "1".repeat(SyncProtocol.MAX_CONTACT_NUMBER)
        val longLabel = "l".repeat(SyncProtocol.MAX_CONTACT_LABEL - 1) + "📞"

        val result = assembleContacts(
            sequenceOf(ContactRow(contactId = 1, name = longName, number = number, label = longLabel)),
        )

        assertEquals(1, result.size)
        val contact = result.single()
        assertEquals(SyncProtocol.MAX_CONTACT_NAME - 1, contact.name.length)
        assertFalse(contact.name.last().isHighSurrogate())
        val entry = contact.numbers.single()
        assertEquals(SyncProtocol.MAX_CONTACT_NUMBER, entry.number.length)
        val label = entry.label!!
        assertEquals(SyncProtocol.MAX_CONTACT_LABEL - 1, label.length)
        assertFalse(label.last().isHighSurrogate())
        // Wire frame built from this result is valid and non-empty.
        val wire = SyncProtocol.contactsResult("c1", ContactsResult.ok(result))
        assertTrue(wire.contains(""""ok":true"""))
        assertNull(SyncProtocol.parse(wire))
    }

    @Test
    fun ordersAccentedNamesWhereTheLanguagePutsThem() {
        val rows = listOf("Zoé", "Émilie", "emma", "Élodie").mapIndexed { i, name -> ContactRow(i.toLong(), name, "06 00 00 00 0$i", null) }

        val names = assembleContacts(rows.asSequence(), locale = java.util.Locale.FRANCE).map { it.name }

        assertEquals(listOf("Élodie", "Émilie", "emma", "Zoé"), names)
    }

    @Test
    fun keepsANumberWithAnExtensionApartFromTheSameNumberWithout() {
        val e164 = { number: String -> "+33" + number.filter(Char::isDigit).drop(1) }

        assertEquals("+33123456789", contactNumberKey("01 23 45 67 89", e164))
        assertEquals(contactNumberKey("01 23 45 67 89", e164), contactNumberKey("+33 1 23 45 67 89") { "+33123456789" })
        for (withExtension in listOf("01 23 45 67 89 ext. 12", "01 23 45 67 89#12", "0123456789;ext=12")) {
            assertEquals("012345678912", contactNumberKey(withExtension, e164))
        }
        for (plain in listOf("0171/1234567", "06\u00a012\u202f34 56 78")) {
            assertEquals("a slash or non-breaking space is still a plain number", "E164", contactNumberKey(plain) { "E164" })
        }
        assertEquals("no E.164 form: all the digits", "0123456789", contactNumberKey("0123456789") { null })
    }
}
