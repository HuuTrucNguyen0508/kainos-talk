# Kainos Talk desktop

Electron shell that hosts Proton Mail, Discord, WhatsApp, Messenger, Streamroom, Gmail and Proton Drive in one
window, plus a Thunderbird tab and a Texts page for the phone's texts and calls, each switched on or off on Choose
your apps. A dock that slides up from the bottom of the window switches between them; each
service runs in its own `WebContentsView` with its own persistent login (`persist:service-<id>`).
The websites that are on load at startup. In the background they sleep and keep notifying, or
hibernate after a while, as each one's **In the background** choice says (see **In the background**);
Streamroom starts hibernated, and opens the Streamroom server picked in its menu.

## Commands

Run from the repository root or from this folder.

```sh
pnpm install                     # also downloads the Electron binary
pnpm --filter desktop start      # build, then open the app
pnpm --filter desktop build      # bundle into desktop/dist
pnpm --filter desktop test       # unit tests (node:test)
pnpm --filter desktop test:browser  # pairing and Proton fixtures in headless Playwright Chromium
pnpm --filter desktop typecheck
pnpm --filter desktop smoke      # off-screen end-to-end check against the live services
pnpm --filter desktop install-launcher  # add Kainos Talk to your app launcher (this user)
```

`install-launcher` writes `kainos-talk.desktop` and the icon under `~/.local/share`. The entry runs
`bin/kainos-talk` from this checkout, which rebuilds when the source is newer than the build and
then starts Electron, so the launcher always opens the current code. The window's class (Wayland
app id) is `kainos-talk`. Run it again if the checkout moves.

`smoke` never shows a window, opens a browser or touches your tray or notifications: Electron runs
on the headless Ozone platform with no `DISPLAY` or `WAYLAND_DISPLAY`, on a private D-Bus session
whose config lists no service directories (so nothing, such as your notification daemon, can be
activated on it). Its only tray host and notification server is `test/fake-desktop-host.py`,
which the test reads to check that notifications arrive. Outside links are reported instead of
opened (`KAINOS_BLOCK_EXTERNAL=1`). It needs `dbus-daemon`, `dbus-send` and Python 3 with
PyGObject, plus network access. Screenshots go to `.verify/` (git-ignored), or to
`KAINOS_VERIFY_DIR` when set.

## Phone and commands

Press **Ctrl+Shift+P** in Kainos Talk or choose **Commands…** from the tray or dock menu.
Search enabled apps, actions and the 50 most recent text conversations by name. Use the arrow
keys and Enter, or click a result. Escape clears a search, then closes the window.

Click the phone on the dock to pair it or open its controls. Right-click for the shortcut menu.
**Copy from PC to phone** sends newly copied text automatically while connected. It starts off for
each new pairing. Existing pairings keep the saved setting. The Android **Send clipboard to PC**
tile still works independently.

**Catch up** groups notifications held during Quiet by website, text conversation and missed
calls. Backup notices go under Proton Drive. Muted services stay out. When Quiet ends, a single
notice offers to open the list. You can also open it from the tray or dock menu. Opening a row
removes it. **Dismiss all** leaves the apps’ unread counts alone. Kainos keeps only counts and
destinations for the latest 100 groups in memory. Quitting clears them.

## Settings, accounts and search

Press **Ctrl+,** or choose **Settings…** in the dock or tray. Preview the five themes,
keep the dock visible, choose whether to start at login, and adjust notifications and
phone sharing. **Reduce motion** takes effect across Kainos immediately. Kainos also
honours your system's reduced motion preference. Websites control their own animations.

Under **General**, select **Manage…** to [add another account](../docs/accounts.md)
for Gmail, Proton Mail, Discord, WhatsApp or Messenger. Each numbered tab has its own
login, notifications and background activity.

Press **Ctrl+Shift+F** to [search synced texts and loaded web pages](../docs/unified-search.md).
Search shows the newest matching text in each conversation and a match count for each
open account. It skips sleeping tabs whose pages have closed and native apps such as
Thunderbird. The search window keeps no history. Use each website’s search for older
messages it has yet to load.

## Outside the window

On Wayland, including Hyprland, assign shortcuts in your desktop settings using the commands
below. On Windows and X11 you can also turn on **Global shortcuts** in Commands for Ctrl+Alt+P
to open Commands and Ctrl+Alt+J to open the next unread tab. If either registration fails,
Kainos leaves both off. Use the path to your AppImage, installed executable or
`desktop/bin/kainos-talk` in place of `kainos-talk`.

```sh
kainos-talk --commands
kainos-talk --next-unread
kainos-talk --open texts
kainos-talk --open discord
```

`--open` accepts an enabled service ID. Other examples include `whatsapp`, `proton-mail` and
`proton-drive`. A second launch sends the action to the running window.

## Layout

| Path | What it does |
|---|---|
| `src/shared/services.ts` | The service registry. Add a service by adding one entry. |
| `src/shared/unread.ts` | Unread parsing from page titles, totals, badge and window-title labels. |
| `src/main/index.ts` | Window, tray, menus, shortcuts, saved state, dock IPC. |
| `src/main/bar.ts` | Layout: the page under the floating dock, or above the always-shown dock's strip. |
| `src/main/dock-reveal.ts` | When the auto-hiding dock shows: a small state machine fed by the pointer, keyboard, menus and tab drags. |
| `src/shared/dock-order.ts` | The dock's service order and hidden services: loading them, moving a tab, where a dragged tab lands. |
| `src/shared/theme.ts` | The colour themes: ids, menu names, and each one's page colour, which main paints behind the pages. |
| `src/preload/theme.ts` | Keeps `data-theme` on the dock and Texts pages' root on the picked theme. |
| `src/preload/bottom-edge.ts` | Reports the pointer at a page's bottom edge, or leaving the window through it, for the dock. |
| `src/renderer/inbox.ts` | The Texts page (service id `inbox`): the phone's SMS and RCS conversations, threads, replies, new texts. |
| `src/main/sms-sync.ts` | Phone sync server: TLS, pairing, the phone's texts and calls, replies, battery, Ring phone, contacts search, file lists. Protocol in `src/shared/sync-protocol.ts`. |
| `src/main/call-popup.ts` | The incoming-call window (Answer, Decline, Decline and text…), shown while Kainos is the window in use. |
| `src/main/call-tab.ts` | Which tab a phone call opens: ringing before connected. |
| `src/main/call-audio.ts` | Connects the phone's Bluetooth hands-free audio through BlueZ (Linux), so call sound plays on the PC. |
| `src/main/missed-calls.ts` | Which missed calls raise a notification: the last 15 minutes, at most 3 at a time. |
| `src/main/media-pause.ts` | Pauses playing media (MPRIS, Linux) while a phone call rings or is on, and resumes it after. |
| `src/shared/code.ts` | Finds a one-time code in a text, for **Copy code**. |
| `src/main/clipboard-sync.ts` | Sends text copied on the PC to the phone (wl-clipboard on Wayland). |
| `src/main/file-transfer.ts` | Files between the PC and the phone over the sync connection, one at a time each way. |
| `src/main/phone-files.ts` | The Phone files window (`src/renderer/phone-files.ts`): browse the phone's shared folders and download from them. |
| `src/main/phone-downloads.ts` | The state of each download in the Phone files window. |
| `src/main/drive-backup.ts` | Proton Drive backup of chosen folders, through Proton's own CLI. |
| `src/main/mdns.ts` | Announces the sync server: Avahi over D-Bus, or an in-app responder; LAN interfaces only. |
| `test/fake-phone.ts` | A protocol-speaking stand-in for the phone, used by the unit and smoke tests. |
| `src/main/service-runtime.ts` | One service view: session, user agent, permissions, navigation rules, load status. |
| `src/main/away.ts` | In the background: when a page out of sight sleeps, and when one set to hibernate closes. |
| `src/main/navigation.ts` | Which links stay in a service, open as a popup, open in a service that claims them (Streamroom), or go to the system browser. |
| `src/shared/streamroom.ts` | Streamroom's servers: reading an address, the saved choice, and the service pointed at it. |
| `src/main/service-recovery.ts` | Self-healing tabs: retries after a network error, the online watch, reload once after a crash. |
| `src/main/service-status.ts` | Reduces a page's load events to its tab's status. |
| `src/main/quiet.ts` | Quiet: your own timed or manual quiet, and the quiet that comes on while a tab shares the screen. |
| `src/main/tab-keys.ts`, `src/main/shortcuts.ts` | Which tab Ctrl+J and Ctrl+Tab open, and which keys are the app's shortcuts. |
| `src/renderer/lamps.ts` | Which pilot lamps light, and where, while the dock is hidden. |
| `src/main/native-window.ts`, `src/main/hyprland.ts` | Thunderbird's window placed over its tab on Hyprland, through Hyprland's sockets. |
| `src/main/login-item.ts` | Start at login: the autostart file on Linux, the login item elsewhere. |
| `src/main/wayland-session.ts` | Restarts once on Wayland when a login service left `XDG_SESSION_TYPE` unset. |
| `src/main/app-state.ts` | The saved state: its shape, loading and saving. |
| `src/main/apps-page.ts` | Choose your apps (`src/renderer/apps.ts`, `src/preload/apps.ts`): every service with a switch. |
| `src/main/server-dialog.ts` | The Add a Streamroom address window (`src/renderer/server.ts`, `src/preload/server.ts`). |
| `src/main/screen-share.ts` | Screen sharing for a call app (Discord, Messenger, Streamroom): the system's picker, or a menu of screens and windows. |
| `src/main/permissions.ts` | Notifications and mic/camera for the service's own origin, plus screen sharing and speaker choice for a call app; everything else denied. |
| `src/main/notifications.ts` | Turns page notifications into native ones; mute and click-to-focus. |
| `src/preload/app.ts` | The dock page's only API, `window.kainos`. |
| `src/preload/service.ts` | Routes each page's `Notification` calls through the app (see below). |
| `src/main/vencord.ts` | Unpacks the pinned Vencord build shipped with the app and loads it into Discord's session. |
| `src/renderer/` | The dock page (the floating islands or the strip, plus the loading and failed notices over the whole window) and the Texts page: plain TypeScript and CSS, no framework. `tokens.css` holds the five colour themes, one block each (`src/shared/theme.ts` lists them for main). |

## Behaviour notes

- **Browser identity.** Every service sees stock Chrome's user agent for this platform
  (`Chrome/<major>.0.0.0`, no Electron token). WhatsApp Web refuses anything else.
- **HDR screens (Linux).** Chromium's Wayland colour management is turned off
  (`--disable-features=WaylandWpColorManagerV1`). With it on, Hyprland's HDR mode showed the
  whole window greyish, with raised blacks and faded colours, while other windows looked right;
  screenshots looked normal. Without it the window is plain SDR and converted like the others.
- **Notifications.** Electron gives the main process no hook into a page's notifications, so
  the service preload replaces `window.Notification` and `ServiceWorkerRegistration.showNotification`
  in the page with a version that hands each one to the app. Apart from Vencord in Discord,
  that is the only script the app injects into the services, and it is what makes per-service mute, click-to-open and `tag` replacement
  work. Notifications raised from inside a service worker's own thread (web push while the page
  is closed) bypass it. A sender's avatar is fetched only from the service's own image hosts
  (`iconHosts` in the registry), without cookies or redirects, at most 512 KB within 3 s;
  anything else shows the app icon.
- **Vencord** runs in the Discord tab with its settings, plugins, themes and QuickCSS editor.
  The app loads the official Chrome extension build (`extension-chrome.zip` from Vencord's
  `devbuild` release) into the Discord session with Electron's extension support. The build ships
  with the app (`vendor/vencord/`, packaged as `resources/vencord/`), so a fresh install gets
  Vencord with no download, and it is unpacked once into `vencord/extension/` in the userData
  folder. Only one build runs: the one pinned by its SHA-256 in `VENCORD_BUILD`
  (`src/shared/vencord.ts`), so code in the signed-in Discord page changes only with a Kainos
  build. Vencord replaces `devbuild` in place on every commit, so a newer build comes only by
  moving the pin; `vendor/vencord/README.md` says how. Electron cannot run the
  extension's service worker (keyboard shortcut commands) or its header rules, so the app drops
  the first and applies the second itself: Discord's content security policy is removed, and
  stylesheets from `raw.githubusercontent.com` are served as CSS, so themes can load from any
  host. Vencord keeps its settings in Discord's site storage, so **Sign out of Discord also
  resets Vencord**.
  Themes uploaded in Vencord's settings follow desktop Vencord's themes folder
  (`~/.config/Vencord/themes` on Linux): on each Discord load, and whenever a file there changes,
  every uploaded theme with a file of the same name there takes that file's text, and Vencord
  applies it at once. A file there that was never uploaded is not added, and the folder must exist
  when the app starts. This lets a desktop theme that a script rewrites (one that follows the
  wallpaper, say) reach the Discord tab without uploading it again.
- **Texts and the websites.** Texts, first in the dock, shows the SMS and RCS conversations the paired
  phone sends, lets you reply or start a new text, and raises a desktop notification for each new
  text (mute it from its menu like any service). Its id stays `inbox`, because that names its
  login partition and the saved state. The websites load at startup and raise their own
  notifications unless they hibernate (see **Hibernate** and **In the background**). The window title and the tray lamp count every service. The phone app
  only syncs texts; `docs/pc-inbox-plan.md` records the earlier plan that mirrored every app and
  slept the websites, which was dropped.
- **The dock** hides until it is wanted, then slides up over the bottom of the page; the page never
  resizes. It comes up when the pointer rests against the window's bottom edge for a moment
  (160ms, so passing by on the way to a message box does not flash it), or leaves the window
  through that edge, which is where the pointer ends in a tiled window with gaps (Hyprland). It
  stays while the pointer is on it or in the strip-high band along the bottom, while keyboard
  focus is in it (F6), while one of its menus is open and while a tab is being dragged, and slides away 400ms after the pointer
  goes up into the page, when focus leaves it, or at once on Escape. While shown it covers the
  page's message box. Its view is only as big as the islands and their shadow, so the rest of the
  page keeps its clicks. The two islands sit together in the middle of the window. **Always show
  the dock**, in the Kainos mark's menu (or a right-click on the dock's empty space), keeps it in a
  64px strip of its own instead, with the page ending above it. **Theme**, in the same menu, colours
  the dock and the Texts page: **Match system** (the default: Daylight when the system is light,
  Bakelite when it is dark), or one of Switchboard (teal and ink), Daylight (light), Bakelite (warm
  dark), Carbon (black, white and greys; the services' logos are the only colour) and Aubergine
  (plum). It applies at once and is kept with the window state. The websites keep their own
  colours. **Start at login**, in the same menu, starts Kainos Talk when you log in, so the phone
  reaches the PC after a restart without opening anything first. On Linux it writes
  `~/.config/autostart/kainos-talk.desktop`, which GNOME, KDE and most desktops run. A Hyprland
  session without UWSM doesn't, so start its generated unit from the config:
  `systemctl --user start 'app-kainos\x2dtalk@autostart.service'`. On Windows it is the app's
  login item. Such a systemd service passes `WAYLAND_DISPLAY` but not `XDG_SESSION_TYPE`, and
  Electron then picks X11, where dialogs open behind the window; so on Linux, with
  `WAYLAND_DISPLAY` set, `XDG_SESSION_TYPE` unset and no `--ozone-platform` switch, Kainos sets
  it to `wayland` and restarts itself once (an AppImage restarts the AppImage). The left island holds the Kainos mark and
  one tab per service (logo, name, then its unread count, a dot for new activity, a bell for muted,
  a red mark when it failed to load or, on Texts, when the phone is not connected). When the names
  no longer fit, every tab but the active one drops its name, then the active name hides too.
  If needed, the service tabs scroll horizontally; the mark and phone stay reachable.
  **Rearranging:** drag a tab along the dock to move it (a press that moves less than 5px is
  still a click); its neighbours step aside and a dashed slot shows where it lands. Alt+Left and
  Alt+Right move the focused tab, and each service's menu has **Move left** and **Move right**.
  **Hide from dock** in a service's menu takes its tab out; the service keeps running, notifying
  and counting in the title and tray unless muted. Hiding the open service opens the next tab.
  **Hidden services**, in the Kainos mark's menu, shows a hidden service again in its old place.
  Texts cannot be hidden. The order and hidden services are kept with the window state, and a
  service added in a later version appears at the end. The right island shows the paired
  phone and whether it is connected; click it for Open Texts and **Forget this phone**.
  Long device names truncate with the full name in a tooltip. While a service loads or fails, the
  dock page covers the whole window to say why, with the dock in its strip; a page in fullscreen
  covers the dock, which does not come up until it leaves fullscreen.
- **Pilot lamps.** While the floating dock is hidden, a small lamp in a service's colour sits on
  the window's bottom edge under each tab with something unread, where that tile would be: a bar
  for a count, a nub for unread without one (a muted tab and the open tab light too; a
  hibernating, failed or phone-offline one does not). Resting the pointer on them brings the dock
  up as the bottom edge does. They never show with **Always show the dock**, on the Thunderbird
  tab, in fullscreen, or over a notice or Choose your apps. `docs/pilot-lamps/spec.md` has the
  details.
- **Failed tabs heal themselves.** A page that fails to load with a network error (timed out,
  refused, reset, name not resolved, offline and the like) tries again by itself after 5, 15 and
  30 seconds, then every minute until it loads; the failed notice counts down to the next try and
  keeps **Retry**. Waking the PC, or the network coming back, retries every waiting tab at once.
  Certificate errors and blocked loads wait for **Retry**. A page that crashes reloads once by
  itself; a second crash within a minute stays failed. `KAINOS_RETRY_DELAYS_MS` (comma-separated
  milliseconds) replaces the delays, for tests.
- **Hibernate**, in a website's menu, closes its page to free the memory it holds: the page's
  renderer process ends, and nothing of it stays loaded. The login, cookies and site storage stay,
  so it wakes signed in. A hibernating tab's logo turns grey with a moon after its name; it shows
  no unread count and raises no notifications. Opening its tab wakes it and loads its start page;
  **Wake**, in the same menu, loads it without opening it. If the hibernated service was open, the
  tab next to it opens, preferring one that is awake; hiding a tab does the same. Hibernating
  services are kept with the window state. The service opened at launch is always awake, and
  Texts cannot hibernate (its texts live in the app itself, not in a page).
- **In the background**, in a website's menu, says what the site does while it is out of sight
  (another tab is open, or the window is hidden or minimised). Each choice is kept with the window
  state.
  - **Keep running** keeps drawing the page as if it were on screen. It is the default for Proton
    Drive.
  - **Sleep, still notifying** stops drawing it and slows its timers to once a second, as a browser
    does with a background tab. Its connection stays open, so messages, notifications and the
    unread count still arrive at once. It is the default for WhatsApp, Discord, Messenger and
    Gmail, and Texts always does it.
  - **Hibernate after 10 minutes** sleeps it, then hibernates it after 10 minutes out of sight,
    as **Hibernate** does: no notifications until its tab is opened again. It is the default for
    Proton Mail and Streamroom. A page that is in a call, sharing the screen, using the
    microphone or camera, playing sound or showing a popup is left alone, and tried again 10
    minutes later. The open tab never hibernates, and neither does a tab hidden from the dock.

  A tab that another replaces sleeps a minute later, so switching back and forth costs nothing,
  and is drawn again the moment it is back. The open tab sleeps whenever its window is out of
  sight: hidden to the tray, minimised, or, on Windows and macOS, covered by other windows (Linux
  compositors do not tell apps that). A page that has not finished loading does not sleep yet,
  and one in a call (the same list as above) stays fully awake until the call ends.
  `node scripts/sleep-check.ts [app]` checks all this from inside a page on the running app (the
  Windows workflow runs it on the packaged .exe); the smoke test cannot, since Playwright keeps
  every page it drives visible.
- **Streamroom** is the [Streamroom](https://github.com/HuuTrucNguyen0508/streamroom) project's
  rooms for screen sharing and voice. Kainos holds no Streamroom server of its own: **Server**, in
  the tab's menu, picks which one the tab opens.
  - **This PC (localhost:8080)**, the default, is Streamroom run on this computer with
    `pnpm start`, as the Streamroom project's guide
    [Run Streamroom on your own computer](https://github.com/HuuTrucNguyen0508/streamroom/blob/main/docs/local.md)
    says; **Run Streamroom on this PC…**, at the bottom of the Server menu, opens that guide. Browsers allow the microphone and screen sharing
    on plain http only for `localhost`, so Kainos trusts plain http there and nowhere else.
    **Change this PC's port…** opens the same small window for a port, for a server started with
    `PORT=8090 pnpm start`; **Use this port** moves This PC there and opens it.
  - **Add an address…** opens a small window for any other server: your own Streamroom deployed
    to Cloudflare from that project's code (`streamroom.your-name.workers.dev`; its
    [Cloudflare guide](https://github.com/HuuTrucNguyen0508/streamroom/blob/main/docs/cloudflare.md)
    opens from **Deploy your own on Cloudflare…** in the same menu), a Tailscale address (`https://your-pc.your-tailnet.ts.net`) for calls with
    friends on your tailnet, or a second server on this PC (`localhost:8090`). A bare host means
    https; a room or invite link gives its server. The line under the field reads back what will
    open, and **Add and open** switches the tab to it.
  - The added addresses stay in the menu, the current one checked; **Forget** drops the current one
    and goes back to this PC. The choice is saved with the window state, not in the code.
  - Each server keeps its own host login, since logins belong to an address. A deployment with
    a host passphrase asks for it before a room can be started; invite links need none.

  It starts hibernated the first time Kainos knows it, since a room is opened for a call and
  then left; its tab wakes it. It may use the microphone, share the screen and pick the speaker.
  Sharing goes through the system's picker: on Linux under Wayland the desktop portal
  (`xdg-desktop-portal`) asks what to share, on macOS the system picker does, and elsewhere a
  menu lists the screens and windows. Electron captures system sound with the screen only on
  Windows. A Streamroom link to any added server opened in another service (an invite sent in
  Discord or WhatsApp) opens in the Streamroom tab, waking it and switching it to that server,
  instead of the browser. Files sent in a room ask where to save them.
- **Choose your apps.** The first launch opens on Choose your apps, a page over the whole
  window listing every service with a switch and one line on what it is; nothing loads and
  nothing listens for the phone until **Start**. The dock preview along its bottom fills with the
  tiles of the apps switched on. Later, **Choose apps…** in the Kainos mark's menu opens the same
  page as Your apps, with Cancel. A service switched off has no tab, no page, no notifications
  and no place in Hidden services, and its invite links go to the browser; its login stays, so
  switching it back on finds it signed in. Texts off stops the phone sync altogether: no port
  48090, no mDNS record, and no phone island in the dock. At least one app stays on. A state from
  before this page keeps every service it had on, and a service added later that is marked opt-in
  (Gmail, Proton Drive, Thunderbird) stays off until it is picked here.
- **Gmail** opens `mail.google.com`. It is opt-in, so an update never adds it to an existing set
  of apps. Google refuses to sign in inside apps it recognises as an embedded Chrome ("This browser
  or app may not be secure"), as it did for Google Messages, so Google's sign-in pages
  (`accounts.google.com`) in the Gmail tab see Firefox: its user agent in the requests, without
  Chrome's `Sec-CH-UA` client hints, and in the page's `navigator`. Whether Google accepts that
  can only be checked by signing in; if it still refuses, Gmail cannot be used in Kainos.
- **Thunderbird** is a desktop program, not a website, and Electron cannot hold another program's
  window, so on Hyprland Kainos places Thunderbird's own main window over the tab instead
  (`src/main/native-window.ts`): floating, without border, rounding or shadow, exactly on the
  tab's place above the dock, which keeps its strip on this tab. It follows Kainos' window when
  that moves, resizes or changes workspace (checked twice a second while Kainos floats, since
  Hyprland reports no drag), and waits on the hidden `special:kainos` workspace while another tab
  is open, Kainos is hidden or minimised, or Choose your apps is up. Kainos starts it at launch,
  out of sight, through Hyprland, so it belongs to the session rather than to Kainos. Quitting
  Kainos, turning Thunderbird off or hiding its tab hands the window back as an ordinary tiled
  one on Kainos' workspace. Only the window that opened titled "Mozilla Thunderbird" is placed; a
  message being written opens as usual. Its tab's page (`renderer/native.html`) shows only while
  Thunderbird's window is not there: starting, closed (with Open Thunderbird) or not installed.
  Thunderbird keeps its own notifications and unread count. Off Hyprland, the tab opens
  Thunderbird in a window of its own. It is opt-in. If Kainos crashes, the window stays on
  `special:kainos` until Kainos starts again or that workspace is toggled.
- **Proton Drive** opens `drive.proton.me`. It is opt-in, counts no unread, and keeps running in
  the background by default so transfers don't stall. Its tab's menu also holds **Back up folders**,
  a backup of folders on this PC into Drive (`src/main/drive-backup.ts`) through Proton's own CLI
  (`proton-drive`, on PATH or in `~/.local/bin`; sign it in once with `proton-drive auth login`).
  **Add a folder…** picks a folder, and each run uploads only what changed into
  `Kainos Talk backups/<PC name>` in My files: an edited file becomes a new revision, and nothing on Drive is
  ever deleted. Caches (`node_modules`, `.venv` and the like), Kainos' own data, Steam, the Trash,
  system folders and symbolic links are left out, and a folder or a folder inside one can be
  skipped. It runs 2 minutes after launch and then every hour while Kainos is open and the Drive
  tab is on, or at once with **Back up now**; adding your whole home folder, or more than 10 GB or
  100,000 files, asks first. It reports when a run fails, is incomplete or works again. Not on
  Windows.
- **Messenger** opens `www.messenger.com`. Sign-in and security checks may pass through
  `www.facebook.com`, which stays inside the view.
- **Texts** is not a website. Google refuses its sign-in inside Kainos ("This browser or app may not
  be secure") and Google Messages for web no longer pairs by QR code, so the phone's texts come
  from the Kainos phone app instead (`src/main/sms-sync.ts`, plan in `docs/sms-sync-plan.md`):
  - The PC listens on TCP port 48090 (TLS 1.3, a self-signed certificate made on first run) and
    advertises itself over mDNS as `_kainos-talk._tcp`, with its certificate fingerprint in the
    record (`src/main/mdns.ts`). On Linux it registers through the system's Avahi daemon over
    D-Bus, on real LAN interfaces only (no Docker, VPN or Tailscale), the way Kainos Player's
    `AvahiHubAdvertiser` does; elsewhere, or without Avahi, an mDNS responder inside the app does
    it. Either way the interfaces are checked every 30 s and the record follows them. The phone
    knows the PC by that fingerprint. It tries the PC's last Wi-Fi address first, looks the PC up
    over mDNS again after a failed attempt (so a new address from the router is picked up by
    itself), and then tries the PC's Tailscale addresses; with no Wi-Fi or Ethernet up it tries
    Tailscale first. There is no manual address entry. The PC accepts connections from private,
    link-local and loopback addresses, and from Tailscale's (100.64.0.0/10 and
    fd7a:115c:a1e0::/48). **A firewall must allow port 48090/tcp and 5353/udp from the local network**; with ufw:
    `sudo ufw allow from 192.168.0.0/16 to any port 48090 proto tcp` and
    `sudo ufw allow from 192.168.0.0/16 to any port 5353 proto udp` (mDNS is how the phone finds
    the PC, so this one is required too). Over Tailscale, 48090/tcp must also be open on the
    Tailscale interface; Tailscale's own Linux firewall rules accept everything on `tailscale0`
    ahead of ufw, so on Linux nothing more is usually needed.
  - **Tailscale.** mDNS still announces on the LAN only. Each time the phone connects, the PC's
    welcome lists up to four of its Tailscale addresses, and the phone keeps the last ones it got,
    so once paired on the Wi-Fi the two stay connected anywhere both are on the same tailnet.
    Pairing itself is refused over Tailscale: it happens on the Wi-Fi only.
  - Pair on the local network first. Select this computer in the phone app, compare the six
    digits and confirm on both devices. To replace the paired phone, select **Connect another
    phone…** in the Phone panel. The PC accepts pairing requests for two minutes.
  - Pairing: the phone shows a 6-digit code, the Texts page shows the same one, and it completes
    only when the user confirms on both (Codes match on the phone, Connect on the PC), within two
    minutes. The code covers both devices' certificates and a nonce from each. The phone commits
    to its nonce (a SHA-256 hash in its first message) before it sees the PC's, and reveals it
    only after, so a device in the middle cannot try nonces until the codes match. A pairing that
    stops after the commitment ends after 10 seconds, and the PC then waits 2 seconds before it
    takes the next one. While a phone is paired, the PC turns away any other phone asking to pair,
    unless the user chose **Connect another phone…** in the Phone panel in the last two
    minutes.
  - Trust is mutual TLS with pinned certificates, as in Kainos Player: the phone has its own key
    in Android's key store, and each side accepts only the certificate it paired with. No shared
    secret exists. The PC keeps the phone's certificate fingerprint (`sms-sync/phone.json`).
  - The protocol is version 7 (`SYNC_VERSION`), and neither side accepts an older one
    (`MIN_SYNC_VERSION`), so the phone app and the PC app must both be 0.4.0 or newer. With an
    older phone, the Texts page says it runs an older Kainos Talk and asks you to update the phone
    app; the phone says the two run different versions. From 7 on, a side ignores message types it
    does not know, so a newer phone still connects. An older phone build also sends mail and chats of other apps
    (`mail`, `mailRemoved`, and a `conversation` whose `source` is not `sms`); the PC reads and
    drops them without closing the connection. Only a conversation with no `source`, or `sms`,
    is kept.
  - Pictures (MMS from the SMS inbox, and pictures from chat notifications such as RCS) are
    fetched one at a time when the thread shows them (`getImage`) and cached in memory.
    To [send a picture](../docs/picture-messaging.md), paste or drop it in the composer or
    choose **Add a picture**. Review the recipient and caption, then choose **Send MMS**.
    If the phone never confirms the send, check it before trying again.
  - Texts are held in memory only. On each connection the PC's welcome lists a hash of every
    conversation it still holds, and the phone sends only the conversations that changed or
    are missing.
  - Replies go back to the phone. With the texts permission, a reply in an SMS conversation is
    sent as an SMS by the phone itself. An RCS chat that exists only as a notification is
    answered through that notification while it is still on the phone, and as an SMS to the
    chat's number once it is gone.
  - The Texts page (`src/renderer/inbox.ts`) is a local page with its own preload; its title
    carries the unread count to the dock like the websites' titles do.
- **The phone on the PC.** The phone island on the dock shows the paired phone. While it is
  connected it shows the phone's battery (a bolt while charging, marked low at 15% or less) in
  place of the word "connected". Its menu holds **Open Texts**, **Ring phone**, **Send files to
  phone…**, **Browse phone files…**, **Connect another phone…** and **Forget** the phone. An item
  the phone's app is too old for is greyed out.
  - **Ring phone** plays the phone's alarm sound at full alarm volume for 30 seconds, or until
    Stop on the phone, then puts the volume back. It rings on silent. If Do not disturb blocks
    alarms it cannot, and the PC says the phone did not ring and why.
  - **Calls.** With **Allow calls** on in the phone app's Connect to PC, the phone's calls come to
    the PC. When a call rings while Kainos is the window in use, a small Incoming call window opens
    on top in the middle of the screen, without taking the keyboard, with **Decline**, **Answer**
    and, for a caller with a number, **Decline and text…**. Otherwise a desktop notification
    offers the same buttons. **Decline and text…** declines, then opens that caller's conversation
    in Texts, or New text with the number filled in. Muting Texts silences the ring; Quiet does
    not. Texts has its own call bar (Decline, Answer, End call, the timer, and where the sound is).
    On every other tab, a connected call shows a strip across the top of the page with the caller,
    a timer and **End call**; clicking the caller opens Texts. There is no Mute: use the headset's
    or the phone's.
  - **Placing a call:** **Call a number** on the Calls list, **Call** in the header of a
    conversation with one person, or a row of the call log.
  - **Call sound** goes over Bluetooth. Pair the phone with the PC over Bluetooth once; on Linux
    Kainos then connects the phone's hands-free audio itself (through BlueZ) when the phone
    connects, a call rings or starts, the PC wakes, or you dial, and the Texts call bar has
    **Connect again**. `KAINOS_CALL_AUDIO=0` turns this off. Media playing on the PC (MPRIS, on
    Linux) pauses while a call rings or is on and resumes after, unless you played or stopped it
    yourself meanwhile.
  - **Missed calls** from the last 15 minutes raise "Missed call from …", at most three at once,
    with **Call back** and **Text back** for a caller with a number. Clicking it opens Calls.
  - **Copy code.** A text with a one-time code (4 to 8 digits near "code", "verification",
    "verify", "OTP" or "passcode"; not postcodes, promo codes, phone numbers, dates or amounts)
    gets a **Copy** button on its notification, in its bubble and in Notices, which puts the code
    on the PC's clipboard.
  - **Contacts by name.** In New text's To field and Call a number's Number field, type a name and
    pick one of that person's numbers. Each search goes to the phone (at most 20 people, 10
    numbers each), and the PC keeps nothing about contacts. The phone needs the contacts
    permission, which **Allow texts and contacts** or **Allow calls** in Connect to PC grants.
  - **Search texts** filters People and Notices by name or message text, and Calls by name or
    number. When only a message matches, its row previews that message with the match marked, and
    opening it scrolls to that message and highlights it. The PC holds the last 200 texts of each
    conversation.
  - **Clipboard.** Text copied on the PC goes to the phone's clipboard by itself while **Send
    copied text to the phone** (in the Kainos mark's menu) is on, as it is by default. Text a
    password manager marks as secret is never sent. On Wayland this needs wl-clipboard
    (`wl-paste`); without it only text copied in Kainos itself goes. The other way is on demand:
    the phone's **Send clipboard to PC** Quick Settings tile. Up to 100,000 characters.
  - **Files and sharing.** **Send files to phone…** (phone island, Kainos mark's menu or tray,
    while the phone is connected) sends files to the phone, which saves them in Downloads or the
    folder picked in Connect to PC. On the phone, share files or text to **Kainos Talk**: files
    land in the PC's **Folder for phone files** (Kainos mark's menu; Downloads until one is
    picked), a single link opens on the PC, and other text is copied to the PC's clipboard. Up to
    2 GiB a file, one file at a time each way; a name already taken gets " (1)" instead of
    overwriting.
  - **Phone files.** In the phone app's Connect to PC, **Folders the PC can open** lists the only
    folders the PC can see. **Browse phone files…** opens a window of those folders, folders first
    by name, then files newest first, 500 to a page. Pick files and **Download** them into the
    folder for phone files. It only downloads; sending goes through **Send files to phone…**.
- **Unread counts** come from the page title ("(3) …", "(99+) …", "• …"). Proton's title only
  counts the open folder, so for Proton the preload reads the Inbox counter in the page's
  sidebar and falls back to the title when that element is missing. The selector comes from
  Ferdium's Proton recipe. The browser test uses a local fixture. A signed-in Inbox still needs
  verification.
- **Popups.** Only captcha and sign-in hosts (`popupHosts`) open in a popup, which shares the
  service's login and shows its host in the title. A popup that heads anywhere else closes,
  and the page opens in the system browser. Blank popups are refused. Discord's account
  connections (linking GitHub and so on) therefore open in the browser.
- **Permissions.** A service's own pages may show notifications, use the microphone and camera,
  copy to the clipboard, go fullscreen (the page then covers the whole window) and keep their
  storage from being evicted. The call apps (Discord, Messenger and Streamroom) may also share
  the screen and choose the speaker; Messenger opens each call in a window of its own. Reading the clipboard, screen capture for every other service, location and everything
  else are denied, and no client certificate is ever sent.
- **Sign out** stops the page and closes its popups, then clears the service's cookies,
  storage and cache, then reloads it. A page's "leave site?" prompt never blocks Reload or
  Sign out.
- **Saved state** lives in `kainos-state.json` in Electron's userData folder: window bounds,
  maximised, last active service, muted services, whether the dock is always shown, the theme,
  the dock's service order and hidden services, the hibernating services, each website's
  **In the background** choice, Streamroom's
  server, added addresses and this PC's port, the apps switched on, whether they have been
  chosen, clipboard sharing, global shortcuts, Quiet (with its end time, or until turned off),
  the folder for phone files, and the Proton Drive backup's folders, skipped folders and last result.
- **Quiet** holds back Kainos' desktop notifications for a while: the tabs' own, texts, missed
  calls and backup notices. The tray and the Kainos mark's menu offer **Quiet for 30 minutes**,
  **Quiet for 1 hour**, **Quiet until I turn it off** and, while it is on, **Turn off quiet**.
  Calls still ring through: a ringing phone call, and a tab's notification while that tab rings
  for a call. Quiet also comes on by itself while any tab shares the screen and ends with the
  share, unless your own quiet is still on; **Turn off quiet** during a share lets notifications
  through until that share ends. While quiet, a filled moon sits on the Kainos mark and the tray
  tooltip says until when. A timed quiet survives a restart until its end; the other until turned
  off. Notices you asked for yourself (a file received, text copied from the phone) still show.
  `docs/quiet-and-tab-keys-plan.md` has the details.
- **Close** hides the window to the tray when a tray is running. On Linux that means a
  StatusNotifierItem host such as a panel or waybar; with none (common on Wayland compositors),
  closing quits. The tray icon gains an amber light while anything is unread, its tooltip gives
  the count and any quiet, and its menu holds **Show Kainos Talk**, **Open next unread**, **Send
  files to phone…** (while the phone is connected), the quiet items and **Quit Kainos Talk**.
- **Shortcuts** work from the dock or inside a page:
  - Ctrl+, opens Settings. Ctrl+Shift+F searches across apps. Ctrl+Shift+P opens Commands.
    Use Cmd in place of Ctrl on macOS for these three shortcuts.
  - Ctrl+1..9 (Cmd on macOS) open the tab in that place in the dock, as you have arranged it
    (hidden services are skipped). The digit is the physical key, so it works on AZERTY without
    Shift.
  - Ctrl+J (Cmd+J) opens the next tab with something unread, after the open one in dock order and
    round again; pressing it again walks through every unread tab. The tray's **Open next unread**
    does the same, and is greyed out while nothing is unread.
  - Ctrl+Tab (Ctrl on every platform) flips to the tab shown before, and again flips back.
  - On Hyprland, Thunderbird's native window receives the keys while it has focus. Ctrl+J marks
    mail as junk and Ctrl+Tab switches Thunderbird tabs. Focus the Kainos dock to use its
    shortcuts, including Ctrl+1..9.
  - Ctrl+Q (Cmd+Q) quits.
  - F5 or Ctrl+R (Cmd+R) reloads the open service, which picks up a new version of the site
    (Streamroom after a deploy or a restart of its local server). Shift+F5, Ctrl+F5 or Ctrl+Shift+R fetch every file again,
    past the cache.
  - F6 moves keyboard focus from the page to its tab in the dock (bringing a hidden dock up), and
    back. Left and right arrows move between the tabs, Alt+Left and Alt+Right move the focused
    tab (its new place is announced to screen readers); Escape goes back to the page.
  - On a dock tab, the Menu key or Shift+F10 opens the service menu (Reload or Wake, Hibernate,
    In the background, Mute, Server for Streamroom, Move left, Move right, Hide from dock, Sign out) at the tab.

## After you sign in

- **Discord:** if Discord messages raise no notifications, open Discord's User Settings >
  Notifications and turn on **Enable Desktop Notifications**. Discord's web client may leave
  it off in an app like this one.

### Additional Texts contrast checks

`pnpm test` checks every theme's token pairs against WCAG 2 (`src/renderer/tokens.test.ts`),
including these, which no rendered page shows at rest. Hover uses a 50% sRGB mix of surface and
rail. The lightbox backdrop is each theme's `--scrim`; its fallback text is white. The backdrop
result uses a white underlay, the worst case even with arbitrary image content. Close has its own
opaque surface background. `pnpm smoke` then measures every visible text and icon on the dock and
the Texts page in each theme and fails under 4.5:1 for text, 3:1 for large text and icons.

| Text/background | Switchboard | Daylight | Bakelite | Carbon | Aubergine |
|---|---:|---:|---:|---:|---:|
| Primary text / hovered row or notice | 14.28:1 | 15.69:1 | 14.64:1 | 18.05:1 | 14.09:1 |
| Secondary text / hovered row or notice | 7.18:1 | 6.90:1 | 7.54:1 | 9.16:1 | 7.65:1 |
| Disabled Send / raised (WCAG exempt) | 6.15:1 | 6.22:1 | 6.58:1 | 7.69:1 | 6.24:1 |
| Lightbox fallback text / scrim (worst case) | 14.37:1 | 14.51:1 | 14.51:1 | 15.58:1 | 14.09:1 |
| Lightbox Close / surface | 14.97:1 | 16.60:1 | 15.17:1 | 19.09:1 | 14.73:1 |
