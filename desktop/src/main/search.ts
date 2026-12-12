import { BrowserWindow, screen, type BaseWindow, type IpcMainEvent, type NativeImage, type WebContents } from 'electron';
import { join } from 'node:path';
import { SearchChannel, MAX_SEARCH_LENGTH, type SearchState } from '../shared/search.ts';
import type { SmsState } from '../shared/sms.ts';
import { highlight, pageStatus, searchPage, type SearchService } from './search-pages.ts';
import { searchTexts } from './search-texts.ts';

export function createSearch(options: {
  parent: BaseWindow;
  icon: NativeImage;
  background(): string;
  services(): readonly SearchService[];
  sms(): SmsState | undefined;
  openText(key: string, messageId?: string): void;
  openService(id: string): void;
}) {
  let dialog: BrowserWindow | undefined;
  let refresh: (() => void) | undefined;
  let highlighted: AbortController | undefined;

  function close(): void {
    highlighted?.abort();
    highlighted = undefined;
    dialog?.destroy();
  }

  function sources() {
    const sms = options.sms();
    return {
      phone: sms?.phone?.name,
      conversations: sms?.phone ? sms.conversations : [],
      services: options.services().map((service) => ({ ...service, status: pageStatus(service) })),
    };
  }

  function listen(window: BrowserWindow): void {
    const contents = window.webContents;
    let snapshot = sources();
    let revision = 0;
    let query = '';
    let pending = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let results: SearchState | undefined;
    let texts: ReturnType<typeof searchTexts>['hits'] = [];

    function cancel(): void {
      revision++;
      clearTimeout(timer);
      pending.abort();
      results = undefined;
      texts = [];
    }

    function update(checkTexts = true): void {
      const next = sources();
      const previous = snapshot;
      snapshot = next;
      const scopeChanged = next.phone !== previous.phone || next.services.length !== previous.services.length ||
        next.services.some(({ id, name, webContents }, index) => {
          const old = previous.services[index]!;
          return id !== old.id || name !== old.name || webContents !== old.webContents;
        });
      if (scopeChanged && query) return close();
      const textsChanged = checkTexts && (next.conversations.length !== previous.conversations.length ||
        next.conversations.some((conversation, i) => conversation !== previous.conversations[i]));
      if (scopeChanged || textsChanged || next.services.some((service, i) => service.status !== previous.services[i]!.status)) start(query);
    }

    async function run(signal: AbortSignal): Promise<void> {
      const { services } = snapshot;
      const pages = await Promise.all(services.map((service) => searchPage(service, query, signal)));
      if (signal.aborted) return;
      // Use the latest texts, but discard page counts if the account changed while Chromium searched.
      update(false);
      if (signal.aborted || dialog !== window || contents.isDestroyed()) return;
      const { conversations, phone } = snapshot;
      const { hits, more } = searchTexts(conversations, query);
      texts = hits;
      results = { revision, query, phone, conversations: conversations.length, pages, texts: hits.map((hit) => hit.row), more };
      contents.send(SearchChannel.state, results);
    }

    function start(text: string): void {
      cancel();
      query = text;
      pending = new AbortController();
      const { signal } = pending;
      if (!query) return void run(signal);
      for (const { webContents: page, status } of snapshot.services) {
        if (!page || status !== 'ready') continue;
        const navigate = (event: { isMainFrame: boolean }) => {
          if (event.isMainFrame) close();
        };
        page.on('did-start-navigation', navigate);
        signal.addEventListener('abort', () => page.off('did-start-navigation', navigate), { once: true });
      }
      timer = setTimeout(() => void run(signal), 180);
    }

    const trusted = (event: IpcMainEvent) => dialog === window && event.sender === contents && event.senderFrame === contents.mainFrame;
    contents.ipc.on(SearchChannel.query, (event, text: unknown) => {
      if (!trusted(event) || typeof text !== 'string' || text.length > MAX_SEARCH_LENGTH) return;
      update();
      if (dialog === window) start(text.trim());
    });
    contents.ipc.on(SearchChannel.open, (event, version: unknown, kind: unknown, index: unknown) => {
      if (!trusted(event) || typeof index !== 'number' || !Number.isSafeInteger(index)) return;
      update();
      if (!results || results.revision !== version || !query || dialog !== window) return;
      if (kind === 'text') {
        const hit = texts[index];
        if (!hit) return;
        close();
        options.openText(hit.key, hit.messageId);
      } else if (kind === 'page') {
        const matches = results.pages[index]?.matches;
        const service = snapshot.services[index];
        if (typeof matches !== 'number' || !matches || !service?.webContents || pageStatus(service) !== 'ready') return;
        close();
        options.openService(service.id);
        highlighted = highlight(service.webContents, query);
      }
    });
    refresh = update;
    window.once('closed', () => {
      cancel();
      if (dialog === window) {
        dialog = undefined;
        refresh = undefined;
      }
    });
  }

  function show(): void {
    highlighted?.abort();
    highlighted = undefined;
    if (dialog && !dialog.isDestroyed()) {
      if (dialog.isMinimized()) dialog.restore();
      dialog.show();
      dialog.focus();
      return;
    }
    const area = screen.getDisplayMatching(options.parent.getBounds()).workAreaSize;
    const opened = new BrowserWindow({
      parent: options.parent, title: 'Kainos Talk — Search',
      width: Math.min(570, area.width), height: Math.min(590, area.height),
      minWidth: 350, minHeight: 360,
      ...(process.platform === 'linux' && { type: 'dialog', resizable: false }),
      show: false, icon: options.icon, backgroundColor: options.background(),
      webPreferences: {
        preload: join(__dirname, 'preload-search.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
      },
    });
    dialog = opened;
    listen(opened);
    opened.setMenu(null);
    opened.on('page-title-updated', (event) => event.preventDefault());
    opened.webContents.on('will-navigate', (event) => event.preventDefault());
    opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    opened.webContents.once('did-finish-load', () => { if (!opened.isDestroyed()) opened.show(); });
    void opened.loadFile(join(__dirname, 'renderer', 'search.html'));
  }
  return { show, update: () => refresh?.(), close, contents: (): WebContents | undefined => dialog?.webContents };
}
