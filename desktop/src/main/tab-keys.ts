import type { Unread } from '../shared/unread.ts';

/**
 * The tab Ctrl+J opens: the first one with something unread after the tab on screen, in dock
 * order, wrapping round. The tab on screen comes last, so with nothing unread anywhere else it
 * stays put; with nothing unread at all there is none. `tabs` are the dock's tabs, so hidden and
 * switched-off services never count.
 */
export function nextUnread(tabs: readonly string[], activeId: string, unreadOf: (id: string) => Unread): string | undefined {
  const start = tabs.indexOf(activeId);
  for (let step = 1; step <= tabs.length; step++) {
    const id = tabs[(start + step) % tabs.length]!;
    if (unreadOf(id).kind !== 'none') return id;
  }
  return undefined;
}

/** The tab shown before the one on screen, after a switch from `from` to `to`. */
export function previousAfterSwitch(previous: string | undefined, from: string, to: string): string | undefined {
  return from === to ? previous : from;
}

/** The tab Ctrl+Tab flips to: the one shown before, while it still has a tab in the dock. */
export function flipTarget(previous: string | undefined, activeId: string, tabs: readonly string[]): string | undefined {
  return previous !== undefined && previous !== activeId && tabs.includes(previous) ? previous : undefined;
}
