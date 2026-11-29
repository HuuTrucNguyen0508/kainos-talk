// The Phone files window: browse the folders the phone shares and download from them
// (docs/phone-files-plan.md). Main owns the phone link; the window keeps where it is.
import type { BrowseResult } from './sync-protocol.ts';

export const PhoneFilesChannel = {
  /** Window to main: what the window shows around the list (PhoneFilesState). */
  getState: 'kainos-files:get-state',
  /** Main to the window: the phone link or a download changed (PhoneFilesState). */
  state: 'kainos-files:state',
  /** Window to main: a page of a folder (ref or null, offset); answers a BrowseResult. */
  browse: 'kainos-files:browse',
  /** Window to main: download a file (ref, name) into the folder for phone files. */
  fetch: 'kainos-files:fetch',
  /** Window to main: open the folder a downloaded file (by ref) was saved in, with it selected. */
  showInFolder: 'kainos-files:show-in-folder',
} as const;

/** The phone, as the window needs it: able to browse, away, or on a Kainos Talk without folders. */
export type PhoneLink =
  | { readonly kind: 'ready'; readonly name: string }
  | { readonly kind: 'away'; readonly name: string | null }
  | { readonly kind: 'unsupported'; readonly name: string };

/** A file the user downloaded from the phone, from Download until it is saved or fails. */
export type Download =
  | { readonly status: 'downloading'; readonly name: string; readonly id: string }
  | { readonly status: 'saved'; readonly name: string; readonly savedAs: string; readonly path: string }
  | { readonly status: 'failed'; readonly name: string; readonly error: string };

export interface PhoneFilesState {
  readonly phone: PhoneLink;
  readonly phoneRevision: number;
  readonly linkRevision: number;
  /** By the file's ref, oldest first. */
  readonly downloads: Readonly<Record<string, Download>>;
}

/** The window's only API, exposed as window.kainosFiles. */
export interface PhoneFilesApi {
  getState(): Promise<PhoneFilesState | undefined>;
  onState(listener: (state: PhoneFilesState) => void): void;
  browse(ref: string | null, offset: number): Promise<BrowseResult>;
  fetch(ref: string, name: string): void;
  showInFolder(ref: string): void;
}

/** Most entries the phone lists at once: sync-protocol's MAX_BROWSE_ENTRIES, which the window can't import. */
export const PAGE_ENTRIES = 500;

/** "3.1 MB": bytes in steps of 1024, one decimal under 10. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** "Showing 1–500 of 1,234" for a page of `shown` entries from `offset`; "3 items" when one page holds them all. */
export function pageLabel(offset: number, shown: number, total: number, number: (n: number) => string = String): string {
  if (offset === 0 && shown >= total) return total === 1 ? '1 item' : `${number(total)} items`;
  return `Showing ${number(offset + 1)}–${number(offset + shown)} of ${number(total)}`;
}
