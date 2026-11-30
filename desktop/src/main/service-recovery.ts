import type { ServiceStatus } from '../shared/ipc.ts';
import { nextStatus, type PageEvent } from './service-status.ts';

/**
 * Chromium net error codes that point to a transient network or server hiccup rather than a
 * certificate problem, blocked request, invalid address or cancelled load.
 */
export const TRANSIENT_LOAD_ERRORS: ReadonlySet<number> = new Set([
  -7, // ERR_TIMED_OUT
  -15, // ERR_SOCKET_NOT_CONNECTED
  -21, // ERR_NETWORK_CHANGED
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -102, // ERR_CONNECTION_REFUSED
  -103, // ERR_CONNECTION_ABORTED
  -104, // ERR_CONNECTION_FAILED
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -109, // ERR_ADDRESS_UNREACHABLE
  -118, // ERR_CONNECTION_TIMED_OUT
  -137, // ERR_NAME_RESOLUTION_FAILED
  -324, // ERR_EMPTY_RESPONSE
]);

/** Backoff between automatic retries of a transient load failure: 5 s, 15 s, 30 s, then 60 s. */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];

/** A second renderer crash inside this window stays failed and waits for the user. */
export const CRASH_WINDOW_MS = 60_000;

/** How often to poll `net.isOnline()` while at least one tab has a scheduled retry. */
export const ONLINE_POLL_MS = 3_000;

export function isTransientLoadError(code: number): boolean {
  return TRANSIENT_LOAD_ERRORS.has(code);
}

/** Delay in ms before automatic retry `attempt` (0 for the first retry after a failure). */
export function retryDelayMs(attempt: number, delays: readonly number[] = RETRY_DELAYS_MS): number {
  const schedule = delays.length > 0 ? delays : RETRY_DELAYS_MS;
  const clamped = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return schedule[Math.min(clamped, schedule.length - 1)]!;
}

/** A renderer crash reloads automatically once; a repeat inside `windowMs` stays failed. */
export function shouldReloadAfterCrash(
  reason: string,
  lastCrashReloadAt: number | undefined,
  now: number,
  windowMs: number = CRASH_WINDOW_MS,
): boolean {
  if (reason === 'clean-exit') return false;
  return lastCrashReloadAt === undefined || now - lastCrashReloadAt >= windowMs;
}

export type RecoveryPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'retry'; readonly delayMs: number }
  | { readonly kind: 'crash-reload' };

export function decideRecovery(
  event: Extract<PageEvent, { kind: 'fail-load' | 'gone' }>,
  state: { readonly attempt: number; readonly lastCrashReloadAt: number | undefined; readonly now: number },
  options: { readonly delays?: readonly number[] | undefined; readonly crashWindowMs?: number | undefined } = {},
): RecoveryPlan {
  if (event.kind === 'fail-load') {
    if (!event.isMainFrame || !isTransientLoadError(event.code)) return { kind: 'none' };
    return { kind: 'retry', delayMs: retryDelayMs(state.attempt, options.delays) };
  }
  return shouldReloadAfterCrash(event.reason, state.lastCrashReloadAt, state.now, options.crashWindowMs)
    ? { kind: 'crash-reload' }
    : { kind: 'none' };
}

/** Parses an override within the range of usable Node timer delays. */
function parseTimerDelay(raw: string | undefined): number | undefined {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 250 && value <= 2_147_483_647 ? value : undefined;
}

export function parseOnlinePollInterval(raw: string | undefined): number {
  return parseTimerDelay(raw) ?? ONLINE_POLL_MS;
}

/** Parses a comma-separated list of retry delay overrides. */
export function parseRetryDelays(raw: string | undefined): readonly number[] | undefined {
  if (!raw) return undefined;
  const parsed = raw
    .split(',')
    .map(parseTimerDelay)
    .filter((value) => value !== undefined);
  return parsed.length > 0 ? parsed : undefined;
}

export interface TabRecoveryOptions {
  readonly hibernated: boolean;
  readonly delays?: readonly number[] | undefined;
  readonly crashWindowMs?: number | undefined;
  readonly crashReloadDelayMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** Called when an automatic retry or crash reload should load the page without resetting backoff. */
  readonly onReload: (url: string | undefined) => void;
}

export interface TabRecovery {
  status(): ServiceStatus;
  /** Feeds a page event; returns true when the status changed. */
  onEvent(event: PageEvent): boolean;
  /** Starts a load; cancels any pending retry and resets backoff unless `keepBackoff` is set. */
  startLoad(options?: { readonly url?: string; readonly keepBackoff?: boolean }): boolean;
  /** Retries a scheduled transient failure immediately and resets its backoff. */
  retryIfFailed(): boolean;
  /** Cancels pending retries, resets backoff and marks the tab hibernated. */
  hibernate(): void;
  /** Suppresses retries and clears pending timers while signing out. */
  suspend(): void;
  /** Ends a sign-out suspension. */
  resume(): void;
  /** Permanently cancels timers on shutdown. */
  dispose(): void;
}

/**
 * Owns one tab's load status and self-healing timers: exponential backoff for transient network
 * failures, single automatic reload after a renderer crash, and immediate retry on wake/reconnect.
 */
export function createTabRecovery(options: TabRecoveryOptions): TabRecovery {
  const now = options.now ?? (() => Date.now());
  const crashReloadDelayMs = options.crashReloadDelayMs ?? 0;
  let status: ServiceStatus = options.hibernated ? { kind: 'hibernated' } : { kind: 'loading' };
  let lastRequestedUrl: string | undefined;
  let retryingFailure: Extract<ServiceStatus, { kind: 'failed'; retrying: true }> | undefined;
  let attempt = 0;
  let lastCrashReloadAt: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let suspended = false;
  let disposed = false;

  const cancelTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const resetHistory = () => {
    attempt = 0;
    lastCrashReloadAt = undefined;
  };

  const schedule = (delayMs: number) => {
    cancelTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || suspended || status.kind !== 'failed') return;
      options.onReload(lastRequestedUrl);
    }, delayMs);
    timer.unref?.();
  };

  return {
    status: () => retryingFailure ?? status,
    onEvent(event) {
      const next = nextStatus(status, event);
      if (next === status) return false;
      cancelTimer();
      if (next.kind !== 'loading') retryingFailure = undefined;
      if (next.kind === 'ready') {
        attempt = 0;
        status = next;
        return true;
      }
      if (next.kind !== 'failed' || disposed || suspended || (event.kind !== 'fail-load' && event.kind !== 'gone')) {
        status = next;
        return true;
      }
      const plan = decideRecovery(event, { attempt, lastCrashReloadAt, now: now() }, {
        delays: options.delays,
        crashWindowMs: options.crashWindowMs,
      });
      if (plan.kind === 'retry') {
        attempt += 1;
        status = { kind: 'failed', reason: next.reason, host: next.host, retryAt: now() + plan.delayMs };
        schedule(plan.delayMs);
      } else if (plan.kind === 'crash-reload') {
        lastCrashReloadAt = now();
        status = next;
        schedule(crashReloadDelayMs);
      } else {
        status = next;
      }
      return true;
    },
    startLoad(loadOptions) {
      cancelTimer();
      const previous = retryingFailure ?? status;
      lastRequestedUrl = loadOptions?.url;
      if (loadOptions?.keepBackoff && status.kind === 'failed') {
        retryingFailure = { kind: 'failed', reason: status.reason, host: status.host, retrying: true };
      } else {
        retryingFailure = undefined;
        if (!loadOptions?.keepBackoff) resetHistory();
      }
      status = nextStatus(status, { kind: 'restart' });
      return previous !== (retryingFailure ?? status);
    },
    retryIfFailed() {
      if (disposed || suspended || status.kind !== 'failed' || status.retryAt === undefined || timer === undefined) return false;
      cancelTimer();
      attempt = 0;
      options.onReload(lastRequestedUrl);
      return true;
    },
    hibernate() {
      cancelTimer();
      resetHistory();
      retryingFailure = undefined;
      status = { kind: 'hibernated' };
    },
    suspend() {
      suspended = true;
      cancelTimer();
      resetHistory();
    },
    resume() {
      suspended = false;
    },
    dispose() {
      disposed = true;
      cancelTimer();
    },
  };
}

export interface OnlineWatchOptions {
  readonly isOnline: () => boolean;
  readonly intervalMs?: number;
  readonly onOnline: () => void;
}

export interface OnlineWatch {
  /** Starts polling while `active` is true, and stops as soon as it is false. */
  update(active: boolean): void;
  stop(): void;
}

/**
 * Watches for connectivity returning (offline -> online) by polling `isOnline` only while at
 * least one tab has a scheduled retry.
 */
export function watchOnline(options: OnlineWatchOptions): OnlineWatch {
  const intervalMs = options.intervalMs ?? ONLINE_POLL_MS;
  let timer: NodeJS.Timeout | undefined;
  let wasOnline: boolean | undefined;

  const stop = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    wasOnline = undefined;
  };

  const update = (active: boolean) => {
    if (!active) {
      stop();
      return;
    }
    if (timer !== undefined) return;
    wasOnline = options.isOnline();
    timer = setInterval(() => {
      const online = options.isOnline();
      const cameBack = wasOnline === false && online;
      wasOnline = online;
      if (cameBack) options.onOnline();
    }, intervalMs);
    timer.unref?.();
  };

  return { update, stop };
}
