/** What dismissing the panel needs of its window; a BrowserWindow has all of it. */
export interface PanelWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  focus(): void;
  close(): void;
}

/** A click outside that closed the panel this recently was on the button that opens it: it stays closed. */
export const TOGGLE_MS = 600;

/**
 * When the panel goes away by itself: once focus leaves it, on every view. A dialog one of its rows
 * opened is the exception. Losing focus to that is no dismissal, and the panel takes focus back
 * when the dialog closes.
 */
export function panelFocus<Tab extends string>(now: () => number = Date.now) {
  /** Per window, the dialogs its rows opened that are still up. */
  const holds = new WeakMap<PanelWindow, number>();
  let dismissed: { tab: Tab; at: number } | undefined;

  return {
    /** `window`, showing `tab`, lost focus. */
    blurred(window: PanelWindow, tab: Tab): void {
      if (holds.get(window) || window.isDestroyed()) return;
      dismissed = { tab, at: now() };
      window.close();
    },

    /** `opened` (a dialog) came from a row of `window`: until it settles, `window` stays open. */
    hold(window: PanelWindow, opened: Promise<unknown>): void {
      if (window.isDestroyed()) return;
      holds.set(window, (holds.get(window) ?? 0) + 1);
      void opened.catch(() => undefined).finally(() => {
        const left = (holds.get(window) ?? 1) - 1;
        holds.set(window, left);
        // Focus may land elsewhere as the dialog closes. Back on the panel, the next click outside closes it.
        if (!left && !window.isDestroyed() && !window.isFocused()) window.focus();
      });
    },

    /**
     * Whether a request to show `tab` comes from the press that just dismissed it: a click on the
     * button that opens the panel takes focus from it first, then arrives as the button's click.
     */
    justDismissed(tab: Tab): boolean {
      return dismissed?.tab === tab && now() - dismissed.at < TOGGLE_MS;
    },
  };
}
