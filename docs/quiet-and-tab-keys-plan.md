# Plan: unread and last-tab keys, and quiet mode

Status: chosen on 2026-11-29 from a council round. PC only: no protocol change and no Android
update. A later change will add unread lamps to the dock's hidden state; this one does not.

## What the user gets

1. **Ctrl+J opens the next unread tab** (Cmd+J on macOS): the first tab after the one on screen,
   in dock order and wrapping round, whose service has something unread (a count or a marker).
   Hidden and switched-off services have no tab, so they are never picked. The tab on screen comes
   last, so with nothing unread elsewhere the key stays put. Repeated presses walk through every
   unread tab.
2. **Ctrl+Tab flips to the tab shown before**, and pressing it again flips back. It uses Ctrl on
   every platform, since Cmd+Tab belongs to macOS. A tab that has since been hidden or switched
   off is not flipped to.
3. **The tray has Open next unread**, greyed out while nothing is unread. From the tray it also
   brings the window up.
4. **Quiet** holds back Kainos' desktop notifications: the tabs' own, texts, missed calls and the
   Proton Drive backup notices. The tray (and the Kainos mark's menu, for desktops without a tray)
   has **Quiet for 30 minutes**, **Quiet for 1 hour**, **Quiet until I turn it off** and, while
   quiet is on, a greyed line saying until when and **Turn off quiet**.
5. **Calls break through.** The phone's ringing call shows as before (its window or notification).
   A tab's notification shows if that tab rings for a call when it arrives, or starts to within
   1.5 s, since a call's notification and its ringtone come in either order.
6. **Screen sharing brings quiet.** While any tab, or a tab's call window, shares the screen
   (`getDisplayMedia`), Kainos is quiet. The share ending ends that quiet, unless the user's own
   is still on. **Turn off quiet** during a share lets notifications through until that share
   ends; the next share is quiet again.
7. **It shows.** The tray tooltip adds "Quiet until 14:30", "Quiet until you turn it off" or
   "Quiet while you share your screen". The dock puts a filled moon, in the mark's own colour, on
   the Kainos mark's lower corner, cut out of the mark by a ring of the island's colour; the
   mark's label says the same to screen readers, and turning quiet on or off is announced. The
   moon is filled so it is not mistaken for the outlined moon of a hibernating tab.
8. **It survives a restart.** A timed quiet lasts until its end time; "until I turn it off" lasts
   until turned off. The automatic quiet of a share is not saved.

Notices the user asked for themselves (a file received from the phone, text copied from it, a file
sent, Ring phone failing) still show during quiet, as they do while Texts is muted.

## Keys

Every app key is taken from all the pages, so each must be one the web apps leave alone.

- **Ctrl+Tab**: a browser never hands it to a page, so no web app relies on it.
- **Ctrl+J**: free in WhatsApp Web, Discord, Proton Mail, Messenger and Gmail, and it does nothing
  in a text field. The usual "next unread" keys are taken: Discord uses Alt+Shift+Up/Down for its
  own unread channels, WhatsApp Web uses Ctrl+Alt combinations, Discord's Ctrl+Shift+U uploads a
  file, and Ctrl+. opens the emoji picker under IBus on Linux.

On Hyprland, Thunderbird's native window receives the keys while it has focus. Ctrl+J marks
mail as junk and Ctrl+Tab switches Thunderbird tabs. Kainos shortcuts, including Ctrl+1–9,
need focus in Kainos.

## PC (desktop/)

- `main/tab-keys.ts`: pure `nextUnread(tabs, activeId, unreadOf)`, `previousAfterSwitch` and
  `flipTarget`.
- `main/shortcuts.ts`: `next-unread` (Ctrl/Cmd+J, by the letter) and `last-tab` (Ctrl+Tab).
- `main/quiet.ts`: pure quiet state. `UserQuiet` (timed with `endsAt`, or manual) is saved;
  `QuietState` adds `sharing` and `shareWaived`. `quietAt`, `withSharing`, `turnedOff`,
  `breaksThrough` and `silenced(kind, quiet)` (the one quiet check every notification goes
  through), `untilQuietEnds` for the end timer, and `quietLabel`.
- `main/app-state.ts`: `quiet?: UserQuiet`, parsed defensively and left out when off.
- `preload/service.ts`: `watchActivity` keeps the screen share's tracks apart from other captures
  and reports `Channel.screenShare` (true or false) as a share starts and stops; a track ended by
  the system's own Stop is seen at once, one stopped by the page on the next check (2 s).
- `main/service-runtime.ts`: `sharingScreen()`, from the page and from its call window, reset on
  navigation, crash, hibernate, wake and the call ending.
- `main/notifications.ts`: the host gives `quiet()` and `ringing(serviceId)`; a held page
  notification closes in the page as a muted one does. Events carry `quiet`.
- `main/index.ts`: the keys, the tray items, the quiet submenu in the dock options, the end
  timer, the tooltip, the snapshot's `quiet` label, and `render()` feeding the share state in.
  Texts, missed-call and backup notices go through `silenced()`; calls do not.
- `renderer/main.ts`, `renderer/styles.css`: the quiet moon on the mark, from the existing
  `--mark`, `--rail` and `--well` tokens.

## Proof

- Unit tests: `main/tab-keys.test.ts` (next unread, wrap, walk, skipping tabs not in the dock,
  flip and flip back), `main/shortcuts.test.ts` (the two keys and what does not trigger them),
  `main/quiet.test.ts` (end times, what breaks through, share start and stop driving quiet, Turn
  off during a share, labels, parsing), `main/notifications.test.ts` (held, ringing, ringing
  within the grace, quiet ending in the grace), `main/app-state.test.ts` (save and restore), and
  `renderer/tokens.test.ts` (the moon on the island and on the hovered mark, in every theme).
- Off-screen smoke test, section `quiet` (`KAINOS_SMOKE_ONLY=quiet` runs it alone): on a profile
  with Texts and a local Streamroom stand-in and the fake phone, Ctrl+J and Ctrl+Tab switch tabs
  from the dock and from inside a page; the tray menu's items; Open next unread opens and greys
  out; quiet's tooltip, moon, label and saved end; a tab's notification, a text and a missed call
  held back during quiet while a ringing phone call and a ringing tab's notification show; a
  stand-in screen share (the page's own frame) turning quiet on and its end turning it off; and
  "until I turn it off" kept across a restart. Screenshots of the moon in Bakelite and Daylight
  land in `desktop/.verify/quiet-mark-*.png`.
