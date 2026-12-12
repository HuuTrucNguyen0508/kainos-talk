import { ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron';
import { toolWindow, type ToolOptions } from './tool-window.ts';
import { PanelChannel, type PanelRow, type PanelState, type PanelTab } from '../shared/panel.ts';

export interface Action extends PanelRow {
  run(): void;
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
}) {
  let tab: PanelTab = 'commands';
  let panel: BrowserWindow | undefined;
  let previous = '';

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
    action.run();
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
    const opened = toolWindow(options, 'panel', titles[name], 530, 590);
    panel = opened;
    opened.on('blur', () => {
      if (panel === opened && tab === 'commands' && !opened.isDestroyed()) opened.close();
    });
    opened.once('closed', () => { if (panel === opened) panel = undefined; });
  }
  return { show, update, close: () => panel?.close(), contents: () => panel?.webContents };
}
