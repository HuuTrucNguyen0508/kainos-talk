# Plan: protocol 7 (pairing commitment, additive frames, battery, Ring phone)

Status: chosen on 2026-11-29. The user's words: "Start protocol 7 with battery and ring phone",
and, asked whether to include the pairing fix, "Include it". `SYNC_VERSION` goes 6 → 7, so the
phone and the PC update together this one last time: from 7 on, new frames are additive.

## What the user gets

- The dock's phone island shows the phone's battery (level, charging), and its menu has
  **Ring phone**: the phone rings loudly even on silent, until **Stop** is tapped on the phone
  or 30 seconds pass. If Do not disturb blocks alarms, the phone posts a notification and the PC
  shows the error.
- First pairing can no longer be steered by a device in the middle (see Pairing).
- Later features no longer cut the link with a phone or PC that doesn't know them yet.

Existing pairings survive: nothing stored on either side changes. A 6 phone and a 7 PC (or the
reverse) see the usual "different versions, update both" refusal.

## Frames

Vectors: `protocol/sms-sync-vectors.json` (`pairingCommit`, `protocol7Frames`,
`invalidProtocol7Frames`, `unknownFrames`). Both apps' tests run them.

### Version and capabilities

- `MIN_SYNC_VERSION = 7`, `SYNC_VERSION = 7`. The PC accepts a `hello` or `pair` whose `v` is at
  least 7, newer included (a newer phone talks down to it). The phone accepts a `welcome` whose
  `v` is at least 7. Below 7, the existing `denied` / `reason: "version"` path (an old `welcome`
  has no `v`: the phone treats it as 6 and shows the update message).
- `hello` gains `caps`: array of at most 20 strings, each 1 to 40 chars. Optional when parsing
  (an old phone's hello must still parse, so the PC can answer `version`); a 7 phone always
  sends it. `welcome` gains `v` (the PC's version) and `caps`, built the same way.
- Capabilities in 7: the phone sends `["battery","ring"]`, the PC sends `["battery","ring"]`.
  A side uses a feature only when the other lists it: the PC offers Ring phone only to a phone
  with `ring`; the phone sends `battery` only to a PC with `battery`.
- **Unknown frame types are ignored, both ways.** A frame whose `t` neither side knows is dropped
  without closing the connection (`unknownFrames`). A frame of a *known* type that fails its
  checks still closes it, as now (`invalidProtocol7Frames`). The PC already ignores mail and
  other-app chats from old phones as `ignored`; unknown types join that path. The phone already
  ignores unknown types.

### Pairing (the commitment)

Today the phone sends its nonce, the PC answers with its own, and both hash fingerprints and
nonces into the 6-digit code. A device in the middle answers last on the phone's side, so it can
try about a million nonces until both screens show the same code. In 7 the phone commits first:

1. phone → PC `pair` `{ "t":"pair", "v":7, "device", "commit" }`, where `commit` is the
   lower-case hex SHA-256 of the phone's nonce (its UTF-8 bytes; the nonce is 16 random bytes,
   base64). An old `pair` (`v` < 7, with `nonce` and no `commit`) still parses, only to be
   answered `denied` / `version`. A `pair` with `v` ≥ 7 and no valid `commit` is invalid.
2. PC → phone `pairCode` `{ "nonce": pcNonce }` (unchanged). The PC shows nothing yet.
3. phone → PC `pairNonce` `{ "t":"pairNonce", "nonce" }`, sent only after `pairCode` arrived.
   The PC checks `sha256hex(nonce) == commit` (constant-time); a mismatch, or a `pairNonce`
   before `pairCode` was sent, ends pairing with `pairRefused`. Only then does the PC compute the
   code and show the pairing screen. The phone computes and shows the code after sending it.
4. The rest is unchanged: `pairingCode(pcFp, phoneFp, phoneNonce, pcNonce)` (same formula and
   vectors), Connect on the PC, Codes match on the phone, `pairConfirm`, `paired`.

The middle device must now fix its nonce toward the phone before it learns the phone's, and
commit toward the PC before it learns the PC's: both codes are out of its hands (one in a
million). Pairing's other rules stay: Wi-Fi only (no `pair` from a tailnet address), the paired
phone or Connect another phone, the 2-minute timeout.

### Battery

phone → PC `{ "t":"battery", "level": 0..100 integer, "charging": boolean }`. The phone sends it
right after `welcome` (to a PC with `battery`) and again whenever the level or charging changes
(Android's sticky `ACTION_BATTERY_CHANGED`, registered while connected; no new permission). The
PC keeps it in memory with the connection and drops it when the link closes.

### Ring phone

PC → phone `{ "t":"ring", "id" }`; the phone answers `replyResult` (`ok`, or `error`) as for
replies and dials. The phone plays the default alarm sound (fallback: ringtone) with
`AudioAttributes.USAGE_ALARM` on the alarm stream at full volume (restoring the volume after),
shows a high-priority notification "Ringing from <PC name>" with **Stop**, and stops on Stop,
after 30 s, or when another `ring` arrives (restarting the 30 s). Ringing must work with the
screen off and no Kainos screen open. Playback starts after Android promotes the short-lived
`mediaPlayback` service. If Android refuses the service, the app tries to play in its own process.
The phone saves the original alarm volume before raising it and restores it on stop. If the
process dies while ringing, the app tries to restore the volume on startup and before the next
ring. With notifications off, the alarm can still ring for 30 s.

## PC (desktop/)

- `shared/sync-protocol.ts`: versions, caps, `pair` commit + old-pair parsing, `pairNonce`,
  `battery`, `ring`, unknown → ignored; `sha256hex` commitment helper; vector tests.
- `main/sms-sync.ts`: pairing waits for `pairNonce` and checks it; version range; caps from
  `hello`; battery in state; `ring()` as a request with the reply timeout.
- `shared/sms.ts`, `shared/ipc.ts`: phone state gains `battery: { level, charging } | null` and
  `canRing: boolean`.
- Dock phone island (`renderer/main.ts`, `styles.css`) shows the battery; its menu
  (`main/index.ts` `openPhoneMenu`) gains Ring phone. A `/frontend-design` pass first.
- `test/fake-phone.ts`, unit tests, and the off-screen smoke test speak 7.

## Phone (android/)

- `sync/SyncProtocol.kt`: the same frames, commitment helper, vector tests.
- `sync/SyncClient.kt`: pairing sends the commit, then the nonce after `pairCode`; sends `caps`;
  reads `welcome.v`/`caps`; battery receiver while connected to a PC with `battery`; handles
  `ring`.
- A small `PhoneRinger` (play, stop, 30 s timer, notification with Stop) and its notification
  channel.

## Proof

- Both apps' unit tests run the new vectors.
- Desktop: pairing tests drive the fake phone through commit → pairCode → pairNonce, including a
  wrong nonce and an early nonce; an unknown frame keeps the link; battery and ring round trips;
  the smoke test checks the island's battery and the menu's Ring phone.
- Phone: `SyncProtocolTest` vectors; a JVM test for the ringer's timing logic if it can be kept
  pure; a real-device check on the phone after both update (battery on the PC, ring with alarms
  allowed, and an error with alarms blocked).
