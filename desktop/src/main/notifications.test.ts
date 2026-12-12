import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync, transformSync } from 'esbuild';

function harness() {
  return runInNewContext(`(() => {
    const mainListeners = new Map(), pageListeners = new Map(), natives = [], requests = [];
    let release, handling, destroyed = false;
    const loading = new Promise(resolve => release = resolve);
    class NativeNotification extends EventTarget {
      static isSupported() { return true; }
      constructor() { super(); natives.push(this); }
      on(type, callback) { this.addEventListener(type, callback); }
      close() { this.dispatchEvent(new Event('close')); }
      show() { this.shown = true; }
    }
    const ses = { fetch: async () => {
      requests.push(1); await loading;
      return new Response(new Uint8Array([1]));
    } };
    const contents = {
      get id() { if (destroyed) throw new Error('Object has been destroyed'); return 1; },
      get session() { if (destroyed) throw new Error('Object has been destroyed'); return ses; },
      isDestroyed: () => destroyed,
      send: (channel, id) => pageListeners.get(channel)?.({}, id),
    };
    let muted = false, quiet, ringing = false;
    const emitted = [];
    const electron = {
      Notification: NativeNotification,
      app: { emit: (name, payload) => emitted.push(payload) },
      ipcMain: { on: (channel, callback) => mainListeners.set(channel, callback) },
      nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
      ipcRenderer: {
        on: (channel, callback) => pageListeners.set(channel, callback),
        send: (channel, payload) => queueMicrotask(() => {
          const result = mainListeners.get(channel)?.({ sender: contents }, payload);
          if (result) handling = result;
        }),
      },
      contextBridge: { executeInMainWorld: ({ func, args }) => func(...args) },
    };
    const { contextBridge, ipcRenderer } = electron;
    const require = () => electron;
    const module = { exports: {} };
    ${buildSync({entryPoints: [fileURLToPath(new URL('./notifications.ts', import.meta.url))], bundle:true, write:false, platform:'node', format:'cjs', external:['electron']}).outputFiles[0]!.text}
    const runtime = { service: { id: 'test', iconHosts: ['example.org'] } };
    const held = [];
    module.exports.forwardNotifications({ held: (id) => held.push(id), runtimeFor: () => runtime, isMuted: () => muted, quiet: () => quiet, ringing: () => ringing, fallbackIcon: {}, focusService() {} });
    ${transformSync(readFileSync(new URL('../preload/service.ts', import.meta.url), 'utf8').split('/** Main passes')[0]!.replace(/^import .*;$/gm, '').replace("import type { CounterReading } from '../shared/unread.ts';", ''), {loader:'ts'}).code}
    return { held, create: (options = {}) => new window.Notification('hello', options), live: () => window.Notification.live.size,
      dismiss: () => natives.at(-1).close(), release, requests, natives, emitted, mute: () => muted = true, destroy: () => destroyed = true,
      handled: () => handling, setQuiet: (on) => quiet = on ? { user: { kind: 'manual' }, sharing: false } : undefined, ring: (on) => ringing = on };
  })()`, {
    process: { argv: [] },
    EventTarget, Event, URL, queueMicrotask, setTimeout, performance, Response, Uint8Array, Buffer, AbortSignal,
    window: { Notification: { permission: 'granted' } }, location: { href: 'https://example.org/' },
    Channel: { notificationShow:'show', notificationClick:'click', notificationClose:'close' },
  });
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('native dismissal, tag replacement, muted rejection and close during icon loading release the shim', async () => {
  const h = harness();
  let closed = 0;
  for (let i = 0; i < 1000; i++) {
    h.create({ tag: 'same-chat' }).onclose = () => closed++;
  }
  await tick();
  assert.equal(h.live(), 1);
  assert.equal(closed, 999);
  h.dismiss();
  assert.equal(h.live(), 0);
  assert.equal(closed, 1000);
  h.mute(); h.create(); await tick();
  assert.equal(h.held.length, 0);
  assert.equal(h.live(), 0);
  const pending = harness();
  pending.create({ icon:'https://example.org/avatar' }).close();
  pending.release(); await tick();
  assert.equal(pending.live(), 0);
  assert.equal(pending.natives.length, 1);
  assert.equal(pending.natives[0].shown, undefined);
});

test('twenty notifications share one avatar fetch and decoded icon', async () => {
  const h = harness();
  for (let i = 0; i < 20; i++) h.create({ icon:'https://example.org/avatar' });
  await tick();
  assert.equal(h.requests.length, 1);
  h.release(); await tick();
  h.create({ icon:'https://example.org/avatar' }); await tick();
  assert.equal(h.requests.length, 1);
  assert.equal(h.natives.length, 21);
});

test('a page closed while its icon loads (its service hibernated) shows no notification', async () => {
  const h = harness();
  h.create({ icon: 'https://example.org/avatar' });
  await tick();
  h.destroy();
  h.release(); await tick();
  assert.equal(h.natives.length, 0);
});

test('during quiet a page notification is held back, unless its page rings for a call', async () => {
  const h = harness();
  h.setQuiet(true);
  let closed = 0;
  h.create().onclose = () => closed++;
  await new Promise((resolve) => setTimeout(resolve, 1800));
  assert.equal(h.natives.length, 0);
  assert.equal(closed, 1, 'the page is told it closed');
  assert.deepEqual([...h.held], ['test']);
  assert.equal(JSON.stringify(h.emitted.map(({ quiet, notification }: { quiet: boolean; notification: unknown }) => ({ quiet, shown: notification !== undefined }))), '[{"quiet":true,"shown":false}]');
  // Ringing already: shown at once.
  h.ring(true);
  h.create(); await tick();
  assert.equal(h.natives.length, 1);
  assert.equal(h.natives[0].shown, true);
  // The ringtone starting just after the notification still lets it through.
  h.ring(false);
  h.create();
  setTimeout(() => h.ring(true), 300);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(h.natives.length, 2);
  // Quiet ending while it waits lets it through too.
  h.ring(false);
  h.create();
  setTimeout(() => h.setQuiet(false), 300);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(h.natives.length, 3);
  assert.deepEqual([...h.held], ['test'], 'calls and notifications delivered after Quiet do not enter catch-up');
});

test('a notification closed during ringing grace stays closed when ringing starts', async () => {
  const h = harness();
  h.setQuiet(true);
  const notice = h.create();
  await tick();
  notice.close();
  h.ring(true);
  await h.handled();
  assert.equal(h.live(), 0);
  assert.equal(h.natives.some((notice: { shown?: boolean }) => notice.shown), false);
});

test('a tab destroyed during ringing grace cannot show its notification', async () => {
  const h = harness();
  h.setQuiet(true);
  h.create();
  await tick();
  h.destroy();
  h.setQuiet(false);
  await h.handled();
  assert.equal(h.natives.length, 0);
});

test('muting during ringing grace takes precedence when ringing starts', async () => {
  const h = harness();
  h.setQuiet(true);
  h.create();
  await tick();
  h.mute();
  h.ring(true);
  await h.handled();
  assert.equal(h.natives.length, 0);
  assert.equal(h.live(), 0);
  assert.equal(h.emitted[0].muted, true);
});
