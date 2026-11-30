import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServiceSnapshot } from '../shared/ipc.ts';
import { describe as describeService, retryMessage } from './describe.ts';

const base: ServiceSnapshot = { id: 'discord', name: 'Discord', color: '#5865F2', lit: '#8194FF', glyph: '', paint: 'fill', host: 'discord.com', status: { kind: 'ready' }, unread: { kind: 'none' }, muted: false };

test('names the service and every state a sighted user sees on its tile', () => {
  assert.equal(describeService(base), 'Discord');
  assert.equal(describeService({ ...base, unread: { kind: 'count', count: 4 } }), 'Discord, 4 unread');
  assert.equal(describeService({ ...base, unread: { kind: 'marker' }, muted: true }), 'Discord, new activity, notifications muted');
  assert.equal(describeService({ ...base, status: { kind: 'loading' } }), 'Discord, loading');
  assert.equal(describeService({ ...base, status: { kind: 'hibernated' }, muted: true }), 'Discord, hibernating, opens when selected, notifications muted');
  assert.equal(
    describeService({ ...base, status: { kind: 'failed', reason: 'x', host: 'discord.com' }, unread: { kind: 'count', count: 2 }, muted: true }),
    'Discord, 2 unread, failed to load, notifications muted',
  );
});

test('Texts says when the phone is not connected', () => {
  assert.equal(describeService({ ...base, id: 'inbox', name: 'Texts', host: '', unread: { kind: 'count', count: 3 } }, true), 'Texts, 3 unread, phone not connected');
});

test('failed tab with an automatic retry says so, and formats the countdown in seconds', () => {
  assert.equal(
    describeService({ ...base, status: { kind: 'failed', reason: 'ERR_INTERNET_DISCONNECTED', host: 'discord.com', retryAt: 20_000 } }),
    'Discord, failed to load, trying again automatically',
  );
  assert.equal(retryMessage(20_000, 5_000), 'Trying again in 15 s.');
  assert.equal(retryMessage(9_200, 5_000), 'Trying again in 5 s.');
  assert.equal(retryMessage(5_001, 5_000), 'Trying again in 1 s.');
  assert.equal(retryMessage(5_000, 5_000), 'Trying again…');
  assert.equal(retryMessage(4_000, 5_000), 'Trying again…');
});
