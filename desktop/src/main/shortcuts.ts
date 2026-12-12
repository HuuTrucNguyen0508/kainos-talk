export interface KeyInput {
  readonly type: string;
  readonly isComposing: boolean;
  /** The character the key types on the current layout. */
  readonly key: string;
  /** The physical key, layout-independent ("Digit1"); empty when unknown. */
  readonly code: string;
  readonly control: boolean;
  readonly meta: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export type Shortcut =
  | { readonly kind: 'commands' }
  | { readonly kind: 'settings' }
  | { readonly kind: 'search' }
  /** Ctrl+1..9 (Cmd on macOS): the tab in that place in the dock, hidden services skipped. */
  | { readonly kind: 'service'; readonly index: number }
  /** Ctrl+Q (Cmd+Q on macOS). */
  | { readonly kind: 'quit' }
  /** F6: between the dock and the service page. */
  | { readonly kind: 'switch-pane' }
  /** F5 or Ctrl+R reloads the open service; with Shift (or Ctrl+F5), past the cache. */
  | { readonly kind: 'reload'; readonly ignoreCache: boolean }
  /** Ctrl+J (Cmd+J on macOS): the next tab with something unread. */
  | { readonly kind: 'next-unread' }
  /** Ctrl+Tab, on every platform (Cmd+Tab is the system's): the tab shown before this one. */
  | { readonly kind: 'last-tab' };

/**
 * The app's own keys, wherever focus is. Digits match the physical key, so AZERTY's
 * unshifted number row ("&", "é", ...) works; Q and J match the letter, as quit does everywhere.
 *
 * Every key here is taken from the pages, so each is one the web apps leave alone. Ctrl+Tab
 * never reaches a page in a browser, so none relies on it. Ctrl+J is free in WhatsApp, Discord,
 * Proton Mail, Messenger and Gmail (Discord's unread keys are Alt+Shift+arrows, WhatsApp's use
 * Ctrl+Alt), and does nothing in a text field.
 */
export function shortcutFor(input: KeyInput, platform: NodeJS.Platform, serviceCount: number): Shortcut | undefined {
  if (input.type !== 'keyDown' || input.isComposing || input.alt) return undefined;
  const command = platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
  const plain = !input.control && !input.meta;
  if (input.key === 'F5' && (plain || command)) return { kind: 'reload', ignoreCache: input.shift || command };
  if (command && input.key.toLowerCase() === 'r') return { kind: 'reload', ignoreCache: input.shift };
  if (command && input.shift && input.key.toLowerCase() === 'p') return { kind: 'commands' };
  if (command && input.shift && input.key.toLowerCase() === 'f') return { kind: 'search' };
  if (input.shift) return undefined;
  if (command && input.key === ',') return { kind: 'settings' };
  if (input.key === 'Tab') return input.control && !input.meta ? { kind: 'last-tab' } : undefined;
  if (plain) return input.key === 'F6' ? { kind: 'switch-pane' } : undefined;
  if (!command) return undefined;
  if (input.key.toLowerCase() === 'q') return { kind: 'quit' };
  if (input.key.toLowerCase() === 'j') return { kind: 'next-unread' };
  const digit = input.code ? /^(?:Digit|Numpad)([1-9])$/.exec(input.code)?.[1] : /^[1-9]$/.exec(input.key)?.[0];
  if (digit === undefined) return undefined;
  const index = Number(digit) - 1;
  return index < serviceCount ? { kind: 'service', index } : undefined;
}

export type LaunchAction = { kind: 'next-unread' | 'commands' } | { kind: 'open'; id: string };

export function launchAction(args: readonly string[], enabled: readonly string[]): LaunchAction | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === '--') break;
    if (arg === '--next-unread') return { kind: 'next-unread' };
    if (arg === '--commands') return { kind: 'commands' };
    if (arg === '--open') {
      const value = args[index + 1]?.toLowerCase();
      const id = value === 'texts' ? 'inbox' : value;
      return id && enabled.includes(id) ? { kind: 'open', id } : undefined;
    }
  }
  return undefined;
}

export const GLOBAL_KEYS = { commands: 'Control+Alt+P', next: 'Control+Alt+J' };

type ShortcutHost = Pick<Electron.GlobalShortcut, 'register' | 'unregister'>;

export function registerKeys(host: ShortcutHost, commands: () => void, next: () => void): boolean {
  let first = false;
  try {
    first = host.register(GLOBAL_KEYS.commands, commands);
    if (first && host.register(GLOBAL_KEYS.next, next)) return true;
  } catch {
    // The desktop may refuse global shortcuts altogether.
  }
  if (first) host.unregister(GLOBAL_KEYS.commands);
  return false;
}
