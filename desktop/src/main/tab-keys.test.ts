import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_UNREAD, type Unread } from '../shared/unread.ts';
import { flipTarget, nextUnread, previousAfterSwitch } from './tab-keys.ts';

const tabs = ['inbox', 'proton-mail', 'discord', 'whatsapp', 'messenger'];
const unread = (counts: Record<string, Unread>) => (id: string) => counts[id] ?? NO_UNREAD;
const two: Unread = { kind: 'count', count: 2 };
const marker: Unread = { kind: 'marker' };

test('next unread is the first tab after the open one with something unread', () => {
  assert.equal(nextUnread(tabs, 'proton-mail', unread({ inbox: two, whatsapp: two })), 'whatsapp');
  // A marker ("• Discord") counts as unread.
  assert.equal(nextUnread(tabs, 'proton-mail', unread({ discord: marker, whatsapp: two })), 'discord');
});

test('it wraps round the dock, and repeated presses walk every unread tab', () => {
  const of = unread({ inbox: two, discord: marker, messenger: two });
  const walked: string[] = [];
  let active = 'whatsapp';
  for (let press = 0; press < 4; press++) {
    active = nextUnread(tabs, active, of)!;
    walked.push(active);
  }
  assert.deepEqual(walked, ['messenger', 'inbox', 'discord', 'messenger']);
});

test('the open tab comes last: alone unread, it stays; nothing unread, there is none', () => {
  assert.equal(nextUnread(tabs, 'discord', unread({ discord: two })), 'discord');
  assert.equal(nextUnread(tabs, 'discord', unread({})), undefined);
  assert.equal(nextUnread([], 'discord', unread({ discord: two })), undefined);
});

test('services without a tab (hidden or switched off) are not in the list, so never picked', () => {
  // The caller passes the dock's tabs; Discord hidden is simply not among them.
  const shown = tabs.filter((id) => id !== 'discord');
  assert.equal(nextUnread(shown, 'proton-mail', unread({ discord: two, messenger: two })), 'messenger');
  // A tab on screen that is no longer in the dock: the walk starts at the first tab.
  assert.equal(nextUnread(shown, 'discord', unread({ inbox: two, messenger: two })), 'inbox');
});

test('Ctrl+Tab flips to the tab shown before, and back', () => {
  let previous: string | undefined;
  let active = 'inbox';
  const go = (to: string) => {
    previous = previousAfterSwitch(previous, active, to);
    active = to;
  };
  assert.equal(flipTarget(previous, active, tabs), undefined, 'nothing shown before yet');
  go('whatsapp');
  assert.equal(flipTarget(previous, active, tabs), 'inbox');
  go(flipTarget(previous, active, tabs)!);
  assert.equal(active, 'inbox');
  assert.equal(flipTarget(previous, active, tabs), 'whatsapp');
  // Opening the tab already on screen changes nothing.
  go('inbox');
  assert.equal(flipTarget(previous, active, tabs), 'whatsapp');
});

test('the tab shown before must still have a tab in the dock', () => {
  assert.equal(flipTarget('discord', 'inbox', tabs.filter((id) => id !== 'discord')), undefined);
  assert.equal(flipTarget('inbox', 'inbox', tabs), undefined);
});
