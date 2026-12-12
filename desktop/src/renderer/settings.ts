import { SYSTEM_THEME, THEMES } from '../shared/theme.ts';
import type { SettingsApi, SettingsState } from '../shared/settings.ts';
import './settings.css';

declare global {
  interface Window { readonly kainosSettings: SettingsApi }
}

const api = window.kainosSettings;
const byId = (id: string) => document.getElementById(id)!;
const input = (id: string) => byId(id) as HTMLInputElement;
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')];
const panel = document.querySelector('main')!;
const offsets = new Map<HTMLButtonElement, number>();
const narrow = matchMedia('(max-width: 680px)');
const orient = () => document.querySelector('nav')!.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
orient();
narrow.addEventListener('change', orient);
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => {
    const current = tabs.find((item) => item.tabIndex === 0)!;
    if (current === tab) return;
    offsets.set(current, panel.scrollTop);
    for (const other of tabs) {
      other.tabIndex = other === tab ? 0 : -1;
      other.setAttribute('aria-selected', String(other === tab));
      byId(other.getAttribute('aria-controls')!).hidden = other !== tab;
    }
    panel.scrollTop = offsets.get(tab) ?? 0;
  });
  tab.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    let next: number;
    switch (event.key) {
      case 'ArrowDown': case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'ArrowUp': case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    tabs[next]!.focus();
    tabs[next]!.click();
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) window.close();
});

const schemes = [{ name: 'Match system', id: 'system' }, ...THEMES] as const;
const systemDark = matchMedia('(prefers-color-scheme: dark)');
for (const { id, name } of schemes) {
  const label = document.createElement('label');
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'theme';
  radio.value = id;
  radio.addEventListener('change', () => api.change({ kind: 'theme', value: id }));
  const sample = document.createElement('span');
  sample.className = 'theme-sample';
  sample.setAttribute('aria-hidden', 'true');
  sample.append(document.createElement('i'), document.createElement('i'));
  const paint = () => { sample.dataset.scheme = id === 'system' ? SYSTEM_THEME[systemDark.matches ? 'dark' : 'light'] : id; };
  paint();
  if (id === 'system') systemDark.addEventListener('change', paint);
  label.append(radio, sample, name);
  byId('themes').append(label);
}

const switches = ['dock', 'reducedMotion', 'login', 'keys', 'clipboard'] as const;
for (const kind of switches) input(kind).onchange = () => api.change({ kind, value: input(kind).checked });
byId('manage').onclick = () => api.change({ kind: 'apps' });
byId('catch-up').onclick = () => api.change({ kind: 'catch-up' });
byId('folder').onclick = () => api.change({ kind: 'folder' });
byId('controls').onclick = () => api.change({ kind: 'phone' });
const quiet = byId('quiet') as HTMLSelectElement;
quiet.onchange = () => {
  const value = quiet.value;
  api.change({ kind: 'quiet', value: value === 'manual' ? value : value === '30' ? 30 : value === '60' ? 60 : 0 });
};

const motion = matchMedia('(prefers-reduced-motion: reduce)');
let reduced = false;
function showMotion(): void {
  input('reducedMotion').checked = reduced || motion.matches;
  input('reducedMotion').disabled = motion.matches;
  byId('motion-detail').textContent = motion.matches ? 'Your system has reduced motion turned on.' : 'Skip animations in Kainos Talk.';
}
motion.addEventListener('change', showMotion);

function notifications(apps: SettingsState['apps']): void {
  const list = byId('notifications');
  const controls = list.querySelectorAll<HTMLInputElement>('input');
  if (controls.length === apps.length && apps.every(({ id }, index) => controls[index]?.dataset.app === id)) {
    // Keep focus and the switch animation when a change comes back from the main process.
    controls.forEach((toggle, index) => {
      const app = apps[index]!;
      toggle.checked = !app.muted;
      toggle.previousElementSibling!.textContent = app.name;
    });
    return;
  }
  const focused = document.activeElement;
  const previous = focused instanceof HTMLInputElement ? focused.dataset.app : undefined;
  list.replaceChildren();
  for (const { id, name, muted } of apps) {
    const row = document.createElement('label');
    row.className = 'row';
    const title = document.createElement('span');
    title.textContent = name;
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    toggle.dataset.app = id;
    toggle.checked = !muted;
    toggle.onchange = () => api.change({ kind: 'mute', id, value: !toggle.checked });
    row.append(title, toggle);
    list.append(row);
    if (previous === id) toggle.focus({ preventScroll: true });
  }
}

api.onState((state) => {
  for (const radio of document.querySelectorAll<HTMLInputElement>('[name=theme]')) radio.checked = state.theme === radio.value;
  for (const kind of switches) input(kind).checked = !!state[kind];
  reduced = state.reducedMotion;
  showMotion();
  byId('global').hidden = state.keys === undefined;
  byId('bindings').textContent = state.keys === undefined
    ? 'On Wayland, assign these commands in your desktop settings.'
    : 'You can also assign these commands in your desktop settings.';
  byId('app-summary').textContent = state.apps.length === 1 ? '1 tab on' : state.apps.length + ' tabs on';
  byId('phone-name').textContent = state.phone ?? 'No phone connected';
  byId('controls').textContent = state.phone ? 'Phone controls' : 'Set up…';
  input('clipboard').disabled = !state.phone;
  byId('folder-name').textContent = state.folder;
  byId('quiet-label').textContent = state.quiet ?? 'Notifications on';
  quiet.querySelector('[value=current]')?.remove();
  quiet.options[0]!.textContent = state.quiet ? 'Turn off Quiet' : 'Off';
  if (state.quiet) {
    const current = new Option('Change duration…', 'current');
    current.hidden = true;
    quiet.add(current, 0);
  }
  quiet.value = state.quiet ? 'current' : '0';
  notifications(state.apps);
});
