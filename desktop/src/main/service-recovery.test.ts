import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import {
  CRASH_WINDOW_MS,
  ONLINE_POLL_MS,
  RETRY_DELAYS_MS,
  TRANSIENT_LOAD_ERRORS,
  createTabRecovery,
  decideRecovery,
  isTransientLoadError,
  parseOnlinePollInterval,
  parseRetryDelays,
  retryDelayMs,
  shouldReloadAfterCrash,
  watchOnline,
} from './service-recovery.ts';

test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }));
test.afterEach(() => mock.timers.reset());

test('only transient network error codes auto-retry; certificates, aborted and client errors do not', () => {
  for (const code of [-7, -15, -21, -100, -101, -102, -103, -104, -105, -106, -109, -118, -137, -324]) {
    assert.equal(isTransientLoadError(code), true, `expected ${code} to be transient`);
    assert.equal(TRANSIENT_LOAD_ERRORS.has(code), true);
  }
  for (const code of [0, 1, -3, -20, -107, -108, -113, -200, -201, -202, -207, -300, -310, -379, -501]) {
    assert.equal(isTransientLoadError(code), false, `expected ${code} not to retry`);
  }
});

test('backoff steps through 5 s, 15 s, 30 s, then stays at 60 s', () => {
  assert.deepEqual(RETRY_DELAYS_MS, [5_000, 15_000, 30_000, 60_000]);
  assert.equal(retryDelayMs(-1), 5_000);
  assert.equal(retryDelayMs(0), 5_000);
  assert.equal(retryDelayMs(1), 15_000);
  assert.equal(retryDelayMs(2), 30_000);
  assert.equal(retryDelayMs(3), 60_000);
  assert.equal(retryDelayMs(4), 60_000);
  assert.equal(retryDelayMs(20), 60_000);
  assert.equal(retryDelayMs(Number.NaN), 5_000);
});

test('crash-once rule reloads on the first crash, stops on a repeat within a minute, and allows again after', () => {
  assert.equal(shouldReloadAfterCrash('clean-exit', undefined, 1000), false);
  assert.equal(shouldReloadAfterCrash('crashed', undefined, 1000), true);
  assert.equal(shouldReloadAfterCrash('oom', 1000, 1000 + CRASH_WINDOW_MS - 1), false);
  assert.equal(shouldReloadAfterCrash('crashed', 1000, 1000 + CRASH_WINDOW_MS), true);
});

test('decideRecovery ignores subframe failures and maps transient failures and crashes to plans', () => {
  assert.deepEqual(
    decideRecovery({ kind: 'fail-load', code: -106, description: 'ERR_INTERNET_DISCONNECTED', url: 'https://discord.com', isMainFrame: false }, { attempt: 0, lastCrashReloadAt: undefined, now: 0 }),
    { kind: 'none' },
  );
  assert.deepEqual(
    decideRecovery({ kind: 'fail-load', code: -202, description: 'ERR_CERT_AUTHORITY_INVALID', url: 'https://discord.com', isMainFrame: true }, { attempt: 0, lastCrashReloadAt: undefined, now: 0 }),
    { kind: 'none' },
  );
  assert.deepEqual(
    decideRecovery({ kind: 'fail-load', code: -105, description: 'ERR_NAME_NOT_RESOLVED', url: 'https://discord.com', isMainFrame: true }, { attempt: 1, lastCrashReloadAt: undefined, now: 0 }),
    { kind: 'retry', delayMs: 15_000 },
  );
  assert.deepEqual(
    decideRecovery({ kind: 'gone', reason: 'crashed', host: 'discord.com' }, { attempt: 0, lastCrashReloadAt: undefined, now: 5000 }),
    { kind: 'crash-reload' },
  );
  assert.deepEqual(
    decideRecovery({ kind: 'gone', reason: 'crashed', host: 'discord.com' }, { attempt: 0, lastCrashReloadAt: 5000, now: 20_000 }),
    { kind: 'none' },
  );
});

test('parseRetryDelays accepts only valid timer delays of at least 250 ms', () => {
  assert.equal(parseRetryDelays(undefined), undefined);
  assert.equal(parseRetryDelays(''), undefined);
  assert.equal(parseRetryDelays('0, -5, nope'), undefined);
  assert.deepEqual(parseRetryDelays('0.5, 249, 250, 1500, Infinity, 2147483648'), [250, 1500]);
});

test('online poll overrides use the default for invalid timer delays', () => {
  for (const value of [undefined, '', '-1', '0.5', '249', 'Infinity', '2147483648', 'nope']) {
    assert.equal(parseOnlinePollInterval(value), ONLINE_POLL_MS);
  }
  assert.equal(parseOnlinePollInterval('250'), 250);
  assert.equal(parseOnlinePollInterval(' 1500 '), 1500);
});

test('automatic retries keep the last requested address even when a redirect failed', () => {
  const requested = 'https://rooms.example/room/meeting';
  const attempted: Array<string | undefined> = [];
  const tab = createTabRecovery({
    hibernated: false,
    onReload: (url) => attempted.push(url),
  });
  tab.startLoad({ url: requested });
  tab.onEvent({ kind: 'fail-load', code: -106, description: 'ERR_INTERNET_DISCONNECTED', url: 'https://login.example/', isMainFrame: true });
  mock.timers.tick(5_000);
  assert.deepEqual(attempted, [requested]);
});

test('transient failures retry with backoff, expose retryAt, survive chrome-error events and reset after recovery', () => {
  let reloads: number = 0;
  const tab = createTabRecovery({
    hibernated: false,
    onReload: () => {
      reloads += 1;
      tab.startLoad({ keepBackoff: true });
    },
  });
  const fail = () => tab.onEvent({ kind: 'fail-load', code: -106, description: 'ERR_INTERNET_DISCONNECTED', url: 'https://web.whatsapp.com/', isMainFrame: true });

  // Attempt 0 -> 5 s.
  assert.equal(fail(), true);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_INTERNET_DISCONNECTED', host: 'web.whatsapp.com', retryAt: Date.now() + 5_000 });
  // Chromium's error page fires navigation/dom-ready/stop-loading; none of them cancel the pending retry.
  assert.equal(tab.onEvent({ kind: 'start-navigation', url: 'chrome-error://chromewebdata/', isMainFrame: true, isSameDocument: false }), false);
  assert.equal(tab.onEvent({ kind: 'dom-ready' }), false);
  assert.equal(tab.onEvent({ kind: 'stop-loading' }), false);
  assert.equal(tab.status().kind, 'failed');

  mock.timers.tick(4_999);
  assert.equal(reloads, 0);
  mock.timers.tick(1);
  assert.equal(reloads, 1);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_INTERNET_DISCONNECTED', host: 'web.whatsapp.com', retrying: true });

  // Attempt 1 -> 15 s, attempt 2 -> 30 s, attempt 3 -> 60 s, attempt 4 -> 60 s.
  for (const expectedDelay of [15_000, 30_000, 60_000, 60_000]) {
    fail();
    assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_INTERNET_DISCONNECTED', host: 'web.whatsapp.com', retryAt: Date.now() + expectedDelay });
    const before: number = reloads;
    mock.timers.tick(expectedDelay - 1);
    assert.equal(reloads, before);
    mock.timers.tick(1);
    assert.equal(reloads, before + 1);
  }

  // Once the page reaches dom-ready, backoff resets to 5 s for any later failure.
  assert.equal(tab.onEvent({ kind: 'dom-ready' }), true);
  assert.deepEqual(tab.status(), { kind: 'ready' });
  fail();
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_INTERNET_DISCONNECTED', host: 'web.whatsapp.com', retryAt: Date.now() + 5_000 });
});

test('non-transient failures stay failed with no retryAt and never auto-retry', () => {
  let reloads = 0;
  const tab = createTabRecovery({
    hibernated: false,
    onReload: () => {
      reloads += 1;
      tab.startLoad({ keepBackoff: true });
    },
  });
  tab.onEvent({ kind: 'fail-load', code: -202, description: 'ERR_CERT_AUTHORITY_INVALID', url: 'https://mail.proton.me/', isMainFrame: true });
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_CERT_AUTHORITY_INVALID', host: 'mail.proton.me' });
  assert.equal(tab.retryIfFailed(), false);
  tab.onEvent({ kind: 'fail-load', code: -20, description: 'ERR_BLOCKED_BY_CLIENT', url: 'https://mail.proton.me/', isMainFrame: true });
  assert.equal(tab.retryIfFailed(), false);
  mock.timers.tick(5 * 60_000);
  assert.equal(reloads, 0);
  assert.equal(tab.status().kind, 'failed');
});

test('a renderer crash reloads once automatically; a second crash within a minute stays failed', () => {
  let reloads = 0;
  const tab = createTabRecovery({
    hibernated: false,
    onReload: () => {
      reloads += 1;
      tab.startLoad({ keepBackoff: true });
    },
  });
  tab.onEvent({ kind: 'dom-ready' });
  assert.deepEqual(tab.status(), { kind: 'ready' });

  // First crash reloads once on the next tick.
  assert.equal(tab.onEvent({ kind: 'gone', reason: 'crashed', host: 'discord.com' }), true);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'page stopped (crashed)', host: 'discord.com' });
  mock.timers.tick(0);
  assert.equal(reloads, 1);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'page stopped (crashed)', host: 'discord.com', retrying: true });

  // Even after reaching dom-ready, a second crash inside 60 s stays failed and waits for the user.
  tab.onEvent({ kind: 'dom-ready' });
  mock.timers.tick(10_000);
  tab.onEvent({ kind: 'gone', reason: 'crashed', host: 'discord.com' });
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'page stopped (crashed)', host: 'discord.com' });
  assert.equal(tab.retryIfFailed(), false);
  mock.timers.tick(5 * 60_000);
  assert.equal(reloads, 1);
  assert.equal(tab.status().kind, 'failed');

  // Manual retry clears the crash window; a crash more than a minute after an earlier reload also reloads once.
  tab.startLoad();
  tab.onEvent({ kind: 'dom-ready' });
  tab.onEvent({ kind: 'gone', reason: 'crashed', host: 'discord.com' });
  mock.timers.tick(0);
  assert.equal(reloads, 2);
  tab.onEvent({ kind: 'dom-ready' });
  mock.timers.tick(CRASH_WINDOW_MS);
  tab.onEvent({ kind: 'gone', reason: 'oom', host: 'discord.com' });
  mock.timers.tick(0);
  assert.equal(reloads, 3);
});

test('retryIfFailed retries failed tabs immediately, resets backoff and ignores healthy or hibernated tabs', () => {
  let reloads = 0;
  const tab = createTabRecovery({
    hibernated: false,
    onReload: () => {
      reloads += 1;
      tab.startLoad({ keepBackoff: true });
    },
  });
  const fail = () => tab.onEvent({ kind: 'fail-load', code: -105, description: 'ERR_NAME_NOT_RESOLVED', url: 'https://discord.com', isMainFrame: true });

  // Loading or ready tabs are not touched.
  assert.equal(tab.retryIfFailed(), false);
  tab.onEvent({ kind: 'dom-ready' });
  assert.equal(tab.retryIfFailed(), false);

  // Reach the 30 s backoff tier.
  fail();
  mock.timers.tick(5_000);
  fail();
  mock.timers.tick(15_000);
  fail();
  assert.equal(reloads, 2);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_NAME_NOT_RESOLVED', host: 'discord.com', retryAt: Date.now() + 30_000 });

  // Wake or network reconnect retries at once and resets backoff back to 5 s.
  assert.equal(tab.retryIfFailed(), true);
  assert.equal(reloads, 3);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_NAME_NOT_RESOLVED', host: 'discord.com', retrying: true });
  assert.equal(tab.retryIfFailed(), false);
  fail();
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_NAME_NOT_RESOLVED', host: 'discord.com', retryAt: Date.now() + 5_000 });

  // The old 30 s timer was cancelled; only the new 5 s timer fires.
  mock.timers.tick(5_000);
  assert.equal(reloads, 4);
  mock.timers.tick(30_000);
  assert.equal(reloads, 4);
});

test('a wake or reconnect retry preserves the crash-once window', () => {
  let reloads = 0;
  const tab = createTabRecovery({
    hibernated: false,
    onReload: () => {
      reloads += 1;
      tab.startLoad({ keepBackoff: true });
    },
  });
  const crash = () => tab.onEvent({ kind: 'gone', reason: 'crashed', host: 'discord.com' });
  crash();
  mock.timers.tick(0);
  tab.onEvent({ kind: 'fail-load', code: -106, description: 'ERR_INTERNET_DISCONNECTED', url: 'https://discord.com/', isMainFrame: true });
  assert.equal(tab.retryIfFailed(), true);
  tab.onEvent({ kind: 'dom-ready' });
  crash();
  mock.timers.tick(0);
  assert.equal(reloads, 2);
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'page stopped (crashed)', host: 'discord.com' });
});

test('hibernate, sign-out suspend, manual restart and dispose cancel pending retries and never wake hibernated tabs', () => {
  let reloads = 0;
  const tab = createTabRecovery({
    hibernated: false,
    onReload: () => {
      reloads += 1;
      tab.startLoad({ keepBackoff: true });
    },
  });
  const fail = () => tab.onEvent({ kind: 'fail-load', code: -102, description: 'ERR_CONNECTION_REFUSED', url: 'http://localhost:8080', isMainFrame: true });

  // Hibernate cancels a pending retry and stays untouched on wake/reconnect.
  fail();
  tab.hibernate();
  assert.deepEqual(tab.status(), { kind: 'hibernated' });
  assert.equal(tab.retryIfFailed(), false);
  mock.timers.tick(60_000);
  assert.equal(reloads, 0);

  // Sign-out suspend cancels a pending retry and suppresses failures while wiping.
  tab.startLoad();
  fail();
  tab.suspend();
  mock.timers.tick(60_000);
  assert.equal(reloads, 0);
  fail();
  assert.equal(tab.retryIfFailed(), false);
  mock.timers.tick(60_000);
  assert.equal(reloads, 0);
  tab.resume();

  // Manual restart cancels the pending retry and resets backoff.
  tab.startLoad();
  fail();
  mock.timers.tick(5_000);
  fail(); // now at 15 s
  tab.startLoad(); // manual restart
  assert.deepEqual(tab.status(), { kind: 'loading' });
  mock.timers.tick(60_000);
  assert.equal(reloads, 1);
  fail();
  assert.deepEqual(tab.status(), { kind: 'failed', reason: 'ERR_CONNECTION_REFUSED', host: 'localhost:8080', retryAt: Date.now() + 5_000 });

  // Dispose cancels the pending timer.
  tab.dispose();
  mock.timers.tick(60_000);
  assert.equal(reloads, 1);
});

test('watchOnline polls only while active and fires only on offline -> online transitions', () => {
  let online = false;
  let polls = 0;
  let reconnected = 0;
  const watch = watchOnline({
    isOnline: () => {
      polls += 1;
      return online;
    },
    intervalMs: 3_000,
    onOnline: () => {
      reconnected += 1;
    },
  });

  // Inactive: no polling.
  watch.update(false);
  mock.timers.tick(30_000);
  assert.equal(polls, 0);

  // Active while already offline: samples once, then fires when online returns.
  watch.update(true);
  assert.equal(polls, 1);
  mock.timers.tick(3_000);
  assert.equal(polls, 2);
  assert.equal(reconnected, 0);
  online = true;
  mock.timers.tick(3_000);
  assert.equal(reconnected, 1);

  // Staying online never fires again.
  mock.timers.tick(15_000);
  assert.equal(reconnected, 1);

  // Dropping offline then coming back online fires again.
  online = false;
  mock.timers.tick(3_000);
  online = true;
  mock.timers.tick(3_000);
  assert.equal(reconnected, 2);

  // Going inactive stops polling completely.
  const pollsBeforeStop = polls;
  watch.update(false);
  mock.timers.tick(30_000);
  assert.equal(polls, pollsBeforeStop);

  // Starting active while already online does not spuriously fire.
  online = true;
  watch.update(true);
  mock.timers.tick(15_000);
  assert.equal(reconnected, 2);
  watch.stop();
});
