// Download rows are keyed by file ref. Each attempt has its own fetch request ID.
import { basename } from 'node:path';
import type { Download } from '../shared/phone-files.ts';
import type { FileOutcome } from './file-transfer.ts';

export type Downloads = Readonly<Record<string, Download>>;

/** Download pressed: the file is on its way, last in the list. */
export function started(downloads: Downloads, ref: string, name: string, id: string): Downloads {
  const { [ref]: _, ...rest } = downloads;
  return { ...rest, [ref]: { status: 'downloading', name, id } };
}

function waitingFor(downloads: Downloads, id: string): string | undefined {
  return Object.keys(downloads).find((ref) => {
    const download = downloads[ref];
    return download?.status === 'downloading' && download.id === id;
  });
}

export function failed(downloads: Downloads, id: string, error: string): Downloads {
  const ref = waitingFor(downloads, id);
  if (ref === undefined) return downloads;
  return { ...downloads, [ref]: { status: 'failed', name: downloads[ref]!.name, error } };
}

export function arrived(downloads: Downloads, outcome: FileOutcome, id: string): Downloads {
  if (!outcome.ok) return failed(downloads, id, outcome.error);
  const ref = waitingFor(downloads, id);
  if (ref === undefined) return downloads;
  return { ...downloads, [ref]: { status: 'saved', name: downloads[ref]!.name, savedAs: basename(outcome.path), path: outcome.path } };
}

/** The phone went away: nothing still on its way will come. */
export function linkLost(downloads: Downloads): Downloads {
  if (!Object.values(downloads).some((download) => download.status === 'downloading')) return downloads;
  return Object.fromEntries(
    Object.entries(downloads).map(([ref, download]) => [ref, download.status === 'downloading' ? { status: 'failed', name: download.name, error: 'phone disconnected' } : download]),
  );
}
