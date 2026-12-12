import { BrowserWindow, ipcMain, screen, type BaseWindow, type IpcMainEvent, type NativeImage } from 'electron';
import { join } from 'node:path';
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

export function createPanel(options: {
  parent: BaseWindow;
  icon: NativeImage;
  background(): string;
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
    const area = screen.getDisplayMatching(options.parent.getBounds()).workAreaSize;
    const opened = new BrowserWindow({
      parent: options.parent, title: titles[name],
      width: Math.min(530, area.width), height: Math.min(590, area.height),
      minWidth: 350, minHeight: 360,
      // Hyprland still tiles a resizable child even with a dialog hint.
      ...(process.platform === 'linux' && { type: 'dialog', resizable: false }),
      show: false, icon: options.icon, backgroundColor: options.background(),
      webPreferences: {
        preload: join(__dirname, 'preload-panel.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
      },
    });
    panel = opened;
    opened.setMenu(null);
    opened.on('page-title-updated', (event) => event.preventDefault());
    opened.on('blur', () => {
      if (panel === opened && tab === 'commands' && !opened.isDestroyed()) opened.close();
    });
    opened.webContents.on('will-navigate', (event) => event.preventDefault());
    opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    opened.webContents.once('did-finish-load', () => { if (!opened.isDestroyed()) opened.show(); });
    opened.once('closed', () => { if (panel === opened) panel = undefined; });
    void opened.loadFile(join(__dirname, 'renderer', 'panel.html'));
  }
  return { show, update, close: () => panel?.close(), contents: () => panel?.webContents };
}
