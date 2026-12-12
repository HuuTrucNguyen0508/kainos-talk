import { MAX_SEARCH_LENGTH, type SearchApi, type SearchState } from '../shared/search.ts';
import { titleMarks } from './texts.ts';
import './search.css';

declare global {
  interface Window { readonly kainosSearch: SearchApi }
}

const api = window.kainosSearch;
const input = document.querySelector('input')!;
const list = document.querySelector('main')!;
const status = document.querySelector('[role=status]')!;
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
  const refocus = list.contains(document.activeElement);
  list.replaceChildren();
  list.scrollTop = 0;
  if (refocus) input.focus();
  if (!query) {
    line('h2', 'Synced texts');
    if (phone !== undefined) source(phone, conversations === 1 ? '1 conversation' : conversations + ' conversations');
    else line('p', 'Connect a phone to search your texts.');
    line('h2', 'App pages');
    for (const page of pages) source(page.name, typeof page.matches === 'number' ? 'Loaded' : availability[page.matches]);
    if (!pages.length) line('p', 'Enable a website in your apps to include its page.');
    status.textContent = 'Local search';
    return;
  }

  let count = 0;
  function result(kind: 'page' | 'text', index: number, title: HTMLElement): HTMLButtonElement {
    const button = document.createElement('button');
    if (!count) button.className = 'first';
    count++;
    button.append(title);
    button.addEventListener('click', () => api.open(revision, kind, index));
    list.append(button);
    return button;
  }
  pages.forEach(({ name, matches }, index) => {
    if (typeof matches !== 'number' || !matches) return;
    if (!count) line('h2', 'Loaded pages');
    const label = document.createElement('span');
    label.textContent = name;
    const total = document.createElement('b');
    total.textContent = matches === 1 ? '1 match' : matches + ' matches';
    result('page', index, label).append(total);
  });
  if (texts.length) line('h2', 'Texts on ' + phone);
  texts.forEach(({ title, sender, preview }, index) => {
    const label = document.createElement('span');
    label.append(marked(title || 'Conversation', query));
    const detail = document.createElement('small');
    if (sender && sender !== title) detail.append(marked(sender, query), ' · ');
    detail.append(marked(preview, query));
    if (detail.textContent) label.append(detail);
    result('text', index, label);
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
  status.textContent = count === 1 ? '1 result' : count + (more ? '+ results' : ' results');
}

input.addEventListener('input', () => {
  list.replaceChildren();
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
