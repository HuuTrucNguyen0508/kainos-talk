import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDockIndex, parseLampSpan, parseMenuPoint } from './ipc.ts';

test('a menu point is two finite, non-negative numbers, rounded', () => {
  assert.deepEqual(parseMenuPoint({ x: 56.4, y: 72.6 }), { x: 56, y: 73 });
  assert.deepEqual(parseMenuPoint({ x: 0, y: 0 }), { x: 0, y: 0 });
  for (const raw of [undefined, null, 5, {}, { x: 1 }, { x: '1', y: 2 }, { x: Number.NaN, y: 1 }, { x: Infinity, y: 1 }, { x: -4, y: 1 }, { x: 1e7, y: 1 }]) {
    assert.equal(parseMenuPoint(raw), undefined, String(JSON.stringify(raw)));
  }
});

test('a place among the dock tabs is a whole number from 0', () => {
  assert.equal(parseDockIndex(0), 0);
  assert.equal(parseDockIndex(4), 4);
  for (const raw of [undefined, null, '2', -1, 1.5, Number.NaN, Infinity, 1000, { index: 2 }]) assert.equal(parseDockIndex(raw), undefined, String(raw));
});

test('the dock page\'s lamp strip is null, or a whole x and a positive whole width', () => {
  assert.equal(parseLampSpan(null), null);
  assert.deepEqual(parseLampSpan({ x: 487, width: 22 }), { x: 487, width: 22 });
  for (const raw of [undefined, 5, {}, { x: 1 }, { x: 1.5, width: 22 }, { x: 1, width: 0 }, { x: '1', width: 22 }, { x: 1, width: 1e9 }]) {
    assert.equal(parseLampSpan(raw), undefined, String(JSON.stringify(raw)));
  }
});
