import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import type { PanelApi, PanelTab } from '../src/shared/panel.ts';

test('the tab marker tracks the selected view and respects changes to reduced motion', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 530, height: 590 } });
  page.setDefaultTimeout(4000);
  await page.addInitScript(() => {
    let show: (tab: PanelTab) => void;
    const api: PanelApi = {
      onState(listener) {
        show = (tab) => listener({ tab, heading: tab, detail: '', count: 0, rows: [] }, true);
        show('commands');
      },
      tab: (tab) => show(tab),
      run() {},
    };
    Object.assign(window, { kainosPanel: api });
  });
  await page.goto(new URL('../dist/renderer/panel.html', import.meta.url).href);
  const marker = () => page.evaluate(() => {
    const nav = document.querySelector('nav')!;
    const bar = getComputedStyle(nav, '::after');
    const active = nav.querySelector('[aria-pressed=true]')!.getBoundingClientRect();
    const x = parseFloat(bar.left) + new DOMMatrixReadOnly(bar.transform === 'none' ? '' : bar.transform).m41;
    return { animated: bar.transitionDuration !== '0s', aligned: Math.abs(x - active.left) < 1 && Math.abs(parseFloat(bar.width) - active.width) < 1 };
  });
  await page.getByText('Catch up', { exact: true }).click();
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
  assert.deepEqual(await marker(), { animated: true, aligned: true });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 350, height: 400 });
  await page.getByRole('button', { name: 'Phone' }).click();
  assert.deepEqual(await marker(), { animated: false, aligned: true });
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
});
