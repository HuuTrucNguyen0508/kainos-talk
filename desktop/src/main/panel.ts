import { BrowserWindow, ipcMain, type IpcMainEvent, type NativeImage } from 'electron';
import { join } from 'node:path';
import { PanelChannel, type PanelRow, type PanelState, type PanelTab } from '../shared/panel.ts';

export interface Action extends PanelRow {
  run(): void;
  readonly stay?: boolean;
}

export type PanelContent = Omit<PanelState, 'tab' | 'rows'> & { rows: Action[] };

export function createPanel(options: {
  icon: NativeImage;
  background(): string;
  content(tab: PanelTab): PanelContent;
}) {
  let tab: PanelTab = 'commands';
  let panel: BrowserWindow | undefined;
  let previous = '';

  function update(reset = false): void {
    if (!panel || panel.isDestroyed()) return;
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
    const opened = new BrowserWindow({
      title: 'Kainos Talk', width: 530, height: 590, minWidth: 350, minHeight: 360,
      show: false, icon: options.icon, backgroundColor: options.background(),
      webPreferences: {
        preload: join(__dirname, 'preload-panel.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
      },
    });
    panel = opened;
    opened.setMenu(null);
    opened.webContents.on('will-navigate', (event) => event.preventDefault());
    opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    opened.once('ready-to-show', () => { if (!opened.isDestroyed()) opened.show(); });
    opened.once('closed', () => { if (panel === opened) panel = undefined; });
    void opened.loadFile(join(__dirname, 'renderer', 'panel.html'));
  }
  return { show, update, close: () => panel?.close(), contents: () => panel?.webContents };
}
