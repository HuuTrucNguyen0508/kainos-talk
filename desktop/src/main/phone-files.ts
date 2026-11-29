import { BrowserWindow, ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent, type NativeImage, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PhoneFilesChannel, type PhoneFilesState, type PhoneLink } from '../shared/phone-files.ts';
import { isBrowseOffset, isEntryName, isFileRef, type BrowseResult } from '../shared/sync-protocol.ts';
import type { FileOutcome } from './file-transfer.ts';
import { arrived, failed, linkLost, started, type Downloads } from './phone-downloads.ts';
import type { SmsSync } from './sms-sync.ts';

export interface PhoneFilesOptions {
  /** Folder of the built pages and preloads (dist/). */
  readonly localDir: string;
  /** The theme's page colour, painted before the page loads. */
  readonly background: () => string;
  readonly icon: NativeImage;
  /** The phone sync, while it runs. */
  readonly sync: () => SmsSync | undefined;
}

export interface PhoneFiles {
  /** Opens the Phone files window, or focuses it. */
  show(): void;
  /** The phone sync changed: the window hears of a new phone link. */
  update(): void;
  /** A file from the phone ended, maybe one downloaded here. */
  received(outcome: FileOutcome, fetch?: string): void;
  fetchFailed(id: string, error: string): void;
  linkLost(): void;
  phoneChanged(): void;
  /** The open window's page, for theming. */
  contents(): WebContents | undefined;
}

const NOT_CONNECTED = 'phone not connected';

/** The Phone files window and what it downloaded. Main asks the phone; the window only says what to ask. */
export function createPhoneFiles(options: PhoneFilesOptions): PhoneFiles {
  let window: BrowserWindow | undefined;
  let downloads: Downloads = {};
  let sent = '';
  let phoneRevision = 0;
  let linkRevision = 0;

  function phone(): PhoneLink {
    const now = options.sync()?.state().phone;
    if (!now?.connected) return { kind: 'away', name: now?.name ?? null };
    return now.canBrowse ? { kind: 'ready', name: now.name } : { kind: 'unsupported', name: now.name };
  }
  const state = (): PhoneFilesState => ({ phone: phone(), phoneRevision, linkRevision, downloads });
  /** Tells the window, when something it shows changed. */
  function push(): void {
    const now = state();
    const text = JSON.stringify(now);
    if (text === sent || !window || window.isDestroyed()) return;
    sent = text;
    window.webContents.send(PhoneFilesChannel.state, now);
  }

  const fromWindow = (event: IpcMainEvent | IpcMainInvokeEvent) => window !== undefined && !window.isDestroyed() && event.sender === window.webContents;
  ipcMain.handle(PhoneFilesChannel.getState, (event) => {
    if (!fromWindow(event)) return undefined;
    const now = state();
    sent = JSON.stringify(now);
    return now;
  });
  ipcMain.handle(PhoneFilesChannel.browse, async (event, ref: unknown, offset: unknown): Promise<BrowseResult | undefined> => {
    if (!fromWindow(event)) return undefined;
    if (!(ref === null || isFileRef(ref)) || !isBrowseOffset(offset)) return { ok: false, error: 'not a folder on the phone' };
    return (await options.sync()?.browse(ref, offset)) ?? { ok: false, error: NOT_CONNECTED };
  });
  ipcMain.on(PhoneFilesChannel.fetch, (event, ref: unknown, name: unknown) => {
    if (!fromWindow(event) || !isFileRef(ref) || !isEntryName(name) || downloads[ref]?.status === 'downloading') return;
    const id = randomUUID();
    downloads = started(downloads, ref, name, id);
    push();
    void (options.sync()?.fetch(ref, id) ?? Promise.resolve({ ok: false, error: NOT_CONNECTED })).then((answer) => {
      if (!answer.ok) {
        downloads = failed(downloads, id, answer.error ?? 'failed');
        push();
      }
    });
  });
  ipcMain.on(PhoneFilesChannel.showInFolder, (event, ref: unknown) => {
    const download = fromWindow(event) && typeof ref === 'string' ? downloads[ref] : undefined;
    if (download?.status === 'saved') shell.showItemInFolder(download.path);
  });

  return {
    show() {
      if (window && !window.isDestroyed()) {
        if (window.isMinimized()) window.restore();
        window.focus();
        return;
      }
      const opened = new BrowserWindow({
        width: 760,
        height: 600,
        minWidth: 520,
        minHeight: 380,
        autoHideMenuBar: true,
        title: 'Phone files',
        icon: options.icon,
        backgroundColor: options.background(),
        show: false,
        webPreferences: {
          preload: join(options.localDir, 'preload-phone-files.cjs'),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      window = opened;
      opened.setMenu(null);
      // Nothing in the window leaves it: no links, no new windows.
      opened.webContents.on('will-navigate', (event) => event.preventDefault());
      opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      opened.once('ready-to-show', () => opened.show());
      opened.once('closed', () => {
        if (window === opened) window = undefined;
      });
      void opened.loadFile(join(options.localDir, 'renderer', 'phone-files.html'));
    },
    update: push,
    linkLost() {
      downloads = linkLost(downloads);
      linkRevision++;
    },
    phoneChanged() {
      downloads = {};
      phoneRevision++;
    },
    fetchFailed(id, error) {
      downloads = failed(downloads, id, error);
      push();
    },
    received(outcome, fetch) {
      if (fetch === undefined) return;
      downloads = arrived(downloads, outcome, fetch);
      push();
    },
    contents: () => (window && !window.isDestroyed() ? window.webContents : undefined),
  };
}
