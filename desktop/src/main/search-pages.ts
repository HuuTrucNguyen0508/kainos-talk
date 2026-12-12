import type { IpcMainEvent, WebContents } from 'electron';
import type { ServiceStatus } from '../shared/ipc.ts';
import { SearchChannel, type PageResult } from '../shared/search.ts';

export interface SearchService {
  readonly id: string;
  readonly name: string;
  readonly webContents?: WebContents | undefined;
  readonly status: ServiceStatus['kind'];
}

export function pageStatus(service: SearchService): ServiceStatus['kind'] {
  if (service.status !== 'ready') return service.status;
  const page = service.webContents;
  if (!page || page.isDestroyed() || page.isCrashed()) return 'failed';
  return page.isLoadingMainFrame() ? 'loading' : 'ready';
}

let nextRequest = 0;

// Chromium's findInPage scrolls the first match into view. Only use it after the user picks a tab.
export async function searchPage(service: SearchService, query: string, signal: AbortSignal): Promise<PageResult> {
  const { name, webContents: page } = service;
  const status = pageStatus(service);
  if (!query || !page || status !== 'ready') return { name, matches: status };
  return new Promise((resolve) => {
    const request = ++nextRequest;
    const ipc = page.ipc;
    const finish = (matches: number | 'failed') => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      ipc.off(SearchChannel.counted, counted);
      page.off('destroyed', cancel);
      page.off('render-process-gone', cancel);
      resolve({ name, matches });
    };
    const cancel = () => finish('failed');
    const counted = (event: IpcMainEvent, id: unknown, matches: unknown) => {
      if (id !== request || event.senderFrame !== page.mainFrame) return;
      if (typeof matches === 'number' && Number.isSafeInteger(matches) && matches >= 0) finish(matches);
    };
    const timer = setTimeout(cancel, 2000);
    ipc.on(SearchChannel.counted, counted);
    page.once('destroyed', cancel);
    page.once('render-process-gone', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      page.send(SearchChannel.count, request, query);
    } catch {
      cancel();
    }
  });
}

/** Leave the chosen page's matches visible until the user moves on. */
export function highlight(page: WebContents, query: string): AbortController {
  const controller = new AbortController();
  const clear = () => controller.abort();
  const key = (_event: unknown, input: { type: string }) => {
    if (input.type === 'keyDown') clear();
  };
  const timer = setTimeout(clear, 30_000);
  controller.signal.addEventListener('abort', () => {
    clearTimeout(timer);
    page.off('before-input-event', key);
    page.off('blur', clear);
    page.off('did-start-navigation', clear);
    page.off('destroyed', clear);
    if (!page.isDestroyed() && !page.isCrashed()) page.stopFindInPage('clearSelection');
  }, { once: true });
  page.on('before-input-event', key);
  page.once('blur', clear);
  page.once('did-start-navigation', clear);
  page.once('destroyed', clear);
  try {
    page.findInPage(query, { findNext: true });
  } catch {
    clear();
  }
  return controller;
}
