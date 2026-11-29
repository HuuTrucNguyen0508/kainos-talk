# Plan: pick a person by name on the PC

Status: chosen on 2026-11-29. The user asked for "a council round for the next feature"; three of
four seats (Opus, Fable, Astra) picked this, and the user chose "Contacts". It is additive on
protocol 7's capabilities: no version bump, so an older phone or PC simply doesn't offer it.

## What the user gets

- In **New text** and **Call a number**, the field takes a name as well as a number. Typing
  "mar" lists the phone's matching contacts, each number on its own line with its label
  ("Marie Dupont · Mobile · 06 12 34 56 78"). Picking one fills in that number; the person's name
  shows beside the field until the number is edited. Typing a raw number works as it does today.
- The exact number is always shown before calling or sending, so two people with the same name
  can't be confused.
- With an older phone, no link, or Contacts not allowed on the phone, the field is a number field
  as today; for the last case a short hint says to allow Contacts on the phone.
- The address book never leaves the phone as a whole: the PC asks for one search at a time and
  keeps only the answer on screen. Nothing about contacts is written to disk or logged on the PC.

## Frames (capability `contacts`)

Both sides add `contacts` to their caps. The PC sends `findContacts` only to a phone with
`contacts`; the phone answers only a paired, connected PC with `contacts`. Vectors:
`contactsFrames` and `invalidContactsFrames` in `protocol/sms-sync-vectors.json`.

- PC → phone `findContacts` `{ id, query }`: `id` a string of 1 to 100 chars; `query` a string of
  1 to 100 chars with at least one non-space character (the PC trims it before sending).
- phone → PC `contactsResult` `{ id, ok, error, contacts }`:
  - `contacts`: at most 20, ordered by name (case-insensitive). Each is
    `{ name, numbers }`: `name` 1 to 200 chars; `numbers` 1 to 10 entries `{ number, label }`,
    `number` 1 to 40 chars as stored on the phone, `label` 1 to 40 chars or null ("Mobile",
    "Work", a custom label…). A contact without a number is left out. Numbers that are the same
    number written differently appear once.
  - Success: `ok` true, `error` null. Failure: `ok` false, `error` 1 to 200 chars and short and
    plain, `contacts` empty. The error for missing permission is exactly
    `"contacts not allowed"`, which the PC recognises to show its hint.
- A malformed `findContacts` or `contactsResult` closes the link, like every other known frame.
- The phone runs one search at a time and answers only the newest: a `findContacts` that a newer
  one replaces gets no answer. The PC ends it itself as soon as it sends the newer one, and drops
  any answer for it that still arrives.

## Phone (android/)

- `sync/SyncProtocol.kt`: the `contacts` cap and the two frames, vector tests.
- A `PhoneContacts` reader: `ContactsContract.CommonDataKinds.Phone.CONTENT_FILTER_URI` with the
  query (Android matches names, nicknames and numbers), grouped by contact, labels from
  `Phone.getTypeLabel`, cut to the limits above. Numbers are deduplicated per contact by their
  region-aware E.164 form (so `06 12 34 56 78` and `+33 6 12 34 56 78` merge), or by all their
  digits when they carry an extension or have no E.164 form; a number over 40 chars is left out,
  never cut. Names are ordered in the phone's language, ignoring case but not accents. Grouping,
  ordering, dedupe and limits are pure and tested on the JVM.
- `SyncClient.kt`: answer `findContacts` off the main thread; `"contacts not allowed"` when
  READ_CONTACTS is not granted. No new permission (READ_CONTACTS is already asked on Connect to PC)
  and no new UI.

## PC (desktop/)

- `shared/sync-protocol.ts`: `contacts` in `Capability`/`PC_CAPS`, the two frames, vector tests.
- `main/sms-sync.ts`: `findContacts(query)` → `Promise<ContactsResult>` as a request with the
  reply timeout; `canFindContacts` in the phone state. Results are returned, never stored.
- `renderer/inbox.ts`: a type-ahead on the New text and Call a number fields (a `/frontend-design`
  pass first, Bakelite/Daylight tokens): debounced search, a listbox under the field with keyboard
  (arrows, Enter, Escape) and mouse, stale answers dropped, the chosen name shown beside the field.
  Sending and calling still go through the existing number checks.
- Smoke test: the fake phone answers `findContacts`; typing a name lists it, picking fills the
  number, and the text goes to that number.

## Proof

- Both apps' unit tests run the vectors; desktop sync tests cover the round trip, the error, a
  timeout and a phone without the cap; Android tests cover grouping, dedupe, ordering and limits.
- The interop test and the smoke test pass.
- On a real phone: type a contact's name on the PC, pick a number, send a text and place a call.
