import { dialog, WebContentsView, type BaseWindow } from 'electron';
import { join } from 'node:path';
import { accountService, isAccountProvider, newAccount, type Account } from '../shared/accounts.ts';
import { AppsChannel, type AppsChoices } from '../shared/apps.ts';

export interface AppsPageOptions {
  readonly win: BaseWindow;
  /** Folder of the built pages and preloads (dist/). */
  readonly localDir: string;
  readonly background: string;
  /** What the page lists: every service, and which are on. Read when the page asks. */
  readonly choices: () => AppsChoices;
  /** The user saved: the ids to have on, at least one, all of them known. */
  readonly onSave: (ids: readonly string[], added: readonly Account[]) => Promise<void>;
  readonly onRemove: (id: string) => Promise<boolean>;
  readonly onClose: () => void;
}

export interface AppsPage {
  readonly view: WebContentsView;
  close(): void;
}

/**
 * Choose your apps: a page of Kainos' own over the whole window, on first launch and from the
 * dock options menu. Saving closes it; so does Cancel, except on first launch.
 */
export function openAppsPage(options: AppsPageOptions): AppsPage {
  const view = new WebContentsView({
    webPreferences: {
      preload: join(options.localDir, 'preload-apps.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  view.setBackgroundColor(options.background);
  const contents = view.webContents;
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const drafts: Account[] = [];
  let busy = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    options.win.contentView.removeChildView(view);
    if (!contents.isDestroyed()) contents.close();
    options.onClose();
  };

  contents.ipc.handle(AppsChannel.get, options.choices);
  contents.ipc.handle(AppsChannel.add, (_, provider: unknown) => {
    if (busy || !isAccountProvider(provider)) return;
    const { services } = options.choices();
    const base = services.find((service) => service.id === provider);
    if (!base) return;
    const account = newAccount(provider, [...services.flatMap((service) => service.account ?? []), ...drafts]);
    drafts.push(account);
    return { ...base, id: account.id, name: accountService(account).name, account, draft: true, on: true };
  });
  contents.ipc.handle(AppsChannel.remove, async (_, id: unknown) => {
    if (busy || typeof id !== 'string') return;
    const index = drafts.findIndex((account) => account.id === id);
    if (index >= 0) {
      drafts.splice(index, 1);
      return options.choices();
    }
    busy = true;
    try {
      if (await options.onRemove(id)) return options.choices();
    } finally {
      busy = false;
    }
  });
  contents.ipc.on(AppsChannel.save, async (_, raw: unknown) => {
    if (busy || !Array.isArray(raw)) return;
    const added = drafts.filter(({ id }) => raw.includes(id));
    const ids = [...options.choices().services, ...added].map(({ id }) => id).filter((id) => raw.includes(id));
    if (ids.length === 0) return;
    busy = true;
    try {
      await options.onSave(ids, added);
      close();
    } catch (error) {
      console.warn('Could not save apps', error);
      if (!options.win.isDestroyed()) await dialog.showMessageBox(options.win, {
        type: 'error',
        message: 'Could not save your apps',
        detail: 'Your choices are still here. Try saving again or restart Kainos Talk.',
      });
    } finally {
      busy = false;
    }
  });
  contents.ipc.on(AppsChannel.cancel, () => {
    if (!busy && !options.choices().firstRun) close();
  });

  options.win.contentView.addChildView(view);
  void contents.loadFile(join(options.localDir, 'renderer', 'apps.html')).then(() => contents.focus());
  return { view, close };
}
