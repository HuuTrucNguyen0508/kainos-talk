import { ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron';
import { toolWindow, type ToolOptions } from './tool-window.ts';
import { panelFocus } from './panel-focus.ts';
import { PanelChannel, type PanelRow, type PanelState, type PanelTab } from '../shared/panel.ts';

export interface Action extends PanelRow {
  /** A row that stays may return what it opened, such as a dialog: the panel stays open until it settles. */
  run(): void | Promise<unknown>;
  readonly stay?: boolean;
}

export type PanelContent = Omit<PanelState, 'tab' | 'rows'> & { rows: Action[] };

const titles: Record<PanelTab, string> = {
  commands: 'Kainos Talk — Commands',
  phone: 'Kainos Talk — Phone',
  'catch-up': 'Kainos Talk — Catch up',
};

export function createPanel(options: ToolOptions & {
  content(tab: PanelTab): PanelContent;
  /** Keeps a hover from taking focus off the open panel, where the desktop moves focus with the pointer; returns the release. */
  holdFocus?(): () => void;
}) {
  let tab: PanelTab = 'commands';
  let panel: BrowserWindow | undefined;
  let previous = '';
  const focus = panelFocus<PanelTab>();

  function update(reset = false): void {
    if (!panel || panel.isDestroyed()) return;
    if (reset) panel.setTitle(titles[tab]);
    const { rows, ...header } = options.content(tab);
    const state: PanelState = { ...header, tab, rows: rows.map(({ run, stay, ...row }) => row) };
    const next = JSON.stringify(state);
    if (!reset && next === previous) return;
    previous = next;
    panel.webContents.send(PanelChannel.state, state, reset);
  }

  const fromPanel = (event: IpcMainEvent) => panel && !panel.isDestroyed() && event.sender === panel.webContents;
  ipcMain.on(PanelChannel.ready, (event) => {
    if (fromPanel(event)) update(true);
  });
  ipcMain.on(PanelChannel.tab, (event, name: unknown) => {
    if (!fromPanel(event) || (name !== 'commands' && name !== 'phone' && name !== 'catch-up')) return;
    tab = name;
    update(true);
  });
  ipcMain.on(PanelChannel.run, (event, id: unknown) => {
    if (!fromPanel(event)) return;
    // Resolve against live state. The phone or notification may have gone away since the click.
    const action = options.content(tab).rows.find((item) => item.id === id);
    if (!action || action.disabled) return update();
    if (!action.stay) panel?.close();
    const opened = action.run();
    if (action.stay && opened && panel) focus.hold(panel, opened);
    update();
  });

  function show(name: PanelTab): void {
    tab = name;
    if (panel && !panel.isDestroyed()) {
      if (panel.isMinimized()) panel.restore();
      panel.show();
      panel.focus();
      update(true);
      return;
    }
    const release = options.holdFocus?.();
    const opened = toolWindow(options, 'panel', titles[name], 530, 590);
    panel = opened;
    // A click outside, or another window or app taking focus, dismisses it on every tab.
    opened.on('blur', () => { if (panel === opened) focus.blurred(opened, tab); });
    opened.once('closed', () => {
      release?.();
      if (panel === opened) panel = undefined;
    });
  }

  /** Shows `name`, from a button that opens the panel: unless the click on it is what just closed it. */
  function toggle(name: PanelTab): void {
    if (!panel && focus.justDismissed(name)) return;
    show(name);
  }
  return { show, toggle, update, close: () => panel?.close(), contents: () => panel?.webContents };
}
