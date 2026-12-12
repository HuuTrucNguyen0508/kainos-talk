import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Picture, PictureResult } from '../src/shared/sms-picture.ts';

declare global {
  interface Window {
    replacePhone(): void;
    forgetPhone(): void;
    receivedPictures: Picture[];
    typedTexts: number;
    finishPicture(result: PictureResult): void;
    phoneState(canSendPicture: boolean, to?: string): void;
  }
}

test('Texts previews one picture, keeps SMS separate and sends only on explicit confirmation', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const to = '+33612345678';
  await page.addInitScript((to) => {
    const noop = () => {};
    window.receivedPictures = [];
    window.typedTexts = 0;
    const chat = { title: 'Juliette', key: 'sms|t:42', sender: 'person', isGroup: false, canReply: true, unread: 0,
      lastActivityMs: Date.now(), messages: [{ id: 'm1', timeMs: Date.now(), text: 'How was the coast?', outgoing: false }] };
    let generation = 1;
    const state = (canSendPicture: boolean, pictureTo = to) => ({
      name: 'Studio', phone: { generation, name: 'Pixel 9', connected: true, canSendPicture }, pairing: null,
      conversations: [{ ...chat, pictureTo }, { ...chat, key: 'notice', title: 'Unknown sender' }],
      sending: [], failures: {}, returned: {}, sentAfterAll: {}, newText: {}, call: null, calls: [], callAction: {}, ringAction: {},
    });
    Object.assign(window, { kainosSms: {
      onShown: (show: (visible: boolean) => void) => show(true),
      onState: (render: (s: unknown) => void) => {
        window.phoneState = (can, number) => render(state(can, number));
        window.replacePhone = () => { generation++; render(state(true)); };
        window.forgetPhone = () => { generation++; render({ ...state(false), conversations: [], phone: null }); };
      },
      onOpenKey: noop, onOpenCalls: noop, onOpenNewText: noop, onOpenDial: noop, markRead: noop,
      getState: async () => state(true),
      send: () => window.typedTexts++, reply: () => window.typedTexts++,
      sendPicture: (picture: Picture) => {
        window.receivedPictures.push(picture);
        return new Promise<PictureResult>((resolve) => { window.finishPicture = resolve; });
      },
    } });
  }, to);
  await page.goto(new URL('../dist/renderer/inbox.html', import.meta.url).href);
  const image = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 1800;
    c.height = 1200;
    const ctx = c.getContext('2d')!;
    ctx.scale(3, 3);
    const sky = ctx.createLinearGradient(0, 0, 0, 270);
    sky.addColorStop(0, '#558eac');
    sky.addColorStop(1, '#ffcb8f');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 600, 400);
    ctx.fillStyle = '#fff2bf';
    ctx.beginPath();
    ctx.arc(396, 168, 48, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#235f6d';
    ctx.fillRect(0, 234, 600, 166);
    for (let i = 0; i < 80; i++) {
      ctx.fillStyle = i % 4 ? '#398594' : '#f6c484';
      ctx.fillRect((i * 197) % 600, 235 + (i * 71) % 166, 60, 2);
    }
    ctx.fillStyle = '#173c43';
    ctx.fill(new Path2D('M0 180 L100 105 L205 246 L340 291 L390 400 H0Z'));
    ctx.fillStyle = '#fff8d8';
    ctx.fill(new Path2D('M302 248 L345 171 V248Z M350 248 L350 195 L371 248Z M300 252 H374 L360 262 H312Z'));
    return c.toDataURL('image/png').split(',')[1]!;
  });
  const imageFile = { name: 'Coast.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') };
  const attach = page.getByRole('button', { name: 'Add a picture' });
  const send = page.getByRole('button', { name: 'Send MMS' });
  const dialog = page.getByRole('dialog');
  const remove = page.getByRole('button', { name: 'Remove picture' });
  const output = process.env.KAINOS_PICTURE_PROOF;
  await page.locator('#new-to').fill(to);
  await page.locator('#new-body').fill('Keep this draft');
  const chooser = page.waitForEvent('filechooser');
  await attach.click();
  await (await chooser).setFiles(imageFile);
  await dialog.getByText(/Carrier charges/).waitFor();
  await remove.click();
  assert.equal(await page.locator('#new-body').inputValue(), 'Keep this draft');
  await page.getByRole('button', { name: /Unknown sender/ }).click();
  assert.equal(await attach.count(), 0);
  await page.getByRole('button', { name: /Juliette/ }).click();
  await page.evaluate(() => window.phoneState(false));
  await attach.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.phoneState(true));
  await attach.waitFor();
  if (output) await page.screenshot({ path: output + '-thread.png' });
  const pasteOrDrop = async (type: 'paste' | 'drop') => {
    await page.locator('.composer textarea').evaluate((area, { type, image }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(image), (c) => c.charCodeAt(0))], 'coast.png', { type: 'image/png' }));
      area.dispatchEvent(type === 'paste' ? new ClipboardEvent(type, { clipboardData: transfer, bubbles: true })
        : new DragEvent(type, { dataTransfer: transfer, bubbles: true }));
    }, { type, image });
    await dialog.getByText(/Carrier charges/).waitFor();
  };
  const outside = await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['sample'], 'photo.png', { type: 'image/png' }));
    const drag = (name: string) => new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer });
    const form = document.querySelector('.composer')!;
    form.dispatchEvent(drag('dragover'));
    const prompted = form.hasAttribute('data-drop');
    form.dispatchEvent(drag('dragleave'));
    return [prompted, !form.hasAttribute('data-drop'), !document.body.dispatchEvent(drag('drop'))];
  });
  assert.deepEqual(outside, [true, true, true]);
  assert.equal(await dialog.count(), 0);
  await pasteOrDrop('paste');
  await page.getByLabel('MMS caption').fill('Windy but worth the climb.');
  assert.equal(await page.getByLabel('MMS recipient').inputValue(), to);
  assert.equal(await page.getByLabel('MMS recipient').isEditable(), false);
  assert.equal(await page.evaluate(() => window.receivedPictures.length), 0);
  if (output) await page.screenshot({ path: output + '-preview.png' });
  await page.setViewportSize({ width: 640, height: 480 });
  await page.emulateMedia({ colorScheme: 'dark' });
  if (output) await page.screenshot({ path: output + '-dark.png' });
  await page.evaluate(() => window.phoneState(true, '+33600000000'));
  await dialog.getByText(/recipient changed/).waitFor();
  assert.equal(await send.isDisabled(), true);
  await page.evaluate(() => window.phoneState(true));
  await dialog.getByText(/Carrier charges/).waitFor();
  await remove.click();
  await page.locator('.composer input[type=file]').setInputFiles(imageFile);
  await dialog.getByText(/Carrier charges/).waitFor();
  await page.getByLabel('MMS caption').fill('À demain 📷');
  await send.click();
  assert.ok(await page.getByRole('button', { name: 'Sending…' }).isDisabled());
  assert.equal(await page.locator('.mms .signal').isVisible(), true);
  await page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', ''));
  const still = () => page.locator('.mms .signal').evaluate((bar) => {
    const fill = getComputedStyle(bar, '::after');
    return fill.width === getComputedStyle(bar).width && fill.opacity === '0.45' && fill.animationName === 'none';
  });
  assert.equal(await still(), true);
  if (output) await page.screenshot({ path: output + '-waiting.png' });
  await page.evaluate(() => document.documentElement.removeAttribute('data-reduce-motion'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await still(), true);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const [picture] = await page.evaluate(() => window.receivedPictures);
  assert.equal(picture?.caption, 'À demain 📷');
  assert.equal(picture?.key, 'sms|t:42');
  assert.equal(picture?.to, to);
  assert.ok(picture?.jpeg.startsWith('/9j/') && Buffer.from(picture.jpeg, 'base64').length <= 270_000);
  await page.evaluate(() => window.finishPicture({ status: 'failed', error: 'Mobile data disabled.' }));
  await dialog.getByText(/Mobile data disabled/).waitFor();
  await send.click();
  await page.evaluate(() => window.finishPicture({ status: 'unknown', error: 'Disconnected' }));
  await dialog.getByText(/Check Pixel 9/).waitFor();
  assert.equal(await send.count(), 0);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await pasteOrDrop('drop');
  await send.click();
  await page.evaluate(() => window.finishPicture({ status: 'sent', error: null }));
  await page.getByText(/MMS sent to/).waitFor();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await page.locator('.new-text').click();
  const file = page.locator('.new-form input[type=file]');
  await file.setInputFiles({ ...imageFile, buffer: Buffer.from('not a picture') });
  await dialog.getByText(/Could not read/).waitFor();
  assert.equal(await send.count(), 0);
  await remove.click();
  await file.setInputFiles(imageFile);
  await dialog.getByText(/Carrier charges/).waitFor();
  const number = page.getByLabel('MMS recipient');
  await number.fill('1234567;9999999');
  assert.equal(await send.isDisabled(), true);
  await number.fill('+33 6 12 34 56 70');
  await send.click();
  const last = await page.evaluate(() => window.receivedPictures.at(-1));
  assert.equal(last?.key, null);
  assert.equal(last?.to, '+33612345670');
  assert.equal(last?.caption, '');
  await page.getByRole('button', { name: 'Hide and keep sending', exact: true }).click();
  await page.evaluate(() => window.finishPicture({ status: 'unknown', error: 'Disconnected' }));
  await page.getByText(/Check Pixel 9/).waitFor();
  await file.setInputFiles(imageFile);
  await dialog.getByText(/Carrier charges/).waitFor();
  await number.fill('+33612345670');
  await send.click();
  await page.evaluate(() => window.forgetPhone());
  await page.evaluate(() => window.finishPicture({ status: 'unknown', error: 'Disconnected' }));
  const outcome = await page.getByText(/Check the previous phone/).innerText();
  assert.ok(!outcome.includes('+33612345670'));
  await page.evaluate(() => window.phoneState(true));
  await file.setInputFiles(imageFile);
  await dialog.getByText(/Carrier charges/).waitFor();
  await number.fill('+33612345671');
  await send.click();
  await page.evaluate(() => {
    window.forgetPhone();
    window.phoneState(true);
    window.finishPicture({ status: 'sent', error: null });
  });
  const result = await page.locator('.mms-notice').innerText();
  assert.match(result, /previous phone sent the MMS/);
  assert.ok(!result.includes('+33612345671'));
  assert.equal(await page.evaluate(() => window.receivedPictures.length), 6);
  assert.equal(await page.evaluate(() => window.typedTexts), 0);
  await file.setInputFiles(imageFile);
  await dialog.getByText(/Carrier charges/).waitFor();
  await number.fill('+33612345672');
  await send.click();
  await page.evaluate(() => {
    window.replacePhone();
    window.finishPicture({ status: 'sent', error: null });
  });
  const swapped = await page.locator('.mms-notice').innerText();
  assert.match(swapped, /previous phone sent the MMS/);
  assert.ok(!swapped.includes('+33612345672'));
  const landscape = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 900;
    c.height = 500;
    return c.toDataURL('image/jpeg').split(',')[1]!;
  });
  const jpeg = Buffer.from(landscape, 'base64');
  const orientation6 = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex');
  await file.setInputFiles({ name: 'portrait.jpg', mimeType: 'image/jpeg',
    buffer: Buffer.concat([jpeg.subarray(0, 2), orientation6, jpeg.subarray(2)]) });
  await dialog.getByText(/Carrier charges/).waitFor();
  const portrait = await dialog.locator('canvas').evaluate((node: HTMLCanvasElement) => {
    const box = node.getBoundingClientRect();
    return node.height > node.width && Math.abs(box.width - box.height * node.width / node.height) < 1;
  });
  assert.ok(portrait, 'the preview fits the rotated portrait without letterboxing');
  if (output) await page.screenshot({ path: output + '-portrait.png' });
  await page.evaluate(() => window.replacePhone());
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.mms-notice').count(), 0);
  assert.deepEqual(errors, []);
});
