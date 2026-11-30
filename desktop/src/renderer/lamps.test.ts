import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutBar } from '../main/bar.ts';
import type { ServiceSnapshot } from '../shared/ipc.ts';
import { LAMP, groupLeft, lampKind, lampSpan, placeLamps, tabStateKind, type LitTile } from './lamps.ts';

const base: ServiceSnapshot = { id: 'discord', name: 'Discord', color: '#5865F2', lit: '#8194FF', glyph: '', paint: 'fill', host: 'discord.com', status: { kind: 'ready' }, unread: { kind: 'none' }, muted: false };

test('a lamp lights exactly when the tab shows a badge: a count lights a bar, a dot a nub', () => {
  assert.equal(lampKind(base, false), undefined);
  assert.equal(lampKind({ ...base, unread: { kind: 'count', count: 3 } }, false), 'bar');
  assert.equal(lampKind({ ...base, unread: { kind: 'marker' } }, false), 'nub');
  // Muted and loading tabs keep their badge, so they keep their lamp too.
  assert.equal(lampKind({ ...base, unread: { kind: 'count', count: 3 }, muted: true }, false), 'bar');
  assert.equal(lampKind({ ...base, unread: { kind: 'marker' }, status: { kind: 'loading' } }, false), 'nub');
});

test('a hibernating, failed or phone-offline tab shows its state icon instead, and has no lamp', () => {
  const unread = { ...base, unread: { kind: 'count', count: 2 } } as const;
  assert.equal(tabStateKind({ ...unread, status: { kind: 'hibernated' } }, false), 'asleep');
  assert.equal(lampKind({ ...unread, status: { kind: 'hibernated' } }, false), undefined);
  assert.equal(lampKind({ ...unread, status: { kind: 'failed', reason: 'ERR_FAILED', host: 'discord.com' } }, false), undefined);
  assert.equal(lampKind(unread, true), undefined);
  assert.equal(tabStateKind({ ...base, muted: true }, false), 'muted');
});

test('the group sits where main centres the floating dock: lamps line up with the tiles in the view', () => {
  for (const [room, width] of [[1000, 820.4], [1440, 611.7], [620, 588], [709, 500.5], [3440, 900]] as const) {
    const chrome = layoutBar({ width: room, height: 700, activeReady: true, activeFullscreen: false, pinned: false, onScreen: true, group: { width: Math.ceil(width), height: 40 }, lamps: undefined, appsOpen: false }).chrome!;
    // The dock page centres the group in the view.
    assert.equal(groupLeft(room, width), chrome.x + (chrome.width - width) / 2, `${room} wide, group ${width}`);
  }
});

const list = { start: 60, end: 600 };
const tiles: LitTile[] = [
  { id: 'inbox', kind: 'bar', centre: 81.5 },
  { id: 'discord', kind: 'nub', centre: 230.25 },
  { id: 'messenger', kind: 'bar', centre: 412 },
];

test('each lamp is centred under its tile in window pixels, its left edge on a whole pixel', () => {
  assert.deepEqual(placeLamps(tiles, list, 300.5), [
    { id: 'inbox', kind: 'bar', left: 372, width: 20 },
    { id: 'discord', kind: 'nub', left: 527, width: 8 },
    { id: 'messenger', kind: 'bar', left: 703, width: 20 },
  ]);
  for (const lamp of placeLamps(tiles, list, 300.5)) {
    const tile = tiles.find((t) => t.id === lamp.id)!;
    assert.ok(Math.abs(lamp.left + lamp.width / 2 - (300.5 + tile.centre)) <= 0.5, lamp.id);
  }
});

test('nothing unread, nothing drawn: no lamps and no strip', () => {
  assert.deepEqual(placeLamps([], list, 100), []);
  assert.equal(lampSpan([]), null);
});

test('the strip spans the first lamp to the last, bezels included: 22px for a single bar', () => {
  assert.deepEqual(lampSpan([{ left: 500, width: LAMP.bar }]), { x: 499, width: 22 });
  assert.deepEqual(lampSpan(placeLamps(tiles, list, 300.5)), { x: 371, width: 353 });
});

test('narrow window, scrolled tab list: tiles out of sight clamp to that end of the list as nubs, 4px apart', () => {
  const all: LitTile[] = [
    { id: 'a', kind: 'bar', centre: 10 },
    { id: 'b', kind: 'bar', centre: 40 },
    { id: 'c', kind: 'bar', centre: 200 },
    { id: 'd', kind: 'nub', centre: 640 },
    { id: 'e', kind: 'bar', centre: 700 },
  ];
  const placed = placeLamps(all, list, 0);
  assert.deepEqual(placed, [
    { id: 'a', kind: 'nub', left: 61, width: 8 },
    { id: 'b', kind: 'nub', left: 75, width: 8 },
    { id: 'c', kind: 'bar', left: 190, width: 20 },
    { id: 'd', kind: 'nub', left: 577, width: 8 },
    { id: 'e', kind: 'nub', left: 591, width: 8 },
  ]);
  // Bezel to bezel, neighbours are LAMP.gap apart; the outer bezels end at the list's ends.
  assert.equal(placed[1]!.left - 1 - (placed[0]!.left + 8 + 1), LAMP.gap);
  assert.equal(placed[0]!.left - 1, list.start);
  assert.equal(placed[4]!.left + 8 + 1, list.end);
});

test('a clamped nub never overlaps a lamp whose tile is just in sight', () => {
  const placed = placeLamps([{ id: 'a', kind: 'bar', centre: 30 }, { id: 'b', kind: 'bar', centre: 66 }], list, 0);
  assert.ok(placed[1]!.left - 1 >= placed[0]!.left + placed[0]!.width + 1 + LAMP.gap, JSON.stringify(placed));
});

test('right-clamped nubs stay inside the list and move a crowded bar left', () => {
  const placed = placeLamps([
    { id: 'a', kind: 'bar', centre: 594 },
    { id: 'b', kind: 'bar', centre: 632 },
    { id: 'c', kind: 'bar', centre: 674 },
  ], list, 0);
  assert.deepEqual(placed, [
    { id: 'a', kind: 'bar', left: 551, width: 20 },
    { id: 'b', kind: 'nub', left: 577, width: 8 },
    { id: 'c', kind: 'nub', left: 591, width: 8 },
  ]);
});

test('at most one lamp per service: seven services, seven lamps', () => {
  const seven: LitTile[] = ['inbox', 'proton-mail', 'discord', 'whatsapp', 'messenger', 'streamroom', 'gmail'].map((id, i) => ({ id, kind: 'bar', centre: 70 + 42 * i }));
  const placed = placeLamps(seven, { start: 50, end: 400 }, 0);
  assert.deepEqual(placed.map((lamp) => lamp.id), seven.map((tile) => tile.id));
  assert.equal(new Set(placed.map((lamp) => lamp.left)).size, 7);
});
