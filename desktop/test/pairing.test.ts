import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { THEMES } from '../src/shared/theme.ts';

test('pairing instructions stay clear of the numbers and the computer name stays readable', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const name = 'studio-' + 'w'.repeat(56);
  await page.addInitScript((name) => {
    const noop = () => {};
    Object.assign(window, {
      kainosSms: {
        onShown: (show: (visible: boolean) => void) => show(true),
        onState: noop, onOpenKey: noop, onOpenCalls: noop, onOpenNewText: noop, onOpenDial: noop,
        getState: async () => ({ name, listening: { ok: true }, conversations: [] }),
      },
    });
  }, name);
  await page.goto(new URL('../dist/renderer/inbox.html', import.meta.url).href);
  await page.getByRole('heading', { name: 'Connect your phone' }).waitFor();
  await page.getByText(name, { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const { id } of THEMES) {
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, id);
    for (const [width, height] of [[640, 416], [800, 600], [1280, 720], [1600, 900]] as const) {
      await page.setViewportSize({ width, height });
      const rows = await page.getByRole('listitem').evaluateAll((items) => items.map((item) => {
        const row = item.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(item);
        return [...text.getClientRects()].every((rect) =>
          rect.left >= row.left + 28 && rect.right <= row.right + 1 && rect.top >= row.top && rect.bottom <= row.bottom,
        );
      }));
      assert.deepEqual(rows, [true, true, true], `${id} at ${width}×${height}`);
      const help = page.getByText('Computer not listed?');
      await help.scrollIntoViewIfNeeded();
      const bounds = await help.boundingBox();
      assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= height);
    }
  }
});
