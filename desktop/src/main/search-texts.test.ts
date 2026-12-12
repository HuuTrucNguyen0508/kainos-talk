import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SyncConversation, SyncMessage } from '../shared/sync-protocol.ts';
import { searchTexts } from './search-texts.ts';

function message(id: string, text: string, sender: string | null = null): SyncMessage {
  return { id, text, sender, outgoing: false, status: 'incoming', timeMs: 1, image: null, media: null };
}

function thread(key: string, title: string, ...messages: SyncMessage[]): SyncConversation {
  return { key, title, messages, sender: 'person', isGroup: true, unread: 0, canReply: false, lastActivityMs: 1 };
}

test('one result per thread opens its newest match by body or sender, or the thread for a name', () => {
  const conversations = [
    thread('a', 'Family', message('1', 'meet Aria'), message('2', 'On my way', 'Aria'), message('3', 'OK')),
    thread('b', 'Aria', message('4', 'How about Monday?')),
    thread('c', 'Team', message('5', 'Call ARIA after work'), message('6', 'Tomorrow')),
    thread('d', 'No match'),
  ];
  assert.deepEqual(searchTexts(conversations, ' aRiA ').hits, [
    { key: 'a', messageId: '2', row: { title: 'Family', sender: 'Aria', preview: 'On my way' } },
    { key: 'b', messageId: undefined, row: { title: 'Aria', sender: null, preview: 'How about Monday?' } },
    { key: 'c', messageId: '5', row: { title: 'Team', sender: null, preview: 'Call ARIA after work' } },
  ]);
  assert.deepEqual(searchTexts(conversations, '  '), { hits: [], more: false });
});

test('preview keeps a distant match, treats punctuation literally and bounds unrelated text', () => {
  const long = 'xyz '.repeat(400);
  const items = [thread('a', 'Courier', message('1', long + '[42] 📦 ' + long))];
  const body = searchTexts(items, '[42]').hits[0]!.row.preview;
  assert.ok(body.includes('[42] 📦'));
  assert.ok(body.length <= 110);
  assert.ok(searchTexts(items, 'courier').hits[0]!.row.preview.length <= 200);
  assert.equal(searchTexts(items, '.*').hits.length, 0);
});

test('only reports truncation when another conversation actually matches', () => {
  const items = Array.from({ length: 100 }, (_, i) => thread(String(i), 'Travel'));
  assert.equal(searchTexts([...items, thread('a', 'Quiet')], 'travel').more, false);
  const { hits, more } = searchTexts([...items, thread('b', 'Travel')], 'travel');
  assert.equal(hits.length, 100);
  assert.equal(more, true);
});
