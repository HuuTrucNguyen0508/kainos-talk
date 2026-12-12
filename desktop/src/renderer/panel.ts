import type { PanelApi, PanelRow, PanelState, PanelTab } from '../shared/panel.ts';
import './panel.css';

declare global {
  interface Window { readonly kainosPanel: PanelApi }
}

const api = window.kainosPanel;
const search = document.querySelector<HTMLInputElement>('#search')!;
const list = document.querySelector('main')!;
const tabs = document.querySelectorAll<HTMLButtonElement>('[data-tab]');
const icons: Record<PanelRow['icon'], string> = {
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6',
  settings: 'M3 6h3m4 0h11M3 12h11m4 0h3M3 18h5m4 0h9M6 4h4v4H6zM14 10h4v4h-4zM8 16h4v4H8z',
  app: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  phone: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2zM11 18h2',
  quiet: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12z',
  folder: 'M2 5h8l2 3h10v12H2zM2 11h20',
  ring: 'M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 3 4 0M2 7l1-3M22 7l-1-3',
  text: 'M3 4h18v13H9l-6 4zM7 9h10M7 13h6',
  calls: 'M4 3h4l2 5-2 2a14 14 0 0 0 6 6l2-2 5 2v4A16 16 0 0 1 4 3z',
  keys: 'M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
  clipboard: 'M8 5H5v16h14V5h-3M9 3h6v4H9zM9 12h6M9 16h4',
  clear: 'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6',
  next: 'M4 12h15m-6-6 6 6-6 6',
};

let state: PanelState;
function button(row: PanelRow): HTMLButtonElement {
  const item = document.createElement('button');
  item.dataset.id = row.id;
  item.disabled = !!row.disabled;
  if (row.checked !== undefined) {
    item.setAttribute('role', 'switch');
    item.setAttribute('aria-checked', String(row.checked));
  }
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', row.brand?.glyph ?? icons[row.icon]);
  if (row.brand) {
    svg.setAttribute('class', 'brand ' + row.brand.paint);
    svg.style.backgroundColor = row.brand.color;
  }
  svg.append(path);
  const title = document.createElement('span');
  title.textContent = row.label;
  if (row.detail) {
    const small = document.createElement('small');
    small.textContent = row.detail;
    title.append(small);
  }
  item.append(svg, title);
  if (row.badge) {
    const badge = document.createElement('b');
    badge.textContent = row.badge;
    item.append(badge);
  }
  item.addEventListener('click', () => api.run(row.id));
  return item;
}

function render(): void {
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined;
  const query = search.value.trim().toLowerCase();
  const matches = state.rows.filter((row) => {
    if (!query) return !row.searchOnly;
    return row.label.toLowerCase().includes(query) || (!row.searchOnly && row.detail?.toLowerCase().includes(query));
  });
  const buttons = matches.map(button);
  buttons.find((b) => !b.disabled)?.classList.add('first-action');
  list.replaceChildren(...buttons);
  if (!buttons.length) {
    const empty = document.createElement('p');
    empty.textContent = query ? 'No matching actions. Try an app name or “phone”.' : 'Nothing to catch up on. Notifications held during Quiet appear here.';
    list.append(empty);
  }
  if (focused) (buttons.find((b) => b.dataset.id === focused && !b.disabled) ?? buttons.find((b) => !b.disabled) ?? document.querySelector<HTMLButtonElement>('nav [aria-pressed=true]'))?.focus();
  document.querySelector('#status')!.textContent = state.tab === 'commands'
    ? matches.length + (matches.length === 1 ? ' action' : ' actions') + ' · ↑ ↓ to move'
    : state.tab === 'catch-up' ? 'Cleared when Kainos quits' : 'Phone controls';
}

for (const tab of tabs) tab.addEventListener('click', () => api.tab(tab.dataset.tab as PanelTab));
search.addEventListener('input', render);
document.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (search.value) {
      search.value = '';
      render();
      search.focus();
    } else window.close();
    return;
  }
  const items = [...list.querySelectorAll<HTMLButtonElement>('button:enabled')];
  if (document.activeElement === search && event.key === 'Enter' && !event.repeat) {
    items[0]?.click();
  }
  if (!items.length || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
  event.preventDefault();
  const index = items.findIndex((b) => b === document.activeElement);
  if (event.key === 'ArrowUp' && index === 0 && !search.hidden) search.focus();
  else if (event.key === 'ArrowUp') items[index <= 0 ? items.length - 1 : index - 1]?.focus();
  else items[(index + 1) % items.length]?.focus();
});

list.addEventListener('animationend', () => { delete list.dataset.direction; });
api.onState((next, reset) => {
  const order = [...tabs].map((tab) => tab.dataset.tab);
  list.toggleAttribute('data-cleared', next.tab === 'catch-up' && state?.tab === 'catch-up' && state.count > 0 && !next.count);
  if (state && next.tab !== state.tab) list.dataset.direction = order.indexOf(next.tab) > order.indexOf(state.tab) ? 'right' : 'left';
  state = next;
  for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.tab === state.tab));
  document.querySelector('#count')!.textContent = state.count ? String(Math.min(state.count, 99)) + (state.count > 99 ? '+' : '') : '';
  document.querySelector('h1')!.textContent = state.heading;
  document.querySelector('#detail')!.textContent = state.detail;
  search.hidden = state.tab !== 'commands';
  if (reset) search.value = '';
  render();
  if (reset) {
    list.scrollTop = 0;
    (search.hidden ? document.querySelector<HTMLButtonElement>('nav [aria-pressed=true]') : search)?.focus();
  }
});
