export const SearchChannel = {
  query: 'kainos-search:query',
  state: 'kainos-search:state',
  open: 'kainos-search:open',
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
  readonly pages: readonly PageResult[];
  readonly texts: readonly TextResult[];
  readonly more: boolean;
}

export interface SearchApi {
  onState(listener: (state: SearchState) => void): void;
  query(text: string): void;
  open(revision: number, kind: 'page' | 'text', index: number): void;
}
