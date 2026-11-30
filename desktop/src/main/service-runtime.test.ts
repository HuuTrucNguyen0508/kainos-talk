import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { Channel } from '../shared/ipc.ts';
import { findService } from '../shared/services.ts';
import type { createServiceRuntime } from './service-runtime.ts';

class TestContents extends EventEmitter {
  readonly ipc = new EventEmitter();
  openHandler?: (details: { url: string }) => { createWindow?: (created: { webContents: TestContents }) => void };
  setWindowOpenHandler(handler: NonNullable<TestContents['openHandler']>) {
    this.openHandler = handler;
  }
  async loadURL() {}
  isDestroyed() { return false; }
  close() { this.emit('destroyed'); }
}

const runtimeSource = buildSync({
  entryPoints: [fileURLToPath(new URL('./service-runtime.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['electron'],
}).outputFiles[0]!.text;

function sharingRuntime(t: { after: (dispose: () => void) => void }) {
  const page = new TestContents();
  const ses = {
    setUserAgent() {},
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDisplayMediaRequestHandler() {},
  };
  class TestView {
    readonly webContents: TestContents;
    constructor(options: { webContents?: TestContents }) { this.webContents = options.webContents ?? page; }
    setBackgroundColor() {}
  }
  const electron = { WebContentsView: TestView, session: { fromPartition: () => ses } };
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  runInNewContext(runtimeSource, { module, require: (id: string) => id === 'electron' ? electron : require(id), URL, process, setImmediate });
  const createRuntime: typeof createServiceRuntime = Reflect.get(module.exports, 'createServiceRuntime');
  const service = findService('messenger');
  assert.ok(service);
  let sharing: boolean | undefined;
  const runtime = createRuntime(service, {
    userAgent: '', preload: '', localDir: '', background: '', hibernated: true,
    onChange: () => { sharing = runtime.sharingScreen(); },
    onViewCreated() {}, onViewClosed() {}, openLink() {},
  });
  t.after(() => runtime.dispose());
  runtime.wake();
  return { page, reportedSharing: () => sharing };
}

test('a clean page exit immediately reports that the screen share ended', (t) => {
  const { page, reportedSharing } = sharingRuntime(t);
  page.emit('dom-ready');
  page.ipc.emit(Channel.screenShare, {}, true);
  assert.equal(reportedSharing(), true);
  page.emit('render-process-gone', {}, { reason: 'clean-exit' });
  assert.equal(reportedSharing(), false);
});

for (const event of ['did-navigate', 'render-process-gone']) {
  test(`a call window's ${event} immediately reports that the screen share ended`, (t) => {
    const { page, reportedSharing } = sharingRuntime(t);
    const call = new TestContents();
    page.openHandler?.({ url: 'about:blank' }).createWindow?.({ webContents: call });
    call.ipc.emit(Channel.screenShare, {}, true);
    assert.equal(reportedSharing(), true);
    call.emit(event);
    assert.equal(reportedSharing(), false);
  });
}
