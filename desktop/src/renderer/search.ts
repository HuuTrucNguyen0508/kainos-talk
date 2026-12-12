import { MAX_SEARCH_LENGTH, type SearchApi, type SearchState } from '../shared/search.ts';
import { titleMarks } from './texts.ts';
import { serviceTile } from './service-tile.ts';
import './search.css';

declare global {
  interface Window { readonly kainosSearch: SearchApi }
}

const api = window.kainosSearch;
const input = document.querySelector('input')!;
const list = document.querySelector('main')!;
const status = document.querySelector('[role=status]')!;
const enter = document.getElementById('enter')!;
function showAction(): void {
  const button = list.querySelector('button:focus') ?? list.querySelector('button');
  enter.hidden = list.inert || !button;
  enter.textContent = button?.querySelector('.tile') ? 'Enter Open tab' : 'Enter Open in Texts';
}
document.addEventListener('focusin', showAction);
input.maxLength = MAX_SEARCH_LENGTH;

function marked(text: string, query: string): HTMLElement {
  const part = document.createElement('bdi');
  const { ranges } = titleMarks(text, query);
  let from = 0;
  for (const { start, end } of ranges) {
    const match = document.createElement('mark');
    match.textContent = text.slice(start, end);
    part.append(text.slice(from, start), match);
    from = end;
  }
  part.append(text.slice(from));
  return part;
}

function line(tag: 'p' | 'h2', text: string): void {
  const node = document.createElement(tag);
  node.textContent = text;
  list.append(node);
}

function source(name: string, detail: string): void {
  const row = document.createElement('div');
  row.className = 'source';
  const label = document.createElement('span');
  label.textContent = name;
  const note = document.createElement('small');
  note.textContent = detail;
  row.append(label, note);
  list.append(row);
}

const availability = { ready: 'Loaded', hibernated: 'Hibernating', loading: 'Loading', failed: 'Unavailable' };

function render({ revision, query, pages, texts, more, phone, conversations }: SearchState): void {
  if (query !== input.value.trim()) return;
  const focused = list.querySelector<HTMLButtonElement>('button:focus');
  const top = focused?.getBoundingClientRect().top;
  const scroll = list.inert ? 0 : list.scrollTop;
  list.inert = false;
  list.removeAttribute('aria-busy');
  list.replaceChildren();
  if (!query) {
    line('h2', 'Synced texts');
    if (phone !== undefined) source(phone, conversations === 1 ? '1 conversation' : conversations + ' conversations');
    else line('p', 'Connect a phone to search your texts.');
    line('h2', 'App pages');
    for (const page of pages) source(page.name, typeof page.matches === 'number' ? 'Loaded' : availability[page.matches]);
    if (!pages.length) line('p', 'Enable a website in your apps to include its page.');
    showAction();
    status.textContent = 'Local search';
    return;
  }

  let count = 0;
  function result(kind: 'page' | 'text', index: number, id: number, tile: HTMLElement, title: HTMLElement): HTMLButtonElement {
    const button = document.createElement('button');
    if (!count) button.className = 'first';
    count++;
    button.dataset.row = String(id);
    button.append(tile, title);
    button.addEventListener('click', () => {
      if (!list.inert) api.open(revision, kind, index);
    });
    list.append(button);
    return button;
  }
  pages.forEach(({ id, name, icon, accountNumber, matches }, index) => {
    if (typeof matches !== 'number' || !matches) return;
    if (!count) line('h2', 'Loaded pages');
    const label = document.createElement('span');
    label.textContent = name;
    const total = document.createElement('b');
    total.textContent = matches === 1 ? '1 match' : matches + ' matches';
    result('page', index, id, serviceTile(icon, accountNumber), label).append(total);
  });
  if (texts.length) line('h2', 'Texts on ' + phone);
  texts.forEach(({ id, title, sender, preview }, index) => {
    const label = document.createElement('span');
    label.append(marked(title || 'Conversation', query));
    const detail = document.createElement('small');
    if (sender && sender !== title) detail.append(marked(sender, query), ' · ');
    detail.append(marked(preview, query));
    if (detail.textContent) label.append(detail);
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = Array.from(title.trim())[0]?.toUpperCase() ?? '…';
    result('text', index, id, avatar, label);
  });
  if (more) line('p', 'Showing the first 100 conversations. Add a word to narrow your search.');
  const skipped = pages.filter((page) => typeof page.matches !== 'number');
  if (!count && !conversations && skipped.length === pages.length) {
    line('h2', 'Nothing to search yet');
    line('p', 'Open a website or sync texts from your phone, then try again.');
  } else if (!count) {
    line('h2', 'No matches');
    line('p', 'Try another name or phrase. For older messages, search inside the app.');
  }
  if (skipped.length) {
    line('h2', 'Pages skipped');
    for (const { name, matches } of skipped) {
      if (typeof matches !== 'number') source(name, availability[matches]);
    }
  }
  list.scrollTop = scroll;
  if (focused && top !== undefined) {
    const next = list.querySelector<HTMLButtonElement>(`[data-row="${focused.dataset.row}"]`);
    if (next) {
      next.focus({ preventScroll: true });
      list.scrollTop += next.getBoundingClientRect().top - top;
    } else input.focus();
  }
  showAction();
  const summary = count === 1 ? '1 result' : count + (more ? '+ results' : ' results');
  if (status.textContent !== summary) status.textContent = summary;
}

input.addEventListener('input', () => {
  list.inert = true;
  showAction();
  list.setAttribute('aria-busy', 'true');
  status.textContent = 'Searching…';
  api.query(input.value);
});
document.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    window.close();
    return;
  }
  if (list.inert) return;
  if (event.key === 'Enter' && document.activeElement === input && !event.repeat) list.querySelector('button')?.click();
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  const buttons = [...list.querySelectorAll('button')];
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.findIndex((button) => button === document.activeElement);
  if (event.key === 'ArrowDown') (buttons[index + 1] ?? input).focus();
  else (index < 0 ? buttons.at(-1)! : buttons[index - 1] ?? input).focus();
});
api.onState(render);
api.query('');
