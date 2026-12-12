import { ipcRenderer } from 'electron';
import { SettingsChannel } from '../shared/settings.ts';
import { Channel } from '../shared/ipc.ts';
import { parseThemeChoice } from '../shared/theme.ts';

/**
 * Keeps `data-theme` on the page's root element on the theme the user picked, which selects
 * that theme's block in tokens.css. Without the attribute the page follows the system's light
 * or dark setting. The dock and the Texts page run it; service pages are never themed.
 */
export function followTheme(): void {
  let reduced = false;
  let choice = parseThemeChoice(undefined);
  const apply = () => {
    const root = document.documentElement;
    if (!root) return;
    root.toggleAttribute('data-reduce-motion', reduced);
    if (choice === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', choice);
  };
  const set = (raw: unknown) => {
    choice = parseThemeChoice(raw);
    apply();
  };
  // The preload can run before the root element exists; it gets the attribute once it does.
  document.addEventListener('readystatechange', apply, { once: true });
  function follow(channel: string, initial: string, update: (value: unknown) => void): void {
    let changed = false;
    ipcRenderer.on(channel, (_event, value: unknown) => {
      changed = true;
      update(value);
    });
    void ipcRenderer.invoke(initial).then((value) => { if (!changed) update(value); });
  }
  follow(Channel.theme, Channel.getTheme, set);
  follow(SettingsChannel.motion, SettingsChannel.getMotion, (value) => {
    reduced = value === true;
    apply();
  });
}
