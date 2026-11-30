import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_QUIET, breaksThrough, parseUserQuiet, quietAt, quietFor, quietLabel, silenced, turnedOff, untilQuietEnds, userQuietAt, withSharing, type NoticeKind } from './quiet.ts';

const now = Date.UTC(2026, 10, 29, 14, 0);
const minute = 60_000;
const clock = (at: number) => new Date(at).toISOString().slice(11, 16);

test('quiet for 30 minutes or an hour ends then; until turned off has no end', () => {
  assert.deepEqual(quietFor(30, now), { kind: 'timed', endsAt: now + 30 * minute });
  assert.deepEqual(quietFor(60, now), { kind: 'timed', endsAt: now + 60 * minute });
  assert.deepEqual(quietFor(undefined, now), { kind: 'manual' });
});

test('a timed quiet is on until its end, and over from then', () => {
  const half = quietFor(30, now);
  assert.deepEqual(userQuietAt(half, now + 29 * minute), half);
  assert.equal(userQuietAt(half, now + 30 * minute), undefined);
  assert.deepEqual(userQuietAt({ kind: 'manual' }, now + 1e12), { kind: 'manual' });
  assert.equal(untilQuietEnds(half, now + 10 * minute), 20 * minute);
  assert.equal(untilQuietEnds(half, now + 31 * minute), undefined);
  assert.equal(untilQuietEnds({ kind: 'manual' }, now), undefined);
});

test('calls break through quiet; every other notification is held back', () => {
  const kinds: NoticeKind[] = ['page', 'text', 'missed-call', 'backup', 'phone-call', 'web-call'];
  assert.deepEqual(kinds.filter(breaksThrough), ['phone-call', 'web-call']);
  const on = quietAt({ ...NO_QUIET, user: { kind: 'manual' } }, now);
  assert.deepEqual(kinds.filter((kind) => !silenced(kind, on)), ['phone-call', 'web-call']);
  assert.deepEqual(kinds.filter((kind) => !silenced(kind, undefined)), kinds);
});

test('a screen share brings quiet, and its end takes it away', () => {
  let state = NO_QUIET;
  assert.equal(quietAt(state, now), undefined);
  state = withSharing(state, true);
  assert.deepEqual(quietAt(state, now), { user: undefined, sharing: true });
  state = withSharing(state, false);
  assert.equal(quietAt(state, now), undefined);
});

test("the share's end leaves the user's own quiet on", () => {
  let state = withSharing({ ...NO_QUIET, user: quietFor(60, now) }, true);
  assert.deepEqual(quietAt(state, now), { user: quietFor(60, now), sharing: true });
  state = withSharing(state, false);
  assert.deepEqual(quietAt(state, now), { user: quietFor(60, now), sharing: false });
  // A timed quiet that ended during the share is over when the share ends.
  state = withSharing(withSharing({ ...NO_QUIET, user: quietFor(30, now) }, true), false);
  assert.equal(quietAt(state, now + 45 * minute), undefined);
});

test('Turn off quiet during a share holds for that share, and the next one is quiet again', () => {
  let state = withSharing({ ...NO_QUIET, user: { kind: 'manual' } }, true);
  state = turnedOff(state);
  assert.equal(quietAt(state, now), undefined);
  state = withSharing(state, true);
  assert.equal(quietAt(state, now), undefined, 'the same share goes on');
  state = withSharing(withSharing(state, false), true);
  assert.deepEqual(quietAt(state, now), { user: undefined, sharing: true });
  assert.deepEqual(turnedOff(withSharing(NO_QUIET, false)), NO_QUIET);
});

test('the label says why and until when', () => {
  assert.equal(quietLabel(undefined, clock), undefined);
  assert.equal(quietLabel({ user: { kind: 'manual' }, sharing: false }, clock), 'Quiet until you turn it off');
  assert.equal(quietLabel({ user: { kind: 'manual' }, sharing: true }, clock), 'Quiet until you turn it off');
  assert.equal(quietLabel({ user: quietFor(30, now), sharing: false }, clock), 'Quiet until 14:30');
  assert.equal(quietLabel({ user: quietFor(30, now), sharing: true }, clock), 'Quiet until 14:30 and while you share your screen');
  assert.equal(quietLabel({ user: undefined, sharing: true }, clock), 'Quiet while you share your screen');
});

test('a saved quiet is read back only when it makes sense', () => {
  assert.deepEqual(parseUserQuiet({ kind: 'manual' }), { kind: 'manual' });
  assert.deepEqual(parseUserQuiet({ kind: 'timed', endsAt: now }), { kind: 'timed', endsAt: now });
  for (const bad of [undefined, null, 'manual', {}, { kind: 'timed' }, { kind: 'timed', endsAt: 'soon' }, { kind: 'timed', endsAt: Number.NaN }, { kind: 'timed', endsAt: -5 }, { kind: 'forever' }]) {
    assert.equal(parseUserQuiet(bad), undefined, JSON.stringify(bad));
  }
});

test('a saved end time must fit in a JavaScript Date', () => {
  assert.deepEqual(parseUserQuiet({ kind: 'timed', endsAt: 8.64e15 }), { kind: 'timed', endsAt: 8.64e15 });
  assert.equal(parseUserQuiet({ kind: 'timed', endsAt: 8.64e15 + 1 }), undefined);
});
