import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { SearchApi, SearchState } from '../src/shared/search.ts';

test('local search labels each source, ignores late replies and opens the keyboard selection', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 350, height: 360 } });
  await page.addInitScript(() => {
    const api: SearchApi = {
      onState(listener) { Reflect.set(window, 'reply', listener); },
      query(value) { Reflect.set(window, 'query', value); },
      open(...args) { Reflect.set(window, 'opened', args); },
    };
    Object.assign(window, { kainosSearch: api });
  });
  await page.goto(new URL('../dist/renderer/search.html', import.meta.url).href);
  const input = page.getByRole('searchbox');
  const results: SearchState = {
    query: 'boat', revision: 3, phone: 'Test phone', conversations: 1, more: false,
    pages: [
      { name: 'Mail Home', matches: 0 },
      { name: 'Mail Work', matches: 3 },
      { name: 'Chat', matches: 'hibernated' },
      { name: 'Forum', matches: 'failed' },
    ],
    texts: [{ title: 'Friends', sender: 'Jo', preview: 'By the <boat>!' }],
  };
  const reply = (state: SearchState) => page.evaluate((value) => Reflect.get(window, 'reply')(value), state);
  await input.fill('boat');
  assert.equal(await page.evaluate(() => Reflect.get(window, 'query')), 'boat');
  await reply(results);
  await reply({ ...results, revision: 2, query: 'old', texts: [] });
  assert.equal(await page.getByRole('button').count(), 2);
  assert.equal(await page.locator('mark').innerText(), 'boat');
  assert.match(await page.locator('main').innerText(), /Hibernating[\s\S]*Unavailable/);
  assert.equal(await page.evaluate(() => document.body.scrollWidth), 350);
  await input.press('Enter');
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'opened')), [3, 'page', 1]);
  await input.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'opened')), [3, 'text', 0]);
  const rows = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, title: 'Sam', sender: null, preview: 'boat ' + i }));
  await reply({ ...results, revision: 4, pages: [], texts: rows });
  const chosen = page.getByRole('button').filter({ hasText: 'boat 8' });
  await chosen.focus();
  const top = await chosen.evaluate((el) => el.getBoundingClientRect().top);
  await page.evaluate(() => {
    const status = document.querySelector('[role=status]')!;
    new MutationObserver(() => status.dataset.repeated = 'yes').observe(status, { childList: true });
  });
  await reply({ ...results, revision: 5, pages: [], texts: [...rows.slice(1), rows[0]!] });
  assert.equal(await chosen.evaluate((el) => el === document.activeElement), true, 'refresh keeps focus on the same conversation');
  assert.ok(Math.abs(await chosen.evaluate((el) => el.getBoundingClientRect().top) - top) < 2);
  assert.equal(await page.getByRole('status').getAttribute('data-repeated'), null);
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'opened')), [5, 'text', 7]);
  await input.fill('gone');
  assert.equal(await page.getByRole('button').count(), 0);
  await reply({ ...results, query: 'gone', pages: [], texts: [] });
  assert.equal(await page.getByRole('heading', { name: 'No matches' }).count(), 1);
});
