import { pictureComposer } from './inbox-picture.ts';
import { CONTACTS_NOT_ALLOWED, MAX_SMS_TEXT, imageUrl, isPhoneNumber, mayHaveSent, type SmsApi, type SmsState } from '../shared/sms.ts';
import type { CallEntry, Contact, SyncConversation, SyncMessage } from '../shared/sync-protocol.ts';
import { callLabel, caller, clock, matchingCalls, timeline } from './calls.ts';
import { findCode, groupCode } from '../shared/code.ts';
import { matching, matchingMessage, previewSnippet, splitBySender, titleMarks, unreadIn, type PreviewSnippet } from './texts.ts';
import './inbox.css';

declare global {
  interface Window {
    readonly kainosSms: SmsApi;
  }
}

const api = window.kainosSms;
const mms = pictureComposer(api);
const root = document.getElementById('app') as HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, text?: string): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  return node;
}

const SVG = 'http://www.w3.org/2000/svg';

/** A line icon on the 24 grid (1.8 stroke, round caps). */
function icon(paths: readonly string[], className = 'ic'): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const ICON = {
  search: ['M15 15l5 5', 'M10.5 4.5a6 6 0 1 1 0 12 6 6 0 0 1 0-12z'],
  compose: ['M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17z', 'M13.5 8.5l3 3'],
  send: ['M20.5 3.5L3.5 10.3l6.6 3.1 3.1 6.6z', 'M10.1 13.4l4.3-4.2'],
  photo: ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M3 16l5-5 5 5 3-3 5 5', 'M15 8.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0z'],
  phone: ['M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3z', 'M11 18h2'],
  copy: ['M9.5 8.5H18A1.5 1.5 0 0 1 19.5 10v8.5A1.5 1.5 0 0 1 18 20H9.5A1.5 1.5 0 0 1 8 18.5V10a1.5 1.5 0 0 1 1.5-1.5z', 'M5 15V5.5A1.5 1.5 0 0 1 6.5 4H15'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  linkOff: ['M3.5 9.5a12.5 12.5 0 0 1 17 0', 'M7 13.2a7.5 7.5 0 0 1 10 0', 'M12 17.4v.2', 'M4.5 3.5l15 17'],
  call: ['M6.6 3.5h2.6l1.5 4-2 1.3a11 11 0 0 0 6.5 6.5l1.3-2 4 1.5v2.6a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2z'],
  hangUp: ['M3.2 14.2c4.9-4.3 12.7-4.3 17.6 0l-1.9 3-3.5-1.3v-2.5a10.5 10.5 0 0 0-6.8 0v2.5l-3.5 1.3z'],
};

/** The Kainos mark: a tile with a ring and a dot. */
function mark(className = 'mark'): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  const rect = document.createElementNS(SVG, 'rect');
  for (const [k, v] of Object.entries({ x: '2', y: '2', width: '28', height: '28', rx: '8' })) rect.setAttribute(k, v);
  const ring = document.createElementNS(SVG, 'circle');
  for (const [k, v] of Object.entries({ cx: '16', cy: '16', r: '7.7', class: 'mark-ring' })) ring.setAttribute(k, v);
  const dot = document.createElementNS(SVG, 'circle');
  for (const [k, v] of Object.entries({ cx: '16', cy: '16', r: '2.4', class: 'mark-dot' })) dot.setAttribute(k, v);
  svg.append(rect, ring, dot);
  return svg;
}

/** Initials of a name, or nothing for a bare number (which gets a phone glyph instead). */
function initials(title: string): string {
  const words = title.split(/[\s,]+/).filter((w) => /\p{L}/u.test(w[0] ?? ''));
  return words.slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
}

function avatar(title: string): HTMLElement {
  const tile = el('span', 'avatar');
  tile.setAttribute('aria-hidden', 'true');
  const letters = initials(title);
  if (letters) tile.append(el('span', '', letters));
  else tile.append(icon(ICON.phone));
  return tile;
}

function count(n: number): HTMLElement {
  return n > 0 ? el('span', 'count', n > 99 ? '99+' : String(n)) : el('span');
}

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const longDay = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** A day separator: Today, Yesterday, the weekday this week, else the date. */
function dayLabel(ms: number): string {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(ms)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(ms);
  return longDay.format(ms);
}

/** The lists' time column: the time today, the weekday this week, else the date. */
function rowTime(ms: number): string {
  const days = (startOfDay(Date.now()) - startOfDay(ms)) / 86_400_000;
  if (days < 1) return time.format(ms);
  if (days < 7) return weekday.format(ms);
  return date.format(ms);
}

function messageText(message: SyncMessage | undefined): string {
  if (!message) return '';
  return message.text || (message.media ? `${message.media[0]!.toUpperCase()}${message.media.slice(1)}` : 'Message');
}

function preview(message: SyncMessage | undefined): string {
  const text = messageText(message);
  return message?.outgoing ? `You: ${text}` : text;
}

function highlighted(snippet: PreviewSnippet): (string | Node)[] {
  if (!snippet.ranges.length) return [snippet.text];
  const nodes: (string | Node)[] = [];
  let cursor = 0;
  for (const range of snippet.ranges) {
    if (range.start > cursor) nodes.push(snippet.text.slice(cursor, range.start));
    nodes.push(el('mark', 'match', snippet.text.slice(range.start, range.end)));
    cursor = range.end;
  }
  if (cursor < snippet.text.length) nodes.push(snippet.text.slice(cursor));
  return nodes;
}

const STATUS: Record<string, string> = { sending: 'Sending', sent: 'Sent', confirmed: 'Delivered', failed: 'Not sent' };

/** Puts the code on the clipboard and shows it worked on the control for a moment. */
function copyCode(control: HTMLElement, code: string): void {
  api.copyCode(code);
  control.dataset.copied = '';
  control.querySelector('svg')?.replaceWith(icon(ICON.check));
  const label = control.querySelector('small');
  if (label) label.textContent = 'Copied';
  setTimeout(() => {
    delete control.dataset.copied;
    control.querySelector('svg')?.replaceWith(icon(ICON.copy));
    if (label) label.textContent = 'Copy';
  }, 1500);
}

function codeButton(code: string, className: 'chip' | 'code-inline'): HTMLButtonElement {
  const node = button(className);
  node.title = `Copy ${code}`;
  node.setAttribute('aria-label', `Copy code ${code}`);
  node.append(document.createTextNode(groupCode(code)), icon(ICON.copy));
  if (className === 'chip') node.append(el('small', '', 'Copy'));
  node.addEventListener('click', (event) => {
    event.stopPropagation();
    copyCode(node, code);
  });
  return node;
}

let state: SmsState | undefined;
/** The conversation in the middle pane; none shows the new-text form. */
let openKey: string | undefined;
/** The left column's list. Notices has its own column from 1500px, so there it shows as People. */
let tab: 'people' | 'notices' | 'calls' = 'people';
/** A number to put in the call form the next time it opens (from a call with no conversation). */
let dialPrefill = '';
/** A number to put in the new-text form the next time it opens (Text back from a missed call). */
let newTextPrefill = '';
/** A failed call action the user dismissed; the bar shows the next one. */
let dismissedFailure: string | null = null;
/** What is wrong with the number in the call form, found before it goes to the phone. */
let dialProblem: string | null = null;
/** What is wrong with the number in the new-text form; the text stays until it is fixed. */
let newTextProblem: string | null = null;
/** What the search box holds; both lists show matching conversations only. */
let query = '';
/** A message to scroll to and briefly highlight the next time its conversation renders. */
let pendingJump: { readonly key: string; readonly messageId: string } | undefined;
/** The bubble currently showing its search-jump highlight, so a re-render keeps it until it fades. */
let foundBubble: { readonly key: string; readonly messageId: string; readonly timer: ReturnType<typeof setTimeout> } | undefined;
const FOUND_HIGHLIGHT_MS = 2200;
const drafts = new Map<string, string>();
/** What the new-text form holds: it outlives the form, which is rebuilt each time it opens. */
const newTextDraft = { to: '', body: '' };
/** Failed texts already put back in their box, by request id: each goes back once. */
const putBack = new Set<string>();
/** Each conversation's text last put back, to take out of the box if the phone shows it went out. */
const lastPutBack = new Map<string, { readonly id: string; readonly text: string }>();
/**
 * A reply submitted and not yet answered by a state from main: a second Enter stops here. Any
 * state ends it, since one painted frame can hold both the send and its outcome.
 */
let replyPending = false;
/** A reply just put back into the open thread's box: the caret goes to its end. */
let justPutBack = false;
const narrow = matchMedia('(max-width: 1499px)');

// --- Setup screens: waiting for a phone, or a phone asking to pair ---

function renderSetup(s: SmsState): void {
  const setup = el('div', 'setup');
  const card = el('section', 'card');
  const heading = el('h1');
  heading.append(mark('mark mark-large'), s.pairing ? `${s.pairing.device} wants to connect` : 'Connect your phone');
  card.append(heading);
  setup.append(card);
  if (s.pairing) {
    card.append(el('p', '', 'Compare the codes on both screens. If they match, select Connect here and tap Codes match on your phone.'));
    const code = el('div', 'pair-code', groupCode(s.pairing.code));
    code.setAttribute('aria-label', `Code ${s.pairing.code.split('').join(' ')}`);
    if (s.pairing.pcAccepted) {
      card.append(code, el('p', '', s.pairing.phoneConfirmed ? 'Connecting…' : 'Waiting for the phone: press Codes match there.'), el('div', 'signal'));
      root.replaceChildren(setup);
      return;
    }
    // What the phone says before Connect is pressed here is not shown: any device can say it.
    const shownCode = s.pairing.code;
    const accept = button('primary', 'Connect');
    accept.addEventListener('click', () => api.answerPairing(true, shownCode));
    const refuse = button('secondary', "Don't connect");
    refuse.addEventListener('click', () => api.answerPairing(false, shownCode));
    const actions = el('div', 'actions');
    actions.append(accept, refuse);
    card.append(code, actions);
    root.replaceChildren(setup);
    accept.focus();
    return;
  }

  card.append(el('p', '', 'Pair your Android phone to read and reply to texts here.'));
  const steps = el('ol', 'steps');
  const step = (...parts: (string | Node)[]) => {
    const li = el('li');
    const instruction = el('span');
    instruction.append(...parts);
    li.append(instruction);
    steps.append(li);
  };
  step('Connect your phone and computer to the same Wi-Fi.');
  step(
    'Open ', el('strong', '', 'Kainos Talk'), ' on your phone. Follow the setup steps, then select this computer.',
    el('bdi', 'computer-name', s.name),
  );
  step('Compare the codes. Confirm on both screens only if they match.');
  card.append(steps);
  if (!s.listening.ok) card.append(el('p', 'problem', `Kainos Talk can't listen for your phone: ${s.listening.error}.`));
  else {
    const help = el('p');
    help.append(el('strong', '', 'Computer not listed?'), ' Check that both devices are on the same Wi-Fi and that the firewall on this computer allows Kainos Talk on your local network.');
    card.append(el('p', 'waiting', 'Waiting for your phone…'), help);
  }
  root.replaceChildren(setup);
}

// --- Texts: people on the left, the open conversation in the middle, notices on the right ---

interface Texts {
  readonly shell: HTMLElement;
  readonly offline: HTMLElement;
  readonly callBar: HTMLElement;
  readonly people: HTMLElement;
  readonly compose: HTMLButtonElement;
  readonly peopleRows: HTMLUListElement;
  readonly callRows: HTMLUListElement;
  readonly tabs: { readonly people: HTMLButtonElement; readonly notices: HTMLButtonElement; readonly calls: HTMLButtonElement };
  readonly notices: HTMLElement;
  /** Head and feed of the notices: in the right column, or under the tabs in a narrow window. */
  readonly noticesBody: HTMLElement;
  readonly noticesUnread: HTMLElement;
  readonly markAll: HTMLButtonElement;
  readonly noticeRows: HTMLUListElement;
  readonly middle: HTMLElement;
}
let texts: Texts | undefined;

/** Up and down arrows move through a list's buttons. */
function arrowKeys(list: HTMLElement, selector: string): void {
  list.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>(selector)];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  });
}

function buildTexts(): Texts {
  const shell = el('div', 'texts');
  const offline = el('div', 'offline-bar');
  offline.setAttribute('role', 'status');
  const callBar = el('section', 'call-bar');
  callBar.setAttribute('aria-label', 'Call');

  const people = el('nav', 'side people');
  people.setAttribute('aria-label', 'People');
  const tools = el('div', 'side-tools');
  const search = el('label', 'search');
  const field = el('input');
  field.type = 'search';
  field.placeholder = 'Search texts';
  field.setAttribute('aria-label', 'Search texts');
  field.value = query;
  field.addEventListener('input', () => {
    query = field.value;
    if (state) renderLists(state);
  });
  search.append(icon(ICON.search), field);
  const compose = button('new-text');
  compose.addEventListener('click', () => open(undefined));
  tools.append(search, compose);

  const seg = el('div', 'seg');
  seg.setAttribute('role', 'tablist');
  seg.setAttribute('aria-label', 'Lists');
  const tabButton = (name: typeof tab, label: string) => {
    const node = button('');
    node.setAttribute('role', 'tab');
    node.dataset.tab = name;
    node.append(el('span', '', label), el('span'));
    node.addEventListener('click', () => {
      tab = name;
      if (state) renderTexts(state);
    });
    return node;
  };
  const tabs = { people: tabButton('people', 'People'), notices: tabButton('notices', 'Notices'), calls: tabButton('calls', 'Calls') };
  seg.append(tabs.people, tabs.notices, tabs.calls);

  const peopleRows = el('ul', 'rows people-rows');
  arrowKeys(peopleRows, '.row');
  const callRows = el('ul', 'rows call-rows');
  callRows.setAttribute('aria-label', 'Recent calls');
  arrowKeys(callRows, '.row');
  people.append(tools, seg, peopleRows, callRows);

  const notices = el('aside', 'side notices');
  notices.setAttribute('aria-label', 'Notices');
  const noticesBody = el('div', 'notices-body');
  const noticesHead = el('header', 'side-head');
  const noticesUnread = el('span');
  const markAll = button('quiet', 'Mark all read');
  markAll.addEventListener('click', () => {
    for (const c of state ? splitBySender(state.conversations).notices : []) if (c.unread > 0) api.markRead(c.key);
  });
  noticesHead.append(el('h2', '', 'Notices'), noticesUnread, markAll);
  const noticeRows = el('ul', 'rows notice-rows');
  arrowKeys(noticeRows, '.notice-open');
  noticesBody.append(noticesHead, noticeRows);
  notices.append(noticesBody);

  const middle = el('section', 'middle');
  shell.append(offline, callBar, people, middle, notices);
  root.replaceChildren(shell);
  return { shell, offline, callBar, people, compose, peopleRows, callRows, tabs, notices, noticesBody, noticesUnread, markAll, noticeRows, middle };
}

/** In a narrow window the notices move under the tabs in the left column; wide, they have their own. */
function placeNotices(t: Texts): void {
  const parent = narrow.matches ? t.people : t.notices;
  if (t.noticesBody.parentElement !== parent) parent.append(t.noticesBody);
}

function renderOffline(s: SmsState, t: Texts): void {
  const off = s.phone?.connected !== true;
  t.shell.toggleAttribute('data-offline', off);
  if (!off) {
    t.offline.replaceChildren();
    return;
  }
  const line = el('p');
  const hint = s.phone?.otherVersion
    ? `${s.phone.name} runs an older Kainos Talk than this computer. Update the phone app so both run the same release.`
    : 'Open Kainos Talk on the phone, on the same Wi-Fi as this computer or with Tailscale on.';
  line.append(el('b', '', 'Your phone is not connected.'), ' ', el('span', '', hint));
  t.offline.replaceChildren(icon(ICON.linkOff), line);
}

/** The phone's call, across the top: who, how long, and its buttons. */
function renderCallBar(s: SmsState, bar: HTMLElement): void {
  const call = s.call;
  const failure = s.callAction.failure;
  // A new attempt shows its own failure, even one worded like the dismissed one.
  if (s.callAction.pending) dismissedFailure = null;
  if (!call && (!failure || failure === dismissedFailure)) {
    delete bar.dataset.phase;
    delete bar.dataset.signature;
    bar.replaceChildren();
    return;
  }
  const signature = JSON.stringify([call, s.callAction, s.callAudio]);
  if (bar.dataset.signature === signature) return;
  bar.dataset.signature = signature;
  if (!call) {
    bar.dataset.phase = 'failed';
    const dismiss = button('quiet', 'Dismiss');
    dismiss.addEventListener('click', () => {
      dismissedFailure = failure;
      renderCallBar(s, bar);
    });
    bar.replaceChildren(el('p', 'call-problem', `Your phone didn’t do that: ${failure}.`), dismiss);
    return;
  }
  bar.dataset.phase = call.phase;
  const who = el('div', 'call-who');
  const name = caller(call);
  const detail = el('p', 'call-detail');
  if (call.phase === 'ringing') detail.textContent = call.name && call.number ? `${call.number} is calling your phone` : 'Calling your phone';
  else {
    const since = el('span', 'call-clock');
    since.dataset.since = String(call.sinceMs);
    since.textContent = clock(Date.now() - call.sinceMs);
    detail.append(since, ` ${call.direction === 'incoming' ? 'on the call' : 'calling out'}.`);
    const sound = soundWorking(s.callAudio);
    if (sound) detail.append(` ${sound}`);
  }
  who.append(el('h2', '', name), detail);
  const lamp = el('span', 'call-lamp');
  lamp.setAttribute('aria-hidden', 'true');
  const actions = el('div', 'call-actions');
  const pending = s.callAction.pending;
  if (call.phase === 'ringing') {
    const decline = button('call-end', 'Decline');
    decline.prepend(icon(ICON.hangUp));
    decline.disabled = pending;
    decline.addEventListener('click', () => api.hangUp());
    const answer = button('call-answer', 'Answer');
    answer.prepend(icon(ICON.call));
    answer.disabled = pending;
    answer.addEventListener('click', () => api.answer());
    actions.append(decline, answer);
  } else {
    const end = button('call-end', 'End call');
    end.prepend(icon(ICON.hangUp));
    end.disabled = pending;
    end.addEventListener('click', () => api.hangUp());
    actions.append(end);
  }
  bar.replaceChildren(lamp, who, actions);
  const soundProblem = soundMissing(s.callAudio);
  if (soundProblem) {
    const row = el('div', 'call-sound');
    const retry = button('quiet', 'Connect again');
    retry.addEventListener('click', () => api.connectCallAudio());
    row.append(el('p', '', soundProblem), retry);
    bar.append(row);
  }
  if (failure) bar.append(el('p', 'call-problem', `Your phone didn’t do that: ${failure}.`));
}

/** Where the call's sound is, while it is (or soon will be) on this computer. */
function soundWorking(audio: SmsState['callAudio']): string | null {
  if (!audio) return 'Sound comes through this computer while your phone is connected to it over Bluetooth.';
  if (audio.kind === 'connected') return 'Sound comes through this computer.';
  if (audio.kind === 'connecting') return 'Connecting your phone over Bluetooth for sound…';
  return null;
}

/** Why the call's sound stays on the phone, and what to do about it. */
function soundMissing(audio: SmsState['callAudio']): string | null {
  switch (audio?.kind) {
    case 'unreachable':
      return 'Sound stays on your phone: this computer can’t reach it over Bluetooth. Turn on Bluetooth on the phone, then connect again.';
    case 'pc-off':
      return 'Sound stays on your phone: Bluetooth is off on this computer. Turn it on, then connect again.';
    case 'not-paired':
      return 'Sound stays on your phone: pair it with this computer over Bluetooth first.';
    case 'no-bluetooth':
      return 'Sound stays on your phone: this computer has no Bluetooth.';
    default:
      return null;
  }
}

/** The call bar's clock moves on its own; the rest of the page only changes with the state. */
setInterval(() => {
  for (const since of document.querySelectorAll<HTMLElement>('.call-clock')) since.textContent = clock(Date.now() - Number(since.dataset.since));
}, 1000);

function noMatch(empty: string): HTMLLIElement {
  return el('li', 'no-match', query.trim() ? `Nothing matches “${query.trim()}”. Search looks at names and message text.` : empty);
}

function personRow(c: SyncConversation): HTMLLIElement {
  const li = el('li');
  const row = button('row');
  row.dataset.key = c.key;
  row.setAttribute('aria-current', String(c.key === openKey));
  row.toggleAttribute('data-unread', c.unread > 0);
  const matched = matchingMessage(c, query);
  const shown = matched ?? c.messages.at(-1);
  const line = matched
    ? previewSnippet(matched.text, query, { lines: 1, prefix: matched.outgoing ? 'You: ' : '' })
    : { text: preview(shown), ranges: [] };
  const previewNode = el('span', 'row-text');
  previewNode.append(...highlighted(line));
  const title = el('span', 'row-title');
  title.append(...highlighted(titleMarks(c.title, query)));
  const body = el('span', 'row-body');
  const side = el('span', 'row-side');
  side.append(count(c.unread));
  body.append(title, el('span', 'row-time', rowTime(matched ? matched.timeMs : c.lastActivityMs)), previewNode, side);
  row.append(avatar(c.title), body);
  row.setAttribute('aria-label', `${c.title}${c.unread ? `, ${c.unread} unread` : ''}, ${line.text}`);
  row.addEventListener('click', () => open(c.key, false, matched?.id));
  li.append(row);
  return li;
}

/** A notice is read where it lies: its latest text in full, and its code ready to copy. */
function noticeItem(c: SyncConversation): HTMLLIElement {
  const li = el('li', 'notice-item');
  li.dataset.key = c.key;
  li.setAttribute('aria-current', String(c.key === openKey));
  li.toggleAttribute('data-unread', c.unread > 0);
  const matched = matchingMessage(c, query);
  const shown = matched ?? c.messages.at(-1);
  const line = matched ? previewSnippet(matched.text, query, { lines: 3 }) : { text: messageText(shown), ranges: [] };
  const opener = button('notice-open');
  opener.dataset.key = c.key;
  const title = el('b');
  title.append(...highlighted(titleMarks(c.title, query)));
  opener.append(title);
  opener.setAttribute('aria-label', `${c.title}${c.unread ? ', unread' : ''}: ${line.text}`);
  opener.addEventListener('click', () => open(c.key, false, matched?.id));
  const stampMs = matched ? matched.timeMs : c.lastActivityMs;
  const stamp = el('time', '', rowTime(stampMs));
  stamp.dateTime = new Date(stampMs).toISOString();
  const paragraph = el('p');
  paragraph.append(...highlighted(line));
  li.append(el('span', 'dot'), opener, stamp, paragraph);
  const code = shown && !shown.outgoing ? findCode(shown.text) : undefined;
  if (code) li.append(codeButton(code, 'chip'));
  return li;
}

function renderLists(s: SmsState): void {
  const t = texts!;
  const { people, notices } = splitBySender(s.conversations);
  const focused = (document.activeElement as HTMLElement | null)?.dataset;
  const shown = shownTab();
  t.shell.dataset.tab = shown;
  for (const [name, list] of [['people', people], ['notices', notices], ['calls', []]] as const) {
    const node = t.tabs[name];
    node.setAttribute('aria-selected', String(shown === name));
    node.lastElementChild!.replaceWith(count(unreadIn(list)));
  }
  const calling = shown === 'calls';
  t.compose.title = calling ? 'Call a number' : 'New text';
  t.compose.setAttribute('aria-label', t.compose.title);
  t.compose.replaceChildren(icon(calling ? ICON.call : ICON.compose));
  const noticesUnread = unreadIn(notices);
  t.noticesUnread.textContent = noticesUnread ? `${noticesUnread} unread` : '';
  t.markAll.disabled = noticesUnread === 0;

  const shownPeople = matching(people, query);
  t.peopleRows.replaceChildren(
    ...(shownPeople.length ? shownPeople.map(personRow) : [noMatch(s.conversations.length ? 'No texts from people yet.' : 'No texts yet. New texts appear as they arrive on your phone.')]),
  );
  const shownNotices = matching(notices, query);
  t.noticeRows.replaceChildren(...(shownNotices.length ? shownNotices.map(noticeItem) : [noMatch('Codes, deliveries and other automated texts land here.')]));
  const shownCalls = matchingCalls(s.calls, query);
  t.callRows.replaceChildren(
    ...(shownCalls.length ? shownCalls.map((entry) => callRow(entry, s)) : [noMatch('No calls yet. To see them here, allow calls in Kainos Talk on your phone.')]),
  );
  if (focused?.key) t.shell.querySelector<HTMLElement>(`button[data-key="${CSS.escape(focused.key)}"]`)?.focus();
  else if (focused?.call) t.shell.querySelector<HTMLElement>(`button[data-call="${CSS.escape(focused.call)}"]`)?.focus();
}

/** The list the left column shows: Notices only in a narrow window, where it has no column of its own. */
function shownTab(): typeof tab {
  return tab === 'notices' && !narrow.matches ? 'people' : tab;
}

/** A call in the log. Opening it shows its conversation, or the call form with its number. */
function callRow(entry: CallEntry, s: SmsState): HTMLLIElement {
  const li = el('li');
  const row = button('row call-row');
  row.dataset.call = entry.id;
  const who = caller(entry);
  const label = callLabel(entry);
  const body = el('span', 'row-body');
  const text = el('span', 'row-text', label);
  text.toggleAttribute('data-missed', entry.kind === 'missed');
  body.append(el('span', 'row-title', who), el('span', 'row-time', rowTime(entry.timeMs)), text);
  row.append(avatar(entry.name ?? ''), body);
  const conversation = entry.key ? s.conversations.find((c) => c.key === entry.key) : undefined;
  row.setAttribute('aria-label', `${who}, ${label}, ${rowTime(entry.timeMs)}`);
  row.title = conversation ? `Open your texts with ${who}` : entry.number ? `Call ${entry.number}` : '';
  row.disabled = !conversation && !entry.number;
  row.addEventListener('click', () => {
    if (conversation) return open(conversation.key, true);
    dialPrefill = entry.number ?? '';
    open(undefined);
  });
  li.append(row);
  return li;
}

function picture(id: string): HTMLImageElement {
  const img = el('img', 'bubble-image');
  img.alt = 'Picture';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.tabIndex = 0;
  img.title = 'Open full size';
  const enlarge = () => {
    if (img.naturalWidth > 0) showFullSize(img.src);
  };
  img.addEventListener('click', enlarge);
  img.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      enlarge();
    }
  });
  img.addEventListener('load', () => delete img.dataset.loading);
  img.addEventListener('error', () => {
    delete img.dataset.loading;
    img.alt = 'Picture not available from the phone';
    img.dataset.missing = '';
  });
  // Main serves the picture, asking the phone the first time; one already shown is in Blink's cache.
  img.src = imageUrl(id);
  if (!img.complete) img.dataset.loading = '';
  return img;
}

/** A picture at full size over the view; a click, Escape or the close button dismisses it. */
function showFullSize(src: string): void {
  const dialog = el('dialog', 'lightbox');
  dialog.setAttribute('aria-label', 'Picture');
  const img = el('img');
  img.src = src;
  img.alt = 'Picture';
  const close = button('lightbox-close', 'Close');
  dialog.append(img, close);
  dialog.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
}

const NEW_TEXT = '\u0000new';
const DIAL = '\u0000dial';

/** How long typing must pause before the phone is asked; each search crosses the network. */
const SEARCH_DELAY_MS = 150;
/** The longest search the phone takes. */
const MAX_SEARCH = 100;

interface ContactPicker {
  /** The row above the field: its label, and the name of the person picked. */
  readonly labelRow: HTMLElement;
  /** The field with its list of matches. */
  readonly field: HTMLElement;
  /** Says how to allow contacts on the phone, once it refused. */
  readonly hint: HTMLElement;
  clear(): void;
  /** Follows a new state: whether the phone searches contacts, and a number set by the page. */
  update(s: SmsState): void;
}

/**
 * Lets a number field take a name: what is typed is searched on the phone, and its contacts'
 * numbers are listed under the field, one option each (an ARIA combobox). Picking one puts that
 * number in the field and shows whose it is beside the label until the number changes. A typed
 * number works as before. Matches stay on screen only; nothing about contacts is kept.
 */
function contactPicker(input: HTMLInputElement, labelText: string, onPick?: () => void): ContactPicker {
  const label = el('label', '', labelText);
  label.htmlFor = input.id;
  const picked = el('span', 'picked');
  picked.id = `${input.id}-picked`;
  const labelRow = el('div', 'label-row');
  labelRow.append(label, picked);
  const list = el('ul', 'picks');
  list.id = `${input.id}-picks`;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Contacts on your phone');
  list.hidden = true;
  const field = el('div', 'picker');
  field.append(input, list);
  const hint = el('p', 'field-hint', 'To find people by name, allow contacts access for Kainos Talk on your phone.');
  hint.id = `${input.id}-hint`;
  hint.hidden = true;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  input.spellcheck = false;

  type Pick = { readonly name: string; readonly number: string; readonly label: string | null };
  let options: Pick[] = [];
  let active = -1;
  let chosen: Pick | undefined;
  /** Counts searches, so only the newest one's answer shows. */
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let canSearch = false;
  let picking = false;
  let lastValue = input.value;

  const describe = () => {
    const ids = [picked.textContent ? picked.id : '', hint.hidden ? '' : hint.id].filter(Boolean);
    if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
    else input.removeAttribute('aria-describedby');
  };
  const setChosen = (pick: Pick | undefined) => {
    chosen = pick;
    picked.textContent = pick?.name ?? '';
    describe();
  };
  const mark = (index: number) => {
    active = index;
    list.querySelectorAll<HTMLElement>('[role=option]').forEach((option, i) => option.setAttribute('aria-selected', String(i === index)));
    const option = list.children[index];
    if (option) {
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };
  const close = () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    mark(-1);
  };
  const clear = () => {
    asked++;
    clearTimeout(timer);
    options = [];
    list.replaceChildren();
    close();
  };
  const open = () => {
    if (!options.length) return close();
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  };
  const show = (contacts: readonly Contact[]) => {
    options = contacts.flatMap((contact) => contact.numbers.map((n) => ({ name: contact.name, number: n.number, label: n.label })));
    list.replaceChildren(
      ...options.map((pick, i) => {
        const option = el('li', 'pick');
        option.id = `${list.id}-${i}`;
        option.setAttribute('role', 'option');
        option.append(el('span', 'pick-name', pick.name), el('span', 'pick-label', pick.label ?? ''), el('span', 'pick-number', pick.number));
        option.addEventListener('click', () => choose(i));
        return option;
      }),
    );
    mark(-1);
    open();
  };
  const choose = (index: number) => {
    const pick = options[index];
    if (!pick) return;
    clear();
    picking = true;
    input.value = pick.number;
    // The form's own listeners keep its draft and clear its problem, as for typing.
    input.dispatchEvent(new Event('input', { bubbles: true }));
    picking = false;
    setChosen(pick);
    onPick?.();
  };
  const search = () => {
    const query = input.value.trim();
    if (!canSearch || !query || query.length > MAX_SEARCH) return clear();
    const mine = ++asked;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // The field may have gone with its form (another conversation opened) without a blur.
      if (mine !== asked || !input.isConnected || document.activeElement !== input) return;
      void api.findContacts(query).then((result) => {
        // A newer search, an edit since, or the field left: this answer is stale.
        if (mine !== asked || input.value.trim() !== query || document.activeElement !== input) return;
        hint.hidden = result.ok || result.error !== CONTACTS_NOT_ALLOWED;
        describe();
        if (result.ok) show(result.contacts);
        else clear();
      });
    }, SEARCH_DELAY_MS);
  };

  input.addEventListener('input', () => {
    lastValue = input.value;
    if (picking) return;
    mark(-1);
    if (chosen && input.value !== chosen.number) setChosen(undefined);
    search();
  });
  input.addEventListener('keydown', (event) => {
    const expanded = !list.hidden;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!options.length) return;
      event.preventDefault();
      if (!expanded) {
        open();
        return mark(event.key === 'ArrowDown' ? 0 : options.length - 1);
      }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      mark((active + step + options.length + (active < 0 && step < 0 ? 1 : 0)) % options.length);
    } else if (event.key === 'Enter' && expanded && active >= 0) {
      // Picks the number instead of sending or calling.
      event.preventDefault();
      choose(active);
    } else if (event.key === 'Escape') {
      // A search still on its way would open the list again.
      asked++;
      clearTimeout(timer);
      if (!expanded) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  input.addEventListener('blur', clear);
  // A press on the list keeps the focus in the field, so it neither closes nor loses the caret.
  list.addEventListener('mousedown', (event) => event.preventDefault());

  return {
    labelRow,
    field,
    hint,
    clear,
    update(s) {
      canSearch = s.phone?.canFindContacts === true;
      input.placeholder = canSearch ? 'Name or number' : 'Phone number';
      const valueChanged = input.value !== lastValue;
      if (!canSearch || valueChanged) clear();
      if (!canSearch) hint.hidden = true;
      // The page may have put another number in (a text back from the phone, a call to return).
      if (valueChanged) {
        lastValue = input.value;
        setChosen(undefined);
      } else describe();
    },
  };
}

const pickers = new WeakMap<HTMLInputElement, ContactPicker>();

/** Nothing open in Calls: the middle pane is the call form. */
function renderDial(s: SmsState, middle: HTMLElement): void {
  if (middle.dataset.key !== DIAL) {
    dialProblem = null;
    const blank = el('div', 'blank');
    const form = el('form', 'new-form');
    const to = el('input', 'input');
    to.type = 'tel';
    to.autocomplete = 'off';
    to.id = 'dial-to';
    const picker = contactPicker(to, 'Number');
    pickers.set(to, picker);
    const call = el('button', 'primary send');
    call.type = 'submit';
    call.append(icon(ICON.call), el('span', '', 'Call'));
    const footer = el('footer');
    footer.append(call, el('p', 'composer-note'));
    form.append(
      el('h1', '', 'Call a number'),
      el('p', 'lead', 'Your phone places the call, and connects to this computer over Bluetooth so you hear it here.'),
      picker.labelRow,
      picker.field,
      picker.hint,
      footer,
    );
    to.addEventListener('input', () => {
      if (!dialProblem) return;
      dialProblem = null;
      if (state) renderDial(state, middle);
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      picker.clear();
      if (call.disabled) return;
      dialProblem = isPhoneNumber(to.value) ? null : 'Type a phone number: digits, with spaces, dashes or a leading + if you like.';
      if (!dialProblem) api.dial({ number: to.value.trim() });
      else if (state) renderDial(state, middle);
    });
    blank.append(form);
    middle.replaceChildren(blank);
    middle.dataset.key = DIAL;
  }
  const to = middle.querySelector<HTMLInputElement>('#dial-to')!;
  if (dialPrefill) {
    dialProblem = null;
    to.value = dialPrefill;
    dialPrefill = '';
  }
  pickers.get(to)?.update(s);
  const call = middle.querySelector<HTMLButtonElement>('.send')!;
  const note = middle.querySelector<HTMLParagraphElement>('.composer-note')!;
  const blocked = callBlocked(s);
  call.disabled = blocked !== undefined;
  call.lastElementChild!.textContent = s.callAction.pending ? 'Calling…' : 'Call';
  const problem = dialProblem ?? (s.callAction.failure ? `Not called: ${s.callAction.failure}.` : null);
  note.toggleAttribute('data-failed', problem !== null);
  note.textContent = problem ?? blocked ?? 'The number shows as yours, as for any call from your phone.';
}

/** Why a new call can't start now, if it can't. */
function callBlocked(s: SmsState): string | undefined {
  if (s.phone?.connected !== true) return 'Your phone is not connected, so it can’t place a call.';
  if (s.call) return 'Your phone is already on a call.';
  if (s.callAction.pending) return 'Waiting for your phone…';
  return undefined;
}

function addPicture(): HTMLButtonElement {
  const attach = button('quiet attach');
  attach.title = 'Add a picture';
  attach.setAttribute('aria-label', attach.title);
  attach.append(icon(ICON.photo));
  return attach;
}

/** Nothing open: the middle pane is the new-text form, ready to type into. */
function renderNewText(s: SmsState, middle: HTMLElement): void {
  if (middle.dataset.key !== NEW_TEXT) {
    newTextProblem = null;
    const blank = el('div', 'blank');
    const form = el('form', 'new-form');
    const lead = el('p', 'lead');
    const to = el('input', 'input');
    to.type = 'tel';
    to.autocomplete = 'off';
    to.id = 'new-to';
    const body = el('textarea', 'input tall');
    // With a person picked, the text comes next.
    const picker = contactPicker(to, 'To', () => body.focus());
    pickers.set(to, picker);
    body.maxLength = MAX_SMS_TEXT;
    body.placeholder = 'Write your text';
    body.id = 'new-body';
    to.value = newTextDraft.to;
    body.value = newTextDraft.body;
    to.addEventListener('input', () => (newTextDraft.to = to.value));
    body.addEventListener('input', () => {
      newTextDraft.body = body.value;
      // The number may be one left in place by the last send.
      newTextDraft.to = to.value;
    });
    const bodyLabel = el('label', '', 'Text');
    bodyLabel.htmlFor = body.id;
    const send = el('button', 'primary send');
    send.type = 'submit';
    send.append(icon(ICON.send), el('span', '', 'Send'));
    const footer = el('footer');
    const attach = addPicture();
    mms.bind(form, attach, () => ({ key: null, number: to.value, name: '' }));
    footer.append(attach, send, el('p', 'composer-note'));
    form.append(el('h1', '', 'New text'), lead, picker.labelRow, picker.field, picker.hint, bodyLabel, body, footer);
    to.addEventListener('input', () => {
      if (!newTextProblem) return;
      newTextProblem = null;
      if (state) renderNewText(state, middle);
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      picker.clear();
      if (!to.value.trim() || !body.value.trim() || send.disabled) return;
      newTextProblem = isPhoneNumber(to.value) ? null : 'Type a phone number: digits, with spaces, dashes or a leading + if you like.';
      if (newTextProblem) {
        if (state) renderNewText(state, middle);
        return;
      }
      api.send(to.value.trim(), body.value);
      body.value = '';
      // The number stays in this form, as before, but the next one opens blank; a failed text
      // comes back with its number.
      newTextDraft.to = newTextDraft.body = '';
    });
    blank.append(form);
    middle.replaceChildren(blank);
    middle.dataset.key = NEW_TEXT;
  }
  const total = s.conversations.length;
  middle.querySelector('.lead')!.textContent = total
    ? `Or pick a conversation on the left. ${s.phone?.name ?? 'Your phone'} has sent ${total} conversation${total === 1 ? '' : 's'}.`
    : 'No texts yet. New texts appear on the left as they arrive on your phone. To see older SMS messages, give Kainos Talk access to SMS on your phone.';
  const send = middle.querySelector<HTMLButtonElement>('.send')!;
  const note = middle.querySelector<HTMLParagraphElement>('.composer-note')!;
  const body = middle.querySelector<HTMLTextAreaElement>('#new-body')!;
  const to = middle.querySelector<HTMLInputElement>('#new-to')!;
  if (newTextPrefill) {
    newTextProblem = null;
    to.value = newTextDraft.to = newTextPrefill;
    newTextPrefill = '';
  }
  const back = s.newText.returned;
  if (back && !putBack.has(back.id)) {
    putBack.add(back.id);
    // Never over newer typing, and never beside another number: Send would text someone else.
    if (!body.value.trim() && (!to.value.trim() || to.value.trim() === back.to)) {
      to.value = newTextDraft.to = back.to;
      body.value = newTextDraft.body = back.text;
    }
  }
  pickers.get(to)?.update(s);
  const connected = s.phone?.connected === true;
  middle.querySelector<HTMLButtonElement>('.attach')!.hidden = !s.phone?.canSendPicture;
  send.disabled = !connected || s.newText.sending;
  send.lastElementChild!.textContent = s.newText.sending ? 'Sending…' : 'Send';
  note.toggleAttribute('data-failed', Boolean(newTextProblem ?? s.newText.failure));
  note.textContent = newTextProblem
    ? newTextProblem
    : s.newText.failure
    ? failureNote(s.newText.failure, back !== null && body.value === back.text, 'the conversation', 'Your text is back in the box.', 'Try again.')
    : connected
      ? 'Sent from your phone as a normal text.'
      : 'Your phone is not connected, so the text can’t go out.';
}

/** A message's text with its verification code, if any, as a Copy button inside the sentence. */
function textWithCode(text: string, outgoing: boolean): (string | Node)[] {
  const code = outgoing ? undefined : findCode(text);
  const at = code ? text.indexOf(code) : -1;
  if (!code || at < 0) return [text];
  return [text.slice(0, at), codeButton(code, 'code-inline'), text.slice(at + code.length)];
}

/** What the open conversation's thread was last built from, to skip rebuilding it unchanged. */
let threadSignature = '';

function clearFoundBubble(): void {
  if (!foundBubble) return;
  clearTimeout(foundBubble.timer);
  foundBubble = undefined;
  texts?.middle.querySelector<HTMLElement>('.bubble[data-found]')?.removeAttribute('data-found');
}

/** Scrolls a matched message into the middle of `.bubbles` and holds its highlight briefly. */
function jumpToMessage(bubbles: HTMLElement, key: string, messageId: string): boolean {
  const target = bubbles.querySelector<HTMLElement>(`.bubble[data-message-id="${CSS.escape(messageId)}"]`);
  if (!target) return false;
  const listRect = bubbles.getBoundingClientRect();
  const bubbleRect = target.getBoundingClientRect();
  if (listRect.height > 0) {
    bubbles.scrollTop += bubbleRect.top - listRect.top - (listRect.height - bubbleRect.height) / 2;
  } else {
    target.scrollIntoView({ block: 'center' });
  }
  clearFoundBubble();
  // Force reflow so jumping to the same bubble twice replays its highlight ring.
  void target.offsetWidth;
  target.dataset.found = '';
  const timer = setTimeout(() => {
    if (foundBubble?.timer === timer) foundBubble = undefined;
    texts?.middle.querySelector<HTMLElement>('.bubble[data-found]')?.removeAttribute('data-found');
  }, FOUND_HIGHLIGHT_MS);
  foundBubble = { key, messageId, timer };
  return true;
}

function renderThread(s: SmsState, middle: HTMLElement): void {
  const conversation = s.conversations.find((c) => c.key === openKey);
  if (!conversation) {
    pendingJump = undefined;
    clearFoundBubble();
    return shownTab() === 'calls' ? renderDial(s, middle) : renderNewText(s, middle);
  }
  const sameThread = middle.dataset.key === conversation.key;
  const items = timeline(conversation.messages, s.calls, conversation.key);
  // Unread does not show in the thread; leaving it out keeps marking read from rebuilding it.
  const signature = JSON.stringify([
    { ...conversation, unread: 0 },
    s.sending.includes(conversation.key),
    s.phone?.canSendPicture,
    s.failures[conversation.key] ?? null,
    s.returned[conversation.key]?.id ?? null,
    s.sentAfterAll[conversation.key] ?? null,
    s.phone?.connected === true,
    items.filter((item) => item.kind === 'call'),
    callBlocked(s) ?? null,
  ]);
  if (sameThread && signature === threadSignature) {
    if (pendingJump && pendingJump.key === conversation.key) {
      const { messageId } = pendingJump;
      pendingJump = undefined;
      const existing = middle.querySelector<HTMLElement>('.bubbles');
      if (existing) jumpToMessage(existing, conversation.key, messageId);
    }
    return;
  }
  threadSignature = signature;
  const textarea = sameThread ? middle.querySelector('textarea') : null;
  const bubbles = el('ol', 'bubbles');
  bubbles.setAttribute('aria-label', `Messages with ${conversation.title}`);
  let lastDay = 0;
  const lastMessage = conversation.messages.at(-1);
  for (const item of items) {
    const at = item.kind === 'message' ? item.message.timeMs : item.call.timeMs;
    const day = startOfDay(at);
    if (day !== lastDay) {
      bubbles.append(el('li', 'day', dayLabel(at)));
      lastDay = day;
    }
    if (item.kind === 'call') {
      const line = el('li', 'call-line');
      line.toggleAttribute('data-missed', item.call.kind === 'missed');
      line.append(icon(ICON.call), el('span', '', `${callLabel(item.call)}, ${time.format(at)}`));
      bubbles.append(line);
      continue;
    }
    const message = item.message;
    const bubble = el('li', 'bubble');
    bubble.dataset.messageId = message.id;
    bubble.toggleAttribute('data-out', message.outgoing);
    if (foundBubble && foundBubble.key === conversation.key && foundBubble.messageId === message.id) {
      bubble.dataset.found = '';
    }
    if (conversation.isGroup && !message.outgoing && message.sender) bubble.append(el('span', 'bubble-from', message.sender));
    if (message.image) bubble.append(picture(message.image));
    const isLast = message === lastMessage;
    const meta = message.outgoing && isLast && STATUS[message.status] ? `${STATUS[message.status]}, ${time.format(message.timeMs)}` : time.format(message.timeMs);
    // The time sits at the end of the last line, as on the phone.
    const text = el('span', 'bubble-text');
    if (message.text) text.append(...textWithCode(message.text, message.outgoing));
    else if (!message.image) text.append(`[${message.media ?? 'media'}]`);
    text.append(el('span', 'bubble-meta', meta));
    bubble.toggleAttribute('data-failed', message.status === 'failed');
    bubble.append(text);
    bubbles.append(bubble);
  }

  const head = el('header', 'thread-head');
  const names = el('div');
  names.append(el('h1', '', conversation.title), el('p', '', conversation.isGroup ? 'Group text' : conversation.sender === 'service' ? 'Automated text' : 'Text message'));
  head.append(avatar(conversation.title), names);
  if (!conversation.isGroup && conversation.sender === 'person') {
    const call = button('quiet call-button');
    call.append(icon(ICON.call), el('span', '', 'Call'));
    const blocked = callBlocked(s);
    call.disabled = blocked !== undefined;
    call.title = blocked ?? `Call ${conversation.title} from your phone`;
    call.addEventListener('click', () => api.dial({ key: conversation.key }));
    head.append(call);
  }
  // Moving the reply box into the new thread drops its focus; a draft being typed keeps it.
  const typing = textarea && document.activeElement === textarea ? ([textarea.selectionStart, textarea.selectionEnd] as const) : undefined;
  const composer = composerFor(s, conversation, textarea);
  const previousScroll = sameThread ? middle.querySelector('.bubbles') : null;
  const atBottom = !previousScroll || previousScroll.scrollHeight - previousScroll.scrollTop - previousScroll.clientHeight < 40;
  if (previousScroll && atBottom && !pendingJump) {
    const last = previousScroll.querySelector<HTMLElement>('.bubble:last-of-type')?.dataset.messageId;
    const newest = bubbles.querySelector<HTMLElement>('.bubble:last-of-type');
    if (last && newest && newest.dataset.messageId !== last && conversation.messages.at(-2)?.id === last) {
      newest.dataset.arrived = '';
    }
  }
  const thread = el('div', 'thread');
  thread.append(head, bubbles, composer);
  middle.replaceChildren(thread);
  middle.dataset.key = conversation.key;
  if (typing && textarea && !textarea.disabled) {
    textarea.focus();
    if (justPutBack) textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    else textarea.setSelectionRange(...typing);
  }
  justPutBack = false;
  const jump = pendingJump && pendingJump.key === conversation.key ? pendingJump : undefined;
  pendingJump = undefined;
  if (!jump || !jumpToMessage(bubbles, conversation.key, jump.messageId)) {
    if (atBottom) bubbles.scrollTop = bubbles.scrollHeight;
    else bubbles.scrollTop = previousScroll!.scrollTop;
  }
}

function composerFor(s: SmsState, conversation: SyncConversation, existing: HTMLTextAreaElement | null): HTMLElement {
  const form = el('form', 'composer');
  const textarea = existing ?? el('textarea');
  textarea.rows = 1;
  textarea.maxLength = MAX_SMS_TEXT;
  textarea.placeholder = `Text ${conversation.title}`;
  textarea.setAttribute('aria-label', `Reply to ${conversation.title}`);
  if (!existing) {
    textarea.value = drafts.get(conversation.key) ?? '';
    // The textarea outlives re-renders (it keeps focus and the draft), so it looks up its
    // current form and button instead of holding on to the first ones.
    textarea.addEventListener('input', () => {
      drafts.set(conversation.key, textarea.value);
      const send = textarea.form?.querySelector<HTMLButtonElement>('.send');
      if (send && send.dataset.sending === undefined) send.disabled = textarea.disabled || !textarea.value.trim();
    });
    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        textarea.form?.requestSubmit();
      }
    });
  }
  const connected = s.phone?.connected === true;
  const sending = s.sending.includes(conversation.key);
  textarea.disabled = !connected || !conversation.canReply;
  // A failed reply goes back in the box once, even while the box is off (the phone dropped, and
  // the text waits for it), but never over newer typing.
  const back = s.returned[conversation.key];
  if (back && !putBack.has(back.id)) {
    putBack.add(back.id);
    if (!textarea.value.trim()) {
      textarea.value = back.text;
      drafts.set(conversation.key, back.text);
      lastPutBack.set(conversation.key, back);
      justPutBack = true;
    }
  }
  // The phone showed that the text went out after all: out of the box, unless it was edited.
  const earlier = lastPutBack.get(conversation.key);
  if (earlier && back?.id !== earlier.id) {
    lastPutBack.delete(conversation.key);
    if (s.sentAfterAll[conversation.key] === earlier.id && textarea.value === earlier.text) {
      textarea.value = '';
      drafts.delete(conversation.key);
    }
  }
  const send = el('button', 'send');
  send.type = 'submit';
  send.toggleAttribute('data-sending', sending);
  send.title = sending ? 'Sending' : 'Send';
  send.setAttribute('aria-label', sending ? 'Sending' : `Send to ${conversation.title}`);
  send.append(icon(ICON.send));
  send.disabled = textarea.disabled || sending || !textarea.value.trim();
  const field = el('div', 'field');
  field.append(textarea);
  form.toggleAttribute('data-off', textarea.disabled);
  const attach = addPicture();
  attach.hidden = !s.phone?.canSendPicture || !conversation.pictureTo;
  mms.bind(form, attach, () => conversation.pictureTo
    ? { key: conversation.key, number: conversation.pictureTo, name: conversation.title } : undefined);
  form.append(attach, field, send);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = textarea.value.trim();
    // Enter still submits while a reply is on its way; one at a time keeps each outcome its own.
    if (!text || textarea.disabled || sending || replyPending || state?.sending.includes(conversation.key)) return;
    replyPending = true;
    api.reply(conversation.key, text);
    textarea.value = '';
    drafts.delete(conversation.key);
  });
  const failure = s.failures[conversation.key];
  let note: string | undefined;
  if (failure) note = failureNote(failure, back !== undefined && textarea.value === back.text, 'the thread', 'Your reply is back in the box: try again, or reply on the phone.', 'Try again, or reply on the phone.');
  else if (!connected) note = 'Your phone is not connected, so replies can’t go out.';
  else if (!conversation.canReply)
    note = conversation.isGroup ? 'Reply on the phone: a group can be replied to from here only while the phone still shows its notification.' : 'Reply on the phone: its notification for this conversation is gone.';
  if (note) {
    const p = el('p', 'composer-note', note);
    p.toggleAttribute('data-failed', Boolean(failure));
    form.append(p);
  }
  return form;
}

/**
 * Why a text didn't go, and what to do next: after a lost link the phone may have sent it anyway.
 * The box is mentioned only when the text is back in it.
 */
function failureNote(failure: string, inBox: boolean, where: string, retryInBox: string, retry: string): string {
  if (mayHaveSent(failure)) return `Not confirmed: ${failure}. It may have gone out. Check ${where} before ${inBox ? 'you send it' : 'writing it'} again.`;
  return `Not sent: ${failure}. ${inBox ? retryInBox : retry}`;
}

/**
 * Shows a conversation in the middle pane, or for none the new-text form (the call form in
 * Calls). Opened from the call log, the conversation keeps Calls in the left column.
 * When `jumpMessageId` is given (from a search result), the thread lands on that bubble.
 */
function open(key: string | undefined, fromCalls = false, jumpMessageId?: string): void {
  clearFoundBubble();
  pendingJump = key && jumpMessageId ? { key, messageId: jumpMessageId } : undefined;
  openKey = key;
  const conversation = key ? state?.conversations.find((c) => c.key === key) : undefined;
  if (conversation && !fromCalls) tab = conversation.sender === 'service' ? 'notices' : 'people';
  if (state && texts) renderTexts(state);
  markOpenRead();
  const target = conversation ? texts?.middle.querySelector('textarea') : texts?.middle.querySelector<HTMLInputElement>('#new-to, #dial-to');
  if (target && !target.disabled) target.focus();
}

function markOpenRead(): void {
  if (!shown || !openKey) return;
  const conversation = state?.conversations.find((c) => c.key === openKey);
  if (conversation && conversation.unread > 0) api.markRead(openKey);
}

function renderTexts(s: SmsState): void {
  if (!texts) texts = buildTexts();
  if (openKey && !s.conversations.some((c) => c.key === openKey)) openKey = undefined;
  placeNotices(texts);
  renderOffline(s, texts);
  renderCallBar(s, texts.callBar);
  renderLists(s);
  renderThread(s, texts.middle);
}

/** The state the page shows; a newer one waits for the next frame, or for the page to be seen. */
let painted: SmsState | undefined;
let frame = 0;
/** The Texts page is in sight, as main tells it. */
let shown = false;

function render(s: SmsState): void {
  state = s;
  mms.update(s);
  replyPending = false;
  const total = s.conversations.reduce((sum, c) => sum + c.unread, 0);
  // The dock reads the unread count from this title, as for every other service, hidden or not.
  document.title = total ? `(${total > 99 ? '99+' : total}) Texts` : 'Texts';
  if (shown && !frame) frame = requestAnimationFrame(paint);
}

function paint(): void {
  frame = 0;
  const s = state;
  // Hidden since this frame was asked for: the newest state waits, unpainted, for the next show.
  if (!shown || !s || s === painted) return;
  painted = s;
  if (!s.phone || s.pairing) {
    texts = undefined;
    renderSetup(s);
    return;
  }
  renderTexts(s);
  markOpenRead();
}

narrow.addEventListener('change', () => {
  if (texts && state) renderTexts(state);
});
api.onShown((now) => {
  shown = now;
  if (!now) return;
  paint();
  markOpenRead();
});
api.onState(render);
// A desktop notification was clicked: show that conversation, in its list.
api.onOpenKey((key, messageId) => open(key, false, messageId));
// A missed-call notification was clicked: show the Calls list.
api.onOpenCalls(() => {
  tab = 'calls';
  if (state && texts) renderTexts(state);
});
// Text back from a missed call with no conversation yet: open New text with its number filled in.
api.onOpenNewText((number) => {
  newTextPrefill = number;
  openKey = undefined;
  tab = 'people';
  if (state && texts) renderTexts(state);
  const body = texts?.middle.querySelector<HTMLTextAreaElement>('#new-body');
  if (body && !body.disabled) body.focus();
});
// Call back from a missed call: the call form with its number, which shows the call starting or
// why it can't (no phone, another call on).
api.onOpenDial((number) => {
  dialPrefill = number;
  openKey = undefined;
  tab = 'calls';
  if (state && texts) renderTexts(state);
});
// No state while the phone sync is still starting; it comes with the first change.
void api.getState().then((s) => {
  if (s) render(s);
});
