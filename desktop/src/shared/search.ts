import type { ServiceIcon } from './services.ts';

export const SearchChannel = {
  count: 'kainos-search:count',
  counted: 'kainos-search:counted',
  query: 'kainos-search:query',
  state: 'kainos-search:state',
  open: 'kainos-search:open',
  rendered: 'kainos-search:rendered',
} as const;

export const MAX_SEARCH_LENGTH = 200;

export interface TextResult {
  readonly title: string;
  readonly sender: string | null;
  readonly preview: string;
}

export interface PageResult {
  readonly name: string;
  readonly matches: number | 'ready' | 'hibernated' | 'loading' | 'failed';
}

/** Only the main process knows the service IDs and message keys behind the rows. */
export interface SearchState {
  readonly revision: number;
  readonly query: string;
  readonly phone: string | undefined;
  readonly conversations: number;
  readonly pages: readonly (PageResult & { id: number; icon: ServiceIcon; accountNumber?: number })[];
  readonly texts: readonly (TextResult & { id: number })[];
  readonly more: boolean;
}

export interface SearchApi {
  onState(listener: (state: SearchState) => void): void;
  query(text: string): void;
  open(revision: number, kind: 'page' | 'text', index: number): void;
}

export function countPageMatches(renderedText: string, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const text = renderedText.toLowerCase();
  let count = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) count++;
  return count;
}
