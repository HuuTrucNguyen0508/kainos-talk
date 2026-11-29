import type { CallStripApi } from '../preload/call-strip.ts';
import type { CallStripState } from '../shared/ipc.ts';
import { clock } from './calls.ts';
import './call-strip.css';

declare global {
  interface Window {
    readonly kainosCall: CallStripApi;
  }
}

const api = window.kainosCall;
const strip = document.querySelector<HTMLDivElement>('#strip')!;
const phone = document.querySelector<HTMLElement>('#phone')!;
const who = document.querySelector<HTMLButtonElement>('#who')!;
const since = document.querySelector<HTMLSpanElement>('#clock')!;
const note = document.querySelector<HTMLSpanElement>('#note')!;
const end = document.querySelector<HTMLButtonElement>('#end')!;
const web = document.querySelector<HTMLButtonElement>('#web')!;
const action = document.querySelector<HTMLSpanElement>('#action')!;

let sinceMs = 0;
let ticker: ReturnType<typeof setInterval> | undefined;
const tick = () => {
  since.textContent = clock(Date.now() - sinceMs);
};

function render(state: CallStripState): void {
  const call = state.phone;
  phone.hidden = !call;
  strip.dataset['phone'] = String(call !== null);
  if (call) {
    who.textContent = call.who;
    sinceMs = call.sinceMs;
    tick();
    ticker ??= setInterval(tick, 1000);
    end.disabled = call.pending;
    note.textContent = call.failure ? `Your phone didn’t do that: ${call.failure}.` : '';
  } else {
    clearInterval(ticker);
    ticker = undefined;
    who.textContent = '';
    since.textContent = '';
    note.textContent = '';
  }
  web.hidden = state.web === null;
  if (state.web) {
    web.dataset['showing'] = state.web;
    action.textContent = state.web === 'call' ? 'Back to chats' : 'Back to call';
  }
}

who.addEventListener('click', () => api.openTexts());
end.addEventListener('click', () => api.hangUp());
web.addEventListener('click', () => api.toggle());
api.onState(render);
api.onFocus(() => (phone.hidden ? web : who).focus());
