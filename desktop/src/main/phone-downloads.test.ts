import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrived, failed, linkLost, started } from './phone-downloads.ts';
import { PAGE_ENTRIES, formatSize, pageLabel } from '../shared/phone-files.ts';
import { MAX_BROWSE_ENTRIES } from '../shared/sync-protocol.ts';

test('a download ends saved under the name it got', () => {
  let downloads = started({}, 'r1:a.jpg', 'a.jpg', 'fetch-1');
  assert.deepEqual(downloads, { 'r1:a.jpg': { status: 'downloading', name: 'a.jpg', id: 'fetch-1' } });
  downloads = arrived(downloads, { ok: true, name: 'a (1).jpg', path: '/home/u/Downloads/a (1).jpg' }, 'fetch-1');
  assert.deepEqual(downloads['r1:a.jpg'], { status: 'saved', name: 'a.jpg', savedAs: 'a (1).jpg', path: '/home/u/Downloads/a (1).jpg' });
});

test('a refused fetch or a failed transfer fails the corresponding download', () => {
  let downloads = started(started({}, 'r1:a', 'a', 'fetch-1'), 'r1:b', 'b', 'fetch-2');
  downloads = failed(downloads, 'fetch-1', 'folder no longer shared');
  assert.deepEqual(downloads['r1:a'], { status: 'failed', name: 'a', error: 'folder no longer shared' });
  assert.equal(arrived(downloads, { ok: true, name: 'b', path: '/d/b' }, 'other-id'), downloads);
  downloads = arrived(downloads, { ok: false, name: 'b', error: 'disk full' }, 'fetch-2');
  assert.deepEqual(downloads['r1:b'], { status: 'failed', name: 'b', error: 'disk full' });
});

test('same-name downloads can finish out of order and a stale result cannot settle a retry', () => {
  const outcome = { ok: true, name: 'a', path: '/d/a' } as const;
  let downloads = started(started({}, 'r1:x/a', 'a', 'fetch-1'), 'r1:y/a', 'a', 'fetch-2');
  downloads = arrived(downloads, outcome, 'fetch-2');
  assert.deepEqual([downloads['r1:x/a']!.status, downloads['r1:y/a']!.status], ['downloading', 'saved']);
  downloads = started(downloads, 'r1:y/a', 'a', 'retry');
  assert.equal(arrived(downloads, outcome, 'fetch-2'), downloads);
  assert.equal(failed(downloads, 'fetch-2', 'late failure'), downloads);
  assert.equal(downloads['r1:y/a']!.status, 'downloading');
});

test('a lost link fails what is still on its way and keeps what was saved', () => {
  const saved = arrived(started({}, 'r1:a', 'a', 'fetch-1'), { ok: true, name: 'a', path: '/d/a' }, 'fetch-1');
  assert.equal(linkLost(saved), saved);
  const downloads = linkLost(started(saved, 'r1:b', 'b', 'fetch-2'));
  assert.deepEqual(downloads, { 'r1:a': saved['r1:a'], 'r1:b': { status: 'failed', name: 'b', error: 'phone disconnected' } });
});

test('sizes and page ranges read the way the window shows them', () => {
  assert.deepEqual([0, 1023, 1024, 3_145_728, 52_428_800, 3 * 1024 ** 4].map(formatSize), ['0 B', '1023 B', '1.0 KB', '3.0 MB', '50 MB', '3.0 TB']);
  assert.equal(pageLabel(0, 3, 3), '3 items');
  assert.equal(pageLabel(0, 1, 1), '1 item');
  assert.equal(pageLabel(0, 0, 0), '0 items');
  assert.equal(pageLabel(0, 500, 1234, (n) => n.toLocaleString('en-US')), 'Showing 1–500 of 1,234');
  assert.equal(pageLabel(1000, 234, 1234), 'Showing 1001–1234 of 1234');
  assert.equal(PAGE_ENTRIES, MAX_BROWSE_ENTRIES, "Previous steps back by the phone's page");
});
