import type { BrowserWindow, IpcMainEvent, WebContents } from 'electron';
import { toolWindow, type ToolOptions } from './tool-window.ts';
import { SearchChannel, MAX_SEARCH_LENGTH, type SearchState } from '../shared/search.ts';
import type { ServiceIcon } from '../shared/services.ts';
import type { SmsState } from '../shared/sms.ts';
import { highlight, pageStatus, searchPage, type SearchService } from './search-pages.ts';
import { searchTexts } from './search-texts.ts';

export function createSearch(options: ToolOptions & {
  services(): readonly (SearchService & { icon: ServiceIcon; accountNumber?: number })[];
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
    let refreshAfterRender = false;
    let nextRow = 0;
    let rowIds = new Map<string, number>();
    const revisions = new Map<number, {
      pages: (string | undefined)[];
      texts: { key: string; messageId: string | undefined }[];
    }>();

    function cancel(): void {
      clearTimeout(timer);
      pending.abort();
    }

    function update({ checkTexts = true } = {}): void {
      const next = sources();
      const previous = snapshot;
      snapshot = next;
      const scopeChanged = next.phone !== previous.phone || next.services.length !== previous.services.length ||
        next.services.some(({ id, name, webContents }, index) => {
          const old = previous.services[index]!;
          return id !== old.id || name !== old.name || webContents !== old.webContents;
        });
      if (next.phone !== previous.phone && query) return close();
      const textsChanged = checkTexts && (next.conversations.length !== previous.conversations.length ||
        next.conversations.some((conversation, i) => conversation !== previous.conversations[i]));
      if (scopeChanged || textsChanged || next.services.some((service, i) => service.status !== previous.services[i]!.status)) start(query);
    }

    async function run(signal: AbortSignal): Promise<void> {
      if (revisions.size === 2) {
        refreshAfterRender = true;
        return;
      }
      const { services } = snapshot;
      const pages = await Promise.all(services.map((service) => searchPage(service, query, signal)));
      if (signal.aborted) return;
      update({ checkTexts: false });
      if (signal.aborted || dialog !== window || contents.isDestroyed()) return;
      const { conversations, phone } = snapshot;
      const { hits, more } = searchTexts(conversations, query);
      revision++;
      const ids = new Map<string, number>();
      function rowId(key: string): number {
        const id = rowIds.get(key) ?? ++nextRow;
        ids.set(key, id);
        return id;
      }
      revisions.set(revision, {
        pages: pages.map(({ matches }, i) => typeof matches === 'number' && matches > 0 ? services[i]!.id : undefined),
        texts: hits.map(({ key, messageId }) => ({ key, messageId })),
      });
      const results: SearchState = {
        revision, query, phone, conversations: conversations.length, more,
        pages: pages.map((page, index) => {
          const { id, icon, accountNumber } = services[index]!;
          return { ...page, id: rowId('page:' + id), icon, ...(accountNumber && { accountNumber }) };
        }),
        texts: hits.map(({ row, key }) => ({ ...row, id: rowId('text:' + key) })),
      };
      rowIds = ids;
      contents.send(SearchChannel.state, results);
    }

    function start(text: string): void {
      cancel();
      refreshAfterRender = false;
      if (text !== query) {
        revisions.clear();
        rowIds.clear();
      }
      query = text;
      pending = new AbortController();
      const { signal } = pending;
      if (!query) return void run(signal);
      for (const { webContents: page } of snapshot.services) {
        if (!page || page.isDestroyed()) continue;
        const refreshPage = () => start(query);
        const inPage = (_event: unknown, _url: string, mainFrame: boolean) => {
          if (mainFrame) refreshPage();
        };
        page.on('did-navigate-in-page', inPage);
        page.on('did-finish-load', refreshPage);
        signal.addEventListener('abort', () => {
          page.off('did-navigate-in-page', inPage);
          page.off('did-finish-load', refreshPage);
        }, { once: true });
      }
      timer = setTimeout(() => void run(signal), 180);
    }

    const trusted = (event: IpcMainEvent) => dialog === window && event.sender === contents && event.senderFrame === contents.mainFrame;
    contents.ipc.on(SearchChannel.query, (event, text: unknown) => {
      if (!trusted(event) || typeof text !== 'string' || text.length > MAX_SEARCH_LENGTH) return;
      update();
      if (dialog === window) start(text.trim());
    });
    contents.ipc.on(SearchChannel.rendered, (event, version: unknown) => {
      if (!trusted(event) || typeof version !== 'number' || !revisions.has(version)) return;
      for (const id of revisions.keys()) if (id < version) revisions.delete(id);
      if (refreshAfterRender && revisions.size < 2) start(query);
    });
    contents.ipc.on(SearchChannel.open, (event, version: unknown, kind: unknown, index: unknown) => {
      if (!trusted(event) || typeof index !== 'number' || !Number.isSafeInteger(index)) return;
      update();
      const shown = typeof version === 'number' && revisions.get(version);
      if (!shown || !query || dialog !== window) return;
      if (kind === 'text') {
        const hit = shown.texts[index];
        if (!hit || !snapshot.conversations.some(({ key }) => key === hit.key)) return;
        close();
        options.openText(hit.key, hit.messageId);
      } else if (kind === 'page') {
        const id = shown.pages[index];
        const service = snapshot.services.find((item) => item.id === id);
        if (!service || service.status === 'hibernated') return;
        close();
        options.openService(service.id);
        if (service.webContents && pageStatus(service) === 'ready') highlighted = highlight(service.webContents, query);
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
    const opened = toolWindow(options, 'search', 'Kainos Talk — Search', 570, 590);
    dialog = opened;
    listen(opened);
  }
  return { show, update: () => refresh?.(), close, contents: (): WebContents | undefined => dialog?.webContents };
}
