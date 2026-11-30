import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SyncConversation, SyncMessage } from '../shared/sync-protocol.ts';
import { matching, matchingMessage, previewSnippet, splitBySender, titleMarks, unreadIn } from './texts.ts';

const message = (id: string, text: string, timeMs: number, outgoing = false): SyncMessage => ({
  id,
  sender: outgoing ? null : 'Someone',
  text,
  timeMs,
  outgoing,
  status: outgoing ? 'sent' : 'incoming',
  media: null,
  image: null,
});

const at = (key: string, title: string, sender: 'person' | 'service', unread: number, messages?: readonly SyncMessage[]): SyncConversation => ({
  key,
  title,
  isGroup: false,
  sender,
  unread,
  lastActivityMs: messages?.at(-1)?.timeMs ?? 1,
  canReply: true,
  messages: messages ?? [{ id: key, sender: title, text: `hello from ${title}`, timeMs: 1, outgoing: false, status: 'incoming', media: null, image: null }],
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

test('matchingMessage picks the newest matching message and ignores title matches', () => {
  const garage = at('g', 'Garage Delaunay', 'person', 0, [
    message('g1', 'We ordered winter tyres for Tuesday', 100),
    message('g2', 'The new tyres are fitted now', 200),
    message('g3', 'Thanks!', 300, true),
  ]);
  assert.equal(matchingMessage(garage, 'tyres')?.id, 'g2');
  assert.equal(matchingMessage(garage, '  TYRES  ')?.id, 'g2');
  assert.equal(matchingMessage(garage, 'tuesday')?.id, 'g1');
  assert.equal(matchingMessage(garage, ''), undefined);
  assert.equal(matchingMessage(garage, '   '), undefined);
  assert.equal(matchingMessage(garage, 'missing'), undefined);
  // Matches in the person's name keep today's preview even if a message also mentions it.
  const camille = at('c', 'Camille', 'person', 0, [
    message('c1', 'hello from Camille', 100),
    message('c2', 'See you at 8', 200),
  ]);
  assert.equal(matchingMessage(camille, 'camille'), undefined);
  assert.equal(matchingMessage(camille, 'from camille')?.id, 'c1');
  // Equal timestamps keep the later message in array order.
  const tied = at('t', 'Mum', 'person', 0, [
    message('m1', 'bring bread', 500),
    message('m2', 'fresh bread please', 500),
  ]);
  assert.equal(matchingMessage(tied, 'bread')?.id, 'm2');
});

const oneLine = { lines: 1 } as const;

test('a preview highlights non-overlapping case-insensitive matches', () => {
  assert.deepEqual(previewSnippet('The new tyres are winter TYRES.', 'tyres', oneLine).ranges, [
    { start: 8, end: 13 },
    { start: 25, end: 30 },
  ]);
  assert.deepEqual(previewSnippet('aaaa', 'aa', oneLine).ranges, [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
  assert.deepEqual(previewSnippet('Garage', '  ', oneLine).ranges, []);
  assert.deepEqual(previewSnippet('', 'tyres', oneLine).ranges, []);
  // Turkish dotted capital İ lowers to two code units; ranges still map back to the original string.
  const text = 'İstanbul tyres';
  const ranges = previewSnippet(text, 'tyres', oneLine).ranges;
  assert.deepEqual(ranges.map((r) => text.slice(r.start, r.end)), ['tyres']);
});

test('previewSnippet keeps nearby matches intact and trims far-off matches cleanly at a word boundary', () => {
  const short = previewSnippet('Your car is ready.', 'car', oneLine);
  assert.equal(short.text, 'Your car is ready.');
  assert.deepEqual(short.ranges, [{ start: 5, end: 8 }]);

  const long = 'Hey, just wanted to let you know we replaced the winter tyres on your car today.';
  const trimmed = previewSnippet(long, 'tyres', oneLine);
  assert.ok(trimmed.text.startsWith('…'), trimmed.text);
  assert.deepEqual(
    trimmed.ranges.map((r) => trimmed.text.slice(r.start, r.end)),
    ['tyres'],
  );
  assert.ok(trimmed.ranges[0]!.start <= 15, `match stays near the start: ${trimmed.text}`);
});

test('Unicode title and body matches highlight the original graphemes', () => {
  for (const [text, query] of [['ΟΣ', 'ος'], ['𐐀', '𐐨'], ['İİİ', '\u0307i']] as const) {
    const titleMatch = at('title', text, 'person', 0);
    const bodyMatch = at('body', 'Someone', 'person', 0, [message('match', text, 1)]);
    assert.deepEqual(matching([titleMatch, bodyMatch], query), [titleMatch, bodyMatch]);
    assert.equal(matchingMessage(titleMatch, query), undefined);
    assert.equal(matchingMessage(bodyMatch, query)?.id, 'match');
    assert.deepEqual(previewSnippet(text, query, oneLine), {
      text,
      ranges: [{ start: 0, end: text.length }],
    });
  }
});

test('the preview clips both ends and gives the outgoing prefix room on the first line', () => {
  const body = `${'x'.repeat(100)}needle ${'x'.repeat(100)}`;
  const person = previewSnippet(body, 'needle', { lines: 1, prefix: 'You: ' });
  const notice = previewSnippet(body, 'needle', { lines: 3 });

  assert.ok(person.text.startsWith('You: …'));
  assert.ok(person.text.endsWith('…'));
  assert.ok(person.text.length <= 32);
  assert.ok(person.text.indexOf('needle') <= 15);
  assert.ok(notice.text.startsWith('…') && notice.text.endsWith('…'));
  assert.ok(notice.text.length > person.text.length && notice.text.length <= 110);
  for (const clip of [person, notice]) {
    assert.deepEqual(clip.ranges.map(({ start, end }) => clip.text.slice(start, end)), ['needle']);
  }
});

test('both preview cuts keep graphemes whole', () => {
  const emoji = '👩🏽‍💻';
  const start = previewSnippet(`xxxxxxxxxxxxxxxxxxxx${emoji}xxxxxxxxxxneedle`, 'needle', oneLine);
  assert.equal(start.text, '…xxxxxxxxxxneedle');

  const end = previewSnippet(`needle${'x'.repeat(22)}${emoji}end`, 'needle', oneLine);
  assert.equal(end.text, `needle${'x'.repeat(22)}…`);

  const partial = previewSnippet(`x${emoji}x`, '💻', oneLine);
  assert.deepEqual(partial.ranges.map(({ start, end }) => partial.text.slice(start, end)), [emoji]);
});

test('100 previews of 10,000 characters each produce at most eight marks per row', () => {
  const conversations = Array.from({ length: 100 }, (_, index) =>
    at(String(index), 'Someone', 'person', 0, [message('long', 'ab'.repeat(5_000), 1)]),
  );
  const results = matching(conversations, 'a');
  assert.equal(results.length, 100);
  for (const result of results) {
    const match = matchingMessage(result, 'a');
    assert.ok(match);
    const snippet = previewSnippet(match.text, 'a', oneLine);
    assert.ok(snippet.text.length <= 32);
    assert.ok(snippet.ranges.length > 0 && snippet.ranges.length <= 8);
    assert.ok(snippet.ranges.every(({ start, end }) => snippet.text.slice(start, end) === 'a'));
  }
});

test('a matching name is marked in full, never cut like a preview', () => {
  const name = 'Alice, Bob, Carol, Dave, Eve, Frank and Georgina';
  const marked = titleMarks(name, 'georgina');
  assert.equal(marked.text, name, 'the whole name, as when it does not match');
  assert.deepEqual(marked.ranges, [{ start: name.indexOf('Georgina'), end: name.length }]);
  assert.deepEqual(titleMarks('Anna', 'n').ranges, [{ start: 1, end: 2 }, { start: 2, end: 3 }]);
  assert.deepEqual(titleMarks('aaaa', 'aa').ranges, [{ start: 0, end: 2 }, { start: 2, end: 4 }], 'repeats are found one after another, as in previews');
  assert.deepEqual(titleMarks('Mum', '  ').ranges, [], 'a blank search marks nothing');
});

