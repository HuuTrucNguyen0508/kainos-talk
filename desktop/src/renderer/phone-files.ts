import { PAGE_ENTRIES, pageLabel, formatSize, type Download, type PhoneFilesApi, type PhoneFilesState } from '../shared/phone-files.ts';
import type { Listing, PhoneEntry } from '../shared/sync-protocol.ts';
import './phone-files.css';

declare global {
  interface Window {
    readonly kainosFiles: PhoneFilesApi;
  }
}

const api = window.kainosFiles;
const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
const trailList = $<HTMLOListElement>('#trail');
const list = $<HTMLUListElement>('#list');
const scrollArea = $('main');
const columns = $<HTMLDivElement>('#columns');
const empty = $<HTMLElement>('#empty');
const emptyAction = $<HTMLButtonElement>('#empty-action');
const range = $<HTMLParagraphElement>('#range');
const pager = $<HTMLDivElement>('#pager');
const previous = $<HTMLButtonElement>('#previous');
const next = $<HTMLButtonElement>('#next');
const download = $<HTMLButtonElement>('#download');

/** A folder opened on the way down from the shared folders. */
interface Crumb {
  readonly ref: string;
  readonly name: string;
}
type Loaded = { readonly kind: 'loading' } | { readonly kind: 'ready'; readonly listing: Listing } | { readonly kind: 'failed'; readonly error: string };
/** Where the window is: the folder (the last crumb; none is the shared folders), its page, and what is picked on it. */
interface View {
  readonly trail: readonly Crumb[];
  readonly offset: number;
  readonly loaded: Loaded;
  /** Refs of the files picked for Download, on this page. */
  readonly selected: ReadonlySet<string>;
  /** The row with keyboard focus, and the one a Shift+click selects from. */
  readonly focus: number;
  readonly anchor: number | null;
}

let view: View = { trail: [], offset: 0, loaded: { kind: 'loading' }, selected: new Set(), focus: 0, anchor: null };
let shared: PhoneFilesState = { phone: { kind: 'away', name: null }, phoneRevision: 0, linkRevision: 0, downloads: {} };
/** Only the answer to the newest browse is shown. */
let asking = 0;

const number = new Intl.NumberFormat();
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

const entries = (): readonly PhoneEntry[] => (view.loaded.kind === 'ready' ? view.loaded.listing.entries : []);
const set = (patch: Partial<View>) => {
  view = { ...view, ...patch };
  render();
};

/** Opens a page of a folder; `focusRef` is the row to land on once it shows (the folder just left). */
function go(trail: readonly Crumb[], offset = 0, focusRef?: string): void {
  const listHadFocus = list.contains(document.activeElement) || trailList.contains(document.activeElement);
  const ticket = ++asking;
  set({ trail, offset, loaded: { kind: 'loading' }, selected: new Set(), focus: 0, anchor: null });
  scrollArea.scrollTop = 0;
  if (shared.phone.kind !== 'ready') return;
  void load(offset);

  async function load(pageOffset: number): Promise<void> {
    const result = await api.browse(trail.at(-1)?.ref ?? null, pageOffset);
    if (ticket !== asking) return;
    if (result.ok && result.entries.length === 0 && pageOffset > 0 && pageOffset >= result.total) {
      const lastOffset = Math.floor(Math.max(0, result.total - 1) / PAGE_ENTRIES) * PAGE_ENTRIES;
      return load(lastOffset);
    }
    const loaded: Loaded = result.ok ? { kind: 'ready', listing: result } : { kind: 'failed', error: result.error };
    const landing = loaded.kind === 'ready' ? loaded.listing.entries.findIndex((entry) => entry.ref === focusRef) : -1;
    set({ offset: pageOffset, loaded, focus: Math.max(0, landing) });
    if (listHadFocus || focusRef !== undefined) focusRow();
  }
}
const open = (entry: PhoneEntry) => go([...view.trail, { ref: entry.ref, name: entry.name }]);
function up(): void {
  if (view.trail.length === 0) return;
  go(view.trail.slice(0, -1), 0, view.trail.at(-1)!.ref);
}

function svg(symbol: string, className = 'ic'): SVGSVGElement {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', className);
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${symbol}`);
  icon.append(use);
  return icon;
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function renderTrail(): void {
  const crumbs: (Crumb | null)[] = [null, ...view.trail];
  trailList.replaceChildren(
    ...crumbs.map((crumb, i) => {
      const item = document.createElement('li');
      const name = crumb?.name ?? 'Shared folders';
      if (i === crumbs.length - 1) {
        const current = element('h1', '', name);
        current.id = 'current';
        current.setAttribute('aria-current', 'page');
        item.append(current);
      } else {
        const button = element('button', 'crumb', name);
        button.type = 'button';
        button.addEventListener('click', () => go(view.trail.slice(0, i), 0, view.trail[i]?.ref));
        item.append(button, svg('i-open', 'ic sep'));
      }
      return item;
    }),
  );
}

function statusLine(entry: PhoneEntry, state: Download | undefined): HTMLElement | null {
  if (!state) return null;
  if (state.status === 'downloading') return element('span', 'state', 'Downloading…');
  if (state.status === 'failed') return element('span', 'state failed', `Not downloaded: ${state.error}`);
  const line = element('span', 'state saved', state.savedAs === entry.name ? 'Saved' : `Saved as ${state.savedAs}`);
  const show = element('button', 'show', 'Show in folder');
  show.type = 'button';
  show.tabIndex = -1;
  show.addEventListener('click', (event) => {
    event.stopPropagation();
    api.showInFolder(entry.ref);
  });
  line.append(show);
  return line;
}

function row(entry: PhoneEntry, index: number): HTMLLIElement {
  const item = element('li', 'row');
  item.setAttribute('role', 'option');
  item.dataset.ref = entry.ref;
  item.tabIndex = index === view.focus ? 0 : -1;
  if (entry.dir) item.dataset.dir = '';
  else item.setAttribute('aria-selected', String(view.selected.has(entry.ref)));
  const name = element('span', 'name');
  name.append(element('span', 'title', entry.name));
  const state = statusLine(entry, shared.downloads[entry.ref]);
  if (state) name.append(state);
  const date = element('span', 'date', entry.mtimeMs === null ? '' : when.format(entry.mtimeMs));
  item.append(
    element('span', entry.dir ? 'check none' : 'check'),
    svg(entry.dir ? 'i-folder' : entry.mime?.startsWith('image/') ? 'i-image' : 'i-file'),
    name,
    element('span', 'size', entry.size === null ? '' : formatSize(entry.size)),
    date,
    entry.dir ? svg('i-open', 'ic go') : element('span', ''),
  );
  item.addEventListener('click', (event) => activate(index, event.shiftKey));
  return item;
}

/** Says what is missing instead of the list: the phone, its folders, or the folder. */
function emptyState(): { title: string; body: string; action?: string } | undefined {
  const { phone } = shared;
  const name = phone.name ?? 'Your phone';
  if (phone.kind === 'away') return { title: `${name} isn't connected`, body: 'Open Kainos Talk on the phone. Its folders show here again once it connects.' };
  if (phone.kind === 'unsupported') return { title: `${name} can't share folders yet`, body: 'Update Kainos Talk on the phone, then add folders in Connect to PC.' };
  if (view.loaded.kind === 'failed') return { title: "This folder can't be opened", body: sentence(view.loaded.error), action: 'Back to shared folders' };
  if (view.loaded.kind !== 'ready' || view.loaded.listing.total > 0) return undefined;
  if (view.trail.length === 0) return { title: 'No folders are shared yet', body: 'On the phone, open Kainos Talk, choose Connect to PC, and add folders under Folders the PC can open.' };
  return { title: 'This folder is empty', body: 'Nothing in it is on the phone right now.' };
}

function render(): void {
  // The rows are drawn anew: the focused one gets focus back.
  const focused = list.contains(document.activeElement);
  renderTrail();
  $('#phone-name').textContent = shared.phone.name ?? 'No phone';
  const missing = emptyState();
  empty.hidden = missing === undefined;
  if (missing) {
    $('#empty-title').textContent = missing.title;
    $('#empty-body').textContent = missing.body;
    emptyAction.hidden = missing.action === undefined;
    emptyAction.textContent = missing.action ?? '';
  }
  const shown = missing ? [] : entries();
  columns.hidden = shown.length === 0;
  const scrollTop = scrollArea.scrollTop;
  list.replaceChildren(...shown.map(row));
  if (focused) focusRow(true);
  scrollArea.scrollTop = scrollTop;
  list.setAttribute('aria-busy', String(view.loaded.kind === 'loading'));

  const listing = view.loaded.kind === 'ready' && !missing ? view.loaded.listing : undefined;
  range.textContent = shared.phone.kind !== 'ready' ? '' : view.loaded.kind === 'loading' ? 'Opening…' : listing ? pageLabel(view.offset, listing.entries.length, listing.total, (n) => number.format(n)) : '';
  pager.hidden = !listing || listing.entries.length >= listing.total;
  previous.disabled = view.offset === 0;
  next.disabled = !listing || view.offset + listing.entries.length >= listing.total;
  const picked = view.selected.size;
  download.disabled = picked === 0 || shared.phone.kind !== 'ready';
  download.textContent = picked === 0 ? 'Download' : `Download ${picked} ${picked === 1 ? 'file' : 'files'}`;
}

function focusRow(preventScroll = false): void {
  list.querySelector<HTMLLIElement>(`.row:nth-child(${view.focus + 1})`)?.focus({ preventScroll });
}
function moveFocus(to: number): void {
  const count = entries().length;
  if (count === 0) return;
  set({ focus: Math.min(count - 1, Math.max(0, to)) });
  focusRow();
}

function toggle(ref: string): ReadonlySet<string> {
  const selected = new Set(view.selected);
  if (!selected.delete(ref)) selected.add(ref);
  return selected;
}
/** A click: a folder opens; a file is picked or unpicked, and Shift picks every file from the last one clicked. */
function activate(index: number, extend: boolean): void {
  const entry = entries()[index];
  if (!entry) return;
  if (entry.dir) return open(entry);
  if (extend && view.anchor !== null) {
    const [from, to] = [Math.min(view.anchor, index), Math.max(view.anchor, index)];
    const selected = new Set(view.selected);
    for (const each of entries().slice(from, to + 1)) if (!each.dir) selected.add(each.ref);
    set({ selected, focus: index });
  } else {
    set({ selected: toggle(entry.ref), focus: index, anchor: index });
  }
  focusRow();
}

function downloadPicked(): void {
  for (const entry of entries()) if (view.selected.has(entry.ref)) api.fetch(entry.ref, entry.name);
  set({ selected: new Set() });
}

list.addEventListener('keydown', (event) => {
  const entry = entries()[view.focus];
  const page = Math.max(1, Math.floor(list.parentElement!.clientHeight / 52) - 1);
  const keys: Record<string, () => void> = {
    ArrowDown: () => moveFocus(view.focus + 1),
    ArrowUp: () => moveFocus(view.focus - 1),
    PageDown: () => moveFocus(view.focus + page),
    PageUp: () => moveFocus(view.focus - page),
    Home: () => moveFocus(0),
    End: () => moveFocus(entries().length - 1),
    ' ': () => entry && !entry.dir && activate(view.focus, event.shiftKey),
    Enter: () => {
      if (!entry) return;
      if (entry.dir) return open(entry);
      if (shared.downloads[entry.ref]?.status === 'saved') return api.showInFolder(entry.ref);
      activate(view.focus, false);
    },
  };
  const act = event.altKey || event.ctrlKey || event.metaKey ? undefined : keys[event.key];
  if (!act) return;
  event.preventDefault();
  act();
});
addEventListener('keydown', (event) => {
  if (event.key === 'Backspace' || (event.altKey && event.key === 'ArrowUp')) {
    event.preventDefault();
    up();
  } else if (shared.phone.kind === 'ready' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    set({ selected: new Set(entries().filter((entry) => !entry.dir).map((entry) => entry.ref)) });
  } else if (event.key === 'Escape' && view.selected.size > 0) {
    set({ selected: new Set() });
  }
});
previous.addEventListener('click', () => go(view.trail, Math.max(0, view.offset - PAGE_ENTRIES)));
next.addEventListener('click', () => go(view.trail, view.offset + entries().length));
download.addEventListener('click', downloadPicked);
emptyAction.addEventListener('click', () => go([]));

function receive(state: PhoneFilesState): void {
  const before = shared;
  shared = state;
  if (state.phoneRevision !== before.phoneRevision) return go([]);
  const linkChanged = state.linkRevision !== before.linkRevision || state.phone.kind !== before.phone.kind;
  if (linkChanged) return go(view.trail, view.offset);
  render();
}
api.onState(receive);
void api.getState().then((state) => {
  if (state) receive(state);
});
render();
