# Plan: control a phone call from anywhere on the PC

On 2026-11-29, all four council seats picked finishing the desktop phone-call controls.
The call strip and Decline and text work without a protocol change or a phone update.
The user chose hardware mute, saying "no need for mute, I can do it with a tap on the physical microphone".

## What the user gets

1. **The call follows you.** While a phone call is on (`LiveCall.phase === 'active'`) and the tab
   on screen is not Texts, a slim strip at the top of the tab shows who (name, else number, else
   "Hidden number"), the call's timer, and **End call**. Clicking the name opens Texts on
   the call. It uses the place the web-call strip uses today (`CALL_STRIP_HEIGHT`, the
   `callStrip` view); if the tab also has a web call of its own, the phone call's controls come
   first and the existing call/chats switch stays reachable.
2. **Decline and text.** The incoming-call popup (and the ringing notification, where buttons
   show) gets **Decline and text…** beside Decline and Answer. It declines the call; once the
   phone accepts the decline, Texts opens on the conversation with that number, or New text with
   the number filled in, with the cursor in the message box. If the phone refuses the decline
   (call waiting, see `docs/calls-plan.md`), nothing opens and the popup shows the refusal as
   Decline does today. A call with no number has no Decline and text.

## PC (desktop/)

- `main/index.ts`: the phone-call strip on other tabs; Decline and text wiring (decline, then on
  the phone's acceptance open Texts via the existing `openKey` / `openNewText` channels).
- `renderer/call-strip.*` shows the call and lets you end it. `renderer/call-popup.*` adds the
  Decline and text button. Both use the existing theme tokens.

## Proof

- The desktop smoke test uses a fake phone. It checks that the call strip shows the timer and
  End call on another tab, and that End call asks the phone to hang up.
- Decline and text opens Texts after the phone accepts the decline. The smoke test checks that a
  new caller's number is filled in and that a refused decline keeps the current tab selected.
