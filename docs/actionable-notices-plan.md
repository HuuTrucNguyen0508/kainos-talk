# Plan: notifications you can act on

Status: chosen on 2026-11-29. The user asked for "a council round for the next feature"; Copy code
was the pick of three seats and a missed-call notice was raised by three, and the user chose
"Actionable notices". PC only: no protocol change and no phone update.

## What the user gets

- **Copy code.** The desktop notification for a new text that holds a verification code (the same
  detection the Texts page uses for its copy chip) gets a **Copy 123 456** button. It puts the code
  on the clipboard the way Texts' chip does (not sent back to the phone as a clipboard change).
  Clicking the notification still opens the conversation.
- **Missed calls.** A call the phone logs as missed raises a notification "Missed call from …"
  with **Call back** and **Text back**:
  - Call back dials that number from the PC, as the Calls list does.
  - Text back opens the conversation with that number if there is one, else New text with the
    number filled in.
  - Clicking the notification opens Texts on the Calls list.
  - A call with no number (private) gets the notification without the two buttons.
- Both follow the existing rule: no notification while Texts is muted. Where the notification
  daemon shows no buttons, a click still does the useful thing.

## When a missed call is notified

The phone sends its whole call log (`callLog` frame, up to 100 entries, each with a stable `id`
and a `kind`: incoming, outgoing, missed or declined) on connect and on every change. The PC
notifies an entry only when all hold:

- its `kind` is `missed` (declined and answered calls are never notified);
- its `id` was not in the call log the PC held before this frame, and not already notified since
  Kainos started (kept in memory);
- it is recent: `timeMs` within the last 15 minutes, so reconnecting or starting Kainos doesn't
  replay old misses.

Several new misses in one frame raise one notification each, newest first, at most 3.

## PC (desktop/)

- `shared/`: move `findCode`/`groupCode` out of `renderer/texts.ts` (with their tests) so main can
  use them; the renderer imports them from `shared/`.
- `main/index.ts`: `notifyFromInbox` takes the message text and adds the Copy action when a code is
  found; a missed-call notifier fed by `sms-sync` (an `onMissedCall`-style hook or a pure
  "which entries are new misses" function over the old and new logs, unit tested).
- `main/sms-sync.ts`: expose what main needs, nothing stored to disk.
- Smoke test: a text with a code raises a notification with the Copy action, and the action puts
  the code on the clipboard; the fake phone's call log gaining a recent missed entry raises one
  missed-call notification with Call back and Text back, an old or repeated entry raises none.

## Proof

- Unit tests for the moved code detection and the new-miss selection (recency, repeats, kinds,
  replay on reconnect, the cap).
- The smoke test above, and the existing suites.
- On the PC: a verification text shows Copy; a missed call shows Call back and Text back.
