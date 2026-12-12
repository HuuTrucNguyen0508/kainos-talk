import { BrowserWindow, screen, type BaseWindow, type NativeImage } from 'electron';
import { join } from 'node:path';

export interface ToolOptions {
  parent: BaseWindow;
  icon: NativeImage;
  background(): string;
}

/** Locally bundled tools open as floating children on Linux, including on a tiling desktop. */
export function toolWindow(options: ToolOptions, page: 'settings' | 'panel' | 'search', title: string, width: number, height: number): BrowserWindow {
  const area = screen.getDisplayMatching(options.parent.getBounds()).workAreaSize;
  const opened = new BrowserWindow({
    title, width: Math.min(width, area.width), height: Math.min(height, area.height),
    minWidth: 350, minHeight: 360,
    // Hyprland tiles resizable children. Windows can hide owned windows with a minimized owner.
    ...(process.platform === 'linux' && { parent: options.parent, resizable: false }),
    show: false, icon: options.icon, backgroundColor: options.background(),
    webPreferences: {
      preload: join(__dirname, 'preload-' + page + '.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
    },
  });
  opened.setMenu(null);
  opened.on('page-title-updated', (event) => event.preventDefault());
  opened.webContents.on('will-navigate', (event) => event.preventDefault());
  opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  opened.webContents.once('did-finish-load', () => { if (!opened.isDestroyed()) opened.show(); });
  void opened.loadFile(join(__dirname, 'renderer', page + '.html'));
  return opened;
}
