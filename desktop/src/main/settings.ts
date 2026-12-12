import { ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron';
import { parseSettingsChange, SettingsChannel, type SettingsChange, type SettingsState } from '../shared/settings.ts';
import { toolWindow, type ToolOptions } from './tool-window.ts';

export function createSettings(options: ToolOptions & {
  state(): SettingsState;
  change(change: SettingsChange, window: BrowserWindow): void;
}) {
  let page: BrowserWindow | undefined;
  let previous = '';
  function update(force = false): void {
    if (!page || page.isDestroyed()) return;
    const state = options.state();
    const next = JSON.stringify(state);
    if (!force && previous === next) return;
    previous = next;
    page.webContents.send(SettingsChannel.state, state);
  }
  const owns = (event: IpcMainEvent) => page && !page.isDestroyed() && event.sender === page.webContents;
  ipcMain.on(SettingsChannel.ready, (event) => { if (owns(event)) update(true); });
  ipcMain.on(SettingsChannel.change, (event, raw: unknown) => {
    if (!page || !owns(event)) return;
    const change = parseSettingsChange(raw);
    if (!change) return;
    const leaves = change.kind === 'apps' || change.kind === 'phone' || change.kind === 'catch-up';
    const current = page;
    if (leaves) current.close();
    options.change(change, current);
    if (!leaves) update(true);
  });

  function show(): void {
    if (page && !page.isDestroyed()) {
      if (page.isMinimized()) page.restore();
      page.show();
      page.focus();
      update();
      return;
    }
    const opened = toolWindow(options, 'settings', 'Kainos Talk — Settings', 790, 598);
    page = opened;
    opened.on('focus', () => update());
    opened.once('closed', () => { if (page === opened) page = undefined; });
  }
  return { show, update, close: () => page?.close(), contents: () => page?.webContents };
}
