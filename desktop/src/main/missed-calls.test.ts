import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CallEntry, CallKind } from '../shared/sync-protocol.ts';
import { MAX_MISSED_CALL_NOTICES, MISSED_CALL_WINDOW_MS, newMissedCalls } from './missed-calls.ts';

const NOW = 1_764_500_000_000;

function call(id: string, kind: CallKind, timeMs: number): CallEntry {
  return { id, kind, number: '+33 6 12 34 56 78', name: 'Mum', key: 'sms|0|s:mum', timeMs, seconds: kind === 'incoming' || kind === 'outgoing' ? 42 : 0 };
}

test('notifies only missed calls, never incoming, outgoing or declined', () => {
  const entries = [
    call('a', 'incoming', NOW - 10_000),
    call('b', 'outgoing', NOW - 20_000),
    call('c', 'declined', NOW - 30_000),
    call('d', 'missed', NOW - 40_000),
  ];
  assert.deepEqual(
    newMissedCalls([], entries, new Set(), NOW).map((e) => e.id),
    ['d'],
  );
});

test('enforces the 15-minute recency window', () => {
  const entries = [
    call('edge-in', 'missed', NOW - MISSED_CALL_WINDOW_MS),
    call('edge-out', 'missed', NOW - MISSED_CALL_WINDOW_MS - 1),
    call('old', 'missed', NOW - 2 * 60 * 60_000),
    call('slightly-ahead', 'missed', NOW + 5_000),
  ];
  assert.deepEqual(
    newMissedCalls([], entries, new Set(), NOW).map((e) => e.id),
    ['slightly-ahead', 'edge-in'],
  );
});

test('skips entries present in the previous log, already notified, or duplicated in one frame', () => {
  const prev = [call('in-prev', 'missed', NOW - 60_000)];
  const notified = new Set(['already']);
  const next = [
    call('in-prev', 'missed', NOW - 60_000),
    call('already', 'missed', NOW - 50_000),
    call('fresh', 'missed', NOW - 40_000),
    call('fresh', 'missed', NOW - 40_000),
  ];
  assert.deepEqual(
    newMissedCalls(prev, next, notified, NOW).map((e) => e.id),
    ['fresh'],
  );
});

test('replaying the log on reconnect notifies nothing twice, even if an entry temporarily disappeared', () => {
  const notified = new Set<string>();
  const m1 = call('m1', 'missed', NOW - 2 * 60_000);
  const old = call('old', 'missed', NOW - 60 * 60_000);

  // First connect: notifies m1, skips old.
  const first = newMissedCalls([], [m1, old], notified, NOW);
  assert.deepEqual(first.map((e) => e.id), ['m1']);
  for (const e of first) notified.add(e.id);

  // Reconnect replays the same log: nothing new.
  assert.deepEqual(newMissedCalls([m1, old], [m1, old], notified, NOW + 30_000), []);

  // Even if the previous log were empty (entry dropped and reappeared), notified still blocks it.
  assert.deepEqual(newMissedCalls([], [m1, old], notified, NOW + 60_000), []);
});

test('returns newest first and caps at 3 per update', () => {
  const entries = [
    call('oldest', 'missed', NOW - 5 * 60_000),
    call('fourth', 'missed', NOW - 4 * 60_000),
    call('third', 'missed', NOW - 3 * 60_000),
    call('newest', 'missed', NOW - 1 * 60_000),
    call('second', 'missed', NOW - 2 * 60_000),
  ];
  const picked = newMissedCalls([], entries, new Set(), NOW);
  assert.equal(picked.length, MAX_MISSED_CALL_NOTICES);
  assert.deepEqual(picked.map((e) => e.id), ['newest', 'second', 'third']);
});
