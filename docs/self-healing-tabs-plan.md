# Plan: self-healing tabs and Discord screen sharing

Status: chosen on 2026-11-29. The council found these two desktop gaps, and the user chose
"Self-healing tabs + Discord share". PC only: no protocol change and no Android update.

## What the user gets

1. **Failed tabs recover on their own.** When a web tab fails a main-frame load because of a
   transient network error (such as starting at login before Wi-Fi is up, or a dropped link),
   Kainos retries automatically at 5 s, 15 s, 30 s, and every 60 s after that until it loads.
   Permanent failures such as certificate errors or blocked requests stay failed and wait for the
   user.
2. **A crashed tab reloads once.** If a renderer process dies unexpectedly (`render-process-gone`
   other than `clean-exit`), Kainos reloads it once automatically. If it crashes again within 60 s,
   it stays failed so a broken page does not loop.
3. **Wake and reconnect can speed up recovery.** A wake or a detected offline-to-online
   transition retries tabs with a scheduled transient failure and resets their backoff to 5 s.
   The crash window is preserved. Backoff is the primary recovery path. On Linux,
   `net.isOnline()` can stay true through a Wi-Fi drop if Tailscale or Docker interfaces
   stay up, so the reconnect watcher may see no transition.
4. **Hibernated and switched-off services stay untouched.** Automatic retry never wakes a
   hibernated or disabled service, and pending timers cancel on hibernate, sign-out, manual
   restart, and shutdown.
5. **Clear status on the failed screen.** While a tab is waiting to retry automatically, the
   failed notice counts down in seconds ("Trying again in 15 s.") and keeps the Retry button
   available. Screen readers get a static message. During an automatic retry, the failed notice
   stays visible until the page loads. The retry uses the last address the tab was asked to load.
6. **Discord can share the screen.** Discord gets `calls: true` alongside Messenger and Streamroom,
   so `discord.com` pages can open the screen picker and choose an output speaker. Other origins
   stay denied.

## PC (desktop/)

- `shared/ipc.ts`: the `failed` status distinguishes a scheduled retry (`retryAt`, epoch ms)
  from an automatic retry in progress.
- `shared/services.ts`: add `calls: true` to Discord.
- `main/service-recovery.ts`: pure transient error list (`-7`, `-15`, `-21`, `-100` to `-106`,
  `-109`, `-118`, `-137`, `-324`), backoff schedule (`5 s`, `15 s`, `30 s`, `60 s`), crash-once
  window (`60 s`), per-tab recovery controller (`createTabRecovery`), and online-edge watcher
  (`watchOnline`, polling `net.isOnline()` every 3 s while a tab has a scheduled retry). All timers
  call `.unref()`.
- `main/service-runtime.ts`: delegate load status and recovery to `createTabRecovery`; expose
  `retryIfFailed()` and `dispose()`; cancel timers on hibernate, sign-out, restart, and shutdown.
- `main/index.ts`: wire `powerMonitor.on('resume')` and `watchOnline` to retry enabled tabs with scheduled
  transient failures. Stop watchers and timers on window close and quit.
- `renderer/describe.ts`, `renderer/main.ts`, `renderer/styles.css`: render the live countdown in
  the failed notice using existing theme tokens and `tabular-nums`, and update the tab's
  `aria-label`.

## Proof

- Unit tests in `main/service-recovery.test.ts` cover the transient error set, backoff schedule,
  crash-once window, timer cancellation on hibernate/sign-out/restart/dispose, wake/reconnect
  reset, and `watchOnline` polling behaviour using fake timers.
- Unit tests in `main/permissions.test.ts`, `shared/services.test.ts`, and
  `renderer/describe.test.ts` cover Discord screen-share permissions and the retry status copy.
- The off-screen desktop smoke test (`test/smoke.ts`) verifies Discord reaches the screen picker
  while WhatsApp is still refused, checks the failed notice countdown across all five themes, and
  starts a local service against a closed port before bringing the server up to verify automatic
  recovery.
