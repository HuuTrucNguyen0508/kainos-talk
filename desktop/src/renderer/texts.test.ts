import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SyncConversation } from '../shared/sync-protocol.ts';
import { matching, splitBySender, unreadIn } from './texts.ts';

const at = (key: string, title: string, sender: 'person' | 'service', unread: number): SyncConversation => ({
  key,
  title,
  isGroup: false,
  sender,
  unread,
  lastActivityMs: 1,
  canReply: true,
  messages: [{ id: key, sender: title, text: `hello from ${title}`, timeMs: 1, outgoing: false, status: 'incoming', media: null, image: null }],
});

test('people and notices split by sender and keep their order', () => {
  const all = [at('a', 'Camille', 'person', 0), at('b', 'StripeLink', 'service', 1), at('c', 'Maman', 'person', 2), at('d', '36679', 'service', 2)];
  const { people, notices } = splitBySender(all);
  assert.deepEqual(people.map((c) => c.key), ['a', 'c']);
  assert.deepEqual(notices.map((c) => c.key), ['b', 'd']);
  assert.equal(unreadIn(people), 2);
  assert.equal(unreadIn(notices), 3);
});

test('search matches names and message text, ignoring case', () => {
  const all = [at('a', 'Camille', 'person', 0), at('b', 'StripeLink', 'service', 1)];
  assert.deepEqual(matching(all, 'stripe').map((c) => c.key), ['b']);
  assert.deepEqual(matching(all, 'FROM CAMILLE').map((c) => c.key), ['a']);
  assert.equal(matching(all, '  ').length, 2);
});
