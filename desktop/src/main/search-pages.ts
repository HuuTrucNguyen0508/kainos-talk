import type { Result, WebContents } from 'electron';
import type { ServiceStatus } from '../shared/ipc.ts';
import type { PageResult } from '../shared/search.ts';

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

/** A count is useful only for the document we searched. Never keep a selection in another tab. */
export async function searchPage(service: SearchService, query: string, signal: AbortSignal): Promise<PageResult> {
  const { name, webContents: page } = service;
  const status = pageStatus(service);
  if (!query || !page || status !== 'ready') return { name, matches: status };
  return new Promise((resolve) => {
    let requestId: number;
    const finish = (matches: number | 'failed') => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      page.off('found-in-page', found);
      page.off('destroyed', cancel);
      page.off('render-process-gone', cancel);
      if (!page.isDestroyed() && !page.isCrashed()) page.stopFindInPage('clearSelection');
      resolve({ name, matches });
    };
    const cancel = () => finish('failed');
    const found = (_event: unknown, result: Result) => {
      if (result.requestId === requestId && result.finalUpdate) finish(result.matches);
    };
    const timer = setTimeout(cancel, 2000);
    page.on('found-in-page', found);
    page.once('destroyed', cancel);
    page.once('render-process-gone', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      requestId = page.findInPage(query, { findNext: true });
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
