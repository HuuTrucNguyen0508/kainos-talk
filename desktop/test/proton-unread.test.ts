import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { Channel } from '../src/shared/ipc.ts';
import { findService } from '../src/shared/services.ts';
import { parseCounterReading, unreadFromPage, unreadLabel } from '../src/shared/unread.ts';

test('Proton uses only the Inbox counter, falling back to the title when the sidebar disappears', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  await page.setContent(`
    <title>(4) Archive | Proton Mail</title>
    <nav data-testid="navigation-link:archive"><span data-testid="navigation-link:unread-count">4</span></nav>
    <nav data-testid="navigation-link:inbox"><span data-testid="navigation-link:unread-count">12</span></nav>
  `);
  await page.evaluate((counterChannel) => {
    const electron = {
      contextBridge: { executeInMainWorld() {} },
      ipcRenderer: {
        on() {},
        send(channel: string, value: unknown) {
          if (channel === counterChannel) Reflect.set(window, 'reading', value);
        },
      },
    };
    Object.assign(window, { process: { argv: ['--kainos-service=proton-mail'] }, require: () => electron });
  }, Channel.unreadCounter);
  await page.addScriptTag({ path: fileURLToPath(new URL('../dist/preload-service.cjs', import.meta.url)) });

  const proton = findService('proton-mail')!;
  const badge = async () => {
    await page.clock.fastForward(2000);
    const counter = parseCounterReading(await page.evaluate(() => Reflect.get(window, 'reading')));
    return unreadLabel(unreadFromPage(proton.unread(await page.title()), counter));
  };
  assert.equal(await badge(), '12');
  const inbox = page.getByTestId('navigation-link:inbox');
  const count = inbox.getByTestId('navigation-link:unread-count');
  for (const [text, expected] of [
    ['99+', '99+'],
    ['1 234', '99+'],
    ['0', ''],
    ['7) leftover', ''],
    ['•', ''],
    ['1,234,567,890,123,456,789', ''],
    [' '.repeat(40) + '8', '8'],
  ] as const) {
    await count.evaluate((el, text) => { el.textContent = text; }, text);
    assert.equal(await badge(), expected, JSON.stringify(text));
  }
  await count.evaluate((el) => el.remove());
  assert.equal(await badge(), '');
  await inbox.evaluate((el) => el.remove());
  assert.equal(await badge(), '4');
});
