import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { THEMES } from '../src/shared/theme.ts';
import type { SettingsApi, SettingsState } from '../src/shared/settings.ts';

test('Settings previews every theme and respects both system and app motion preferences', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 790, height: 598 } });
  page.setDefaultTimeout(4000);
  await page.addInitScript(() => {
    const state: SettingsState = {
      theme: 'daylight', dock: true, reducedMotion: false, login: false, keys: undefined, quiet: undefined,
      apps: ['Texts', 'Proton Mail', 'Discord', 'Discord · Work', 'Messenger'].map((name) => ({ name, id: name, muted: false })),
      phone: undefined, clipboard: false, folder: '/home/user/Downloads',
    };
    let update: (state: SettingsState) => void;
    const api: SettingsApi = {
      onState(listener) { update = listener; listener(state); },
      change(change) {
        if (change.kind === 'theme') {
          state.theme = change.value;
          document.documentElement.dataset.theme = change.value;
        }
        if (change.kind === 'reducedMotion') {
          state.reducedMotion = change.value;
          document.documentElement.toggleAttribute('data-reduce-motion', change.value);
        }
        update(state);
      },
    };
    Object.assign(window, { kainosSettings: api });
  });
  await page.goto(new URL('../dist/renderer/settings.html', import.meta.url).href);
  await page.evaluate(() => document.fonts.ready);
  for (const { id, name, surface } of THEMES) {
    await page.getByRole('radio', { name, exact: true }).check();
    const color = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--surface').trim());
    assert.equal(color, surface);
    if (process.env.KAINOS_VERIFY_DIR) {
      await page.screenshot({ path: process.env.KAINOS_VERIFY_DIR + '/settings-' + id + '.png', animations: 'disabled' });
    }
  }
  const tabs = page.getByRole('tablist');
  await tabs.getByRole('tab', { name: 'General' }).focus();
  for (const [key, name] of [['ArrowDown', 'Notifications'], ['End', 'Shortcuts'], ['ArrowRight', 'General'], ['ArrowUp', 'Shortcuts'], ['Home', 'General']] as const) {
    await page.keyboard.press(key);
    assert.equal(await tabs.locator('[aria-selected=true]:focus').innerText(), name);
    assert.equal(await page.getByRole('tabpanel', { name }).count(), 1);
    assert.equal(await tabs.locator('[tabindex="0"]').count(), 1);
  }
  const motion = page.locator('#reducedMotion');
  const animated = () => page.evaluate(() => getComputedStyle(document.querySelector('#dock')!, '::after').transitionDuration !== '0s');
  assert.equal(await animated(), true);
  await motion.check();
  assert.equal(await animated(), false);
  await motion.uncheck();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForSelector('#reducedMotion:disabled:checked');
  assert.equal(await animated(), false);
  for (const width of [790, 640, 350]) {
    await page.setViewportSize({ width, height: width === 350 ? 360 : 598 });
    await page.waitForSelector('nav[aria-orientation=' + (width > 680 ? 'vertical' : 'horizontal') + ']');
    for (const name of ['General', 'Notifications', 'Phone', 'Shortcuts']) {
      await page.getByRole('tab', { name, exact: true }).click();
      const fits = await page.evaluate(() => document.body.scrollWidth <= innerWidth && document.querySelector('main')!.scrollWidth <= document.querySelector('main')!.clientWidth);
      assert.ok(fits, name + ' at ' + width);
      if (name === 'Phone') assert.ok(await page.locator('#clipboard').isDisabled());
      if (name === 'Shortcuts') assert.ok(await page.locator('#keys').isHidden());
    }
  }
  await page.getByRole('tab', { name: 'General' }).click();
  const panel = page.locator('main');
  const scrolled = await panel.evaluate((node) => { node.scrollTop = 218; return node.scrollTop; });
  assert.ok(scrolled > 100);
  await page.getByRole('tab', { name: 'Phone' }).click();
  await page.getByRole('tab', { name: 'General' }).click();
  assert.equal(await panel.evaluate((node) => node.scrollTop), scrolled, 'returning to a section restores its scroll position');
});
