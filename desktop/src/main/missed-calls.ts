import type { CallEntry } from '../shared/sync-protocol.ts';

/** Missed calls older than this are not notified, so starting Kainos or reconnecting won't replay old ones. */
export const MISSED_CALL_WINDOW_MS = 15 * 60 * 1000;
/** At most this many missed-call notifications from one call-log update. */
export const MAX_MISSED_CALL_NOTICES = 3;

/**
 * Picks missed calls in `next` that should raise a notification: `kind === 'missed'`, absent from
 * `previous` and `notified`, within 15 minutes of `nowMs`, newest first, at most 3.
 */
export function newMissedCalls(
  previous: readonly CallEntry[],
  next: readonly CallEntry[],
  notified: ReadonlySet<string>,
  nowMs: number,
): readonly CallEntry[] {
  const held = new Set(previous.map((entry) => entry.id));
  const cutoff = nowMs - MISSED_CALL_WINDOW_MS;
  const candidates = next
    .filter((entry) => entry.kind === 'missed' && !held.has(entry.id) && !notified.has(entry.id) && entry.timeMs >= cutoff)
    .sort((a, b) => b.timeMs - a.timeMs);
  const picked: CallEntry[] = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    picked.push(entry);
    if (picked.length === MAX_MISSED_CALL_NOTICES) break;
  }
  return picked;
}
