# Pilot lamps: design spec

While the auto-hiding dock is hidden, each service with something unread shows one small lit cap
on the window's bottom edge, in that service's colour, directly under where its tile sits when the
dock comes up. Nothing unread, nothing drawn.

Mockup: `mockup.html` (board: `board.png`). Measurements: `contrast.md`, produced by `measure.py`
from the PNGs.

## 1. Where they sit

- On the window's bottom edge, flush with it.
- Each lamp is centred on the horizontal centre of its service's **tile** (the 30px coloured
  square), as the dock is laid out right now: same order, same centring, same collapsed or
  icons-only state. Move the pointer to the edge and the tile's badge appears exactly above the lamp.
- Position is the main cue to which service it is; colour is the second. Discord, Proton Mail,
  Messenger and Streamroom are all blue-violet and cannot be told apart by colour at this size.
- Only lit lamps are drawn. There are no unlit sockets and no backing strip.
- Left edges land on whole pixels (`Math.round(centre - width / 2)`) so the 1px bezel stays sharp.

## 2. Size, shape, spacing

| Part | Value |
|---|---|
| Core, counted unread ("bar") | 20 × 4 px |
| Core, unread without a number ("nub") | 8 × 4 px |
| Corner radius | 2px on the two top corners, square at the bottom |
| Bezel | 1px around the top and sides (`box-shadow: 0 0 0 1px`) |
| Total height | 5px, CSS pixels |
| Spacing | Set by the dock: tiles are at least 42px apart, so lamps are at least 20px apart |

No glow, no gradient, no highlight. The row never needs more than 5px, which keeps it clear of a
composer: in the mockup the send button's lowest pixel is 10px above the edge.

## 3. Unread versus a count

No numerals: they cannot be read at 4px, and the tile's badge has the number one pointer-move away.
Two widths mirror the dock's own two badges:

- `Unread.kind === 'count'` → bar (20px). The dock shows a count pill.
- `Unread.kind === 'marker'` → nub (8px). The dock shows a dot (Discord's "• Discord").

A count going up changes nothing. A marker becoming a count (or back) changes the width over 160 ms.

## 4. Colour

Brand colour, not the theme accent. The lamp's whole job is to say which service; the tray and
title already say "something".

A lamp is two colours: a **core** and a **bezel** that contrast strongly with each other. Over a
page that matches the bezel, the core stands out; over a page that matches the core, the bezel
outlines it. That is what makes it readable over page content the app does not control.

| Theme | Core | Bezel (new token `--lamp-bezel`) |
|---|---|---|
| Daylight | the tile colour, unchanged | `#ffffff` (its `--surface`) |
| Bakelite | lit colour | `#0e0a08` (its `--strip`) |
| Switchboard | lit colour | `#070d0f` (its `--strip`) |
| Carbon | lit colour | `#000000` (its `--strip`) |
| Aubergine | lit colour | `#170e1f` (its `--strip`) |

Lit colour: the tile colour with OKLCH lightness raised to 0.70, hue kept, chroma reduced only as
far as sRGB needs. Use the fixed values below rather than computing in CSS, so every Chromium
draws the same thing.

| Service | Tile (Daylight lamp) | Lit (dark themes) |
|---|---|---|
| Texts | `#0E6B66` | `#5FAFA8` |
| Proton Mail | `#6D4AFF` | `#938DFF` |
| Discord | `#5865F2` | `#8194FF` |
| WhatsApp | `#15924F` | `#49B872` |
| Messenger | `#0866FF` | `#659CFF` |
| Streamroom | `#3D3670` | `#9995D8` |
| Gmail | `#C5221F` | `#FF6457` |

Proton Drive and Thunderbird never report unread, so they have no lamp. A new service's lit colour
follows the same rule and must reach 4.5:1 against all four dark bezels.

Carbon keeps brand colours: it is the theme where "the services' own logos are the only colour".

### Measured contrast (from pixels in the PNGs)

Core against bezel, all seven lamps: 6.77–7.87 Bakelite, 6.45–7.49 Aubergine, 6.72–7.81
Switchboard, 7.21–8.38 Carbon, 4.00–10.71 Daylight (4.00 is WhatsApp green on white).

"Stronger edge" is the better of core-against-page and bezel-against-page: the edge the eye uses.

| Theme | Page under the lamps | Core : page | Bezel : page | Stronger edge, worst lamp |
|---|---|---|---|---|
| Bakelite | dark (`#111b21`, `#202c33`) | 4.91–6.81 | 1.13–1.38 | 4.91 (Gmail) |
| Bakelite | light (`#ffffff`, `#f0f2f5`) | 2.23–2.80 | 17.57–19.71 | 17.57 |
| Bakelite | mid grey (`#8a8f93`, `#8f9498`) | 1.05–1.27 | 6.04–6.44 | 6.04 |
| Daylight | light | 3.56–9.55 | 1.00–1.12 | 3.56 (WhatsApp) |
| Daylight | dark | 1.33–3.58 | 14.29–17.46 | 14.29 |
| Daylight | mid grey | 1.30–3.50 | 3.06–3.27 | 3.06 |
| Aubergine | dark | 4.91–6.81 | 1.07–1.31 | 4.91 (Gmail) |
| Aubergine | light | 2.23–2.80 | 16.73–18.77 | 16.73 |

Switchboard and Carbon are in `contrast.md`; both are at or above Bakelite's figures.

Limit, calculated rather than measured: over a page whose brightness falls exactly between core and
bezel, the stronger edge drops to the square root of core-against-bezel: about 2.5:1 in the dark
themes and 2.0:1 for WhatsApp in Daylight (a page near `#b8b8b8`). The lamp is then still a
coloured shape with a thin outline, but below 3:1. Raising the lit lightness to 0.78 would lift the
dark themes to about 3:1, at the cost of four of the seven lamps turning the same pale periwinkle.
I chose identity over that corner case.

## 5. Motion

| Moment | Motion |
|---|---|
| A service gains unread while the lamps are showing | The cap rises from below the edge unlit (bezel colour) in 160 ms, `cubic-bezier(0.2, 0.8, 0.2, 1)`, then its core warms from the bezel colour to its own over 320 ms, linear. Once. |
| A service's unread clears | It sinks below the edge in 160 ms, `cubic-bezier(0.4, 0, 1, 1)`. |
| Marker ↔ count | Width 8 ↔ 20px over 160 ms, centre fixed. |
| The dock starts to rise (`data-raised` set) | All lamps sink in 110 ms, the dock's own fade-in time. |
| The dock has slid away (phase `hidden`) | All lamps rise in 180 ms, already lit. No warm-up. |
| App start, theme change, window resize | Lamps are simply there. No warm-up. |

Never a blink, pulse or loop, and nothing moves for a count going up. With
`prefers-reduced-motion: reduce` every change is instant (the existing rule in `tokens.css` covers it).

## 6. With the dock

Lamps show only when all of these hold:

- the dock auto-hides (`dockAlwaysShown: false`);
- its reveal phase is `hidden` or `revealing` (the 160 ms dwell before it rises);
- the active page is up and not in HTML fullscreen.

So: never with a pinned dock, never while the dock is raised, hiding or leaving, never over the
loading or failed cover, never over a fullscreen video, never over the Choose your apps page.

The floating islands stop 8px above the edge and the lamps occupy the bottom 5px, so the two never
overlap, even mid-handover.

### Click-through

The lamps take no input: `pointer-events: none`, no hover state, no tooltip, no cursor change, no
click action. They are not a second, smaller dock.

One fact the builder must design around. I have not tested it, but as far as I know Electron has
no per-view equivalent of `setIgnoreMouseEvents`: a `WebContentsView` takes the mouse over its
whole rectangle, even where it is transparent. So "click-through" is met by keeping that rectangle
negligible, not by passing clicks on:

- the view that draws the lamps is 5px tall and spans only from the first lit lamp to the last
  (22px wide for a single bar);
- the pointer inside it counts as the page's `edge` zone, so it starts the same 160 ms reveal the
  bottom 3px already do (`EDGE` in `shared/dock-edge.ts`);
- a click inside it does nothing.

The cost is a strip at most 5px tall on the very bottom edge that no longer reaches the page. If
that proves to matter, forward its mouse events to the service view with
`webContents.sendInputEvent`.

## 7. What lights a lamp

The lamp follows the tile's badge: lit exactly when the dock would show a count or a dot for that
service. That includes muted services (the tray lamp and title count them too) and the active
service. A hibernated, failed or phone-offline tab shows its state icon instead of a badge, so it
has no lamp. The phone island has no lamp.

## 8. Many unread services

At most seven lamps exist, one per service that can report unread, each in its own place. Nothing
stacks, merges or overflows, and there is no "+N".

- Narrow window: the dock drops names (`data-compact`, then `data-icons`) and the lamps close up
  with it. The mockup shows seven lamps in a 620px window.
- Narrower still, when the tab list scrolls: a lamp whose tile is scrolled out of sight is clamped
  to that end of the tab list and drawn as a nub, 4px from its neighbour.

## 9. Accessibility

- Decorative. The row is `aria-hidden="true"`, not focusable, not in the tab order, no role, no
  live region. Nothing is announced when a lamp lights.
- The information is already carried elsewhere: the window title and tray lamp (something is
  unread), each tab's `aria-label` and badge (which service, how many), and the services' own
  notifications. F6 still reaches the dock.
- Colour is not the only cue: position says which service and width says counted or not.
- No flashing; the only motion is one 480 ms entrance, removed under reduced motion.
- Forced colours: core `Highlight`, bezel `Canvas`.
- Lamps are sized in CSS pixels, so they scale with the display's zoom.

## 10. Notes for the builder

- The dock page already knows every tile's place even while lowered (the group is only translated
  and faded), so it can draw the lamps itself: one `div.lamps` at `bottom: 0`, each lamp positioned
  from its tile's `getBoundingClientRect()`. Re-place them wherever `fitNames()` runs and on each
  snapshot. Wait for `document.fonts.ready` as `fitNames` does: in the mockup, placing lamps before
  the font loaded put them 30px off.
- `layoutBar` (`main/bar.ts:46`) returns no dock rectangle when `!onScreen`. With a lamp lit it
  would return the lamp strip instead; the dock page reports the lit span alongside its size.
- Keep the view's rectangle until a sinking lamp has finished, as `leaving` does for the dock.
- Add `--lamp-bezel` to each theme block in `tokens.css` and the lit colour to `ServiceIcon`.

## 11. Decisions the user may want to overrule

1. Muted services still light a lamp (matches the badge and the tray). The alternative is no lamp
   for muted services.
2. The active service lights a lamp for its own unread (matches the badge). The alternative is to
   skip it, since its page is on screen.
3. Lit lightness 0.70 (distinct colours) rather than 0.78 (3:1 over every possible page).

## Files

| File | What |
|---|---|
| `board.png` | The whole design board, 1520 × 5390 |
| `bakelite-dark.png`, `bakelite-light.png` | Bakelite over a dark and a light chat page, 1440 × 240, true size |
| `daylight-light.png`, `daylight-dark.png` | Daylight over a light and a dark chat page |
| `aubergine-dark.png` | Aubergine, a dark theme with a coloured strip |
| `sheet.png` | All seven lamps, five themes, over light, dark and mid-grey pages; the measuring sheet |
| `contrast.md` | Every measured ratio |
| `mockup.html`, `services.js`, `render.sh`, `measure.py` | Sources. `render.sh` uses headless Chromium only |

## As built (2026-11-30)

The dock page draws the lamps, as §10 suggests (`desktop/src/renderer/lamps.ts` places them,
`main.ts` draws them). Where the build differs from or adds to the text above:

- **Core colour.** One rule paints every theme: `color-mix(in srgb, var(--lit) var(--lamp-lit),
  var(--brand))`, with a new token `--lamp-lit` (`0%` on Daylight, `100%` on the dark themes)
  beside `--lamp-bezel`. At 0% and 100% the mix is exactly the spec's hex values; the smoke test
  reads the core and bezel pixels back in Bakelite, Daylight and Aubergine.
- **Placement in window pixels.** The view moves between the dock's rectangle and the lamps'
  strip, so `DockFrame` now carries the view's `x` and a `lamps` flag. The group's window x is
  computed the way main centres the floating view (`groupLeft`), which a unit test checks against
  `layoutBar`.
- **Clamped nubs.** "4px from its neighbour" is measured bezel to bezel; the outermost bezel ends
  at the tab list's edge.
- **A click on the strip.** It does nothing, and it does not keep keyboard focus either: the press
  sends focus back to the page the way Escape does.
- **Choose your apps.** No lamps while it is open over the window.
