# Plan: browse the phone's files from the PC

Status: chosen on 2026-11-29. The user's words: "Start the phone file browsing feature", and, asked
how much of the phone the PC should see, "Folders you pick". It is the fourth KDE Connect feature
(see `share-clipboard-plan.md`), and the first one built on protocol 7's capabilities: no version
bump, so an older phone or PC simply doesn't offer it.

## What the user gets

- **On the phone,** Connect to PC gains **Folders the PC can open**: Add folder (Android's folder
  picker; DCIM/Camera, Documents, Kainos files…), and Remove on each. Nothing is shared until a
  folder is added. Android doesn't let the picker choose the storage root or Download itself.
- **On the PC,** the phone island's menu gains **Browse phone files…** (only for a connected phone
  with the `files` capability). It opens a **Phone files** window: the shared folders, then their
  contents with folders first; a path to go back up; name, size and date per file; and
  **Download** for one or more files. Downloads go to the folder already chosen for phone files
  (Folder for phone files, default ~/Downloads), through the same transfer as Share does, with its
  progress, cancel and "Received" notification. The window can open where the file landed.
- Read-only in this first version: no upload into a folder (Send files to phone… already sends),
  no delete, rename, move or thumbnails.

## Frames (capability `files`)

Both sides add `files` to their caps. The PC sends `browse` and `fetch` only to a phone with
`files`; the phone answers only a PC with `files`. Vectors: `filesFrames` and
`invalidFilesFrames` in `protocol/sms-sync-vectors.json`.

Request IDs are 1 to 100 characters.

- PC → phone `browse` `{ id, ref: string | null, offset: integer 0..2^31−1 }`. `ref` null lists the
  shared folders. Otherwise `ref` is one the phone handed out (opaque to the PC, 1 to 1000 chars).
- phone → PC `browseResult` `{ id, ok, error: string | null, path: string[], parent: string | null,
  entries, total }`:
  - `entries`: at most 500 from `offset`, folders first (by name, case-insensitive), then files
    by modification time newest first (files with no time last, ties by name). Each is
    `{ ref, name, dir, size: integer ≥ 0 | null (null for a folder), mtimeMs: integer ≥ 0 | null,
    mime: string | null }`. `name` is 1 to 255 chars with no `/` or NUL. The phone sends null for
    sizes outside 0..2^53−1 and times outside 0..8,640,000,000,000,000 ms.
  - `path`: the folder names from the shared folder down to this one (empty at the top); `parent`:
    the ref to go up, null at a shared folder (whose parent is the top list) and at the top.
  - `total`: how many entries the folder has in all, for "showing 500 of 1 234" and paging.
  - Offset 0 reads the folder again. Later pages of the most recent folder use the same sorted
    listing for up to five minutes, so edits and new files do not shift entries between pages.
    Reopen the folder to see changes. Each page still checks access to the folder.
  - Failure: `ok` false, `error` short and plain (e.g. "folder no longer shared"), other fields
    empty.
- PC → phone `fetch` `{ id, ref }`. The phone validates the ref and immediately answers
  `replyResult`. It queues each accepted fetch and rechecks the share before opening the file.
  Fetches stream one at a time using the existing transfer. The phone puts the fetch request ID
  in `fileOffer.fetch`, separate from the transfer's own `id`. Ordinary shares omit `fetch`.
- Phone → PC `fetchFailed` `{ id, error }` reports a failure after successful acknowledgement
  and before a file offer. `id` is the fetch request ID and `error` has 1 to 100 characters.
  Failures after an offer use the existing transfer frames.

### Refs and safety (phone)

- A shared folder is a persisted SAF tree URI. The phone keeps a list `{ rootId, name, treeUri }`
  (`rootId` short and stable, e.g. `r1`). A ref is `<rootId>:<documentId>`.
- Every `browse`/`fetch` resolves the ref with `DocumentsContract.buildDocumentUriUsingTree(treeUri,
  documentId)` for that root only. The documents provider refuses a document outside the tree; the
  phone also checks `DocumentsContract.isChildDocument` (or the document is the tree's own root)
  and answers `error` otherwise. A ref for a removed folder, or a folder whose permission Android
  revoked, answers "folder no longer shared". Revocation removes the share record when detected.
  Every browse checks that the share root is still a directory. Fetches refuse the root and any
  other directory.
- Only the paired, connected PC can ask; nothing is browsable over a pairing connection.

## PC (desktop/)

- `shared/sync-protocol.ts`: `files` in `Capability`/`PC_CAPS`, the file browsing frames and vector tests.
- `main/sms-sync.ts`: `browse(ref, offset)` → `Promise<BrowseResult>` with the reply timeout. A download
  starts with `fetch(ref, id)` and waits for its transfer, an error or the end of the link.
  Link loss or replacement fails pending rows. Forgetting or replacing the paired phone clears
  the rows and returns the window to Shared folders.
- A **Phone files** window (own `BrowserWindow` like `server-dialog.ts` / the apps page; preload
  with named IPC only; sandboxed, context-isolated), themed like the rest (Bakelite/Daylight
  tokens). Opened from `openPhoneMenu` in `main/index.ts`. A `/frontend-design` pass first.
- Smoke test: the fake phone shares a folder; the window lists it, opens a subfolder, pages, and
  downloads a file that lands in the receive folder.

## Phone (android/)

- `sync/SyncProtocol.kt`: the frames, `files` cap, vector tests.
- A `SharedFolders` store (persisted tree URIs, add/remove, takes and releases the persistable
  read permission) and a `PhoneFiles` reader (list a ref with paging and sorting; open a ref's
  stream for `fetch`), kept testable on the JVM where it can be (pure sorting/paging/ref parsing).
- `SyncClient.kt`: answer `browse`/`fetch` for a PC with `files`; send fetched files through the
  existing outgoing transfer.
- Connect to PC: the Folders the PC can open section (Compose; follows the app's existing style).

## Proof

- Both apps' unit tests run the vectors; the desktop sync tests cover browse/fetch round trips,
  errors and timeouts; the Android tests cover ref parsing, a ref outside its tree being refused,
  paging and sorting.
- The interop test (phone client against the real PC server) and the smoke test pass.
- On a real phone: add DCIM/Camera, browse it from the PC, download a photo.
