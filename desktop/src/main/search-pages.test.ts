import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { countPageMatches, SearchChannel } from '../shared/search.ts';
import { highlight, searchPage, type SearchService } from './search-pages.ts';

function fixture() {
  const calls: string[] = [];
  const page = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(),
    mainFrame: {},
    request: 0,
    send(channel: string, id: number, query: string) {
      assert.equal(channel, SearchChannel.count);
      this.request = id;
      calls.push('count ' + query);
    },
    isDestroyed: () => false,
    isCrashed: () => false,
    isLoadingMainFrame: () => false,
    findInPage(text: string) { calls.push(text); return 42; },
    stopFindInPage(action: string) { calls.push(action); },
  });
  const service: SearchService = {
    id: 'mail-2', name: 'Work mail', status: 'ready', webContents: page as unknown as WebContents,
  };
  return { calls, page, service };
}

test('rendered counts are literal, non-overlapping and case insensitive', () => {
  assert.equal(countPageMatches('A+B then a+b and abb', 'a+b'), 2);
  assert.equal(countPageMatches('aaaaa', 'aa'), 2);
  assert.equal(countPageMatches('a', ' '), 0);
});

test('counts only the current main-frame reply without invoking native find', async () => {
  const { page, service, calls } = fixture();
  const result = searchPage(service, 'June', new AbortController().signal);
  const event = { senderFrame: page.mainFrame };
  page.ipc.emit(SearchChannel.counted, {}, page.request, 9);
  page.ipc.emit(SearchChannel.counted, event, page.request - 1, 12);
  page.ipc.emit(SearchChannel.counted, event, page.request, -1);
  page.ipc.emit(SearchChannel.counted, event, page.request, 5);
  assert.deepEqual(await result, { name: 'Work mail', matches: 5 });
  assert.deepEqual(calls, ['count June']);
  assert.deepEqual(page.ipc.eventNames(), []);
  assert.deepEqual(page.eventNames(), []);
});

test('hibernated, loading and failed pages stay untouched, as do blank queries', async () => {
  const { service, calls } = fixture();
  const { signal } = new AbortController();
  for (const status of ['hibernated', 'loading', 'failed'] as const) {
    assert.equal((await searchPage({ ...service, status }, 'June', signal)).matches, status);
  }
  assert.equal((await searchPage(service, '', signal)).matches, 'ready');
  assert.deepEqual(calls, []);
});

test('cancellation and timeout release listeners even when a page never replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, service, calls } = fixture();
  const controller = new AbortController();
  const first = searchPage(service, 'June', controller.signal);
  controller.abort();
  assert.equal((await first).matches, 'failed');
  const second = searchPage(service, 'July', new AbortController().signal);
  t.mock.timers.tick(2_000);
  assert.equal((await second).matches, 'failed');
  assert.deepEqual(calls, ['count June', 'count July']);
  assert.deepEqual(page.ipc.eventNames(), []);
  assert.deepEqual(page.eventNames(), []);
});

test('leaving the chosen page clears its highlight once', () => {
  const { service, calls, page } = fixture();
  const selection = highlight(service.webContents!, 'June');
  page.emit('before-input-event', {}, { type: 'keyUp' });
  assert.deepEqual(calls, ['June']);
  page.emit('blur');
  selection.abort();
  assert.deepEqual(calls, ['June', 'clearSelection']);
  assert.deepEqual(page.eventNames(), []);
});
