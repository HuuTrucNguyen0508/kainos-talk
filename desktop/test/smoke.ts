// Boots the built app off screen and checks it end to end against the live services.
// Nothing reaches the user's desktop: Electron runs with the headless Ozone platform and no
// DISPLAY or WAYLAND_DISPLAY, on a private D-Bus session that can activate nothing and whose
// only tray host and notification server is test/fake-desktop-host.py, and links never open a
// browser. Screenshots land in desktop/.verify/ (or KAINOS_VERIFY_DIR).
import { _electron, type ElectronApplication, type Locator, type Page } from 'playwright';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { connect, type AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callEntry, PHONE_CAPS, connectPaired, conversation, liveCall, startPairing, type FakeNode, type FakePhoneLink } from './fake-phone.ts';
import { markPng } from '../src/main/app-icon.ts';
import { Channel } from '../src/shared/ipc.ts';
import { VENCORD_BUILD } from '../src/shared/vencord.ts';

const desktop = fileURLToPath(new URL('..', import.meta.url));
// KAINOS_VERIFY_DIR moves the screenshots elsewhere, for example to keep an earlier set.
const verify = process.env.KAINOS_VERIFY_DIR ?? join(desktop, '.verify');
const electronPath = createRequire(import.meta.url)('electron') as string;
const SERVICE_IDS = ['inbox', 'proton-mail', 'discord', 'whatsapp', 'messenger', 'streamroom'] as const;
/** The services that run from startup; Streamroom starts hibernated. */
const AWAKE_IDS = SERVICE_IDS.filter((id) => id !== 'streamroom');
/** The SMS sync server's port in the smoke run, away from a real Kainos Talk's. */
const syncPort = 49_000 + Math.floor(Math.random() * 500);
let smsPhone: FakePhoneLink | undefined;
type ServiceId = (typeof SERVICE_IDS)[number];
/** A service's place in the bar, and its Ctrl+digit. */
const nth = (id: ServiceId) => SERVICE_IDS.indexOf(id);
const digit = (id: ServiceId) => nth(id) + 1;

const failures: string[] = [];
const warnings: string[] = [];
const say = (word: string, label: string, detail: string) => console.log(`${word.padEnd(4)}  ${label}${detail ? `  (${detail})` : ''}`);
/** A check of Kainos Talk itself: a failure fails the run. */
function check(ok: boolean, label: string, detail = ''): void {
  say(ok ? 'PASS' : 'FAIL', label, detail);
  if (!ok) failures.push(label);
}
/** A check that depends on a live site's own markup: a miss is a warning, not a Kainos failure. */
function live(ok: boolean, label: string, detail = ''): void {
  say(ok ? 'PASS' : 'WARN', label, detail);
  if (!ok) warnings.push(label);
}
/** Something this environment cannot prove; reported, never counted as a pass. */
function skip(label: string, detail = ''): void {
  say('SKIP', label, detail);
}
function info(label: string, detail = ''): void {
  say('INFO', label, detail);
}

async function poll<T>(probe: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await probe();
  while (!done(value) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    value = await probe();
  }
  return value;
}

interface FakeNotification {
  readonly id: number;
  readonly app: string;
  readonly replaces: number;
  readonly summary: string;
  readonly body: string;
  readonly actions: readonly string[];
}

interface PrivateBus {
  readonly address: string;
  readonly trayItems: string[];
  /** Every Notify call the fake notification server received, in order. */
  readonly notifications: FakeNotification[];
  /** Server ids of notifications the app closed (CloseNotification). */
  readonly closed: number[];
  /** Sends a command to the fake notification server's stdin ("closed <id> <reason>", "action <id> <key>"). */
  serverCommand(line: string): void;
  /** Plays a desktop with or without a tray host (StatusNotifierHost). */
  setTrayHost(registered: boolean): void;
  stop(): void;
}

/** Isolates the desktop session and makes Electron launch as an app. */
function offDesktop(extra: Record<string, string> = {}): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'HYPRLAND_INSTANCE_SIGNATURE', 'DBUS_SESSION_BUS_ADDRESS', 'DBUS_STARTER_ADDRESS', 'DBUS_STARTER_BUS_TYPE', 'ELECTRON_RUN_AS_NODE']) delete env[name];
  return { ...env, ...extra };
}

/** Rejects if `child` exits or fails to spawn before `ready` settles, or after `ms`. */
function startup<T>(child: ChildProcess, what: string, ms: number, ready: (resolve: (value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} not ready after ${ms / 1000} s`)), ms);
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    child.once('error', fail);
    child.once('exit', (code, signal) => fail(new Error(`${what} exited early (${signal ?? code})`)));
    ready((value) => {
      clearTimeout(timer);
      child.removeAllListeners('exit');
      resolve(value);
    });
  });
}

/**
 * A throwaway D-Bus session with stand-in tray and notification servers on it.
 * Its config lists no service directories, so nothing on it can be D-Bus-activated: no real
 * notification daemon, portal, keyring or accessibility bus can start against the user's
 * display. The daemon and the stand-ins also run without DISPLAY or WAYLAND_DISPLAY.
 */
async function privateBus(): Promise<PrivateBus> {
  const dir = mkdtempSync(join(tmpdir(), 'kainos-bus-'));
  const config = join(dir, 'bus.conf');
  writeFileSync(
    config,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=${dir}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`,
  );
  const daemon = spawn('dbus-daemon', [`--config-file=${config}`, '--nofork', '--print-address=1'], {
    env: offDesktop(),
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let host: ChildProcess | undefined;
  const stop = () => {
    host?.kill();
    daemon.kill();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const address = await startup<string>(daemon, 'dbus-daemon', 10_000, (resolve) =>
      daemon.stdout!.once('data', (chunk: Buffer) => resolve(chunk.toString().trim())),
    );
    const trayItems: string[] = [];
    const notifications: FakeNotification[] = [];
    const closed: number[] = [];
    const started = spawn('python3', [join(desktop, 'test', 'fake-desktop-host.py')], {
      env: offDesktop({ DBUS_SESSION_BUS_ADDRESS: address }),
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    host = started;
    await startup<void>(started, 'fake desktop host', 10_000, (resolve) => {
      started.stdout!.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (line === 'ready') resolve();
          if (line.startsWith('registered ')) trayItems.push(line);
          if (line.startsWith('notify ')) notifications.push(JSON.parse(line.slice('notify '.length)) as FakeNotification);
          if (line.startsWith('close ')) closed.push(Number(line.slice('close '.length)));
        }
      });
    });
    const setTrayHost = (registered: boolean) => {
      execFileSync(
        'dbus-send',
        ['--print-reply', `--bus=${address}`, '--dest=org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher', 'org.kde.StatusNotifierWatcher.SetHostRegistered', `boolean:${registered}`],
        { env: offDesktop(), stdio: 'ignore' },
      );
    };
    const serverCommand = (line: string) => void started.stdin!.write(`${line}\n`);
    return { address, trayItems, notifications, closed, serverCommand, setTrayHost, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

let bus: PrivateBus | undefined;

/** KAINOS_SMOKE_APP runs a packaged build (release/linux-unpacked/kainos-talk) instead of this checkout. */
const packaged = process.env.KAINOS_SMOKE_APP;

/**
 * `env` adds to or overrides the app's environment, `args` adds Chromium switches. Pages hibernate
 * after an hour unless `env` says otherwise, so no check finds a page closed by the clock.
 */
function launch(profile: string, extra: { env?: Record<string, string>; args?: string[] } = {}): Promise<ElectronApplication> {
  return _electron.launch({
    executablePath: packaged ?? electronPath,
    args: ['--ozone-platform=headless', '--ozone-override-screen-size=1400,900', '--disable-gpu', '--mute-audio', ...(extra.args ?? []), ...(packaged ? [] : [desktop])],
    env: offDesktop({
      KAINOS_HIBERNATE_AFTER_MS: String(60 * 60_000),
      // Keep the failed notice still during the five-theme contrast pass unless a section overrides it.
      KAINOS_RETRY_DELAYS_MS: '60000',
      ...extra.env,
      KAINOS_USER_DATA: profile,
      KAINOS_BLOCK_EXTERNAL: '1',
      KAINOS_SYNC_PORT: String(syncPort),
      KAINOS_SYNC_MDNS: '0',
      // Files from the fake phone land in the profile, never in the user's Downloads.
      KAINOS_DOWNLOADS: join(profile, 'Downloads'),
      // The fake phone must not make the app connect the real one over Bluetooth.
      KAINOS_CALL_AUDIO: '0',
      DBUS_SESSION_BUS_ADDRESS: bus!.address,
    }),
    timeout: 60_000,
  });
}

async function dockPage(app: ElectronApplication): Promise<Page> {
  const page = await poll(
    async () => app.windows().find((candidate) => candidate.url().endsWith('/renderer/index.html')),
    Boolean,
    20_000,
  );
  if (!page) throw new Error('dock page never opened');
  check(await app.evaluate(({ BaseWindow, BrowserWindow }) => !(BaseWindow.getAllWindows()[0] instanceof BrowserWindow)), 'the main window has no renderer of its own');
  page.setDefaultTimeout(20_000);
  await page.waitForSelector('#tabs li:nth-child(3) .tab');
  return page;
}

/**
 * The main window is the one with views in it (an incoming-call window has none). Its views are
 * found by place, leaving out the call strip, which is no service's page.
 */
/** Runs JavaScript in one service page from the main process; `gesture` counts it as a user action. */
function inService<T>(app: ElectronApplication, id: ServiceId, code: string, gesture = false): Promise<T> {
  return app.evaluate(
    ({ BaseWindow }, { index, code, gesture }) =>
      (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html'))[index] as Electron.WebContentsView).webContents.executeJavaScript(code, gesture),
    { index: SERVICE_IDS.indexOf(id), code, gesture },
  ) as Promise<T>;
}

/** Sends a key through Electron's input pipeline (before-input-event sees it), to the strip, dock or a service. */
function sendKey(app: ElectronApplication, target: 'strip' | 'dock' | ServiceId, keyCode: string, modifiers: string[] = []): Promise<void> {
  return app.evaluate(
    ({ BaseWindow }, { index, strip, keyCode, modifiers }) => {
      const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!;
      const views = win.contentView.children as Electron.WebContentsView[];
      const isStrip = (view: Electron.WebContentsView) => view.webContents.getURL().endsWith('/call-strip.html');
      const contents = (strip ? views.find(isStrip) : views.filter((v) => !isStrip(v)).at(index))!.webContents;
      const mods = modifiers as NonNullable<Electron.KeyboardInputEvent['modifiers']>;
      contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers: mods });
      contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers: mods });
    },
    { index: target === 'dock' || target === 'strip' ? -1 : SERVICE_IDS.indexOf(target), strip: target === 'strip', keyCode, modifiers },
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Records every Menu.popup() call instead of showing the menu, and answers every message box
 * with its first button. Clicks on a recorded menu go through clickMenuItem().
 */
function stubMenusAndDialogs(app: ElectronApplication): Promise<void> {
  return app.evaluate(({ Menu, dialog }) => {
    const g = globalThis as Record<string, unknown>;
    g.__menus = [] as unknown[];
    g.__boxes = [] as unknown[];
    Menu.prototype.popup = function popup(this: Electron.Menu, options?: Electron.PopupOptions) {
      (g.__menus as unknown[]).push({ menu: this, x: options?.x, y: options?.y, labels: this.items.map((item) => item.label) });
      // A real menu closes after its click; the recorded one counts as closed straight away.
      setTimeout(() => options?.callback?.(), 0);
    };
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.find((arg) => typeof arg === 'object' && arg !== null && 'message' in arg) as Electron.MessageBoxOptions;
      (g.__boxes as unknown[]).push({ type: options.type, message: options.message });
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
}

interface MenuRecord {
  readonly x: number | undefined;
  readonly y: number | undefined;
  readonly labels: string[];
}
const menus = (app: ElectronApplication) =>
  app.evaluate(() => ((globalThis as Record<string, unknown>).__menus as (MenuRecord & { menu: unknown })[]).map(({ x, y, labels }) => ({ x, y, labels })));
const boxes = (app: ElectronApplication) => app.evaluate(() => (globalThis as Record<string, unknown>).__boxes as { type: string; message: string }[]);
/** Clicks the item whose label starts with `label` in the last recorded menu; 'Theme > Carbon' goes through a submenu. */
function clickMenuItem(app: ElectronApplication, label: string): Promise<boolean> {
  return app.evaluate((_electron, path) => {
    const all = (globalThis as Record<string, unknown>).__menus as { menu: Electron.Menu }[];
    let item: Electron.MenuItem | undefined;
    let items = all.at(-1)?.menu.items ?? [];
    for (const step of path.split(' > ')) {
      item = items.find((candidate) => candidate.label.startsWith(step));
      items = item?.submenu?.items ?? [];
    }
    item?.click();
    return Boolean(item);
  }, label);
}
/** The last recorded menu's items, a disabled one in brackets. */
const menuItems = (app: ElectronApplication) =>
  app.evaluate(() => {
    const all = (globalThis as Record<string, unknown>).__menus as { menu: Electron.Menu }[];
    return (all.at(-1)?.menu.items ?? []).filter((item) => item.type !== 'separator').map((item) => (item.enabled ? item.label : `(${item.label})`));
  });
/** The items of a submenu of the last recorded menu, the checked one marked with a *. */
const submenuLabels = (app: ElectronApplication, label: string) =>
  app.evaluate((_electron, label) => {
    const all = (globalThis as Record<string, unknown>).__menus as { menu: Electron.Menu }[];
    const submenu = all.at(-1)?.menu.items.find((item) => item.label === label)?.submenu;
    return (submenu?.items ?? []).map((item) => `${item.checked ? '*' : ''}${item.label}`);
  }, label);

/** The theme names in the dock's Theme menu, in order (shared/theme.ts). */
const THEME_NAMES = ['Nacre', 'Switchboard', 'Daylight', 'Bakelite', 'Carbon', 'Aubergine'] as const;
const themeId = (name: string) => name.toLowerCase();
/** Picks a theme the way a user does: the Kainos mark's menu, then Theme. */
async function pickTheme(app: ElectronApplication, page: Page, name: string): Promise<boolean> {
  const before = (await menus(app)).length;
  await page.evaluate(() => (window as unknown as { kainos: { openBarMenu(): void } }).kainos.openBarMenu());
  await poll(() => menus(app), (all) => all.length > before && all.at(-1)?.labels[0] === 'Always show the dock', 5000);
  return clickMenuItem(app, `Theme > ${name}`);
}
/** `data-theme` on the root of the dock page and of the Texts page; 'none' when unset. */
async function themeAttributes(app: ElectronApplication, page: Page): Promise<string> {
  const dock = await page.evaluate(() => document.documentElement.dataset.theme ?? 'none');
  const texts = await inService<string>(app, 'inbox', `document.documentElement.dataset.theme ?? 'none'`);
  return `dock ${dock}, texts ${texts}`;
}

interface Measured {
  readonly text: string;
  readonly kind: 'text' | 'large' | 'icon';
  readonly ratio: number;
  readonly fg: string;
  readonly bg: string;
  /** A disabled control: WCAG sets it no minimum. */
  readonly exempt: boolean;
}
/**
 * Runs in a page: every visible piece of text (and every line icon and brand glyph) with its
 * colour composited over the backgrounds of its ancestors, and the WCAG 2 ratio between them.
 * Under the last translucent layer lies the theme's --surface (what main paints behind pages).
 */
const CONTRAST_WALK = `(() => {
  const parse = (value) => {
    let m = value.match(/^rgba?\\(([^)]+)\\)/);
    if (m) { const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; }
    m = value.match(/^color\\(srgb ([^)]+)\\)/);
    if (m) { const p = m[1].split(/[\\s\\/]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p.length > 3 ? p[3] : 1]; }
    return null;
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const lum = (c) => c.slice(0, 3).reduce((sum, v, i) => { const s = v / 255; return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4); }, 0);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const surface = parse(getComputedStyle(document.body).getPropertyValue('--surface').trim().replace(/^#(..)(..)(..)$/, (_, r, g, b) => 'rgb(' + [r, g, b].map((h) => parseInt(h, 16)).join(' ') + ')'));
  const backdrop = (el) => {
    const layers = [];
    let opacity = 1;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      opacity *= Number(style.opacity);
      const bg = parse(style.backgroundColor);
      if (bg && bg[3] > 0) { layers.push(bg); if (bg[3] >= 1) break; }
    }
    let base = surface;
    for (const layer of layers.reverse()) base = over(layer, base);
    return { base, opacity };
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    return getComputedStyle(el).visibility === 'visible';
  };
  const out = [];
  const measure = (el, colour, text, kind) => {
    const fg = parse(colour);
    if (!fg) return;
    const { base, opacity } = backdrop(el);
    if (opacity <= 0) return;
    const ink = over([fg[0], fg[1], fg[2], fg[3] * opacity], base);
    out.push({ text: text.slice(0, 40), kind, ratio: Math.round(ratio(ink, base) * 100) / 100, fg: hex(ink), bg: hex(base), exempt: !!el.closest(':disabled') });
  };
  for (const el of document.querySelectorAll('body *')) {
    if (!shown(el) || el.closest('svg') && el.tagName.toLowerCase() !== 'svg') continue;
    const style = getComputedStyle(el);
    const size = parseFloat(style.fontSize), bold = Number(style.fontWeight) >= 700;
    const large = size >= 24 || (size >= 18.66 && bold);
    if (el.tagName === 'svg') {
      if (el.matches('svg.ic, .tile > svg')) measure(el, style.stroke !== 'none' ? (style.stroke.startsWith('rgb') ? style.stroke : style.color) : style.fill.startsWith('rgb') ? style.fill : style.color, el.closest('[aria-label], [title]')?.getAttribute('aria-label') || el.closest('[class]')?.getAttribute('class') || 'icon', 'icon');
      continue;
    }
    if (el.matches('input, textarea')) {
      if (el.value) measure(el, style.color, el.value, large ? 'large' : 'text');
      else if (el.placeholder) measure(el, getComputedStyle(el, '::placeholder').color, el.placeholder, 'text');
      continue;
    }
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
    if (own) measure(el, style.color, own, large ? 'large' : 'text');
  }
  return out;
})()`;
/** Measures one Kainos page in the current theme; checks each floor and returns the lowest text and icon. */
async function measureContrast(label: string, run: () => Promise<Measured[]>): Promise<string> {
  const all = await run();
  const floor = (m: Measured) => (m.kind === 'text' ? 4.5 : 3);
  const misses = all.filter((m) => !m.exempt && m.ratio < floor(m));
  const lowest = (kind: Measured['kind'][]) => {
    const found = all.filter((m) => !m.exempt && kind.includes(m.kind)).sort((a, b) => a.ratio - b.ratio)[0];
    return found ? `${found.ratio.toFixed(2)}:1 "${found.text}" ${found.fg} on ${found.bg}` : 'none';
  };
  const exempt = all.filter((m) => m.exempt).map((m) => `${m.text} ${m.ratio.toFixed(2)}:1`);
  const summary = `${all.length} measured; text ${lowest(['text', 'large'])}; icons ${lowest(['icon'])}${exempt.length ? `; disabled (exempt) ${exempt.join(', ')}` : ''}`;
  check(all.length > 0 && misses.length === 0, `${label}: every text reaches 4.5:1 (large text and icons 3:1)`, misses.length ? misses.map((m) => `${m.ratio}:1 "${m.text}" ${m.fg} on ${m.bg}`).join('; ') : summary);
  contrastLog.push({ label, summary, all });
  return summary;
}
const contrastLog: { label: string; summary: string; all: Measured[] }[] = [];

/** The active service's bounds inside the window. */
const viewBounds = (app: ElectronApplication, id: ServiceId) =>
  app.evaluate(({ BaseWindow }, index) => (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html'))[index] as Electron.WebContentsView).getBounds(), SERVICE_IDS.indexOf(id));
const serviceFocused = (app: ElectronApplication, id: ServiceId) =>
  app.evaluate(({ BaseWindow }, index) => (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html'))[index] as Electron.WebContentsView).webContents.isFocused(), SERVICE_IDS.indexOf(id));
/** Index of the dock tab that has keyboard focus, or -1. */
const dockFocus = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.tab')].indexOf(document.activeElement as Element));
/** The dock view's visible bounds, including its pilot lamps' 5px strip when lowered. */
const dockViewBounds = (app: ElectronApplication) =>
  app.evaluate(({ BaseWindow }) => {
    const view = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.find((v) => (v as Electron.WebContentsView).webContents.getURL().endsWith('/renderer/index.html')) as Electron.WebContentsView;
    return view.getVisible() ? view.getBounds() : null;
  });
/** The full dock's bounds, or null when lowered. */
const dockBounds = async (app: ElectronApplication) => {
  const bounds = await dockViewBounds(app);
  return bounds && bounds.height > LAMP_HEIGHT ? bounds : null;
};
/** The pilot lamps' strip along the window's bottom edge (shared/ipc.ts LAMP_HEIGHT). */
const LAMP_HEIGHT = 5;
const contentSize = (app: ElectronApplication) => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.getContentSize() as [number, number]);
/** The always-shown dock's strip, in pixels (shared/ipc.ts DOCK_HEIGHT). */
const DOCK = 64;
/** The floating dock's view: the group, 16px each side and above, 8px below (shared/ipc.ts DOCK_FLOAT). */
const FLOAT = { margin: 16, bottom: 8 };

/** Sends a pointer event through Electron's input pipeline to the dock page or a service page. */
function pointer(app: ElectronApplication, target: 'dock' | ServiceId, type: 'mouseMove' | 'mouseLeave', x: number, y: number): Promise<void> {
  return app.evaluate(
    ({ BaseWindow, session }, { target, type, x, y }) => {
      const win = BaseWindow.getAllWindows().find((window) => window.contentView.children.length > 0)!;
      const views = win.contentView.children as Electron.WebContentsView[];
      const partition = target === 'dock' ? undefined : session.fromPartition(`persist:service-${target}`);
      const view = views.find(({ webContents }) => partition ? webContents.session === partition : webContents.getURL().endsWith('/renderer/index.html'));
      if (!view) throw new Error(`No pointer target for ${target}`);
      view.webContents.sendInputEvent({ type: type as 'mouseMove', x: Math.round(x), y: Math.round(y) });
    },
    { target, type, x, y },
  );
}
const raisedDock = (page: Page) => page.evaluate(() => document.body.dataset.frame === 'float' && document.body.hasAttribute('data-raised'));
/** Brings the auto-hiding dock up the way a user does, with the pointer against the active page's bottom edge. */
async function revealDock(app: ElectronApplication, page: Page, id: ServiceId): Promise<Electron.Rectangle | null> {
  const [w, h] = await contentSize(app);
  await pointer(app, id, 'mouseMove', w / 3, h - 1);
  const shown = await poll(async () => ((await raisedDock(page)) ? dockBounds(app) : null), (b) => b !== null, 3000);
  await sleep(300); // the slide up
  return shown;
}
/** Sends the pointer up into the middle of the page, off the dock, and waits for the dock to go. */
async function lowerDock(app: ElectronApplication, id: ServiceId): Promise<boolean> {
  const [w, h] = await contentSize(app);
  await pointer(app, 'dock', 'mouseLeave', 0, 0);
  await pointer(app, id, 'mouseMove', w / 2, h / 2);
  return (await poll(() => dockBounds(app), (b) => b === null, 3000)) === null;
}
/** The centre of the dock's group of islands, in window coordinates. */
async function groupCentre(app: ElectronApplication, page: Page): Promise<number> {
  const at = await dockBounds(app);
  const box = await page.evaluate(() => document.querySelector('#group')!.getBoundingClientRect().toJSON() as DOMRect);
  return (at?.x ?? 0) + box.left + box.width / 2;
}

function serviceUrl(app: ElectronApplication, id: ServiceId): Promise<string> {
  return app.evaluate(
    ({ BaseWindow }, index) => (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html'))[index] as Electron.WebContentsView).webContents.getURL(),
    SERVICE_IDS.indexOf(id),
  );
}

/**
 * Presses Ctrl+<digit> through Electron's own input pipeline. Playwright's keyboard goes
 * through DevTools, which skips the before-input-event hook the shortcut listens on.
 * `target` is the dock or a service page, to prove the shortcut works with focus in either.
 */
async function pressShortcut(app: ElectronApplication, page: Page, target: 'dock' | ServiceId, digit: number): Promise<number> {
  await app.evaluate(
    ({ BaseWindow }, { index, key }) => {
      const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!;
      const contents = (win.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html')).at(index) as Electron.WebContentsView).webContents;
      contents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: ['control'] });
      contents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers: ['control'] });
    },
    { index: target === 'dock' ? -1 : SERVICE_IDS.indexOf(target), key: String(digit) },
  );
  return poll(() => activeIndex(page), (index) => index === digit - 1, 5000);
}

const tab = (page: Page, id: ServiceId) => page.locator(`.tab[data-id="${id}"]`);
/** A non-pointer setup step, used when the test is about the service rather than the dock. */
const activateTab = (page: Page, id: ServiceId) => page.evaluate((id) => window.kainos.activate(id), id);
const dockLowered = (page: Page) => page.evaluate(() => document.body.dataset.frame === 'float' && !document.body.hasAttribute('data-raised'));
async function clickInDock(app: ElectronApplication, page: Page, control: Locator, button: 'left' | 'right' = 'left'): Promise<void> {
  if (await dockLowered(page) || !(await dockBounds(app))) throw new Error('Cannot click before the dock is shown');
  await control.click({ button });
}
const clickTab = (app: ElectronApplication, page: Page, id: ServiceId) => clickInDock(app, page, tab(page, id));
const rightClickTab = (app: ElectronApplication, page: Page, id: ServiceId) => clickInDock(app, page, tab(page, id), 'right');
/** A shortcut for phone feature checks that run with the dock lowered. */
async function menuInLoweredDock(app: ElectronApplication, page: Page, control: Locator): Promise<void> {
  const lowered = await poll(async () => await dockLowered(page) && !(await dockBounds(app)), Boolean, 3000);
  if (!lowered) throw new Error('Expected the dock to be lowered before dispatching a click');
  await control.dispatchEvent('contextmenu');
}
async function revealActiveDock(app: ElectronApplication, page: Page): Promise<void> {
  const frame = await page.evaluate(() => document.body.dataset.frame);
  if (frame !== 'float') return;
  const active = await activeTab(page);
  const id = SERVICE_IDS.find((id) => id === active);
  if (!id || !(await revealDock(app, page, id))) throw new Error(`Could not reveal the dock over ${active}`);
}
/** The dock's tabs, left to right, by service id. */
const tabOrder = (page: Page) => page.locator('.tab').evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.id).join(' '));
const activeTab = (page: Page) => page.evaluate(() => document.querySelector<HTMLElement>('.tab[aria-current="page"]')?.dataset.id ?? 'none');
/** What the dock last said to screen readers. */
const announced = (page: Page) => page.evaluate(() => document.getElementById('announce')!.textContent ?? '');
const status = (page: Page, id: ServiceId) => tab(page, id).getAttribute('data-status');
const activeIndex = (page: Page) => page.locator('.tab').evaluateAll((items) => items.findIndex((item) => item.getAttribute('aria-current') === 'page'));
/** What a dock tab shows after its name: "count:4", "dot:", "muted:", "failed:", "offline:" or ":" for nothing. */
const tabState = (page: Page, id: ServiceId) => tab(page, id).locator('.state').evaluate((node) => `${(node as HTMLElement).dataset.kind ?? ''}:${node.querySelector('.count')?.textContent ?? ''}`);

/**
 * Screenshot of the whole window: every visible view (service, then the dock page) in order, each
 * at its place. `crop` keeps only that part of the window, enlarged `scale` times, pixels kept square.
 */
async function screenshot(app: ElectronApplication, name: string, crop?: { x: number; y: number; width: number; height: number; scale: number }): Promise<void> {
  const dataUrl = await app.evaluate(async ({ BaseWindow, BrowserWindow }, crop) => {
    const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!;
    const [width, height] = win.getContentSize();
    const background = win.getBackgroundColor();
    const layers: { url: string; x: number; y: number }[] = [];
    for (const view of win.contentView.children as Electron.WebContentsView[]) {
      const { x, y } = view.getBounds();
      if (view.getVisible()) {
        await view.webContents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
        layers.push({ url: (await view.webContents.capturePage()).toDataURL(), x, y });
      }
    }
    const canvas = new BrowserWindow({ show: false, width: 200, height: 200 });
    await canvas.loadURL('about:blank');
    const result: string = await canvas.webContents.executeJavaScript(`(async () => {
      const load = (src) => { const img = new Image(); img.src = src; return img.decode().then(() => img); };
      const crop = ${JSON.stringify(crop ?? null)};
      const c = document.createElement('canvas'); c.width = crop ? crop.width * crop.scale : ${width}; c.height = crop ? crop.height * crop.scale : ${height};
      const g = c.getContext('2d'); g.imageSmoothingEnabled = false;
      if (crop) { g.scale(crop.scale, crop.scale); g.translate(-crop.x, -crop.y); }
      g.fillStyle = ${JSON.stringify(background)}; g.fillRect(0, 0, ${width}, ${height});
      for (const layer of ${JSON.stringify(layers)}) g.drawImage(await load(layer.url), layer.x, layer.y);
      return c.toDataURL('image/png');
    })()`);
    canvas.destroy();
    return result;
  }, crop);
  const file = join(verify, `${name}.png`);
  writeFileSync(file, Buffer.from(dataUrl.split(',')[1]!, 'base64'));
  console.log(`      screenshot ${file}`);
}

/** Quits through the app's own quit path unless it already exited, then makes sure the process is gone. */
async function shutdown(app: ElectronApplication): Promise<void> {
  const proc = app.process();
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = exits(app, 10_000);
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined);
    if (!(await exited)) proc.kill('SIGKILL');
  }
  await app.close().catch(() => undefined);
}

/** Waits for the app process to exit; true if it did within `ms`. */
function exits(app: ElectronApplication, ms: number): Promise<boolean> {
  const proc = app.process();
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return Promise.race([new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true))), sleep(ms).then(() => false)]);
}

function nextAppEvent<T>(app: ElectronApplication, event: string): Promise<T> {
  return app.evaluate(
    ({ app: electronApp }, name) =>
      new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${name} event`)), 10_000);
        electronApp.once(name as 'ready', (payload: unknown) => {
          clearTimeout(timer);
          const record = payload as { serviceId?: string; kind?: string; callId?: string; muted?: boolean; quiet?: boolean; notification?: unknown };
          (globalThis as Record<string, unknown>).__kainosLast = payload;
          resolve(
            typeof payload === 'string'
              ? payload
              : {
                  serviceId: record.serviceId,
                  muted: record.muted,
                  ...(record.quiet !== undefined && { quiet: record.quiet }),
                  shown: Boolean(record.notification),
                  ...(record.kind !== undefined && { kind: record.kind }),
                  ...(record.callId !== undefined && { callId: record.callId }),
                },
          );
        });
      }),
    event,
  ) as Promise<T>;
}

/**
 * A stand-in Streamroom server on this computer, so the run never depends on anyone's real
 * deployment: every path answers a page titled `title`. Resolves to its origin.
 */
async function standInRoom(title: string, servers: Server[]): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><title>${title}</title><h1>${title}</h1>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}
/** The stand-in Streamroom the run starts on, a second added from its Server menu, and a third that This PC's port is moved to. */
let room = '';
let otherRoom = '';
let pcRoom = '';

async function withAccountsProfile(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'kainos-accounts-'));
  const file = join(profile, 'kainos-state.json');
  writeFileSync(file, JSON.stringify({ enabledServiceIds: [], dockAlwaysShown: true, theme: 'daylight' }));
  bus!.setTrayHost(true);
  const start = () => launch(profile, { args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  let app = await start();
  const page = async (name: string) => {
    const found = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/' + name + '.html')), Boolean, 10000);
    if (!found) throw new Error('Missing ' + name);
    return found;
  };
  const fixtures = (ids: string[]) => app.evaluate(({ session }, ids) => {
    for (const id of ids) {
      const partition = session.fromPartition('persist:service-' + id);
      partition.protocol.handle('https', () => new Response('<!doctype html><title>Fixture</title><div data-testid="navigation-link:inbox"><span data-testid="navigation-link:unread-count">7</span></div>', {
        headers: { 'Content-Type': 'text/html' },
      }));
    }
  }, ids);
  const run = (id: string, code: string) => app.evaluate(({ session, webContents }, { id, code }) => {
    const partition = session.fromPartition('persist:service-' + id);
    const contents = webContents.getAllWebContents().find((wc) => wc.session === partition && wc.getURL().startsWith('https:'));
    return contents?.executeJavaScript(code);
  }, { id, code });
  const clickMenu = async (dock: Page, id: string | null, label: string) => {
    const count = (await menus(app)).length;
    await dock.evaluate((id) => id ? window.kainos.openServiceMenu(id) : window.kainos.openBarMenu(), id);
    await poll(() => menus(app), (items) => items.length > count, 5000);
    if (!await clickMenuItem(app, label)) throw new Error('Missing ' + label);
  };
  const mail = 'proton-mail';
  const write = (id: string, value: string) => run(id, `localStorage.account = "${value}"; document.cookie = "profile=${value}; Max-Age=3600"`);
  const read = (id: string) => run(id, 'localStorage.account + "/" + document.cookie');
  try {
    await stubMenusAndDialogs(app);
    const chooser = await page('apps');
    await chooser.waitForSelector('.app');
    check(await chooser.locator('[data-add]').count() === 5, 'only the five account providers offer another sign-in');
    await chooser.locator('input[value="proton-mail"]').check();
    await chooser.locator('input[value="discord"]').check();
    const add = async (provider: string) => {
      await chooser.locator(`[data-add="${provider}"]`).click();
      const input = chooser.locator(`input[value^="${provider}-"]`).last();
      await input.waitFor();
      return input.inputValue();
    };
    await add(mail);
    await chooser.getByRole('button', { name: 'Undo adding Proton Mail 2' }).click();
    await chooser.locator('input[value^="proton-mail-"]').waitFor({ state: 'detached' });
    const other = await add(mail);
    const discord = await add('discord');
    const gmail = await add('gmail');
    const messenger = await add('messenger');
    const whatsapp = await add('whatsapp');
    const ids = [mail, other, 'discord', discord, gmail, messenger, whatsapp];
    await fixtures(ids);
    await chooser.locator('fieldset').evaluate((node) => node.scrollTop = 0);
    await chooser.screenshot({ path: join(verify, 'accounts-choose.png') });
    await app.evaluate(({ session }, id) => {
      const partition = session.fromPartition;
      session.fromPartition = (name, options) => {
        if (name === 'persist:service-' + id) {
          session.fromPartition = partition;
          throw Error('Simulated account setup failure');
        }
        return partition(name, options);
      };
    }, discord);
    await chooser.locator('#save').click();
    const errors = await poll(() => boxes(app), (list) => list.some((item) => item.type === 'error'), 4000);
    check(errors.some((item) => item.message === 'Could not save your apps') &&
      await chooser.locator(`input[value="${discord}"]`).isChecked(), 'setup failure explains the problem and keeps the selected accounts for retry');
    await chooser.locator('#save').click();
    let dock = await page('index');
    await dock.waitForSelector(`.tab[data-id="${other}"][data-status="ready"]`, { timeout: 10000 });
    check(await activeTab(dock) === whatsapp, 'Save activates the newest account for normal sign-in');
    const action = (id: string) => dock.locator(`.tab[data-id="${id}"]`);
    await clickMenu(dock, null, 'Commands');
    const commands = await page('panel');
    await commands.locator('#search').fill('Proton Mail 2');
    await commands.locator(`[data-id="app-${other}"]`).click();
    check(await poll(() => activeTab(dock), (id) => id === other, 5000) === other, 'Commands opens the numbered tab');
    await action(other).locator('.count').waitFor({ timeout: 7000 });
    check(await action(other).locator('.count').textContent() === '7', 'the added Proton Mail tab reads its inbox counter through the provider preload');
    check(await app.evaluate(({ session }, id) => session.fromPartition('persist:service-' + id).extensions.getAllExtensions().some((e) => e.name === 'Vencord Web'), discord), 'added Discord uses Vencord in its own session');
    await app.evaluate(async ({ session, webContents }, id) => {
      const partition = session.fromPartition('persist:service-' + id);
      await webContents.getAllWebContents().find((wc) => wc.session === partition)!.loadURL('https://accounts.google.com/');
    }, gmail);
    check(await run(gmail, 'navigator.userAgent.includes("Firefox/")') === true, 'added Gmail uses the provider preload on its sign-in page');
    await write(mail, 'first');
    check(await read(other) === 'undefined/', 'same-origin second login starts empty');
    await write(other, 'second');
    check(await read(mail) === 'first/profile=first' && await read(other) === 'second/profile=second', 'simultaneous logins isolate cookies and local storage');
    await run(mail, 'document.body.append("Shared agenda")');
    const scroll = await run(other, `document.body.append("Shared agenda · Shared agenda");
      document.body.style.height="8000px"; window.scrollTo(0, 7000); window.scrollY`);
    await action(mail).click();
    await sendKey(app, 'dock', 'F', ['control', 'shift']);
    const lookup = await page('search');
    await run(mail, `new Promise(resolve => {
      const preview = document.createElement('iframe');
      preview.onload = () => resolve(true);
      preview.srcdoc = '<p>Seashell postcard</p>';
      document.body.append(preview);
    })`);
    await lookup.locator('input').fill('Seashell postcard');
    await lookup.getByText('No matches', { exact: true }).waitFor({ timeout: 5000 });
    check(await lookup.locator('main button').count() === 0, 'words only inside an embedded email preview have no openable search result');
    await lookup.locator('input').fill('Shared agenda');
    await lookup.getByText('2 results').waitFor({ timeout: 6000 });
    const results = await lookup.locator('main button').allInnerTexts();
    check(results.length === 2 && results.some((label) => /Proton Mail 2.*2 matches/s.test(label)) &&
      results.some((label) => /Proton Mail.*1 match/s.test(label)), 'Search returns separate rendered counts for both accounts', results.join(' '));
    const secondRow = lookup.locator('main button').filter({ hasText: 'Proton Mail 2' });
    check(await secondRow.locator('.tile').getAttribute('data-account') === '2', 'Search uses the same numbered tile as the dock');
    await lookup.screenshot({ path: join(verify, 'search-accounts.png') });
    await secondRow.focus();
    await secondRow.evaluate((row) => Reflect.set(window, 'oldResult', row));
    check(scroll > 5000 && await run(other, 'window.scrollY') === scroll, 'counting matches leaves a background chat at its previous position');
    await run(other, 'history.pushState(null, "", "#third"); document.body.prepend("Shared agenda "); true');
    await lookup.getByText('3 matches').waitFor({ timeout: 5000 });
    check(await lookup.locator('input').inputValue() === 'Shared agenda', 'a same-document navigation refreshes counts and keeps the query');
    check(await secondRow.evaluate((row) => document.activeElement === row), 'keyboard selection survives an account page refresh');
    await lookup.evaluate(() => Reflect.get(window, 'oldResult').click());
    await run(mail, 'location.reload(); true');
    await lookup.getByText('1 result', { exact: true }).waitFor({ timeout: 6000 });
    check(!lookup.isClosed() && await lookup.locator('input').inputValue() === 'Shared agenda', 'another account can reload while Search stays open');
    const currentRow = lookup.locator('main button').filter({ hasText: 'Proton Mail 2' });
    await currentRow.waitFor({ timeout: 5000 });
    await run(other, 'history.pushState(null, "", "#fourth"); document.body.prepend("Shared agenda "); true');
    await currentRow.evaluate((button) => (button as HTMLButtonElement).click());
    check(await poll(() => activeTab(dock), (id) => id === other, 5000) === other, 'a visible result opens its original account during a background refresh');
    await action(mail).click();
    await sendKey(app, 'dock', 'F', ['control', 'shift']);
    const refreshing = await page('search');
    await refreshing.locator('input').fill('Shared agenda');
    const visible = refreshing.locator('main button').filter({ hasText: 'Proton Mail 2' });
    await visible.waitFor({ timeout: 5000 });
    await visible.evaluate((row) => {
      const list = row.closest('main')!;
      const replace = list.replaceChildren.bind(list);
      list.replaceChildren = (...nodes) => {
        (row as HTMLButtonElement).click();
        replace(...nodes);
      };
    });
    await run(other, 'history.pushState(null, "", "#fifth"); document.body.prepend("Shared agenda "); true');
    check(await poll(() => activeTab(dock), (id) => id === other, 3500) === other, 'a click between publication and repaint opens the visible account');
    if (!refreshing.isClosed()) await refreshing.close();
    await run(other, 'new Notification("Fixture extra") && true');
    check(await poll(async () => bus!.notifications.some((item) => item.summary === 'Proton Mail 2 · Fixture extra'), Boolean, 5000), 'desktop notifications identify the numbered login');
    await clickMenu(dock, other, 'Mute notifications');
    for (const id of [mail, other]) {
      const shown = nextAppEvent<{ serviceId: string; muted: boolean }>(app, 'kainos-notification');
      await run(id, 'new Notification("Fixture", {tag: "same"}) && true');
      const event = await shown;
      check(event.serviceId === id && event.muted === (id === other), 'mute applies only to the selected login', id === other ? 'second' : 'first');
    }
    await clickMenu(dock, other, 'Hibernate');
    await dock.waitForSelector(`.tab[data-id="${other}"][data-status="hibernated"]`);
    check(await run(other, '1') === undefined && await read(mail) === 'first/profile=first', 'hibernation leaves the first login running');
    await clickMenu(dock, null, 'Search across apps');
    const skipped = await page('search');
    await skipped.locator('input').fill('Shared agenda');
    await skipped.getByText('Pages skipped').waitFor({ timeout: 6000 });
    check(await run(other, '1') === undefined && (await skipped.locator('main').innerText()).includes('Proton Mail 2'), 'Search names a hibernated account without waking it');
    await skipped.keyboard.down('Escape');
    await action(other).click();
    await dock.waitForSelector(`.tab[data-id="${other}"][data-status="ready"]`);
    await screenshot(app, 'accounts-dock', { x: 0, y: 756, width: 1280, height: 64, scale: 1 });
    await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((win) => win.contentView.children.length > 0)!.setContentSize(640, 480));
    await action(mail).click();
    await dock.waitForSelector('#dock[data-compact]');
    const badge = await action(other).locator('.tile').evaluate((tile) => {
      const tag = getComputedStyle(tile, '::after');
      return { label: tag.content, radius: tag.borderRadius, bottom: tag.bottom };
    });
    check(badge.label === '"2"' && badge.radius === '5px' && badge.bottom === '-4px',
      'a collapsed tab shows a square account tag at the bottom, separate from unread counts');
    await screenshot(app, 'accounts-compact', { x: 0, y: 416, width: 640, height: 64, scale: 1 });
    await dock.evaluate(() => document.documentElement.dataset.theme = 'bakelite');
    await screenshot(app, 'accounts-compact-dark', { x: 0, y: 416, width: 640, height: 64, scale: 1 });
    await action(other).click();
    await action(other).evaluate((tab) => Promise.allSettled(tab.getAnimations({ subtree: true }).map((a) => a.finished)));
    const gap = await action(other).evaluate((tab) => {
      const dock = tab.closest('#dock')!;
      const compressed = dock.hasAttribute('data-icons');
      dock.setAttribute('data-icons', '');
      const tile = tab.querySelector('.tile')!;
      const marker = getComputedStyle(tab, '::before');
      const tag = getComputedStyle(tile, '::after');
      const left = tile.getBoundingClientRect().right - tab.getBoundingClientRect().left - parseFloat(tag.right) - parseFloat(tag.width);
      const space = left - parseFloat(marker.left) - parseFloat(marker.width) / 2;
      dock.toggleAttribute('data-icons', compressed);
      return space;
    });
    check(gap >= 1, 'the active marker clears the account tag in icon-only mode', gap + 'px');
    await shutdown(app);

    app = await start();
    await stubMenusAndDialogs(app);
    dock = await page('index');
    await action(other).waitFor();
    check(await activeTab(dock) === other && await action(other).getAttribute('data-muted') !== null, 'restart restores the active account and its own mute');
    await fixtures(ids);
    await app.evaluate(async ({ session, webContents }, ids) => {
      for (const id of ids) {
        const ses = session.fromPartition('persist:service-' + id);
        await webContents.getAllWebContents().find((wc) => wc.session === ses)!.loadURL('https://mail.proton.me/');
      }
    }, [mail, other]);
    check(await read(mail) === 'first/profile=first' && await read(other) === 'second/profile=second', 'both persisted logins return to the correct tabs after restart');
    await clickMenu(dock, other, 'Sign out');
    const after = await poll(() => read(other).catch(() => undefined), (value) => value === 'undefined/', 7000);
    check(after === 'undefined/' && await read(mail) === 'first/profile=first', 'sign-out clears only that login');
    await write(other, 'again');
    await clickMenu(dock, null, 'Settings');
    const settings = await page('settings');
    await settings.locator('#manage').waitFor();
    const switchSize = (page: Page) => page.locator('input[role=switch]:visible').first().evaluate((el: HTMLInputElement) => [el.offsetWidth, el.offsetHeight]);
    const settingsSize = await switchSize(settings);
    check(await settings.locator('#app-summary').innerText() === ids.length + ' tabs on', 'Settings counts enabled account tabs');
    await settings.locator('#manage').click();
    const manage = await page('apps');
    await manage.waitForSelector('[data-add]');
    const chooserSize = await switchSize(manage);
    check(String(settingsSize) === '44,26' && String(settingsSize) === String(chooserSize), 'Settings and Your apps use the same switch size', String(chooserSize));
    await manage.screenshot({ path: join(verify, 'accounts-manage.png') });
    await manage.evaluate(() => document.documentElement.dataset.theme = 'bakelite');
    await manage.screenshot({ path: join(verify, 'accounts-manage-dark.png'), animations: 'disabled' });
    const protectedBase = await manage.evaluate(() => window.kainosApps.remove('proton-mail'));
    check(!protectedBase && await read(mail) === 'first/profile=first', 'the chooser cannot remove the original partition');
    const remove = manage.getByRole('button', { name: 'Remove Proton Mail 2' });
    await app.evaluate(({ dialog }) => {
      const confirm = dialog.showMessageBox;
      dialog.showMessageBox = (async () => {
        dialog.showMessageBox = confirm;
        return { response: 1, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    await remove.click();
    check(await read(other) === 'again/profile=again', 'cancelled removal keeps the account data');
    await remove.click();
    await remove.waitFor({ state: 'detached', timeout: 7000 });
    const cookies = await app.evaluate(({ session }, id) => session.fromPartition('persist:service-' + id).cookies.get({}), other);
    check((await boxes(app)).some((b) => b.message === 'Remove Proton Mail 2 from Kainos Talk?') && cookies.length === 0, 'removal confirms the numbered login and clears its cookies');
    check(!readFileSync(file, 'utf8').includes(other) && await read(mail) === 'first/profile=first', 'removal forgets all references to that login and preserves its sibling');
    await manage.locator('[data-add="proton-mail"]').click();
    const replacement = await manage.locator('input[value^="proton-mail-"]').inputValue();
    check(replacement !== other, 'adding the same account number cannot reopen a removed partition');
    await manage.locator('#cancel').click();
    await action(other).waitFor({ state: 'detached' });
    check(await activeTab(dock) === 'discord', 'the next tab in dock order takes over', await activeTab(dock));
    check(!readFileSync(file, 'utf8').includes(replacement), 'cancelled additions leave no saved login');
  } finally {
    await shutdown(app);
    rmSync(profile, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  mkdirSync(verify, { recursive: true });
  bus = await privateBus();
  if (process.env.KAINOS_SMOKE_ONLY === 'accounts') return withAccountsProfile();
  // KAINOS_SMOKE_ONLY=background or self-healing runs just that section.
  if (process.env.KAINOS_SMOKE_ONLY === 'background') {
    await withBackgroundProfile();
    return;
  }
  if (process.env.KAINOS_SMOKE_ONLY === 'self-healing') {
    await withSelfHealingProfile();
    return;
  }
  if (process.env.KAINOS_SMOKE_ONLY === 'quiet') {
    await withQuietProfile();
    return;
  }
  if (process.env.KAINOS_SMOKE_ONLY === 'lamps') {
    await withLampsProfile();
    return;
  }
  const servers: Server[] = [];
  const profile = mkdtempSync(join(tmpdir(), 'kainos-smoke-'));
  try {
    room = await standInRoom('Streamroom stand-in', servers);
    otherRoom = await standInRoom('Second Streamroom', servers);
    pcRoom = await standInRoom('Streamroom on this PC', servers);
    await run(profile);
  } finally {
    for (const server of servers) server.close();
    rmSync(profile, { recursive: true, force: true });
  }
  const fresh = mkdtempSync(join(tmpdir(), 'kainos-smoke-welcome-'));
  try {
    await welcome(fresh);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
  await withAccountsProfile();
  await withSelfHealingProfile();
  await withBackgroundProfile();
  await withQuietProfile();
  await withLampsProfile();
}

/** Picks an unused localhost port so a service can fail with ERR_CONNECTION_REFUSED, then bind it later. */
async function freeLocalPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** Self-healing tabs: a tab that fails with a transient network error recovers on its own once reachable. */
async function withSelfHealingProfile(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'kainos-smoke-heal-'));
  const port = await freeLocalPort();
  const origin = `http://localhost:${port}`;
  let server: Server | undefined;
  writeFileSync(
    join(profile, 'kainos-state.json'),
    JSON.stringify({
      welcomed: true,
      enabledServiceIds: ['inbox', 'streamroom'],
      activeServiceId: 'streamroom',
      hibernatedServiceIds: [],
      streamroom: { current: origin },
    }),
  );
  bus!.setTrayHost(true);
  const app = await launch(profile, { env: { KAINOS_RETRY_DELAYS_MS: '3000,6000' } });
  const roomTitle = () =>
    app.evaluate(({ webContents, session }) => {
      const ses = session.fromPartition('persist:service-streamroom');
      const contents = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === ses && !c.getURL().startsWith('devtools:'));
      return contents ? contents.executeJavaScript('document.title') : 'no page';
    }) as Promise<string>;
  try {
    const page = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/index.html')), Boolean, 20_000);
    if (!page) throw new Error('dock page never opened (self-healing)');
    await page.waitForSelector('.tab[data-id="streamroom"]');
    const failed = await poll(() => status(page, 'streamroom'), (v) => v === 'failed', 15_000);
    check(failed === 'failed', 'a tab whose server is down starts in the failed state', String(failed));
    await page.waitForSelector('.notice[data-state="failed"]');
    const note = await page.locator('.notice .retry-note').innerText();
    const label = (await tab(page, 'streamroom').getAttribute('aria-label')) ?? '';
    check(/^Trying again in \d+ s\.$/.test(note) && label.includes('trying again automatically'), 'a transient load failure tells the user when it will retry automatically', `${note} | ${label}`);

    const stage = page.locator('#stage');
    const accessibleNotice = await stage.ariaSnapshot();
    check(
      accessibleNotice.includes('Kainos will try again automatically.') && !accessibleNotice.includes('Trying again in'),
      'the failed notice gives screen readers a static message without the countdown',
      accessibleNotice.replace(/\s+/g, ' '),
    );

    // Withhold the response so the dock can be inspected while the automatic request is in flight.
    const notice = await stage.locator('.notice').elementHandle();
    const response = Promise.withResolvers<void>();
    let requested = false;
    server = createServer(async (_request, reply) => {
      requested = true;
      await response.promise;
      reply.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      reply.end('<!doctype html><title>Healed room</title><h1>Healed room</h1>');
    });
    await new Promise<void>((resolve) => server!.listen(port, '127.0.0.1', resolve));
    try {
      const retryStarted = await poll(async () => requested, Boolean, 10_000);
      const inFlight = await notice.evaluate((node) => ({
        mounted: node.isConnected,
        state: node.dataset.state,
        note: node.querySelector('.retry-note')?.textContent,
      }));
      check(retryStarted && inFlight.mounted && inFlight.state === 'failed' && inFlight.note === 'Trying again…', 'an automatic retry keeps the failed notice mounted while the page loads', JSON.stringify(inFlight));
    } finally {
      response.resolve();
    }
    const healed = await poll(() => status(page, 'streamroom'), (v) => v === 'ready', 15_000);
    const title = healed === 'ready' ? await poll(roomTitle, (t) => t === 'Healed room', 5000) : '';
    check(healed === 'ready' && title === 'Healed room', 'a failed tab heals on its own once the server comes back', `${healed}, ${title}`);
  } finally {
    server?.close();
    await shutdown(app);
    rmSync(profile, { recursive: true, force: true });
  }
}

/** Quiet and the tab keys, on a profile of their own: Texts with the fake phone, and a Streamroom stand-in. */
async function withQuietProfile(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'kainos-smoke-quiet-'));
  const roomServers: Server[] = [];
  try {
    await quietAndKeys(profile, await standInRoom('Quiet room', roomServers));
  } finally {
    for (const server of roomServers) server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

/** What a notification raised in this section came to. */
interface Raised {
  readonly serviceId: string;
  readonly kind?: string;
  readonly muted: boolean;
  readonly quiet?: boolean;
  readonly shown: boolean;
}

/**
 * Ctrl+J walks the unread tabs and Ctrl+Tab flips back; the tray has Open next unread and the
 * quiet choices; quiet holds notifications back but lets calls ring; a screen share brings quiet
 * and its end takes it away; and quiet survives a restart.
 */
async function quietAndKeys(profile: string, roomOrigin: string): Promise<void> {
  const stateFile = join(profile, 'kainos-state.json');
  const saved = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { quiet?: { kind: string; endsAt?: number } };
  writeFileSync(stateFile, JSON.stringify({
    welcomed: true, enabledServiceIds: ['inbox', 'streamroom'], serviceOrder: ['inbox', 'streamroom'],
    activeServiceId: 'inbox', hibernatedServiceIds: [], dockAlwaysShown: true, streamroom: { current: roomOrigin },
    quiet: { kind: 'timed', endsAt: Date.now() - 60_000 },
  }));
  bus!.setTrayHost(true);
  let app = await launch(profile);
  /** Runs JavaScript in a service's page, found by its login partition. */
  const inPage = <T>(id: 'inbox' | 'streamroom', code: string, gesture = false) =>
    app.evaluate(
      ({ webContents, session }, { id, code, gesture }) => {
        const ses = session.fromPartition(`persist:service-${id}`);
        const contents = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === ses && !c.getURL().startsWith('devtools:'));
        return contents ? contents.executeJavaScript(code, gesture) : 'no page';
      },
      { id, code, gesture },
    ) as Promise<T>;
  /** Presses a key through Electron's input pipeline in the dock or a service page. */
  const press = (where: 'dock' | 'inbox' | 'streamroom', keyCode: string) =>
    app.evaluate(
      ({ webContents, session }, { where, keyCode }) => {
        const contents =
          where === 'dock'
            ? webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))
            : webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === session.fromPartition(`persist:service-${where}`) && !c.getURL().startsWith('devtools:'));
        contents!.sendInputEvent({ type: 'keyDown', keyCode, modifiers: ['control'] });
        contents!.sendInputEvent({ type: 'keyUp', keyCode, modifiers: ['control'] });
      },
      { where, keyCode },
    );
  /** Records what the tray shows: its menu and tooltip, each time they are set. */
  const watchTray = () =>
    app.evaluate(({ Tray }) => {
      const g = globalThis as Record<string, unknown>;
      const setMenu = Tray.prototype.setContextMenu;
      const setTip = Tray.prototype.setToolTip;
      Tray.prototype.setContextMenu = function (this: Electron.Tray, menu: Electron.Menu | null) {
        g.__trayMenu = menu;
        return setMenu.call(this, menu);
      };
      Tray.prototype.setToolTip = function (this: Electron.Tray, tip: string) {
        g.__trayTip = tip;
        return setTip.call(this, tip);
      };
    });
  /** The tray menu's items, a disabled one in brackets. */
  const trayItems = () =>
    app.evaluate(() => (((globalThis as Record<string, unknown>).__trayMenu as Electron.Menu | undefined)?.items ?? []).filter((item) => item.type !== 'separator').map((item) => (item.enabled ? item.label : `(${item.label})`)));
  const trayTip = () => app.evaluate(() => String((globalThis as Record<string, unknown>).__trayTip ?? ''));
  const clickTray = (label: string) =>
    app.evaluate((_electron, label) => {
      const item = ((globalThis as Record<string, unknown>).__trayMenu as Electron.Menu | undefined)?.items.find((candidate) => candidate.label === label);
      item?.click();
      return Boolean(item);
    }, label);
  /** Every notification event from here on, in order: a phone frame can beat a listener set up just before it. */
  const recordRaised = () =>
    app.evaluate(({ app: electronApp }) => {
      const g = globalThis as Record<string, unknown>;
      const all: unknown[] = [];
      g.__raised = all;
      electronApp.on('kainos-notification' as 'ready', (payload: unknown) => {
        const record = payload as { serviceId: string; kind?: string; muted: boolean; quiet?: boolean; notification?: unknown };
        all.push({ serviceId: record.serviceId, muted: record.muted, quiet: record.quiet, shown: Boolean(record.notification), ...(record.kind !== undefined && { kind: record.kind }) });
      });
    });
  /** The next notification event after the `seen` first ones. */
  const raisedAfter = async (seen: number): Promise<Raised | undefined> => {
    const all = await poll(() => app.evaluate(() => (globalThis as Record<string, unknown>).__raised as Raised[]), (list) => list.length > seen, 10_000);
    return all[seen];
  };
  const raisedCount = () => app.evaluate(() => ((globalThis as Record<string, unknown>).__raised as Raised[]).length);
  const quietSaid = (page: Page) => page.evaluate(() => window.kainos.getSnapshot().then((snapshot) => snapshot.quiet));
  const moonShown = (page: Page) => page.locator('#dock-options .quiet-mark').isVisible();
  const dock = async () => {
    const page = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/index.html')), Boolean, 20_000);
    if (!page) throw new Error('dock page never opened (quiet)');
    page.setDefaultTimeout(20_000);
    await page.waitForSelector('.tab[data-id="streamroom"]');
    return page;
  };
  try {
    const page = await dock();
    await stubMenusAndDialogs(app);
    await watchTray();
    await recordRaised();
    check(saved().quiet === undefined && (await quietSaid(page)) === null, 'launch clears an expired saved quiet');
    for (const id of ['inbox', 'streamroom'] as const) check((await poll(() => status(page, id), (v) => v === 'ready', 30_000)) === 'ready', `${id} loads (quiet section)`);

    // A phone, so Texts has unread texts and calls can ring.
    const pairing = await pairTestPhone();
    await poll(() => inPage<string>('inbox', 'document.body.innerText'), (t) => t.includes(`${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}`), 10_000);
    await inPage('inbox', `document.querySelector('.primary').click(); 1`, true);
    pairing.confirm();
    const { deviceId } = await pairing.paired();
    smsPhone = await connectPaired(syncPort, deviceId, undefined, [...PHONE_CAPS, 'sendPicture']);
    await poll(() => page.locator('#phone').innerText(), (t) => /Pixel 9/.test(t), 5000);

    const panel = async () => {
      const current = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/panel.html')), Boolean, 5000);
      if (!current) throw Error('Panel did not open');
      await current.waitForSelector('nav [aria-pressed=true]', { timeout: 5000 });
      return current;
    };
    await page.locator('#phone').click();
    const controls = await panel();
    const panelInfo = () => app.evaluate(({ BrowserWindow }) => {
      const current = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/panel.html'));
      return { title: current?.getTitle(), child: !!current?.getParentWindow() };
    });
    /** What a click outside does to the panel: the compositor takes focus from it. */
    const blurPanel = () => app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/panel.html'))?.emit('blur');
    });
    const panelOpen = () => app.windows().some((w) => w.url().endsWith('/renderer/panel.html') && !w.isClosed());
    const phonePanel = await panelInfo();
    check(phonePanel.child === (process.platform === 'linux') && phonePanel.title === 'Kainos Talk — Phone', 'Phone has its own title and floats as a child on Linux');
    check(await controls.locator('h1').innerText() === 'Pixel 9', 'phone button opens the connected device');
    const sync = controls.locator('[data-id=clipboard]');
    check(await sync.getAttribute('aria-checked') === 'false', 'a new phone starts with clipboard sharing off');
    await app.evaluate(({ clipboard }) => clipboard.writeText('Before opt-in'));
    await sleep(1300);
    check(!smsPhone.frames.some((f) => f.t === 'clip'), 'nothing reaches a newly paired phone before opt-in');
    await sync.click();
    await controls.waitForSelector('[data-id=clipboard][aria-checked=true]');
    check(!controls.isClosed(), 'a row that stays (the clipboard switch) leaves the phone panel open');
    await controls.screenshot({ path: join(verify, 'phone-panel.png') });
    await app.evaluate(({ clipboard }) => clipboard.writeText('Shared by choice'));
    check((await smsPhone.next('clip', 5000)).text === 'Shared by choice', 'the clipboard switch enables new copies');
    await controls.keyboard.down('Escape');
    await poll(async () => controls.isClosed(), Boolean, 3000);
    check(controls.isClosed(), 'Escape closes the phone panel');
    await page.locator('#phone').click();
    const outside = await panel();
    await blurPanel();
    check(await poll(async () => outside.isClosed(), Boolean, 3000), 'Phone closes when focus leaves the panel');
    // The click on the dock's phone button is what took focus: it closes the panel, not reopens it.
    await page.locator('#phone').click();
    await sleep(300);
    check(!panelOpen(), 'clicking the phone button while its panel is open closes it');
    await sleep(400);
    await page.locator('#phone').click();
    const again = await panel();
    check(await again.locator('h1').innerText() === 'Pixel 9', '... and a later click opens it again');
    await again.keyboard.down('Escape');
    await poll(async () => again.isClosed(), Boolean, 3000);
    await sendKey(app, 'dock', ',', ['control']);
    const preferences = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/settings.html')), Boolean, 5000);
    if (!preferences) throw Error('Settings did not open');
    preferences.setDefaultTimeout(5000);
    await preferences.locator('input[value=bakelite]').click();
    const themed = await poll(() => themeAttributes(app, page), (s) => s === 'dock bakelite, texts bakelite', 5000);
    check(themed === 'dock bakelite, texts bakelite', 'Ctrl+, opens Settings and theme changes reach both dock and Texts');
    await preferences.screenshot({ path: join(verify, 'settings.png'), animations: 'disabled' });
    await pickTheme(app, page, 'Carbon');
    await preferences.waitForSelector('input[value=carbon]:checked');
    check(await preferences.locator('input[value=carbon]').isChecked(), 'a theme change in the dock updates the open Settings page');
    await preferences.locator('input[value=system]').click();
    const motion = () => inPage<boolean>('inbox', "document.documentElement.hasAttribute('data-reduce-motion')");
    await preferences.locator('#reducedMotion').click();
    await page.waitForSelector('html[data-reduce-motion]');
    check(await poll(motion, Boolean, 4000), 'motion preference reaches open Texts and dock pages');
    await preferences.locator('#reducedMotion').click();
    check(!await poll(motion, (value) => !value, 4000), 'animations can be restored without restarting');
    await preferences.locator('[aria-controls=phone]').click();
    check(await preferences.locator('#clipboard').isChecked() && await preferences.locator('#phone-name').innerText() === 'Pixel 9', 'Settings and Phone agree on the paired device and clipboard opt-in');
    await preferences.locator('[aria-controls=alerts]').click();
    const roomNotifications = preferences.locator('[data-app=streamroom]');
    const muted = () => (JSON.parse(readFileSync(stateFile, 'utf8')).mutedServiceIds as string[]).includes('streamroom');
    await roomNotifications.click();
    check(await poll(async () => muted(), Boolean, 4000), 'Settings can mute a single app');
    await roomNotifications.click();
    check(!await poll(async () => muted(), (value) => !value, 4000), 'the same notification switch unmutes it');
    await preferences.selectOption('#quiet', '30');
    check((await poll(trayItems, (items) => items.includes('Turn off quiet'), 4000)).includes('Turn off quiet'), 'Quiet set through Settings updates the tray');
    await clickTray('Turn off quiet');
    await preferences.waitForFunction(() => document.querySelector<HTMLSelectElement>('#quiet')?.value === '0');
    check(saved().quiet === undefined, 'the tray can turn Quiet off while Settings stays open');
    await preferences.keyboard.down('Escape');
    check(await poll(async () => preferences.isClosed(), Boolean, 3000), 'Escape closes Settings');

    await sendKey(app, 'dock', 'P', ['control', 'shift']);
    const commands = await panel();
    await commands.waitForSelector('#search:focus', { timeout: 5000 });
    await commands.screenshot({ path: join(verify, 'commands.png') });
    await commands.keyboard.press('Enter');
    await commands.waitForSelector('[data-tab="catch-up"][aria-pressed=true]');
    check((await panelInfo()).title === 'Kainos Talk — Catch up', 'the native window title follows the selected view');
    check(await commands.locator('main p').isVisible(), 'Enter skips disabled next unread and opens the empty Catch up list');
    await commands.locator('[data-tab=commands]').click();
    // Ozone headless has no system shortcut broker. Exercise registration through the switch.
    await app.evaluate(({ globalShortcut }) => {
      const bindings = new Map<string, () => void>();
      globalShortcut.register = (key, handler) => { bindings.set(key, handler); return true; };
      globalShortcut.unregister = (key) => { bindings.delete(key); };
      globalShortcut.isRegistered = (key) => bindings.has(key);
    });
    const globalKeys = commands.locator('[data-id=keys]');
    await globalKeys.click();
    await commands.waitForSelector('[data-id=keys][aria-checked=true]');
    const bindings = () => app.evaluate(({ globalShortcut }) =>
      ['Control+Alt+P', 'Control+Alt+J'].map((key) => globalShortcut.isRegistered(key)));
    check((await bindings()).every(Boolean), 'enabling global shortcuts registers both actions');
    await globalKeys.click();
    await commands.waitForSelector('[data-id=keys][aria-checked=false]');
    check(!(await bindings()).some(Boolean), 'disabling global shortcuts releases both actions');
    // Keys another app holds: the row's dialog takes focus, and the panel stays open behind it.
    await app.evaluate(({ globalShortcut, dialog }) => {
      const g = globalThis as { keysDialog?: () => void; keysDialogShown?: boolean; registerKeys?: typeof globalShortcut.register; showMessageBox?: typeof dialog.showMessageBox };
      g.registerKeys = globalShortcut.register;
      g.showMessageBox = dialog.showMessageBox;
      globalShortcut.register = () => false;
      dialog.showMessageBox = (() => new Promise((resolve) => {
        g.keysDialogShown = true;
        g.keysDialog = () => resolve({ response: 0, checkboxChecked: false });
      })) as typeof dialog.showMessageBox;
    });
    await globalKeys.click();
    await poll(() => app.evaluate(() => !!(globalThis as { keysDialogShown?: boolean }).keysDialogShown), Boolean, 3000);
    await blurPanel();
    await sleep(300);
    check(!commands.isClosed(), "the global shortcuts dialog does not close Commands when it takes focus");
    await app.evaluate(({ globalShortcut, dialog }) => {
      const g = globalThis as { keysDialog?: () => void; registerKeys?: typeof globalShortcut.register; showMessageBox?: typeof dialog.showMessageBox };
      g.keysDialog!();
      globalShortcut.register = g.registerKeys!;
      dialog.showMessageBox = g.showMessageBox!;
    });
    await sleep(300);
    check(!commands.isClosed() && await commands.locator('[data-id=keys][aria-checked=false]').count() === 1, '... and Commands is still there when the dialog closes, the switch left off');
    await commands.locator('#search').focus();
    await commands.keyboard.type('xyzzy');
    check(await commands.locator('main p').isVisible(), 'empty palette search explains how to recover');
    await commands.keyboard.press('Escape');
    await commands.keyboard.type('stream');
    check(await commands.locator('main button').count() === 1, 'typing filters the palette');
    await commands.keyboard.down('Enter');
    check(await poll(() => activeTab(page), (id) => id === 'streamroom', 5000) === 'streamroom', 'Enter switches apps from the palette');
    const second = (...args: string[]) => execFileSync(packaged ?? electronPath, [
      '--ozone-platform=headless', '--disable-gpu', ...(packaged ? [] : [desktop]), ...args,
    ], {
      env: offDesktop({ KAINOS_USER_DATA: profile, DBUS_SESSION_BUS_ADDRESS: bus!.address, KAINOS_SYNC_MDNS: '0', KAINOS_CALL_AUDIO: '0', KAINOS_BLOCK_EXTERNAL: '1' }),
      timeout: 10_000, stdio: 'pipe',
    });
    second('--open', 'texts');
    check(await poll(() => activeTab(page), (id) => id === 'inbox', 5000) === 'inbox', '--open texts reaches the existing window');

    // Ctrl+J: the next tab with something unread, wrapping round; alone unread, the tab stays.
    await inPage('streamroom', `document.title = '(3) Quiet room'; 1`);
    await poll(() => tabState(page, 'streamroom'), (t) => t === 'count:3', 5000);
    second('--next-unread');
    check(await poll(() => activeTab(page), (id) => id === 'streamroom', 5000) === 'streamroom', '--next-unread activates an unread app');
    second('--open', 'texts');
    await poll(() => activeTab(page), (id) => id === 'inbox', 5000);
    await press('dock', 'J');
    check((await poll(() => activeTab(page), (id) => id === 'streamroom', 5000)) === 'streamroom', 'Ctrl+J opens the next tab with something unread (Streamroom)');
    await press('streamroom', 'J');
    await sleep(500);
    check((await activeTab(page)) === 'streamroom', '... and with nothing unread elsewhere, it stays there');
    const textNotified = await raisedCount();
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:dad', 'Dad', [{ id: 'd1', text: 'Call me back?', timeMs: Date.now() }]) });
    const firstText = (await raisedAfter(textNotified))!;
    check(firstText.shown && firstText.quiet === false, 'before quiet, a new text shows a notification', JSON.stringify(firstText));
    await poll(() => tabState(page, 'inbox'), (t) => t === 'count:1', 5000);
    await press('streamroom', 'J');
    check((await poll(() => activeTab(page), (id) => id === 'inbox', 5000)) === 'inbox', 'Ctrl+J inside a page walks on round the dock to Texts');
    await press('inbox', 'J');
    check((await poll(() => activeTab(page), (id) => id === 'streamroom', 5000)) === 'streamroom', '... and on to Streamroom again');

    // Ctrl+Tab: the tab shown before, and back.
    await press('streamroom', 'Tab');
    check((await poll(() => activeTab(page), (id) => id === 'inbox', 5000)) === 'inbox', 'Ctrl+Tab flips to the tab shown before (Texts)');
    await press('dock', 'Tab');
    check((await poll(() => activeTab(page), (id) => id === 'streamroom', 5000)) === 'streamroom', '... and Ctrl+Tab again flips back (Streamroom)');
    const repeatConsumed = await app.evaluate(({ webContents }) => {
      const dock = webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'));
      let prevented = false;
      dock?.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
        type: 'keyDown', key: 'Tab', code: 'Tab', control: true, meta: false, alt: false, shift: false,
        isAutoRepeat: true, isComposing: false,
      });
      return prevented;
    });
    check(repeatConsumed && (await activeTab(page)) === 'streamroom', 'holding Ctrl+Tab consumes repeats and keeps the active tab');

    // The tray: Open next unread, and the quiet choices.
    const items = await poll(trayItems, (all) => all.includes('Open next unread'), 5000);
    check(
      JSON.stringify(items) === '["Show Kainos Talk","Commands…","Catch up","Search across apps…","Settings…","Open next unread","Send files to phone…","Quiet for 30 minutes","Quiet for 1 hour","Quiet until I turn it off","Quit Kainos Talk"]',
      'the tray has Open next unread and the three quiet choices',
      JSON.stringify(items),
    );
    check(await clickTray('Open next unread'), 'clicking Open next unread in the tray...');
    check((await poll(() => activeTab(page), (id) => id === 'inbox', 5000)) === 'inbox', '... opens the next unread tab (Texts)');
    await inPage('streamroom', `document.title = 'Quiet room'; 1`);
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:dad', 'Dad', [{ id: 'd1', text: 'Call me back?', timeMs: Date.now() - 60_000 }], 0) });
    const nothing = await poll(trayItems, (all) => all.includes('(Open next unread)'), 5000);
    check(nothing.includes('(Open next unread)'), 'with nothing unread, Open next unread is greyed out', JSON.stringify(nothing));

    // Quiet for 30 minutes: the tooltip and the dock say so, and it is saved with its end.
    check(!(await moonShown(page)) && (await quietSaid(page)) === null, 'before quiet, the dock has no moon');
    const before = Date.now();
    await clickTray('Quiet for 30 minutes');
    const said = await poll(() => quietSaid(page), (q) => q !== null, 5000);
    check(/^Quiet until \d{1,2}:\d{2}/.test(said ?? ''), 'Quiet for 30 minutes turns quiet on, until a clock time', String(said));
    check(await poll(() => moonShown(page), Boolean, 5000), '... a moon appears on the Kainos mark in the dock');
    const label = await page.locator('#dock-options').getAttribute('aria-label');
    check(label === `Dock options. ${said}`, '... and the mark says so to screen readers', String(label));
    const tip = await poll(trayTip, (t) => t.includes('Quiet until'), 5000);
    check(tip === `Kainos Talk. ${said}`, '... and so does the tray tooltip', tip);
    const endsAt = saved().quiet?.endsAt ?? 0;
    check(saved().quiet?.kind === 'timed' && endsAt >= before + 30 * 60_000 && endsAt <= Date.now() + 30 * 60_000, '... saved with its end time', JSON.stringify(saved().quiet));
    check((await trayItems()).includes('Turn off quiet') && (await trayItems()).includes(`(${said})`), 'while quiet, the tray says until when and offers Turn off quiet', JSON.stringify(await trayItems()));
    for (const name of ['Bakelite', 'Daylight']) {
      await pickTheme(app, page, name);
      await poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? ''), (t) => t === themeId(name), 3000);
      // Without the focus ring the menu's keyboard opening leaves on the mark.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await sleep(300);
      await screenshot(app, `quiet-mark-${themeId(name)}`);
      const close = join(verify, `quiet-mark-${themeId(name)}-dock.png`);
      await page.locator('.island.services').screenshot({ path: close });
      console.log(`      screenshot ${close}`);
    }
    await pickTheme(app, page, 'Match system');

    const beforeMute = await raisedCount();
    await inPage('streamroom', `new Notification('Before mute'); 1`);
    await raisedAfter(beforeMute);
    check((await trayItems()).includes('Catch up (1)'), 'Quiet holds an unmuted service');
    await rightClickTab(app, page, 'streamroom');
    await poll(() => menuItems(app), (items) => items.includes('Mute notifications'), 3000);
    check(await clickMenuItem(app, 'Mute notifications') && (await trayItems()).includes('Catch up'), 'muting the service clears its held group');
    const whileMuted = await raisedCount();
    await inPage('streamroom', `new Notification('While muted'); 1`);
    const suppressed = await raisedAfter(whileMuted);
    check(suppressed?.muted === true && !suppressed.shown && (await trayItems()).includes('Catch up'), 'muted services stay out of Catch up');
    await rightClickTab(app, page, 'streamroom');
    await poll(() => menuItems(app), (items) => items.includes('Unmute notifications'), 3000);
    check(await clickMenuItem(app, 'Unmute notifications'), 'the service can be unmuted during Quiet');

    // Quiet holds back a tab's notification, a text and a missed call...
    const busBefore = bus!.notifications.length;
    const held = await raisedCount();
    await inPage('streamroom', `new Notification('Quiet test', { body: 'shh' }); 1`);
    const heldPage = (await raisedAfter(held))!;
    check(heldPage.serviceId === 'streamroom' && heldPage.quiet === true && !heldPage.shown, 'during quiet, a tab’s notification is not shown', JSON.stringify(heldPage));
    const heldText = await raisedCount();
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:dad', 'Dad', [{ id: 'd2', text: 'Quiet text', timeMs: Date.now() }]) });
    const textHeld = (await raisedAfter(heldText))!;
    check(textHeld.kind === 'text' && textHeld.quiet === true && !textHeld.shown, '... nor a new text', JSON.stringify(textHeld));
    const heldMiss = await raisedCount();
    smsPhone.send({ t: 'callLog', calls: [callEntry('quiet-miss', 'missed', { timeMs: Date.now() - 5000 })] });
    const missHeld = (await raisedAfter(heldMiss))!;
    check(missHeld.kind === 'missed-call' && missHeld.quiet === true && !missHeld.shown, '... nor a missed call', JSON.stringify(missHeld));
    await sleep(1000);
    const reached = bus!.notifications.slice(busBefore).map((n) => n.summary);
    check(reached.length === 0, '... none of them reaches the notification server', JSON.stringify(reached));

    // ... but a call rings through: the phone's, and a tab ringing for one.
    await app.evaluate(({ BaseWindow }) => void BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.emit('blur'));
    smsPhone.send({ t: 'call', call: liveCall('quiet-call', 'ringing', { name: 'Dad', number: '+33 6 11 22 33 44' }) });
    const rang = await poll(async () => bus!.notifications.find((n) => n.summary === 'Dad is calling'), Boolean, 5000);
    check(rang !== undefined, 'during quiet, a ringing phone call still shows', JSON.stringify(rang));
    smsPhone.send({ t: 'call', call: null });
    const ringtone = await inPage<string>(
      'streamroom',
      `(() => {
        const rate = 8000, samples = rate;
        const bytes = new Uint8Array(44 + samples * 2);
        const view = new DataView(bytes.buffer);
        const text = (at, s) => [...s].forEach((c, i) => bytes[at + i] = c.charCodeAt(0));
        text(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); text(8, 'WAVEfmt ');
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
        view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
        text(36, 'data'); view.setUint32(40, samples * 2, true);
        const ring = new Audio(URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })));
        ring.loop = true;
        window.__ring = ring;
        return ring.play().then(() => 'playing', (e) => e.name);
      })()`,
      true,
    );
    const ringingTab = await poll(() => inPage<boolean>('streamroom', '!window.__ring.paused && window.__ring.readyState >= 3'), Boolean, 5000);
    await sleep(500);
    const webCall = await raisedCount();
    await inPage('streamroom', `new Notification('Incoming call', { body: 'Room call' }); 1`);
    const webRang = (await raisedAfter(webCall))!;
    check(ringtone === 'playing' && ringingTab && webRang.shown && webRang.quiet === false, '... and so does a tab’s notification while the tab rings for a call', JSON.stringify({ ringtone, ringingTab, webRang }));
    await inPage('streamroom', `window.__ring.pause(); 1`);

    // Simulate resuming after the wall-clock deadline, without sleeping the host.
    await app.evaluate(({ powerMonitor }, expires) => {
      const now = Date.now;
      try {
        Date.now = () => expires + 1000;
        powerMonitor.emit('resume');
      } finally {
        Date.now = now;
      }
    }, endsAt);
    check((await poll(() => moonShown(page), (shown) => !shown, 5000)) === false && (await quietSaid(page)) === null
      && !(await trayTip()).includes('Quiet') && !(await trayItems()).includes('Turn off quiet')
      && saved().quiet === undefined, 'resume past the deadline clears quiet from the dock, tray, and saved state');

    const summaries = await poll(async () => bus!.notifications.slice(busBefore).filter((n) => n.summary === 'Notifications resumed'), (rows) => rows.length > 0, 5000);
    check(summaries.length === 1 && summaries[0]?.body === 'Open Catch up to see what you missed.', 'Quiet ends with one summary without private details');
    check((await trayItems()).includes('Catch up (3)'), 'tray lists the three held notifications');
    bus!.serverCommand(`action ${summaries[0]!.id} default`);
    const catchUp = await panel();
    const summary = await catchUp.locator('main').innerText();
    check(/Dad/.test(summary) && /Missed calls/.test(summary) && /Streamroom/.test(summary) && !/Quiet text|shh/.test(summary), 'Catch up groups messages, missed calls and sites without bodies', summary);
    await catchUp.screenshot({ path: join(verify, 'catch-up.png') });
    await catchUp.getByText('Dad', { exact: false }).first().click();
    const thread = await poll(() => inPage<string>('inbox', `Array.from(document.querySelectorAll('.bubble'), b => b.innerText).join(' ')`), (body) => body.includes('Quiet text'), 5000);
    check(thread.includes('Quiet text') && await activeTab(page) === 'inbox', 'catch-up opens the conversation');
    check(await clickTray('Catch up (2)'), 'opening one group keeps the others');
    const remaining = await panel();
    await remaining.locator('[data-id=clear]').click();
    await remaining.waitForSelector('main p');
    check(!remaining.isClosed(), 'Dismiss all (a row that stays) leaves Catch up open');
    check((await trayItems()).includes('Catch up'), 'dismissing held items clears the tray count');
    await remaining.locator('[data-tab=commands]').click();
    await remaining.locator('#search').fill('dad');
    check((await remaining.locator('main').innerText()).includes('Open conversation'), 'the palette finds a recent conversation by name');
    await remaining.keyboard.press('Escape');
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/panel.html'))?.emit('blur');
    });
    check(await poll(async () => remaining.isClosed(), Boolean, 3000), 'Commands closes when focus leaves the panel');
    check(await clickTray('Catch up'), 'the tray opens an empty Catch up');
    const caughtUp = await panel();
    await blurPanel();
    check(await poll(async () => caughtUp.isClosed(), Boolean, 3000), 'Catch up closes when focus leaves the panel');
    await activateTab(page, 'streamroom');

    // Turn off quiet: the moon goes, and the saved quiet with it.
    await clickTray('Quiet for 30 minutes');
    await poll(() => moonShown(page), Boolean, 5000);
    await clickTray('Turn off quiet');
    check((await poll(() => quietSaid(page), (q) => q === null, 5000)) === null && !(await moonShown(page)), 'Turn off quiet ends quiet, and the moon goes');
    check(saved().quiet === undefined, '... and nothing of it is saved', JSON.stringify(saved().quiet));

    // A screen share brings quiet, and its end takes it away. The handler shares the page's own
    // frame, standing in for the system's screen picker.
    await app.evaluate(({ session }) => session.fromPartition('persist:service-streamroom').setDisplayMediaRequestHandler((request, callback) => callback({ video: request.frame! })));
    const shared = await inPage<string>('streamroom', `navigator.mediaDevices.getDisplayMedia({ video: true }).then((s) => { window.__share = s; return s.getVideoTracks()[0].readyState; }, (e) => e.name + ': ' + e.message)`, true);
    check(shared === 'live', 'a tab can start a (stand-in) screen share', shared);
    const sharing = await poll(() => quietSaid(page), (q) => q !== null, 5000);
    check(sharing === 'Quiet while you share your screen' && (await moonShown(page)), 'sharing the screen turns quiet on by itself', String(sharing));
    const duringShare = await raisedCount();
    await inPage('streamroom', `new Notification('Shared screen test'); 1`);
    const shareHeld = (await raisedAfter(duringShare))!;
    check(shareHeld.quiet === true && !shareHeld.shown, '... so a notification during the share is not shown', JSON.stringify(shareHeld));
    await inPage('streamroom', `window.__share.getTracks().forEach((t) => t.stop()); 1`);
    check((await poll(() => quietSaid(page), (q) => q === null, 6000)) === null && !(await moonShown(page)), 'the share ending turns the automatic quiet off');

    const pictureTo = '+12025550144';
    const key = 'sms|t:421';
    smsPhone.send({ t: 'conversation', conversation: { ...conversation(key, 'Sam', [
      { id: 'm1', text: 'Do you have the train ticket?', timeMs: Date.now() - 3000 },
      { id: 'm2', text: 'I can take a look.', timeMs: Date.now(), outgoing: true },
    ], 0), pictureTo } });
    await inPage('streamroom', 'document.body.append("Train ticket")');
    await clickTray('Search across apps…');
    const lookup = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/search.html')), Boolean, 5000);
    if (!lookup) throw Error('Search did not open');
    lookup.setDefaultTimeout(6000);
    await lookup.locator('input').fill('train ticket');
    await lookup.getByText('2 results').waitFor();
    await lookup.screenshot({ path: join(verify, 'search-combined.png') });
    check(await lookup.locator('button').count() === 2, 'one local search finds both a text message and a loaded page');
    await lookup.locator('button').filter({ hasText: 'Sam' }).click();
    const found = await poll(() => inPage<string>('inbox', "document.querySelector('.bubble[data-found]')?.dataset.messageId"), (id) => id === 'm1', 4000);
    check(found === 'm1' && await activeTab(page) === 'inbox', 'a search result opens the matching bubble even when a newer text follows it');
    await inPage('inbox', `(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 800; canvas.height = 440;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#174247'; ctx.fillRect(0, 0, 800, 440);
      ctx.fillStyle = '#ffcb75'; ctx.fillRect(0, 0, 800, 14);
      ctx.font = 'bold 28px sans-serif'; ctx.fillText('TRAIN  614     /     SAT  12 DEC', 52, 94);
      ctx.fillStyle = '#fff9e8'; ctx.font = 'bold 66px sans-serif'; ctx.fillText('Paris  →  Lyon', 48, 205);
      ctx.fillRect(52, 264, 696, 2); ctx.font = '38px sans-serif'; ctx.fillText('09:30    ·    Coach  5    ·    Seat  28', 52, 358);
      const data = new DataTransfer();
      data.items.add(new File([await new Promise(resolve => canvas.toBlob(resolve))], 'ticket.png', {type:'image/png'}));
      document.querySelector('.composer textarea').dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
      return true;
    })()`);
    const ready = await poll(() => inPage<boolean>('inbox', "!!document.querySelector('.mms footer button:last-child:enabled')"), Boolean, 5000);
    check(ready && !smsPhone.frames.some((f) => f.t === 'sendPicture'), 'pasting a picture prepares a preview and sends nothing');
    await inPage('inbox', 'document.querySelector(".mms textarea").value = "See you on Saturday!"');
    await screenshot(app, 'picture-confirmation', { x: 0, y: 0, width: 1280, height: 820, scale: 1 });
    await inPage('inbox', 'document.querySelector(".mms footer button:last-child").click()');
    const outgoing = await smsPhone.next('sendPicture', 5000);
    check(outgoing.key === key && outgoing.to === pictureTo && outgoing.caption === 'See you on Saturday!' && outgoing.jpeg.startsWith('/9j/'),
      'the fake phone gets a JPEG, caption and the confirmed number in one MMS request');
    smsPhone.send({ t: 'pictureResult', id: outgoing.id, status: 'sent', error: null });
    const notice = await poll(() => inPage<string>('inbox', "document.querySelector('.mms-notice')?.innerText ?? ''"), (text) => text.includes('MMS sent to Sam.'), 4000);
    check(notice.includes('MMS sent to Sam.') && !smsPhone.frames.some((f) => f.t === 'send' || f.t === 'fileOffer'), 'the phone confirms the MMS without a separate SMS or file transfer');

    // Until I turn it off lasts across a restart.
    await clickTray('Quiet until I turn it off');
    await poll(() => quietSaid(page), (q) => q !== null, 5000);
    check(saved().quiet?.kind === 'manual', 'Quiet until I turn it off is saved', JSON.stringify(saved().quiet));
  } finally {
    smsPhone?.close();
    smsPhone = undefined;
    await shutdown(app);
  }
  app = await launch(profile, { args: ['--commands'] });
  try {
    const page = await dock();
    const restarted = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/panel.html')), Boolean, 5000);
    if (!restarted) throw Error('--commands did not open on startup');
    await restarted.waitForSelector('#search');
    check(await restarted.locator('#count').innerText() === '', 'catch-up history is empty on restart');
    await restarted.keyboard.down('Escape');
    const kept = await poll(() => quietSaid(page), (q) => q !== null, 5000);
    check(kept === 'Quiet until you turn it off' && (await moonShown(page)), 'after a restart, quiet is still on until turned off', String(kept));
  } finally {
    await shutdown(app);
  }
}

/** The pilot lamps section, on a profile and a Streamroom stand-in of its own. */
async function withLampsProfile(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'kainos-smoke-lamps-'));
  const roomServers: Server[] = [];
  try {
    await pilotLamps(profile, await standInRoom('Lamps room', roomServers));
  } finally {
    for (const server of roomServers) server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

/** One lit lamp as the dock page draws it: its core's window x and width, and its colours. */
interface ShownLamp {
  readonly id: string;
  readonly kind: string;
  readonly left: number;
  readonly width: number;
}

/**
 * Pilot lamps: with the dock hidden, Texts (counted) and Streamroom (unread without a number)
 * each light a lamp on the bottom edge under their tiles, in a view no bigger than the lamps;
 * they sink as the dock comes up and come back when it goes; the pointer over them brings the
 * dock up as the edge does; none show with the dock always shown.
 */
async function pilotLamps(profile: string, roomOrigin: string): Promise<void> {
  writeFileSync(join(profile, 'kainos-state.json'), JSON.stringify({
    welcomed: true, enabledServiceIds: ['inbox', 'streamroom'], serviceOrder: ['inbox', 'streamroom'],
    activeServiceId: 'inbox', hibernatedServiceIds: [], dockAlwaysShown: false, streamroom: { current: roomOrigin },
  }));
  const app = await launch(profile);
  const inPage = <T>(id: 'inbox' | 'streamroom', code: string, gesture = false) =>
    app.evaluate(
      ({ webContents, session }, { id, code, gesture }) => {
        const ses = session.fromPartition(`persist:service-${id}`);
        const contents = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === ses && !c.getURL().startsWith('devtools:'));
        return contents ? contents.executeJavaScript(code, gesture) : 'no page';
      },
      { id, code, gesture },
    ) as Promise<T>;
  /** A pointer event through Electron's input pipeline, into Streamroom's page or the dock page. */
  const move = (where: 'dock' | 'streamroom', type: 'mouseMove' | 'mouseLeave', x: number, y: number) =>
    app.evaluate(
      ({ webContents, session }, { where, type, x, y }) => {
        const contents =
          where === 'dock'
            ? webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))
            : webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === session.fromPartition('persist:service-streamroom') && !c.getURL().startsWith('devtools:'));
        contents!.sendInputEvent({ type: type as 'mouseMove', x: Math.round(x), y: Math.round(y) });
      },
      { where, type, x, y },
    );
  const dockView = () => dockViewBounds(app);
  /** The lamps the dock page has lit (not sinking), in window pixels. */
  const lamps = async (page: Page): Promise<ShownLamp[]> => {
    const x = (await dockView())?.x ?? 0;
    const inView = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.lamp:not([data-out])')].map((node) => {
        const box = node.getBoundingClientRect();
        return { id: node.dataset.id!, kind: node.dataset.kind!, left: box.left, width: box.width };
      }),
    );
    return inView.map((lamp) => ({ ...lamp, left: lamp.left + x }));
  };
  /** Pixels of the dock view, as #rrggbb, at view coordinates. */
  const pixels = (points: { x: number; y: number }[]) =>
    app.evaluate(async ({ webContents }, points) => {
      const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))!;
      await contents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
      const image = await contents.capturePage();
      const { width } = image.getSize();
      const bitmap = image.toBitmap();
      return points.map(({ x, y }) => {
        const at = (y * width + x) * 4;
        return `#${[bitmap[at + 2]!, bitmap[at + 1]!, bitmap[at]!].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      });
    }, points);
  const onShow = (page: Page) => page.evaluate(() => document.body.hasAttribute('data-lamps'));
  /** Waits for the dock to slide away and the lamps to rise into their strip. */
  const lampsUp = async (page: Page, count: number) => {
    const lit = await poll(async () => ((await onShow(page)) && (await dockView())?.height === LAMP_HEIGHT ? lamps(page) : []), (all) => all.length === count, 5000);
    await sleep(400); // the rise, and a sinking lamp's 160 ms
    return lit;
  };
  try {
    const page = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/index.html')), Boolean, 20_000);
    if (!page) throw new Error('dock page never opened (lamps)');
    page.setDefaultTimeout(20_000);
    await page.waitForSelector('.tab[data-id="streamroom"]');
    await stubMenusAndDialogs(app);
    for (const id of ['inbox', 'streamroom'] as const) check((await poll(() => status(page, id), (v) => v === 'ready', 30_000)) === 'ready', `${id} loads (lamps section)`);
    const [w, h] = await contentSize(app);

    await poll(() => onShow(page), Boolean, 5000);
    check((await dockView()) === null && (await lamps(page)).length === 0, 'with the dock hidden and nothing unread, no lamp is lit and the dock has no view');

    // Texts counts an unread text; Streamroom has unread without a number.
    const pairing = await pairTestPhone();
    await poll(() => inPage<string>('inbox', 'document.body.innerText'), (t) => t.includes(`${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}`), 10_000);
    await inPage('inbox', `document.querySelector('.primary').click(); 1`, true);
    pairing.confirm();
    const { deviceId } = await pairing.paired();
    smsPhone = await connectPaired(syncPort, deviceId);
    // On Streamroom's tab, so the text stays unread.
    await page.evaluate(() => window.kainos.activate('streamroom'));
    await poll(() => activeTab(page), (id) => id === 'streamroom', 5000);
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:mum', 'Mum', [{ id: 'm1', text: 'Dinner at 8?', timeMs: Date.now() }]) });
    await poll(() => tabState(page, 'inbox'), (t) => t.startsWith('count:'), 5000);
    await inPage('streamroom', `document.title = '• Lamps room'; 1`);
    await poll(() => tabState(page, 'streamroom'), (t) => t === 'dot:', 5000);

    const lit = await lampsUp(page, 2);
    const strip = await dockView();
    check(
      lit.map((lamp) => `${lamp.id}:${lamp.kind}:${lamp.width}`).join(' ') === 'inbox:bar:20 streamroom:nub:8',
      'with the dock hidden and two services unread, two lamps light: a bar for Texts\' count, a nub for Streamroom\'s unread',
      JSON.stringify(lit),
    );
    const span = lit.length === 2 ? { x: lit[0]!.left - 1, right: lit[1]!.left + lit[1]!.width + 1 } : { x: 0, right: 0 };
    check(
      strip !== null && strip.height === LAMP_HEIGHT && strip.y === h - LAMP_HEIGHT && strip.x === span.x && strip.x + strip.width === span.right,
      '... in a dock view only as big as the lamps: 5px tall on the bottom edge, from the first lamp to the last',
      JSON.stringify(strip),
    );
    check(lit.every((lamp) => Number.isInteger(lamp.left)), '... each lamp on a whole pixel', JSON.stringify(lit.map((lamp) => lamp.left)));

    // Up comes the dock: each lamp was under its tile, and the lamps sink out of sight.
    await move('streamroom', 'mouseMove', w / 3, h - 1);
    const shown = await poll(async () => ((await raisedDock(page)) ? dockView() : null), (b) => b !== null && b.height > LAMP_HEIGHT, 3000);
    await sleep(300);
    const tiles = await page.evaluate(() =>
      Object.fromEntries([...document.querySelectorAll<HTMLElement>('.tab')].map((tab) => {
        const box = tab.querySelector('.tile')!.getBoundingClientRect();
        return [tab.dataset.id!, box.left + box.width / 2];
      })),
    );
    const offsets = lit.map((lamp) => Math.abs(lamp.left + lamp.width / 2 - ((shown?.x ?? 0) + tiles[lamp.id]!)));
    check(offsets.length === 2 && offsets.every((d) => d <= 1), 'each lamp was centred under its tile in the dock that comes up (within a pixel)', JSON.stringify({ offsets, lit, tiles, view: shown }));
    const sunk = await page.evaluate(() => !document.body.hasAttribute('data-lamps') && document.querySelector('.lamps')!.getBoundingClientRect().top >= innerHeight);
    check(sunk && shown !== null && shown.height > LAMP_HEIGHT, 'the lamps vanish as the dock comes up: they sink below the edge and the view is the dock again', JSON.stringify(shown));

    // Down it goes; the lamps rise again.
    await move('dock', 'mouseLeave', 0, 0);
    await move('streamroom', 'mouseMove', w / 2, h / 2);
    const back = await lampsUp(page, 2);
    check(JSON.stringify(back) === JSON.stringify(lit), 'once the dock has slid away the same lamps are back', JSON.stringify(back));

    // The pointer over the lamps is against the page's edge: the dock comes up.
    const view = (await dockView())!;
    await move('dock', 'mouseMove', lit[0]!.left - view.x + lit[0]!.width / 2, 2);
    check((await poll(() => raisedDock(page), Boolean, 3000)) === true, 'the pointer on the lamps brings the dock up, as the bottom edge does');
    await sleep(800);
    check(await raisedDock(page) && (await dockBounds(app)) !== null, 'the dock stays up past the hide delay with the pointer still on the lamp');
    await move('dock', 'mouseLeave', 0, 0);
    await move('streamroom', 'mouseMove', w / 2, h / 2);
    await lampsUp(page, 2);

    // A click there takes nothing from the page, keyboard focus included.
    const pageFocused = () =>
      app.evaluate(({ webContents, session }) => webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === session.fromPartition('persist:service-streamroom') && !c.getURL().startsWith('devtools:'))!.isFocused());
    await app.evaluate(({ webContents }) => {
      const dock = webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))!;
      dock.focus();
      dock.sendInputEvent({ type: 'mouseDown', x: 2, y: 2, button: 'left', clickCount: 1 });
      dock.sendInputEvent({ type: 'mouseUp', x: 2, y: 2, button: 'left', clickCount: 1 });
      dock.sendInputEvent({ type: 'mouseLeave', x: 0, y: 0 });
    });
    const focusBack = await poll(pageFocused, Boolean, 3000);
    const dockFocused = await app.evaluate(({ webContents }) => webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))!.isFocused());
    check(focusBack && !dockFocused, 'a click on the lamps gives keyboard focus back to the page', JSON.stringify({ focusBack, dockFocused, strip: await dockView() }));

    // In three themes: the colours from the spec, and a picture.
    const core = { daylight: '#0e6b66', bakelite: '#5fafa8', aubergine: '#5fafa8' } as const;
    const bezel = { daylight: '#ffffff', bakelite: '#0e0a08', aubergine: '#170e1f' } as const;
    for (const name of ['Bakelite', 'Daylight', 'Aubergine'] as const) {
      const id = themeId(name) as keyof typeof core;
      await pickTheme(app, page, name);
      await poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? ''), (t) => t === id, 3000);
      // The theme menu brought the dock up; it goes again by itself.
      const shownLamps = await lampsUp(page, 2);
      const at = (await dockView())!;
      const texts = shownLamps.find((lamp) => lamp.id === 'inbox')!;
      const [corePixel, bezelPixel] = await pixels([{ x: texts.left - at.x + 10, y: 3 }, { x: texts.left - at.x + 10, y: 0 }]);
      check(corePixel === core[id] && bezelPixel === bezel[id], `${name}: the Texts lamp's core and bezel are the spec's colours`, `${corePixel} in ${bezelPixel}`);
      await screenshot(app, `lamps-${id}`);
      await screenshot(app, `lamps-${id}-close`, { x: Math.max(0, at.x - 40), y: h - 24, width: at.width + 80, height: 24, scale: 8 });
    }
    await pickTheme(app, page, 'Match system');
    await lampsUp(page, 2);

    // Run each interruption as soon as main accepts the real pointer entry, during the edge dwell.
    const interruptLampHover = (action: 'escape' | 'clear' | 'resize' | 'chooser' | 'reload' | 'crash', x = 4) =>
      app.evaluate(({ BaseWindow, ipcMain, webContents }, { channel, action, x, w, h }) => new Promise<void>((resolve, reject) => {
        const dock = webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))!;
        const entered = (event: Electron.IpcMainEvent, over: boolean) => {
          if (event.sender !== dock || !over) return;
          clearTimeout(timer);
          ipcMain.removeListener(channel, entered);
          if (action === 'escape') dock.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          if (action === 'clear') {
            const streamroom = webContents.getAllWebContents().find((c) => c.getTitle() === '• Lamps room')!;
            void streamroom.executeJavaScript("document.title = 'Lamps room'").catch(reject);
          }
          if (action === 'resize') {
            const win = BaseWindow.getAllWindows().find((window) => window.contentView.children.length > 0)!;
            win.setContentSize(w, h - 80);
          }
          if (action === 'chooser') {
            const recorded = (globalThis as { __menus?: { menu: Electron.Menu }[] }).__menus;
            recorded?.at(-1)?.menu.items.find((item) => item.label === 'Choose apps…')?.click();
          }
          if (action === 'reload') dock.reload();
          if (action === 'crash') dock.forcefullyCrashRenderer();
          resolve();
        };
        const timer = setTimeout(() => {
          ipcMain.removeListener(channel, entered);
          reject(new Error(`Lamp did not report pointer entry before ${action}`));
        }, 3000);
        ipcMain.on(channel, entered);
        dock.sendInputEvent({ type: 'mouseMove', x, y: 2 });
      }), { channel: Channel.dockPointer, action, x, w, h });

    // Streamroom's unread read: its lamp sinks and the strip closes up to Texts' alone.
    await inPage('streamroom', `document.title = 'Lamps room'; 1`);
    const one = await poll(async () => [await lamps(page), await dockView()] as const, ([all, b]) => all.length === 1 && b?.width === 22, 3000);
    check(one[0].length === 1 && one[0][0]!.id === 'inbox' && one[1]?.width === 22, 'a service read clears its lamp, and the strip closes up to a single 22px bar', JSON.stringify(one));

    // Clear the lamp under a stationary pointer during the reveal dwell.
    await inPage('streamroom', `document.title = '• Lamps room'; 1`);
    await lampsUp(page, 2);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const ignoreMouseout = await page.evaluateHandle(() => {
      const controller = new AbortController();
      window.addEventListener('mouseout', (event) => event.stopImmediatePropagation(), { capture: true, signal: controller.signal });
      return controller;
    });
    try {
      await interruptLampHover('clear', (await dockView())!.width - 5);
      await sleep(800);
      const shrunk = await dockView();
      check(shrunk?.height === LAMP_HEIGHT && shrunk.width === 22 && await dockLowered(page), 'clearing the hovered lamp leaves only the other lamp strip without a mouseout', JSON.stringify(shrunk));
      if (shrunk?.height !== LAMP_HEIGHT) {
        await page.evaluate(() => window.kainos.dismiss());
        await lampsUp(page, 1);
      }
      await interruptLampHover('resize');
      await sleep(800);
      const moved = await dockView();
      check(moved?.height === LAMP_HEIGHT && moved.y === h - 80 - LAMP_HEIGHT && await dockLowered(page), 'resizing the window moves the hovered strip without keeping the dock up', JSON.stringify(moved));
    } finally {
      await ignoreMouseout.evaluate((controller) => controller.abort());
      await ignoreMouseout.dispose();
    }
    await move('dock', 'mouseLeave', 0, 0);
    await app.evaluate(({ BaseWindow }, [width, height]) => {
      BaseWindow.getAllWindows().find((window) => window.contentView.children.length > 0)!.setContentSize(width!, height!);
    }, [w, h]);
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Leave just Streamroom unread, so clearing it removes the view.
    smsPhone.close();
    smsPhone = undefined;
    await poll(() => dockView(), (b) => b === null, 3000);
    await inPage('streamroom', `document.title = '• Lamps room'; 1`);
    await lampsUp(page, 1);

    // Let main raise the dock, then keep the old lamp frame in the renderer until the last
    // lamp has sunk. This forces the ordering even when the two processes' timers drift.
    await app.evaluate(({ ipcMain, webContents }, { frameChannel, lampsChannel }) => new Promise<void>((resolve, reject) => {
      const dock = webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))!;
      const streamroom = webContents.getAllWebContents().find((c) => c.getTitle() === '• Lamps room')!;
      const send = dock.send;
      let pendingFrame: unknown[] | undefined;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        ipcMain.removeListener(lampsChannel, cleared);
        dock.send = send;
        if (pendingFrame) dock.send(frameChannel, ...pendingFrame);
        if (error) reject(error);
        else resolve();
      };
      const cleared = (event: Electron.IpcMainEvent, span: unknown) => {
        if (event.sender === dock && span === null && pendingFrame) finish();
      };
      const timer = setTimeout(() => finish(new Error('The last lamp did not clear during the dock reveal')), 3000);
      ipcMain.on(lampsChannel, cleared);
      dock.send = (channel: string, ...args: unknown[]) => {
        if (channel !== frameChannel || !args[0] || typeof args[0] !== 'object' || !('raised' in args[0]) || args[0].raised !== true) {
          send.call(dock, channel, ...args);
          return;
        }
        if (pendingFrame) return;
        pendingFrame = args;
        void streamroom.executeJavaScript("document.title = 'Lamps room'").catch(finish);
      };
      dock.sendInputEvent({ type: 'mouseMove', x: 4, y: 2 });
    }), { frameChannel: Channel.dockFrame, lampsChannel: Channel.dockLamps });
    await page.waitForFunction(() => document.body.hasAttribute('data-raised'), undefined, { timeout: 3000 });
    await move('dock', 'mouseLeave', 0, 0);
    const afterReveal = await poll(dockView, (b) => b === null, 3000);
    check(afterReveal === null && await dockLowered(page), 'the dock lowers after the last lamp sinks during reveal and the pointer leaves', JSON.stringify(afterReveal));
    if (afterReveal !== null) await page.evaluate(() => window.kainos.dismiss());
    await move('streamroom', 'mouseMove', w / 2, h / 2);
    await inPage('streamroom', `document.title = '• Lamps room'; 1`);
    await lampsUp(page, 1);

    await interruptLampHover('escape');
    await sleep(800);
    check((await dockView())?.height === LAMP_HEIGHT && await dockLowered(page), 'Escape during lamp hover cancels the pending reveal');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => {
      const observer = new MutationObserver((records) => {
        if (records.some((record) => record.attributeName === 'data-out' && (record.target as Element).matches('.lamp'))) {
          document.body.dataset.smokeLampSank = '';
        }
      });
      observer.observe(document.querySelector('.lamps')!, { subtree: true, attributes: true, attributeFilter: ['data-out'] });
    });
    await interruptLampHover('clear');
    await sleep(800);
    check((await dockView()) === null && await dockLowered(page), 'clearing the last unread during lamp hover removes the strip and cancels the reveal');
    check(await page.evaluate(() => !document.body.hasAttribute('data-smoke-lamp-sank')), 'reduced motion removes the last lamp without a sink animation');
    await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' });
    await inPage('streamroom', `document.title = '• Lamps room'; 1`);
    check(await page.locator('.lamp[data-new]').evaluate((lamp) => getComputedStyle(lamp).animationName === 'none'), 'forced colours disable the new lamp animation');
    await page.emulateMedia({ reducedMotion: null, forcedColors: null });
    await lampsUp(page, 1);

    await interruptLampHover('chooser');
    const chooser = await poll(async () => app.windows().find((candidate) => candidate.url().endsWith('/renderer/apps.html')), Boolean, 5000);
    if (!chooser) throw new Error('Choose your apps did not open during lamp hover');
    await sleep(800);
    check((await dockView()) === null, 'Choose your apps removes the strip and keeps the dock down during lamp hover');
    await chooser.locator('#cancel').click();
    const afterChooser = await lampsUp(page, 1);
    check(afterChooser.length === 1 && await dockLowered(page), 'closing Choose your apps leaves no lamp hover holding the dock up', JSON.stringify({
      chooserClosed: chooser.isClosed(), lamps: afterChooser, bounds: await dockView(), frame: await page.evaluate(() => ({ ...document.body.dataset })),
    }));

    const dockNavigated = () => page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame());
    await Promise.all([dockNavigated(), interruptLampHover('reload')]);
    await page.waitForLoadState('domcontentloaded');
    check((await lampsUp(page, 1)).length === 1 && await dockLowered(page), 'reloading the dock during lamp hover restores the strip without revealing the dock');

    // Always show the dock: no lamps.
    await page.evaluate(() => (window as unknown as { kainos: { openBarMenu(): void } }).kainos.openBarMenu());
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
    await clickMenuItem(app, 'Always show the dock');
    const pinned = await poll(() => dockView(), (b) => b?.height === DOCK, 3000);
    await sleep(300);
    const none = await page.evaluate(() => getComputedStyle(document.querySelector('.lamps')!).display === 'none' && !document.body.hasAttribute('data-lamps'));
    check(pinned?.height === DOCK && none, 'with the dock always shown, no lamps are drawn', JSON.stringify(pinned));
    await screenshot(app, 'lamps-pinned-none');

    await page.evaluate(() => window.kainos.openBarMenu());
    await clickMenuItem(app, 'Always show the dock');
    await lampsUp(page, 1);
    await Promise.all([page.waitForEvent('crash'), interruptLampHover('crash')]);
    const crashedBounds = await poll(() => dockView(), (b) => b === null, 3000);
    check(crashedBounds === null, 'a crashed dock renderer drops the lamp strip and its pointer hold');
    await Promise.all([
      dockNavigated(),
      app.evaluate(({ webContents }) => {
        webContents.getAllWebContents().find((c) => c.getURL().endsWith('/renderer/index.html'))!.reload();
      }),
    ]);
    const recovered = await poll(() => dockView(), (b) => b?.height === LAMP_HEIGHT, 5000);
    await sleep(800);
    check(recovered?.height === LAMP_HEIGHT && (await dockView())?.height === LAMP_HEIGHT, 'the dock restores the strip after a renderer crash without reopening');

  } finally {
    smsPhone?.close();
    smsPhone = undefined;
    await shutdown(app);
  }
}

/** The background section, on a profile and a Streamroom stand-in of its own. */
async function withBackgroundProfile(): Promise<void> {
  const quiet = mkdtempSync(join(tmpdir(), 'kainos-smoke-background-'));
  const roomServers: Server[] = [];
  try {
    room = await standInRoom('Streamroom stand-in', roomServers);
    await background(quiet);
  } finally {
    for (const server of roomServers) server.close();
    rmSync(quiet, { recursive: true, force: true });
  }
}

/** Background timings for the background section: seconds instead of a minute and ten minutes. */
const SLEEP_AFTER = 1500;
const HIBERNATE_AFTER = 8000;

/**
 * Services in the background, on short timers: a page out of sight sleeps and still counts
 * unread messages; Proton Mail and Streamroom hibernate by themselves,
 * Streamroom only once its call has ended; Keep running keeps a page drawn; the open tab may
 * sleep at once, and a tab just left only after a while.
 */
async function background(profile: string): Promise<void> {
  const stateFile = join(profile, 'kainos-state.json');
  const saved = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { hibernatedServiceIds?: string[]; awayModes?: Record<string, string> };
  writeFileSync(stateFile, JSON.stringify({ activeServiceId: 'whatsapp', streamroom: { current: room } }));
  bus!.setTrayHost(true);
  const app = await launch(profile, {
    env: { KAINOS_SLEEP_AFTER_MS: String(SLEEP_AFTER), KAINOS_HIBERNATE_AFTER_MS: String(HIBERNATE_AFTER) },
    // A made-up microphone, so Streamroom can hold one open as a call would.
    args: ['--use-fake-device-for-media-stream'],
  });
  /** Runs JavaScript in a service's page, found by its login partition (a hibernated service has none). */
  const inPage = <T>(id: ServiceId, code: string, gesture = false) =>
    app.evaluate(
      ({ webContents, session }, { id, code, gesture }) => {
        const ses = session.fromPartition(`persist:service-${id}`);
        const contents = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === ses && !c.getURL().startsWith('devtools:'));
        return contents ? contents.executeJavaScript(code, gesture) : 'no page';
      },
      { id, code, gesture },
    ) as Promise<T | 'no page'>;
  /**
   * Whether the service's page may sleep out of sight (background throttling on), asked of
   * Electron. The page itself cannot tell here: Playwright keeps every page it drives visible and
   * at full speed. Outside Playwright such a page out of sight reads as hidden, with no animation
   * frames and its timers at once a second, and still gets pushed messages at once
   * (scripts/sleep-check.ts checks that on the packaged app, on Windows too).
   */
  const seen = (id: ServiceId) =>
    app.evaluate(({ webContents, session }, id) => {
      const ses = session.fromPartition(`persist:service-${id}`);
      const contents = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.session === ses);
      return contents ? (contents.getBackgroundThrottling() ? 'may sleep' : 'drawn') : 'no page';
    }, id);
  try {
    const page = await dockPage(app);
    await stubMenusAndDialogs(app);
    for (const id of AWAKE_IDS) await poll(() => status(page, id), (value) => value !== 'loading', 90_000);
    check((await seen('whatsapp')) === 'may sleep', 'the open tab (WhatsApp) may sleep at once, so a hidden, minimised or covered window stops drawing it', await seen('whatsapp'));
    const asleep = await poll(() => seen('discord'), (v) => v === 'may sleep', SLEEP_AFTER + 5000);
    check(asleep === 'may sleep' && (await status(page, 'discord')) === 'ready', 'Discord in the background goes to sleep, and its tab stays awake', `${asleep}, ${await status(page, 'discord')}`);
    await inPage('discord', `document.title = '(4) Discord'; 0`);
    const counted = await poll(() => tabState(page, 'discord'), (v) => v.endsWith(':4'), 5000);
    check(counted.endsWith(':4'), '... and still reports unread messages while asleep', counted);
    check((await seen('messenger')) === 'may sleep', 'Messenger sleeps too (sleep is the default)', await seen('messenger'));

    const protonGone = await poll(() => status(page, 'proton-mail'), (v) => v === 'hibernated', HIBERNATE_AFTER + 10_000);
    check(protonGone === 'hibernated' && (await tabState(page, 'proton-mail')) === 'asleep:', 'Proton Mail hibernates by itself after its time in the background, with a moon on its tab', `${protonGone} ${await tabState(page, 'proton-mail')}`);
    check((await inPage('proton-mail', '1')) === 'no page', '... its page closed', String(await inPage('proton-mail', '1')));
    check(saved().hibernatedServiceIds?.includes('proton-mail') === true, '... and saved as hibernating', JSON.stringify(saved().hibernatedServiceIds));
    check((await status(page, 'whatsapp')) === 'ready' && (await status(page, 'discord')) === 'ready', '... while WhatsApp and Discord, set to sleep, stay running');

    // The In the background submenu: Keep running wakes Discord and keeps it drawn out of sight.
    await revealActiveDock(app, page);
    await rightClickTab(app, page, 'discord');
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Discord', 5000);
    const choices = await submenuLabels(app, 'In the background');
    check(JSON.stringify(choices) === '["Keep running","*Sleep, still notifying","Hibernate after 8 seconds"]', "a website's menu has In the background, with its mode ticked", JSON.stringify(choices));
    await clickMenuItem(app, 'In the background > Keep running');
    check((await poll(() => seen('discord'), (v) => v === 'drawn', 3000)) === 'drawn', 'Keep running wakes Discord and keeps it drawn in the background', await seen('discord'));
    await sleep(SLEEP_AFTER + 1000);
    check((await seen('discord')) === 'drawn' && saved().awayModes?.discord === 'run', '... for good, and the pick is saved', JSON.stringify(saved().awayModes));

    // Streamroom set to hibernate holds a microphone open (a call): it waits until the call ends.
    await activateTab(page, 'streamroom');
    check((await poll(() => status(page, 'streamroom'), (v) => v === 'ready', 60_000)) === 'ready', 'opening Streamroom wakes it');
    const mic = await inPage<string>('streamroom', `navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { window.__call = s; return s.getAudioTracks()[0].readyState; }, (e) => e.name)`, true);
    check(mic === 'live', '... where a page can open the microphone', mic);
    await activateTab(page, 'whatsapp');
    await sleep(HIBERNATE_AFTER + 4000);
    check((await status(page, 'streamroom')) === 'ready' && (await seen('streamroom')) === 'drawn', 'Streamroom in a call stays awake past its time in the background, and is not even put to sleep', `${await status(page, 'streamroom')}, ${await seen('streamroom')}`);
    await inPage('streamroom', `window.__call.getTracks().forEach((t) => t.stop()); 0`);
    const ended = await poll(() => status(page, 'streamroom'), (v) => v === 'hibernated', HIBERNATE_AFTER * 2 + 5000);
    check(ended === 'hibernated', '... and hibernates once the call has ended', String(ended));

    // Opening a tab: the one it replaces stays drawn a while, in case it is opened again.
    await activateTab(page, 'messenger');
    check((await seen('whatsapp')) === 'drawn' && (await seen('messenger')) === 'may sleep', 'opening Messenger keeps WhatsApp, just left, drawn for a while', `${await seen('whatsapp')}, Messenger ${await seen('messenger')}`);
    const left = await poll(() => seen('whatsapp'), (v) => v === 'may sleep', SLEEP_AFTER + 5000);
    check(left === 'may sleep', '... then lets it sleep', left);
  } finally {
    await shutdown(app);
  }
}

/** Whether something accepts TCP connections on this PC's `port` (the phone sync, while Texts is on). */
async function pairTestPhone() {
  if (!await poll(() => listening(syncPort), Boolean, 10_000)) throw Error('Texts never started listening for the fake phone');
  return startPairing(syncPort, 'Pixel 9');
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * First launch on a new profile: Kainos opens on Choose your apps with nothing on and nothing
 * loaded; the choice makes the dock, survives a restart, and can be changed from the dock's menu.
 */
async function welcome(profile: string): Promise<void> {
  const stateFile = join(profile, 'kainos-state.json');
  const saved = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { enabledServiceIds?: string[]; welcomed?: boolean };
  const findPage = (app: ElectronApplication, part: string) => poll(async () => app.windows().find((w) => w.url().includes(part)), Boolean, 20_000);
  const views = (app: ElectronApplication) => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html')).length);
  // The main run ends with no tray host; with none at startup Electron's tray falls back to GTK and crashes off screen.
  bus!.setTrayHost(true);
  let app = await launch(profile);
  try {
    await stubMenusAndDialogs(app);
    const choose = await findPage(app, '/renderer/apps.html');
    check(choose !== undefined, 'first launch opens on Choose your apps');
    const vencord = await app.evaluate(({ session }) => session.fromPartition('persist:service-discord').extensions.getAllExtensions().map((e) => `${e.name} ${e.version}`));
    check(JSON.stringify(vencord) === JSON.stringify([`Vencord Web ${VENCORD_BUILD.version}`]), '... with the pinned Vencord already in Discord, from the app itself with the network blocked', JSON.stringify(vencord));
    if (!choose) return;
    await choose.waitForSelector('.app');
    const first = {
      title: await choose.locator('h1').innerText(),
      cancel: await choose.locator('#cancel').isVisible(),
      start: await choose.locator('#save').isDisabled(),
      status: await choose.locator('#status').innerText(),
      on: await choose.locator('.switch:checked').count(),
    };
    check(JSON.stringify(first) === JSON.stringify({ title: 'Choose your apps', cancel: false, start: true, status: 'Pick at least one app.', on: 0 }), '... with nothing on, no Cancel, and Start waiting for a choice', JSON.stringify(first));
    const names = await choose.locator('.name').allInnerTexts();
    check(JSON.stringify(names) === JSON.stringify(['Texts', 'Proton Mail', 'Discord', 'WhatsApp', 'Messenger', 'Streamroom', 'Gmail', 'Proton Drive', 'Thunderbird']), '... listing every app, Gmail, Proton Drive and Thunderbird included', JSON.stringify(names));
    check((await views(app)) === 2, '... while no service page loads behind it (only the dock and this page)', String(await views(app)));
    check(!(await listening(syncPort)), '... and nothing listens for the phone yet');
    await choose.locator('.app', { hasText: 'Texts' }).click();
    await choose.locator('.app', { hasText: 'Proton Mail' }).click();
    const ready = { button: await choose.locator('#save').innerText(), dock: await choose.locator('#dock .tile').count() };
    check(JSON.stringify(ready) === JSON.stringify({ button: 'Start with 2 tabs', dock: 2 }), 'switching apps on fills the dock preview and names the count on Start', JSON.stringify(ready));
    await choose.screenshot({ path: join(verify, '09-choose-your-apps.png') });
    await choose.locator('#save').click();
    const gone = await poll(async () => choose.isClosed() || !(await choose.locator('#save').isVisible().catch(() => false)), Boolean, 5000);
    check(gone, 'Start closes Choose your apps');
    const dock = await findPage(app, '/renderer/index.html');
    const order = dock ? await poll(() => tabOrder(dock), (o) => o === 'inbox proton-mail', 10_000) : '';
    check(order === 'inbox proton-mail', '... and the dock has exactly the apps chosen', order);
    check(JSON.stringify(saved().enabledServiceIds) === '["inbox","proton-mail"]' && saved().welcomed === true, '... saved as chosen', JSON.stringify(saved()));
    check(await poll(() => listening(syncPort), Boolean, 10_000), 'Texts on starts listening for the phone');
    // The Texts page made after startup still gets its state: it was dead until a restart once.
    const setup = await poll(() => inService<string>(app, 'inbox', 'document.body.innerText').catch(() => ''), (t) => /Connect your phone/.test(t), 15_000);
    check(/Connect your phone/.test(setup), '... and the Texts page, turned on after startup, explains how to connect a phone', setup.slice(0, 80));

    // Later: Choose apps… in the dock options menu, with Cancel, switching Texts off and Messenger on.
    if (dock) {
      await dock.evaluate(() => (window as unknown as { kainos: { openBarMenu(): void } }).kainos.openBarMenu());
      await poll(() => menus(app), (all) => all.length > 0, 5000);
      check(await clickMenuItem(app, 'Choose apps…'), 'the dock options menu has Choose apps…');
      const again = await findPage(app, '/renderer/apps.html');
      if (again) {
        await again.waitForSelector('.app');
        const later = { title: await again.locator('h1').innerText(), cancel: await again.locator('#cancel').isVisible(), on: await again.locator('.switch:checked').count() };
        check(JSON.stringify(later) === JSON.stringify({ title: 'Your apps', cancel: true, on: 2 }), '... which opens Your apps, with the current choice and a Cancel', JSON.stringify(later));
        await again.locator('.app', { hasText: 'Texts' }).click();
        await again.locator('.app', { hasText: 'Messenger' }).click();
        await again.locator('#save').click();
        const changed = await poll(() => tabOrder(dock), (o) => o === 'proton-mail messenger', 10_000);
        check(changed === 'proton-mail messenger', 'saving switches Texts off and Messenger on in the dock', changed);
        check(await dock.locator('#phone').isHidden(), '... with no phone island once Texts is off');
        check(!(await poll(() => listening(syncPort), (on) => !on, 10_000)), '... and nothing listening for the phone any more');
      }
    }
  } finally {
    await shutdown(app);
  }

  app = await launch(profile);
  try {
    const dock = await findPage(app, '/renderer/index.html');
    const order = dock ? await poll(() => tabOrder(dock), (o) => o === 'proton-mail messenger', 20_000) : '';
    check(order === 'proton-mail messenger', 'the next launch keeps the chosen apps and skips the welcome', order);
    check(app.windows().every((w) => !w.url().includes('/renderer/apps.html')), '... with no Choose your apps page');
  } finally {
    await shutdown(app);
  }
}

async function run(profile: string): Promise<void> {
  const stateFile = join(profile, 'kainos-state.json');
  if (process.env.KAINOS_PSS_ONLY === '1') {
    writeFileSync(stateFile, JSON.stringify({ activeServiceId: 'inbox' }));
    const app = await launch(profile);
    try {
      await dockPage(app);
      await sleep(5000);
      const root = app.process().pid!;
      const tree = (pid: number): number[] => {
        const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
        return [pid, ...children.flatMap(tree)];
      };
      const samples = [];
      for (let i = 0; i < 3; i++) {
        samples.push(tree(root).map((pid) => ({ pid, pssKiB: Number(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m)![1]) })));
        await sleep(1000);
      }
      console.log('PSS', JSON.stringify({ samples, totalsKiB: samples.map((sample) => sample.reduce((total, process) => total + process.pssKiB, 0)) }));
    } finally { await shutdown(app); }
    return;
  }
  // Saved state from a "previous session" of older versions: WhatsApp was open, Discord was
  // muted, the side bar sat on the right, auto-hidden, and the dock's services on the right.
  // Streamroom points at the stand-in server, as if the user had added it from its menu.
  writeFileSync(stateFile, JSON.stringify({ activeServiceId: 'whatsapp', mutedServiceIds: ['discord'], barSide: 'right', barAutoHide: true, dockAlign: 'end', streamroom: { current: room } }));

  let app = await launch(profile);
  let quitByKey = false;
  try {
    const page = await dockPage(app);
    await stubMenusAndDialogs(app);
    check((await activeIndex(page)) === nth('whatsapp'), 'restores the last active service (WhatsApp)');
    check((await tab(page, 'discord').getAttribute('data-muted')) !== null, 'restores muted state (Discord)');
    if ((await status(page, 'whatsapp')) === 'loading') {
      const [w, h] = await contentSize(app);
      const cover = await dockBounds(app);
      check(cover?.y === 0 && cover.height === h && cover.width === w, 'while the active service loads, the dock page covers the whole window to say so', JSON.stringify(cover));
      await screenshot(app, '01-loading-light');
    }

    // Every service loads at startup, the ones not on screen too, except Streamroom, which
    // starts hibernated (checked with its own section below).
    for (const id of AWAKE_IDS) {
      const final = await poll(() => status(page, id), (value) => value !== 'loading', 90_000);
      check(final === 'ready', `${id} loads at startup`, `status ${final}`);
    }
    const startupFocus = await poll(() => serviceFocused(app, 'whatsapp'), Boolean, 3000);
    if (startupFocus) check(true, 'the active service (WhatsApp) has keyboard focus once it is ready');
    else skip('the active service has keyboard focus once it is ready', 'the off-screen window never reports focus, so the app waits for it');

    for (const id of AWAKE_IDS) {
      const ua = await inService<string>(app, id, 'navigator.userAgent');
      check(/Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/.test(ua) && !/Electron|Kainos/i.test(ua), `${id} sees a plain Chrome user agent`, ua);
    }

    // Signed-out screens. Ctrl+1 / Ctrl+2 exercise the shortcut, WhatsApp uses a click.
    // These read each site's own markup, so a miss is a warning, not a Kainos failure.
    check((await pressShortcut(app, page, 'whatsapp', digit('proton-mail'))) === nth('proton-mail'), `Ctrl+${digit('proton-mail')} inside WhatsApp switches to Proton Mail`);
    const proton = await poll(
      () => inService<boolean>(app, 'proton-mail', `location.host === 'account.proton.me' && !!document.querySelector('#username')`),
      Boolean,
      45_000,
    );
    live(proton, 'Proton Mail reaches its sign-in page on account.proton.me (live site)', await serviceUrl(app, 'proton-mail'));
    await sleep(2000);
    await screenshot(app, '02-proton-signin');

    check((await pressShortcut(app, page, 'dock', digit('discord'))) === nth('discord'), `Ctrl+${digit('discord')} in the dock switches to Discord`);
    const discord = await poll(
      () => inService<boolean>(app, 'discord', `location.pathname.startsWith('/login') && !!document.querySelector('input[name="email"]')`),
      Boolean,
      45_000,
    );
    live(discord, 'Discord reaches its login page (live site)', await serviceUrl(app, 'discord'));
    await sleep(2000);
    await screenshot(app, '03-discord-login');

    // The dock hides until the pointer reaches the bottom edge, then slides up over the page.
    check(await lowerDock(app, 'discord'), 'the dock hides once the pointer is up in the page');
    {
      const [w, h] = await contentSize(app);
      const view = await viewBounds(app, 'discord');
      check(JSON.stringify(view) === JSON.stringify({ x: 0, y: 0, width: w, height: h }), 'with the dock hidden, the page fills the whole window', JSON.stringify(view));
      for (const type of ['mousemove', 'mouseout']) {
        await inService(app, 'discord', `document.dispatchEvent(new MouseEvent('${type}', { bubbles: true, clientX: innerWidth / 3, clientY: innerHeight - 1, relatedTarget: null }))`);
        await sleep(350);
        check((await dockBounds(app)) === null, `a synthetic ${type} cannot reveal the dock`);
      }
      await pointer(app, 'discord', 'mouseMove', w / 2, h - 1);
      await sleep(60);
      check((await dockBounds(app)) === null, 'the dock waits a moment at the edge, so passing by does not flash it');
      await pointer(app, 'discord', 'mouseMove', w / 2, h - 30);
      await sleep(400);
      check((await dockBounds(app)) === null, 'overshooting the edge on the way to a message box does not bring the dock up');
      const shown = await revealDock(app, page, 'discord');
      const group = await page.evaluate(() => document.querySelector('#group')!.getBoundingClientRect().toJSON() as DOMRect);
      check(
        shown !== null && shown.y + shown.height === h && shown.height === Math.ceil(group.height) + FLOAT.margin + FLOAT.bottom && shown.width === Math.ceil(group.width) + 2 * FLOAT.margin && shown.width < w,
        'the pointer at the bottom edge brings the dock up: a view no bigger than the islands and their shadow, at the bottom',
        `${JSON.stringify(shown)} for a ${group.width}×${group.height} group in ${w}x${h}`,
      );
      check(Math.abs((await groupCentre(app, page)) - w / 2) <= 1, 'the services and the phone sit together in the middle of the window', `${await groupCentre(app, page)} of ${w}`);
      check(JSON.stringify(await viewBounds(app, 'discord')) === JSON.stringify({ x: 0, y: 0, width: w, height: h }), '... over the page, which keeps the whole window');
      await pointer(app, 'discord', 'mouseMove', w / 3, h - 20);
      await sleep(700);
      check((await dockBounds(app)) !== null, 'it stays while the pointer is beside it near the bottom');
      check(await lowerDock(app, 'discord'), 'it slides away once the pointer goes up into the page');
      await revealDock(app, page, 'discord');
      await pointer(app, 'discord', 'mouseMove', w / 2, h / 2);
      await inService(app, 'discord', `
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: innerWidth / 3, clientY: innerHeight - 1 }));
        document.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, clientX: innerWidth / 3, clientY: innerHeight - 1, relatedTarget: null }));
      `);
      check((await poll(() => dockBounds(app), (b) => b === null, 3000)) === null, 'synthetic edge events cannot hold the dock shown');
      // A tiled window with gaps (Hyprland): the pointer slammed down ends outside the window.
      await pointer(app, 'discord', 'mouseMove', w / 2, h - 12);
      await pointer(app, 'discord', 'mouseLeave', w / 2, h - 12);
      check((await poll(() => dockBounds(app), (b) => b !== null, 3000)) !== null, 'leaving the window through its bottom edge brings the dock up too');
      check(await lowerDock(app, 'discord'), '... and coming back up into the page sends it away');
    }
    // B already reported away. A reports edge, then switching back to B must drop A's hold.
    await pressShortcut(app, page, 'discord', digit('inbox'));
    check(await lowerDock(app, 'inbox'), 'Texts reports away before the service-switch regression');
    await pressShortcut(app, page, 'inbox', digit('discord'));
    await revealDock(app, page, 'discord');
    await pressShortcut(app, page, 'discord', digit('inbox'));
    check((await poll(() => dockBounds(app), (b) => b === null, 3000)) === null, 'switching from Discord at the edge to Texts last away hides the dock after the delay');
    check((await revealDock(app, page, 'inbox')) !== null, 'the newly active Texts preload reports trusted edge movement again');
    await pressShortcut(app, page, 'inbox', digit('discord'));
    check(await lowerDock(app, 'discord'), 'switching back clears Texts pointer state too');
    await revealDock(app, page, 'discord');
    await clickTab(app, page, 'whatsapp');
    check((await activeIndex(page)) === nth('whatsapp'), 'clicking the WhatsApp tab switches to it');
    const whatsappText = await poll(
      () => inService<string>(app, 'whatsapp', `document.querySelector('canvas') ? 'QR ' + document.body.innerText : document.body.innerText`),
      (text) => text.startsWith('QR '),
      60_000,
    );
    const unsupported = /update (your )?(browser|chrome)|works with google chrome|browser (is not|isn't) supported|unsupported browser/i.test(whatsappText);
    check(!unsupported, 'WhatsApp does not show its unsupported-browser page', whatsappText.slice(0, 160).replace(/\s+/g, ' '));
    live(whatsappText.startsWith('QR '), 'WhatsApp shows its QR link screen (live site)');
    await sleep(2000);
    await screenshot(app, '04-whatsapp-qr');

    check((await pressShortcut(app, page, 'whatsapp', digit('messenger'))) === nth('messenger'), `Ctrl+${digit('messenger')} switches to Messenger`);
    const messenger = await poll(
      () => inService<boolean>(app, 'messenger', `!!document.querySelector('input[name="email"], input#email') && !!document.querySelector('input[type="password"]')`),
      Boolean,
      45_000,
    );
    live(messenger, 'Messenger reaches its sign-in form (live site)', await serviceUrl(app, 'messenger'));
    await sleep(2000);
    await screenshot(app, '04b-messenger-signin');

    check((await pressShortcut(app, page, 'dock', digit('inbox'))) === nth('inbox'), `Ctrl+${digit('inbox')} switches to the Inbox`);
    // SMS: the phone's texts arrive from the Kainos phone app (a fake one here) over TLS.
    const smsText = () => inService<string>(app, 'inbox', 'document.body.innerText');
    check(/Connect your phone/.test(await poll(smsText, (t) => /Connect your phone/.test(t), 10_000)), 'with no phone paired, SMS explains how to connect one');
    await screenshot(app, '04c-sms-setup');
    for (const name of THEME_NAMES) {
      await pickTheme(app, page, name);
      await poll(() => themeAttributes(app, page), (t) => t === `dock ${themeId(name)}, texts ${themeId(name)}`, 3000);
      await measureContrast(`${name}: the Texts setup screen`, () => inService<Measured[]>(app, 'inbox', CONTRAST_WALK));
    }
    await pickTheme(app, page, 'Match system');
    const pairing = await pairTestPhone();
    const shownCode = `${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}`;
    check((await poll(smsText, (t) => t.includes(shownCode), 5000)).includes(shownCode), 'a phone asking to pair shows the same code on the PC', shownCode);
    await screenshot(app, '04d-sms-pairing');
    await inService(app, 'inbox', `document.querySelector('.primary').click(); 1`, true);
    check((await poll(smsText, (t) => /waiting for the phone/i.test(t), 5000)).match(/waiting for the phone/i) !== null, 'after Connect, the PC waits for the phone to confirm the code too');
    pairing.confirm();
    const { deviceId } = await pairing.paired();
    smsPhone = await connectPaired(syncPort, deviceId);
    check(true, 'with the code confirmed on both screens, the phone is paired and signs in with its own certificate');
    const smsNotified = nextAppEvent<{ serviceId: string; muted: boolean; shown: boolean }>(app, 'kainos-notification');
    const hourAgo = Date.now() - 3_600_000;
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:garage', 'Garage Delaunay', [{ id: 'g1', text: 'Your car is ready. We close at 18:30.', timeMs: hourAgo }]) });
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:mum', 'Mum', [{ id: 'm1', text: 'Dinner on Sunday?', timeMs: Date.now() }]) });
    const notified = await smsNotified;
    check(notified.serviceId === 'inbox' && notified.shown, 'a new text raises a desktop notification', JSON.stringify(notified));
    check((await poll(() => tabState(page, 'inbox'), (t) => t === 'count:2', 5000)) === 'count:2', 'the Texts tab counts unread texts');
    const phoneIsland = await poll(() => page.locator('#phone').innerText(), (t) => /Pixel 9/.test(t) && /\bconnected/.test(t), 5000);
    check(/Pixel 9\s*connected/.test(phoneIsland), "the dock's phone island names the phone and says it is connected", phoneIsland.replace(/\s+/g, ' '));
    // Protocol 7: the phone sends its battery, and the reading takes the place of "connected".
    smsPhone.send({ t: 'battery', level: 82, charging: true });
    const charging = await poll(() => page.locator('#phone').innerText(), (t) => /82%/.test(t), 5000);
    const chargingLabel = await page.locator('#phone').getAttribute('aria-label');
    check(
      /Pixel 9\s*82%/.test(charging) && (await page.locator('#phone .battery[data-charging] .bolt').count()) === 1 && chargingLabel === 'Pixel 9, connected, battery 82%, charging. Phone options',
      "the phone island shows the phone's battery, charging, and says it in words",
      `${charging.replace(/\s+/g, ' ')} | ${chargingLabel}`,
    );
    await screenshot(app, '04e-phone-battery-charging');
    smsPhone.send({ t: 'battery', level: 12, charging: false });
    await poll(() => page.locator('#phone').innerText(), (t) => /12%/.test(t), 5000);
    const low = await page.locator('#phone .battery').evaluate((node) => ({
      low: node.hasAttribute('data-low'),
      color: getComputedStyle(node).color,
      alert: getComputedStyle(document.body).getPropertyValue('--alert').trim(),
      fill: (node.querySelector('rect')?.getAttribute('width') ?? ''),
    }));
    const alertRgb = low.alert.replace(/^#(..)(..)(..)$/, (_, r: string, g: string, b: string) => `rgb(${[r, g, b].map((h) => parseInt(h, 16)).join(', ')})`);
    check(low.low && low.color === alertRgb && low.fill === '1.44', 'a low battery that is not charging shows in the alert colour, its glyph filled to the level', JSON.stringify(low));
    await screenshot(app, '04e-phone-battery-low');
    await sleep(500);
    await screenshot(app, '04e-sms-inbox');
    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:garage"]').click(); 1`, true);
    check((await smsPhone.next('read')).key === 'sms|0|s:garage', 'opening a conversation marks it read on the phone');
    await inService(app, 'inbox', `(() => { const t = document.querySelector('textarea'); t.value = 'Coming at 18:00'; t.dispatchEvent(new Event('input')); t.form.requestSubmit(); return 1; })()`, true);
    const reply = await smsPhone.next('reply');
    check(reply.key === 'sms|0|s:garage' && reply.text === 'Coming at 18:00', 'a reply typed on the PC reaches the phone', JSON.stringify(reply));
    smsPhone.send({ t: 'replyResult', id: reply.id, ok: true, error: null });
    smsPhone.send({
      t: 'conversation',
      conversation: conversation('sms|0|s:garage', 'Garage Delaunay', [
        { id: 'g1', text: 'Your car is ready. We close at 18:30.', timeMs: hourAgo },
        { id: 'g2', text: 'Coming at 18:00', timeMs: Date.now(), outgoing: true },
      ], 0),
    });
    check((await poll(smsText, (t) => t.includes('Coming at 18:00'), 5000)).includes('Coming at 18:00'), 'the sent reply shows in the thread');

    // Share and clipboard (protocol 6). Off screen there is no Wayland, so the app polls Electron's clipboard.
    const sharedLink = nextAppEvent<string>(app, 'kainos-external');
    smsPhone.send({ t: 'shareText', text: ' https://example.com/watch?v=42\n' });
    check((await sharedLink) === 'https://example.com/watch?v=42', 'a link shared from the phone opens as any link does');
    // Only clips from here on count: copying a code on the Texts page sends one too.
    smsPhone.frames.splice(0, Infinity, ...smsPhone.frames.filter((frame) => frame.t !== 'clip'));
    smsPhone.send({ t: 'clip', text: 'Code 4821 from the phone' });
    const pcClipboard = await poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), (text) => text === 'Code 4821 from the phone', 5000);
    check(pcClipboard === 'Code 4821 from the phone', "the phone's clipboard text lands on the PC's clipboard", pcClipboard);
    await sleep(1500);
    check(!smsPhone.frames.some((frame) => frame.t === 'clip'), '... and is not sent back to the phone');
    await page.locator('#phone').dispatchEvent('click');
    const phonePanel = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/panel.html')), Boolean, 5000);
    if (!phonePanel) throw Error('Missing phone controls');
    await phonePanel.locator('[data-id=clipboard]').click();
    await phonePanel.waitForSelector('[data-id=clipboard][aria-checked=true]');
    await phonePanel.keyboard.down('Escape');
    await app.evaluate(({ clipboard }) => clipboard.writeText('Copied on the PC'));
    const phoneClip = await smsPhone.next('clip', 5000);
    check(phoneClip.text === 'Copied on the PC', 'text copied on the PC reaches the phone', JSON.stringify(phoneClip));
    const pass = Buffer.from('%PDF-1.4 boarding pass');
    smsPhone.sendAll([
      { t: 'fileOffer', id: 'smoke-f1', name: 'Boarding pass.pdf', size: pass.length, mime: 'application/pdf' },
      { t: 'fileChunk', id: 'smoke-f1', data: pass.toString('base64') },
      { t: 'fileEnd', id: 'smoke-f1' },
    ]);
    const fileResult = await smsPhone.next('fileResult');
    const saved = join(profile, 'Downloads', 'Boarding pass.pdf');
    check(fileResult.ok && readFileSync(saved).equals(pass), 'a file shared from the phone lands in Downloads, byte for byte', JSON.stringify(fileResult));
    await lowerDock(app, 'inbox');
    await menuInLoweredDock(app, page, page.locator('#phone'));
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Open Texts', 5000);
    const linkedItems = await menuItems(app);
    check(JSON.stringify(linkedItems) === '["Open Texts","Ring phone","Send files to phone…","Browse phone files…","Connect another phone…","Forget Pixel 9…"]', 'with the phone connected, its menu offers Ring phone, Send files to phone… and Browse phone files…', JSON.stringify(linkedItems));
    await clickMenuItem(app, 'Ring phone');
    check(typeof (await smsPhone.next('ring', 5000)).id === 'string', 'Ring phone rings the phone');
    smsPhone.answerRings = false;
    const ringNotesBefore = bus?.notifications.length ?? 0;
    const menusBefore = (await menus(app)).length;
    await menuInLoweredDock(app, page, page.locator('#phone'));
    await poll(() => menus(app), (all) => all.length > menusBefore, 5000);
    await clickMenuItem(app, 'Ring phone');
    const refusedRing = await smsPhone.next('ring', 5000);
    smsPhone.send({ t: 'replyResult', id: refusedRing.id, ok: false, error: 'no alarm sound' });
    const ringNote = await poll(async () => bus?.notifications.slice(ringNotesBefore).find((n) => n.summary === 'Pixel 9 did not ring'), Boolean, 5000);
    check(ringNote?.body === 'No alarm sound.', 'a ring the phone refused shows the way other phone failures do', JSON.stringify(ringNote));
    smsPhone.answerRings = true;

    // Phone files: the phone shares DCIM; the window lists it, opens folders, pages a big one, and
    // downloads a photo into the folder for phone files.
    const phonePhoto = Buffer.from('JPEG bytes of a photo taken on the phone');
    const manyFiles: readonly FakeNode[] = Array.from({ length: 501 }, (_, i) => ({
      name: `note-${String(i).padStart(3, '0')}.txt`, dir: false, data: Buffer.from(String(i)),
    }));
    const fakeFolders = (many = manyFiles): readonly FakeNode[] => [
      {
        name: 'DCIM',
        dir: true,
        children: [
          { name: 'Camera', dir: true, children: [{ name: 'IMG_2026 été.jpg', dir: false, data: phonePhoto, mime: 'image/jpeg' }] },
          { name: 'Many', dir: true, children: many },
        ],
      },
    ];
    smsPhone.share(fakeFolders());
    const filesMenusBefore = (await menus(app)).length;
    await menuInLoweredDock(app, page, page.locator('#phone'));
    await poll(() => menus(app), (all) => all.length > filesMenusBefore, 5000);
    await clickMenuItem(app, 'Browse phone files…');
    const filesWindow = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/phone-files.html')), Boolean, 10_000);
    check(filesWindow !== undefined, 'Browse phone files… opens the Phone files window');
    if (filesWindow) {
      const files = filesWindow;
      const rows = () => files.evaluate(() => [...document.querySelectorAll('.row .title')].map((node) => node.textContent ?? ''));
      const heading = () => files.evaluate(() => document.querySelector('#current')?.textContent ?? '');
      const listed = async (names: string[]) => JSON.stringify(await poll(rows, (now) => JSON.stringify(now) === JSON.stringify(names), 5000));
      const top = await listed(['DCIM']);
      check(top === '["DCIM"]' && (await heading()) === 'Shared folders', 'the window lists the folder the phone shares', top);
      await files.locator('.row').first().click();
      const dcim = await listed(['Camera', 'Many']);
      check(dcim === '["Camera","Many"]' && (await heading()) === 'DCIM', 'clicking a shared folder opens it, folders first', `${await heading()}: ${dcim}`);
      await files.locator('.row', { hasText: 'Many' }).click();
      const range = () => files.locator('#range').innerText();
      const firstPage = await poll(range, (t) => /^Showing 1–500 of 501$/.test(t), 5000);
      check(/^Showing 1–500 of 501$/.test(firstPage) && (await rows()).length === 500, 'a folder of 501 files shows the first 500, and says so', firstPage);
      const capsLockSelection = await files.evaluate(() => {
        const main = document.querySelector('main')!;
        document.querySelector<HTMLElement>('.row')?.focus({ preventScroll: true });
        main.scrollTop = 1400;
        const before = main.scrollTop;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, cancelable: true }));
        const selected = document.querySelectorAll('.row[aria-selected="true"]').length;
        const after = main.scrollTop;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        return { before, after, selected };
      });
      check(capsLockSelection.selected === 500, 'Ctrl+A still selects the page with Caps Lock on', JSON.stringify(capsLockSelection));
      check(capsLockSelection.before > 0 && capsLockSelection.before === capsLockSelection.after, 'redrawing the rows keeps the scroll position');

      smsPhone.share(fakeFolders(manyFiles.slice(0, 499)));
      await files.click('#next');
      const shrunkPage = await poll(range, (t) => t === '499 items', 5000);
      check(shrunkPage === '499 items' && (await rows()).length === 499, 'a vanished last page returns to the last page that still exists', shrunkPage);
      smsPhone.share(fakeFolders());
      await files.keyboard.press('Backspace');
      await listed(['Camera', 'Many']);
      await files.locator('.row', { hasText: 'Many' }).click();
      await poll(range, (t) => /^Showing 1–500 of 501$/.test(t), 5000);
      await files.click('#next');
      const secondPage = await poll(range, (t) => /^Showing 501–501 of 501$/.test(t), 5000);
      check(/^Showing 501–501 of 501$/.test(secondPage) && JSON.stringify(await rows()) === '["note-500.txt"]', 'Next shows the rest', secondPage);
      await files.keyboard.press('Backspace');
      await listed(['Camera', 'Many']);
      const landed = await poll(() => files.evaluate(() => document.activeElement?.querySelector('.title')?.textContent ?? ''), (t) => t === 'Many', 3000);
      check(landed === 'Many', 'Backspace goes back up, onto the folder it came from', landed);
      await files.keyboard.press('ArrowUp');
      await files.keyboard.press('Enter');
      const camera = await listed(['IMG_2026 été.jpg']);
      check(camera === '["IMG_2026 été.jpg"]' && (await heading()) === 'Camera', 'Enter opens the folder with focus', camera);
      await files.locator('.row').first().click();
      check((await files.locator('#download').innerText()) === 'Download 1 file', 'clicking a file picks it for Download', await files.locator('#download').innerText());
      await files.click('#download');
      const saved = await poll(() => files.locator('.row .state').first().innerText().catch(() => ''), (t) => t.startsWith('Saved'), 10_000);
      const landedFile = join(profile, 'Downloads', 'IMG_2026 été.jpg');
      const bytes = (() => {
        try {
          return readFileSync(landedFile);
        } catch {
          return undefined;
        }
      })();
      check(saved.startsWith('Saved') && bytes?.equals(phonePhoto) === true, 'Download brings the photo into the folder for phone files, byte for byte, and the row says Saved', saved.replace(/\s+/g, ' '));
      await files.locator('.row').first().click();
      for (const name of THEME_NAMES) {
        await pickTheme(app, page, name);
        await poll(() => files.evaluate(() => document.documentElement.dataset.theme ?? 'none'), (t) => t === themeId(name), 3000);
        await measureContrast(`${name}: the Phone files window`, async () => (await files.evaluate(CONTRAST_WALK)) as Measured[]);
        await files.screenshot({ path: join(verify, `04f-phone-files-${themeId(name)}.png`) });
      }
      await pickTheme(app, page, 'Match system');
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/phone-files.html'))?.minimize());
      const reopenMenuCount = (await menus(app)).length;
      await menuInLoweredDock(app, page, page.locator('#phone'));
      await poll(() => menus(app), (all) => all.length > reopenMenuCount, 5000);
      await clickMenuItem(app, 'Browse phone files…');
      const restored = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
        .find((w) => w.webContents.getURL().endsWith('/renderer/phone-files.html'))?.isMinimized() === false);
      check(restored, 'opening Phone files again restores the minimized window');

      smsPhone.share(undefined);
      smsPhone.frames.splice(0, smsPhone.frames.length, ...smsPhone.frames.filter((frame) => frame.t !== 'fetch'));
      await files.click('#download');
      const pending = await smsPhone.next('fetch');
      smsPhone.send({ t: 'replyResult', id: pending.id, ok: true, error: null });
      smsPhone.close();
      await poll(() => files.locator('#empty-title').innerText(), (t) => t.includes("isn't connected"), 5000);
      const awayPrevented = await files.evaluate(() => !window.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, cancelable: true })));
      check(!awayPrevented && await files.locator('#download').isDisabled(), 'the file window leaves Ctrl+A alone and disables downloads while the phone is away');
      smsPhone = await connectPaired(syncPort, deviceId);
      smsPhone.send({ t: 'battery', level: 12, charging: false });
      smsPhone.share(fakeFolders());
      const interrupted = await poll(() => files.locator('.row .state').first().innerText().catch(() => ''), (t) => t.includes('phone disconnected'), 5000);
      check(interrupted.includes('phone disconnected'), 'an acknowledged download reports link loss when the phone comes back', interrupted);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/phone-files.html'))?.close());
      await poll(async () => files.isClosed(), Boolean, 5000);
    }
    smsPhone.share(undefined);
    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:mum"]').click(); 1`, true);
    await smsPhone.next('read');
    check((await poll(() => tabState(page, 'inbox'), (t) => t === ':', 5000)) === ':', 'reading every text clears the Texts count');
    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:garage"]').click(); 1`, true);
    // A picture message: the view asks the phone for the picture when it shows it.
    const withPicture = conversation('sms|0|s:garage', 'Garage Delaunay', [
      { id: 'g1', text: 'Your car is ready. We close at 18:30.', timeMs: hourAgo },
      { id: 'g2', text: 'Coming at 18:00', timeMs: Date.now() - 60_000, outgoing: true },
      { id: 'g3', text: 'The new tyres', timeMs: Date.now() },
    ], 0);
    smsPhone.send({ t: 'conversation', conversation: { ...withPicture, messages: withPicture.messages.map((m) => (m.id === 'g3' ? { ...m, media: 'image', image: 'mms-part:1' } : m)) } });
    const asked = await smsPhone.next('getImage');
    smsPhone.send({ t: 'image', id: asked.id, mime: 'image/jpeg', data: markPng(240, false).toString('base64'), error: null });
    const pictureShown = await poll(() => inService<boolean>(app, 'inbox', `!!document.querySelector('.bubble-image')?.src?.startsWith('kainos-image://') && document.querySelector('.bubble-image').naturalWidth > 0`), Boolean, 5000);
    check(pictureShown && asked.id === 'mms-part:1', 'a picture in a text is fetched from the phone and shown in the thread');
    await sleep(500);
    await screenshot(app, '04f-sms-thread');
    await inService(app, 'inbox', `document.querySelector('.bubble-image').click(); 1`, true);
    check(await poll(() => inService<boolean>(app, 'inbox', `!!document.querySelector('dialog.lightbox[open] img')`), Boolean, 3000), 'clicking a picture opens it full size');
    await sleep(300);
    await screenshot(app, '04g-sms-picture');
    check((await inService<string>(app, 'inbox', `document.querySelector('dialog.lightbox img').src`)).startsWith('kainos-image://'), 'the full-size picture is the same picture URL, not a copy of its bytes');
    await inService(app, 'inbox', `document.querySelector('dialog.lightbox').close(); 1`, true);
    const gallery = conversation('sms|0|s:garage', 'Garage Delaunay', Array.from({ length: 80 }, (_, i) => ({ id: `lazy-${i}`, text: `Picture ${i}`, timeMs: hourAgo + i })), 0);
    smsPhone.send({ t: 'conversation', conversation: { ...gallery, messages: gallery.messages.map((m, i) => ({ ...m, media: 'image', image: `lazy:${i}` })) } });
    await poll(() => inService<number>(app, 'inbox', `document.querySelectorAll('.bubble-image').length`), count => count === 80, 5000);
    await sleep(1500);
    const initiallyRequested = smsPhone.frames.filter(frame => frame.t === 'getImage' && frame.id.startsWith('lazy:')).length;
    check(initiallyRequested > 0 && initiallyRequested < 40, 'a long picture thread fetches only pictures near the viewport at first', `${initiallyRequested}/80`);
    for (let i = 79; i >= 0; i -= 2) {
      await inService(app, 'inbox', `document.querySelectorAll('.bubble-image')[${i}].scrollIntoView(); 1`);
      await sleep(60);
    }
    await sleep(1000);
    const afterScrolling = smsPhone.frames.filter(frame => frame.t === 'getImage' && frame.id.startsWith('lazy:')).length;
    check(afterScrolling === 80, 'scrolling the picture thread fetches the remaining pictures', `${afterScrolling}/80`);
    smsPhone.send({ t: 'conversation', conversation: withPicture });
    await poll(() => inService<number>(app, 'inbox', `document.querySelectorAll('.bubble-image').length`), count => count === 0, 5000);
    // Pictures are the inbox's alone: a website can neither load nor fetch one.
    const websiteTries = await inService<string>(
      app,
      'whatsapp',
      `(async () => {
        const url = 'kainos-image://picture/mms-part%3A1';
        const img = await new Promise((done) => { const i = new Image(); i.onload = () => done('loaded'); i.onerror = () => done('refused'); i.src = url; });
        const got = await fetch(url).then(() => 'fetched', () => 'refused');
        return img + ' ' + got;
      })()`,
    );
    const handledIn = await app.evaluate(({ BaseWindow }) =>
      (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html')) as Electron.WebContentsView[]).slice(0, 5).map((view) => view.webContents.session.protocol.isProtocolHandled('kainos-image')),
    );
    check(websiteTries === 'refused refused' && JSON.stringify(handledIn) === JSON.stringify([true, false, false, false, false]), 'a website cannot read the inbox pictures (only the inbox session serves kainos-image:)', `${websiteTries}; handled ${JSON.stringify(handledIn)}`);
    // Search previews the newest matching message with <mark> and jumps to that bubble on open.
    const longHistory = conversation(
      'sms|0|s:garage',
      'Garage Delaunay',
      [
        ...Array.from({ length: 5 }, (_, i) => ({ id: `g-pre-${i}`, text: `Earlier check-in note ${i + 1}.`, timeMs: hourAgo - (40 - i) * 60_000 })),
        { id: 'g-old-tyres', text: 'We fitted the winter tyres and balanced all four wheels.', timeMs: hourAgo - 35 * 60_000 },
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `g-post-${i}`,
          text: `Follow-up workshop update ${i + 1}.`,
          timeMs: hourAgo - (34 - i) * 60_000,
          outgoing: i % 3 === 0,
        })),
        { id: 'g-latest', text: 'Thanks, see you soon!', timeMs: Date.now() - 10_000, outgoing: true },
      ],
      0,
    );
    smsPhone.send({ t: 'conversation', conversation: longHistory });
    await poll(() => inService<boolean>(app, 'inbox', `!!document.querySelector('.bubble[data-message-id="g-latest"]')`), Boolean, 5000);
    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:mum"]').click(); 1`, true);
    await poll(() => inService<string>(app, 'inbox', `document.querySelector('.thread-head h1')?.textContent ?? ''`), (t) => t === 'Mum', 3000);

    await inService(app, 'inbox', `(() => { const f = document.querySelector('.search input'); f.value = 'tyres'; f.dispatchEvent(new Event('input')); return 1; })()`, true);
    const found = await poll(() => inService<string[]>(app, 'inbox', `[...document.querySelectorAll('.row .row-title')].map((t) => t.textContent)`), (t) => t.length === 1, 3000);
    const searchRow = await inService<{ text: string; marks: string[] }>(
      app,
      'inbox',
      `(() => {
        const preview = document.querySelector('.row[data-key="sms|0|s:garage"] .row-text');
        return { text: preview?.textContent ?? '', marks: [...(preview?.querySelectorAll('mark.match') ?? [])].map((m) => m.textContent ?? '') };
      })()`,
    );
    check(
      found.length === 1 && found[0] === 'Garage Delaunay' && searchRow.text.includes('winter tyres') && !searchRow.text.includes('Thanks') && JSON.stringify(searchRow.marks) === '["tyres"]',
      'search finds a conversation by an older message, previews it instead of the latest, and highlights the match with <mark>',
      `${JSON.stringify(found)} | ${JSON.stringify(searchRow)}`,
    );
    await measureContrast('Texts search result preview', () => inService<Measured[]>(app, 'inbox', CONTRAST_WALK));
    await screenshot(app, '04g2-sms-search-result');

    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:garage"]').click(); 1`, true);
    const jumped = await poll(
      () =>
        inService<{ open: boolean; inView: boolean; aboveBottom: boolean; highlighted: boolean; scrollTop: number; maxScroll: number }>(
          app,
          'inbox',
          `(() => {
            const list = document.querySelector('.bubbles');
            const bubble = document.querySelector('.bubble[data-message-id="g-old-tyres"]');
            if (!list || !bubble) return { open: false, inView: false, aboveBottom: false, highlighted: false, scrollTop: 0, maxScroll: 0 };
            const lr = list.getBoundingClientRect();
            const br = bubble.getBoundingClientRect();
            const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
            return {
              open: document.querySelector('.thread-head h1')?.textContent === 'Garage Delaunay',
              inView: br.top >= lr.top - 1 && br.bottom <= lr.bottom + 1,
              aboveBottom: maxScroll - list.scrollTop > 100,
              highlighted: bubble.hasAttribute('data-found'),
              scrollTop: Math.round(list.scrollTop),
              maxScroll: Math.round(maxScroll),
            };
          })()`,
        ),
      (state) => state.open && state.inView && state.highlighted,
      3000,
    );
    check(
      jumped.open && jumped.inView && jumped.aboveBottom && jumped.highlighted,
      'opening a search result scrolls to the matching older bubble and briefly highlights it',
      JSON.stringify(jumped),
    );
    await screenshot(app, '04g3-sms-search-jump');
    const faded = await poll(() => inService<boolean>(app, 'inbox', `!document.querySelector('.bubble[data-found]')`), Boolean, 4000);
    check(faded, 'the search-jump bubble highlight clears after a moment');

    // A name match marks the title and keeps the latest-message preview. Normal opens still land at the bottom.
    await inService(app, 'inbox', `(() => { const f = document.querySelector('.search input'); f.value = 'Garage'; f.dispatchEvent(new Event('input')); return 1; })()`, true);
    const nameMatch = await inService<{ text: string; marks: number; titleMatch: string }>(
      app,
      'inbox',
      `(() => {
        const preview = document.querySelector('.row[data-key="sms|0|s:garage"] .row-text');
        const titleMark = document.querySelector('.row[data-key="sms|0|s:garage"] .row-title mark.match');
        return { text: preview?.textContent ?? '', marks: preview?.querySelectorAll('mark').length ?? 0, titleMatch: titleMark?.textContent ?? '' };
      })()`,
    );
    check(nameMatch.text === 'You: Thanks, see you soon!' && nameMatch.marks === 0 && nameMatch.titleMatch === 'Garage', "a name match highlights the title and keeps the latest preview", JSON.stringify(nameMatch));
    await inService(app, 'inbox', `(() => { const f = document.querySelector('.search input'); f.value = ''; f.dispatchEvent(new Event('input')); return 1; })()`, true);
    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:mum"]').click(); 1`, true);
    await poll(() => inService<string>(app, 'inbox', `document.querySelector('.thread-head h1')?.textContent ?? ''`), (t) => t === 'Mum', 3000);
    await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:garage"]').click(); 1`, true);
    const normalOpen = await poll(
      () =>
        inService<{ open: boolean; atBottom: boolean; highlighted: boolean }>(
          app,
          'inbox',
          `(() => {
            const list = document.querySelector('.bubbles');
            return {
              open: document.querySelector('.thread-head h1')?.textContent === 'Garage Delaunay',
              atBottom: !!list && list.scrollHeight - list.scrollTop - list.clientHeight < 4,
              highlighted: !!document.querySelector('.bubble[data-found]'),
            };
          })()`,
        ),
      (state) => state.open && state.atBottom,
      3000,
    );
    check(normalOpen.open && normalOpen.atBottom && !normalOpen.highlighted, 'opening a conversation with no search still lands at the bottom', JSON.stringify(normalOpen));

    // Leave the Texts page: a text arriving in its open conversation stays unread until it is seen again.
    await pressShortcut(app, page, 'dock', digit('discord'));
    
    smsPhone.send({
      t: 'conversation',
      conversation: conversation('sms|0|s:garage', 'Garage Delaunay', [
        { id: 'g1', text: 'Your car is ready. We close at 18:30.', timeMs: hourAgo },
        { id: 'g4', text: 'Keys are at the desk', timeMs: Date.now() },
      ]),
    });
    await sleep(2000);
    const readWhileHidden = smsPhone.frames.findIndex((frame) => frame.t === 'read');
    if (readWhileHidden >= 0) smsPhone.frames.splice(readWhileHidden, 1);
    check(readWhileHidden < 0, 'a text arriving in the open conversation while the Inbox is hidden is not marked read');
    check((await pressShortcut(app, page, 'discord', digit('inbox'))) === nth('inbox'), `Ctrl+${digit('inbox')} from the Discord page switches to the Texts page`);
    if (readWhileHidden < 0) check((await smsPhone.next('read')).key === 'sms|0|s:garage', 'showing the Inbox again marks the open conversation read');
    await inService(app, 'inbox', `(() => { const f = document.querySelector('.search input'); f.value = ''; f.dispatchEvent(new Event('input')); return 1; })()`, true);
    await inService(app, 'inbox', `document.querySelector('.bubbles').dataset.kept = ''; 1`);
    smsPhone.send({ t: 'conversation', conversation: conversation('sms|0|s:pavlo', 'Pavlo', [{ id: 'd2', text: 'merged it', timeMs: Date.now() }], 1) });
    await poll(smsText, (t) => t.includes('merged it'), 5000);
    check(await inService<boolean>(app, 'inbox', `document.querySelector('.bubbles').dataset.kept === ''`), 'news in another conversation leaves the open thread as it is');

    // Notices: texts from services (the phone marks short codes and sender IDs) get their own feed.
    const [narrowWidth, narrowHeight] = await contentSize(app);
    const layoutOf = () =>
      inService<{ aside: string; seg: string; tab: string; inAside: boolean }>(
        app,
        'inbox',
        `({ aside: getComputedStyle(document.querySelector('.notices')).display, seg: getComputedStyle(document.querySelector('.seg [data-tab="notices"]')).display, tab: document.querySelector('.texts').dataset.tab, inAside: !!document.querySelector('.notices .notice-item') })`,
      );
    const noticeRaised = nextAppEvent<{ serviceId: string; shown: boolean }>(app, 'kainos-notification');
    const stripe = { ...conversation('sms|0|s:stripe', 'StripeLink', [{ id: 's1', text: '248677 is your Link verification code.', timeMs: Date.now() }], 1), sender: 'service' as const };
    smsPhone.send({ t: 'conversation', conversation: stripe });
    check((await noticeRaised).shown, 'a new notice raises a desktop notification like any text');
    const placed = await poll(
      () => inService<{ people: boolean; notice: boolean }>(app, 'inbox', `({ people: !!document.querySelector('.people-rows [data-key="sms|0|s:stripe"]'), notice: !!document.querySelector('.notice-item[data-key="sms|0|s:stripe"]') })`),
      (where) => where.notice,
      5000,
    );
    check(placed.notice && !placed.people, 'a text from a service is listed under Notices, not People', JSON.stringify(placed));
    const narrowLayout = await layoutOf();
    check(narrowWidth < 1500 && narrowLayout.aside === 'none' && narrowLayout.seg === 'flex', 'under 1500px the notices are a second tab beside People', `${narrowWidth}px ${JSON.stringify(narrowLayout)}`);
    await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(1600, 820));
    const wideLayout = await poll(layoutOf, (l) => l.aside !== 'none' && l.inAside, 3000);
    check(wideLayout.aside === 'flex' && wideLayout.seg === 'none' && wideLayout.inAside, 'from 1500px the notices have their own column on the right', JSON.stringify(wideLayout));
    await sleep(500);
    await screenshot(app, '04h-texts-wide');
    // Real ultrawide and portrait tiles: the page fills the window, and the dock comes up centred.
    for (const [width, height] of [[3440, 1440], [1720, 1440], [1418, 2488], [1418, 1244], [709, 2488]] as const) {
      await app.evaluate(({ BaseWindow }, { width, height }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(width, height), { width, height });
      await lowerDock(app, 'inbox');
      const service = await poll(() => viewBounds(app, 'inbox'), (b) => b.height === height && b.width === width, 3000);
      const shown = await revealDock(app, page, 'inbox');
      const centre = await groupCentre(app, page);
      check(service.height === height && service.width === width && shown !== null && shown.y + shown.height === height && Math.abs(centre - width / 2) <= 1,
        `${width}×${height}: the page fills the window and the dock comes up centred at its bottom`, `${JSON.stringify(shown)} centre ${centre}`);
      await lowerDock(app, 'inbox');
      const fits = await inService<boolean>(app, 'inbox', `(() => {
        const composer = document.querySelector('.composer');
        const header = document.querySelector('.thread-head');
        const people = document.querySelector('.people');
        return !!composer && !!header && !!people && document.body.scrollWidth === innerWidth && document.body.scrollHeight === innerHeight
          && composer.getBoundingClientRect().bottom === innerHeight
          && people.getBoundingClientRect().height === innerHeight
          && getComputedStyle(header).paddingLeft === getComputedStyle(composer).paddingLeft;
      })()`);
      check(fits, `${width}×${height}: the full-height panes fit and the header follows the composer column`);
    }
    await app.evaluate(({ BaseWindow }, [w, h]) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(w!, h!), [narrowWidth, narrowHeight]);
    await poll(layoutOf, (l) => l.aside === 'none', 3000);
    // Clicking the notification opens the notice in the middle and its tab in the narrow layout.
    await pressShortcut(app, page, 'dock', digit('discord'));
    await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('click'));
    await poll(() => activeIndex(page), (index) => index === nth('inbox'), 5000);
    const routed = await poll(
      () => inService<{ open: boolean; tab: string }>(app, 'inbox', `({ open: document.querySelector('.notice-item[data-key="sms|0|s:stripe"]')?.getAttribute('aria-current') === 'true' && document.querySelector('.thread-head h1')?.textContent === 'StripeLink', tab: document.querySelector('.texts').dataset.tab })`),
      (r) => r.open,
      5000,
    );
    check(routed.open && routed.tab === 'notices', "clicking a notice's notification opens it in the middle, with the Notices tab selected", JSON.stringify(routed));
    check((await smsPhone.next('read')).key === 'sms|0|s:stripe', '... and marks it read on the phone');
    const inlineCode = await inService<string | null>(app, 'inbox', `document.querySelector('.bubble .code-inline')?.textContent ?? null`);
    check(inlineCode === '248 677', "the code inside the notice's bubble is a Copy button", String(inlineCode));
    await app.evaluate(({ clipboard }) => clipboard.writeText('before'));
    await inService(app, 'inbox', `document.querySelector('.notice-item[data-key="sms|0|s:stripe"] .chip').click(); 1`, true);
    const copied = await poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), (text) => text === '248677', 3000);
    check(copied === '248677', "Copy on a notice's code puts the code on the clipboard (the headless app's, not yours)", copied);
    const parcel = { ...conversation('sms|0|s:36679', '36679', [{ id: 'p1', text: 'Livraison terminée. Votre colis a été déposé dans votre boîte aux lettres.', timeMs: Date.now() - 60_000 }], 2), sender: 'service' as const };
    smsPhone.send({ t: 'conversation', conversation: parcel });
    await poll(() => inService<boolean>(app, 'inbox', `!!document.querySelector('.notice-item[data-unread][data-key="sms|0|s:36679"]')`), Boolean, 5000);
    await inService(app, 'inbox', `document.querySelector('.notices-body .quiet').click(); 1`, true);
    check((await smsPhone.next('read')).key === 'sms|0|s:36679', 'Mark all read marks each unread notice read on the phone');
    // Actionable text notification: a verification code adds a Copy button that writes the clipboard without echoing to the phone.
    const codeNotice = nextAppEvent<{ serviceId: string; kind?: string; shown: boolean }>(app, 'kainos-notification');
    const netflix = { ...conversation('sms|0|s:netflix', 'Netflix', [{ id: 'nf1', text: 'Your Netflix verification code is 482913.', timeMs: Date.now() }], 0), sender: 'service' as const };
    smsPhone.send({ t: 'conversation', conversation: netflix });
    const codeNoticeEvent = await codeNotice;
    check(codeNoticeEvent.serviceId === 'inbox' && codeNoticeEvent.kind === 'text' && codeNoticeEvent.shown, 'a text with a verification code raises a text notification', JSON.stringify(codeNoticeEvent));
    const codeBusNote = await poll(async () => bus!.notifications.find((n) => n.summary === 'Netflix'), Boolean, 5000);
    const copyActionIndex = codeBusNote?.actions.indexOf('Copy 482 913') ?? -1;
    check(copyActionIndex > 0, 'a verification text notification includes a Copy <code> action button', JSON.stringify(codeBusNote?.actions));
    await app.evaluate(({ clipboard }) => clipboard.writeText('before-copy-action'));
    const clipsBeforeCopy = smsPhone.frames.filter((f) => f.t === 'clip').length;
    if (copyActionIndex > 0 && codeBusNote) {
      bus!.serverCommand(`action ${codeBusNote.id} ${codeBusNote.actions[copyActionIndex - 1]}`);
    } else {
      await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('action', { actionIndex: 0 }));
    }
    const copiedFromNotice = await poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), (text) => text === '482913', 3000);
    await sleep(300);
    const clipsAfterCopy = smsPhone.frames.filter((f) => f.t === 'clip').length;
    check(copiedFromNotice === '482913' && clipsAfterCopy === clipsBeforeCopy, 'the Copy action puts the code on the clipboard without echoing it back to the phone', `${copiedFromNotice} clips:${clipsBeforeCopy}->${clipsAfterCopy}`);
    await inService(app, 'inbox', `document.querySelector('.seg [data-tab="people"]').click(); 1`, true);

    // Calls: what rings on the phone rings here; Answer, End and Call reach the phone.
    const callNow = Date.now();
    smsPhone.send({ t: 'callLog', calls: [
      { id: 'l2', kind: 'missed', number: '+33 6 98 76 54 32', name: null, key: null, timeMs: callNow - 7_200_000, seconds: 0 },
      { id: 'l1', kind: 'incoming', number: '+33 6 12 34 56 78', name: 'Mum', key: 'sms|0|s:mum', timeMs: callNow - 60_000, seconds: 95 },
    ].reverse() });
    const ringing = { id: 'call-1', phase: 'ringing' as const, direction: 'incoming' as const, number: '+33 6 12 34 56 78', name: 'Mum', key: 'sms|0|s:mum', sinceMs: callNow };
    const ringWindow = () => app.windows().find((candidate) => candidate.url().endsWith('/renderer/call-popup.html'));
    const mainWindowIs = (event: 'focus' | 'blur') => app.evaluate(({ BaseWindow }, e) => void BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.emit(e), event);
    // Away from Kainos Talk (in a game, say), a call rings as a notification: a window would pull
    // Kainos Talk's workspace up. The number and name can come after the call: the notification follows.
    await mainWindowIs('blur');
    const away = { ...ringing, id: 'call-0' };
    smsPhone.send({ t: 'call', call: { ...away, number: null, name: null, key: null } });
    await poll(async () => bus?.notifications.find((n) => n.summary === 'Unknown number is calling'), Boolean, 5000);
    smsPhone.send({ t: 'call', call: { ...away, number: null, key: null } });
    const namedNote = await poll(async () => bus?.notifications.find((n) => n.summary === 'Mum is calling'), Boolean, 5000);
    check(namedNote !== undefined && !namedNote.actions.includes('Decline and text…') && ringWindow() === undefined, 'a ringing call with a name but no number shows a notification with no texting action');
    smsPhone.send({ t: 'call', call: away });
    const awayNote = await poll(async () => bus?.notifications.find((n) => n.summary === 'Mum is calling' && n.id !== namedNote?.id), Boolean, 5000);
    const textAction = awayNote?.actions.indexOf('Decline and text…') ?? -1;
    check(textAction > 0 && awayNote?.actions.includes('Answer') === true && awayNote.actions.includes('Decline'), 'the notification adds its third action when the number arrives for the same caller', JSON.stringify(awayNote?.actions));
    if (awayNote && textAction > 0) {
      await activateTab(page, 'whatsapp');
      bus!.serverCommand(`action ${awayNote.id} ${awayNote.actions[textAction - 1]}`);
      const decline = await smsPhone.next('hangUp');
      check(decline.call === away.id && decline.phase === 'ringing', 'the notification’s third action declines the ringing call', JSON.stringify(decline));
      smsPhone.send({ t: 'replyResult', id: decline.id, ok: true, error: null });
      const threadFocused = () => inService<boolean>(app, 'inbox', `document.querySelector('.thread-head h1')?.textContent === 'Mum' && document.activeElement?.matches('.composer textarea')`);
      check(await poll(threadFocused, Boolean, 5000) && (await activeTab(page)) === 'inbox', 'Decline and text opens the existing conversation with the composer focused');
    }
    smsPhone.send({ t: 'call', call: null });
    check(await poll(async () => awayNote !== undefined && bus!.closed.includes(awayNote.id), Boolean, 3000), '... which goes once the call stops ringing');
    const notesBefore = bus?.notifications.length ?? 0;

    // In Kainos Talk, it opens the incoming-call window in the middle of the screen.
    await mainWindowIs('focus');
    smsPhone.send({ t: 'call', call: { ...ringing, number: null, name: null, key: null } });
    const ringText = async () => (await ringWindow()?.evaluate(() => document.querySelector('main')?.innerText ?? '').catch(() => '')) ?? '';
    const unnamed = await poll(ringText, (t) => /Unknown number/.test(t), 5000);
    check(/Unknown number/.test(unnamed), 'a ringing call opens the incoming-call window', unnamed.replace(/\s+/g, ' '));
    const declineTextShown = () => ringWindow()?.evaluate(() => !(document.getElementById('decline-text') as HTMLButtonElement).hidden).catch(() => undefined);
    check((await declineTextShown()) === false, '... with no Decline and text for a call with no number');
    smsPhone.send({ t: 'call', call: ringing });
    const named = await poll(ringText, (t) => /Mum/.test(t), 5000);
    check(/^Mum\s+\+33 6 12 34 56 78 is calling your phone\s+Decline\s+Answer\s+Decline and text…/.test(named), '... which names the caller once the phone knows them, with Decline, Answer and Decline and text', named.replace(/\s+/g, ' '));
    const ringPlace = await app.evaluate(({ BrowserWindow, screen }) => {
      const ring = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/call-popup.html'))!;
      const b = ring.getBounds();
      const area = screen.getDisplayMatching(b).workArea;
      return { dx: b.x + b.width / 2 - (area.x + area.width / 2), dy: b.y + b.height / 2 - (area.y + area.height / 2), title: ring.getTitle(), onTop: ring.isAlwaysOnTop() };
    });
    check(Math.abs(ringPlace.dx) <= 1 && Math.abs(ringPlace.dy) <= 1, '... in the middle of the screen', JSON.stringify(ringPlace));
    if (!ringPlace.onTop) skip('... kept over other windows', 'this headless display has no always-on-top; Wayland compositors decide it themselves');
    check(ringPlace.title === 'Mum is calling', '... titled with the caller', ringPlace.title);
    check(!bus?.notifications.slice(notesBefore).some((n) => / is calling$/.test(n.summary)), '... instead of a desktop notification');
    const bar = () => inService<string>(app, 'inbox', `document.querySelector('.call-bar')?.innerText ?? ''`);
    const ringingBar = await poll(bar, (t) => /Mum/.test(t) && /Answer/.test(t), 5000);
    check(/Mum/.test(ringingBar) && /Decline/.test(ringingBar) && /Answer/.test(ringingBar), 'the Texts page shows the ringing call too, with Decline and Answer', ringingBar.replace(/\s+/g, ' '));
    for (const name of THEME_NAMES) {
      await pickTheme(app, page, name);
      await poll(() => themeAttributes(app, page), (t) => t === `dock ${themeId(name)}, texts ${themeId(name)}`, 3000);
      await poll(async () => (await ringWindow()?.evaluate(() => document.documentElement.dataset.theme ?? 'none')) ?? '', (t) => t === themeId(name), 3000);
      await measureContrast(`${name}: the incoming-call window`, async () => (await ringWindow()!.evaluate(CONTRAST_WALK)) as Measured[]);
      await ringWindow()!.screenshot({ path: join(verify, `04j-call-window-${themeId(name)}.png`) });
    }
    await pickTheme(app, page, 'Match system');
    await screenshot(app, '04j-call-ringing');
    await ringWindow()!.click('#answer');
    const answer = await smsPhone.next('answer');
    check(answer.call === 'call-1', 'Answer in the incoming-call window asks the phone to answer that call', JSON.stringify(answer));
    smsPhone.send({ t: 'replyResult', id: answer.id, ok: true, error: null });
    smsPhone.send({ t: 'call', call: { ...ringing, phase: 'active', sinceMs: Date.now() - 65_000 } });
    const activeBar = await poll(bar, (t) => /End call/.test(t), 5000);
    check(/1:0\d/.test(activeBar) && /End call/.test(activeBar), 'an answered call shows its running time and End call', activeBar.replace(/\s+/g, ' '));
    check((await poll(async () => ringWindow() === undefined, Boolean, 3000)) === true, '... and the incoming-call window closes');
    for (const name of THEME_NAMES) {
      await pickTheme(app, page, name);
      await poll(() => themeAttributes(app, page), (t) => t === `dock ${themeId(name)}, texts ${themeId(name)}`, 3000);
      await measureContrast(`${name}: Texts with a call on`, () => inService<Measured[]>(app, 'inbox', CONTRAST_WALK));
    }
    await pickTheme(app, page, 'Match system');
    await screenshot(app, '04k-call-active');

    // The phone's call follows to the other tabs: a strip with who, the clock and End call.
    const stripView = () =>
      app.evaluate(({ BaseWindow }) => {
        const view = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.find((v) => (v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html')) as Electron.WebContentsView;
        return { visible: view.getVisible(), bounds: view.getBounds() };
      });
    const inStrip = <T>(code: string, gesture = false) =>
      app.evaluate(
        ({ BaseWindow }, { code, gesture }) =>
          (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.find((v) => (v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html')) as Electron.WebContentsView).webContents.executeJavaScript(code, gesture),
        { code, gesture },
      ) as Promise<T>;
    check(!(await stripView()).visible, 'on Texts the phone’s call is in the call bar, with no strip over it');
    await activateTab(page, 'whatsapp');
    const otherReady = await poll(() => status(page, 'whatsapp'), (s) => s === 'ready', 30_000);
    if (otherReady !== 'ready') skip('the phone-call strip over another tab', `WhatsApp is ${otherReady}, and the strip shows over a page that loaded`);
    else {
      const stripText = () => inStrip<string>(`document.querySelector('#phone:not([hidden])')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`);
      const shownStrip = await poll(stripText, (t) => /^Mum 1:\d\d End call$/.test(t), 5000);
      const placed = await stripView();
      const pageBox = await viewBounds(app, 'whatsapp');
      check(/^Mum 1:\d\d End call$/.test(shownStrip), 'on another tab, a live phone call shows who is calling, the clock, and End call', shownStrip);
      check(placed.visible && placed.bounds.height === 40 && pageBox.y === placed.bounds.y + 40 && pageBox.x === placed.bounds.x, '... at the top of the tab, the page below it', `${JSON.stringify(placed.bounds)} page ${JSON.stringify(pageBox)}`);
      const clockAt = async () => (await inStrip<string>(`document.querySelector('#clock').textContent`)) ?? '';
      const before = await clockAt();
      const after = await poll(clockAt, (t) => t !== before, 3000);
      check(after !== before, '... whose clock runs', `${before} -> ${after}`);
      for (const name of THEME_NAMES) {
        await pickTheme(app, page, name);
        await poll(() => inStrip<string>(`document.documentElement.dataset.theme ?? 'none'`), (t) => t === themeId(name), 3000);
        await measureContrast(`${name}: the phone-call strip`, () => inStrip<Measured[]>(CONTRAST_WALK));
        await screenshot(app, `04n-call-strip-${themeId(name)}`);
      }
      await pickTheme(app, page, 'Match system');
      await sendKey(app, 'whatsapp', 'F6');
      const stripFocus = () => inStrip<string>(`document.activeElement?.id ?? ''`);
      check((await poll(stripFocus, (id) => id === 'who', 3000)) === 'who', 'F6 enters the call strip on its first control');
      await sendKey(app, 'strip', 'Tab');
      const endFocus = await inStrip<{ focused: boolean; outline: string; ink: string }>(`(() => {
        const end = document.querySelector('#end');
        const css = getComputedStyle(end);
        return { focused: end.matches(':focus-visible'), outline: css.outlineColor, ink: css.color };
      })()`);
      check(endFocus.focused && endFocus.outline === endFocus.ink, 'End call has a visible keyboard focus ring in the alert ink', JSON.stringify(endFocus));
      await screenshot(app, '04n-call-strip-end-focused');
      await sendKey(app, 'strip', 'F6');
      check((await poll(() => dockFocus(page), (index) => index === nth('whatsapp'), 5000)) === nth('whatsapp'), 'F6 moves from the call strip to the active tab in the dock');
      const stripHangUp = smsPhone.next('hangUp');
      await inStrip(`document.querySelector('#end').click(); 1`, true);
      const hungUp = await stripHangUp;
      check(hungUp.call === 'call-1' && hungUp.phase === 'active', 'End call in the strip asks the phone to hang up that call', JSON.stringify(hungUp));
      smsPhone.send({ t: 'replyResult', id: hungUp.id, ok: false, error: 'call not found' });
      const refusedEnd = await poll(stripText, (t) => /didn’t do that/.test(t), 5000);
      check(/Your phone didn’t do that: call not found\./.test(refusedEnd), '... and says so in the strip when the phone refuses', refusedEnd);
      await inStrip(`document.querySelector('#who').click(); 1`, true);
      check((await poll(() => activeTab(page), (id) => id === 'inbox', 3000)) === 'inbox', 'clicking who is on the call opens Texts');
      check((await poll(async () => (await stripView()).visible, (v) => !v, 3000)) === false, '... where the strip makes way for the call bar');
      check(await poll(() => inStrip<boolean>(`['who', 'clock', 'note'].every((id) => document.getElementById(id).textContent === '')`), Boolean, 3000), '... and the hidden strip clears the caller, clock and note');
      await activateTab(page, 'messenger');
      const messengerReady = await poll(() => status(page, 'messenger'), (value) => value === 'ready', 5000);
      if (messengerReady !== 'ready') skip('a phone call and web call share the strip', `Messenger is ${messengerReady}`);
      else {
        await inService(app, 'messenger', `window.smokeWebCall = window.open('about:blank'); 1`, true);
        const webAction = () => inStrip<string>(`document.querySelector('#web:not([hidden]) #action')?.textContent ?? ''`);
        check((await poll(webAction, (label) => label === 'Back to chats', 5000)) === 'Back to chats' && /Mum.*End call/.test(await stripText()), 'the strip shows both the phone controls and the web call switch');
        await inStrip(`document.getElementById('web').click(); 1`, true);
        check((await poll(webAction, (label) => label === 'Back to call', 5000)) === 'Back to call', '... and switches the web call back to chats');
        await inService(app, 'messenger', `window.smokeWebCall?.close(); 1`, true);
        check((await poll(webAction, (label) => label === '', 5000)) === '' && /Mum/.test(await stripText()), 'closing the web call leaves the phone controls in place');
      }
      await activateTab(page, 'inbox');
    }
    if ((await activeTab(page)) !== 'inbox') await activateTab(page, 'inbox');
    await inService(app, 'inbox', `document.querySelector('.call-end').click(); 1`, true);
    const hangUp = await smsPhone.next('hangUp');
    smsPhone.send({ t: 'replyResult', id: hangUp.id, ok: true, error: null });
    smsPhone.send({ t: 'call', call: null });
    check((await poll(bar, (t) => t === '', 5000)) === '', 'End call asks the phone to hang up, and the bar goes once the call ends');

    // Decline and text: declines, then once the phone did, Texts opens to write to the caller.
    await mainWindowIs('focus');
    const stranger = liveCall('call-2', 'ringing');
    smsPhone.send({ t: 'call', call: stranger });
    await poll(ringText, (t) => /\+33 6 98 76 54 32/.test(t), 5000);
    check((await declineTextShown()) === true, 'a ringing call from a number has Decline and text in the incoming-call window');
    const newTo = () => inService<{ to: string; body: boolean }>(app, 'inbox', `({ to: document.querySelector('#new-to')?.value ?? '', body: document.activeElement?.id === 'new-body' })`);
    const declined = smsPhone.next('hangUp');
    await ringWindow()!.click('#decline-text');
    const declineFrame = await declined;
    check(declineFrame.call === 'call-2' && declineFrame.phase === 'ringing', 'Decline and text declines the call', JSON.stringify(declineFrame));
    await sleep(300);
    check((await newTo()).to !== stranger.number, '... and opens nothing before the phone says it declined', JSON.stringify(await newTo()));
    smsPhone.send({ t: 'replyResult', id: declineFrame.id, ok: true, error: null });
    smsPhone.send({ t: 'call', call: null });
    const written = await poll(newTo, (n) => n.to === stranger.number && n.body, 5000);
    check(written.to === stranger.number && written.body && (await activeTab(page)) === 'inbox', '... then opens New text with the number, the cursor in the message box', JSON.stringify(written));
    await screenshot(app, '04p-declined-and-texting');

    // A refused decline (another call on, say) opens nothing, and the window says why.
    await activateTab(page, 'whatsapp');
    await poll(() => activeTab(page), (id) => id === 'whatsapp', 3000);
    const refusedCall = liveCall('call-3', 'ringing', { number: '+33 6 44 55 66 77' });
    smsPhone.send({ t: 'call', call: refusedCall });
    await poll(ringText, (t) => /\+33 6 44 55 66 77/.test(t), 5000);
    const refusing = smsPhone.next('hangUp');
    await ringWindow()!.click('#decline-text');
    const refusedFrame = await refusing;
    smsPhone.send({ t: 'replyResult', id: refusedFrame.id, ok: false, error: 'another call is on' });
    const refusal = await poll(ringText, (t) => /didn’t do that/.test(t), 5000);
    await sleep(500);
    check(/Your phone didn’t do that: another call is on\./.test(refusal) && (await activeTab(page)) === 'whatsapp' && (await newTo()).to !== refusedCall.number, 'a refused Decline and text opens nothing, and the incoming-call window says why', `${refusal.replace(/\s+/g, ' ')} tab ${await activeTab(page)}`);
    smsPhone.send({ t: 'call', call: null });
    await poll(async () => ringWindow() === undefined, Boolean, 3000);
    await activateTab(page, 'inbox');

    await inService(app, 'inbox', `document.querySelector('.seg [data-tab="calls"]').click(); 1`, true);
    const callList = await poll(() => inService<string>(app, 'inbox', `document.querySelector('.call-rows').innerText`), (t) => /Missed call/.test(t), 5000);
    check(/Mum[\s\S]*Incoming call, 1 min 35 s[\s\S]*\+33 6 98 76 54 32[\s\S]*Missed call/.test(callList), 'Calls lists the call log, newest first, with how long each call lasted', callList.replace(/\s+/g, ' '));
    const compose = await inService<string>(app, 'inbox', `document.querySelector('.new-text').title`);
    await inService(app, 'inbox', `document.querySelector('.new-text').click(); 1`, true);
    const dialForm = await poll(() => inService<boolean>(app, 'inbox', `document.activeElement?.id === 'dial-to'`), Boolean, 3000);
    check(compose === 'Call a number' && dialForm, '... and its new button is Call a number, which opens the call form ready to type', compose);
    await screenshot(app, '04l-calls');
    await inService(app, 'inbox', `(() => { const to = document.querySelector('#dial-to'); to.value = '12'; to.form.requestSubmit(); return 1; })()`, true);
    const tooShort = await inService<string>(app, 'inbox', `document.querySelector('.new-form .composer-note').textContent`);
    check(/Type a phone number/.test(tooShort), 'a number too short to dial is caught in the form', tooShort);
    await inService(app, 'inbox', `document.querySelector('.call-rows .row[data-call="l2"]').click(); 1`, true);
    const prefilled = await poll(() => inService<string>(app, 'inbox', `document.querySelector('#dial-to')?.value ?? ''`), (v) => v !== '', 3000);
    check(prefilled === '+33 6 98 76 54 32', 'a call with no conversation puts its number in the call form', prefilled);
    await inService(app, 'inbox', `document.querySelector('#dial-to').form.requestSubmit(); 1`, true);
    const dialled = await smsPhone.next('dial');
    check(dialled.number === '+33 6 98 76 54 32' && dialled.key === null, 'Call on the form asks the phone to dial that number', JSON.stringify(dialled));
    smsPhone.send({ t: 'replyResult', id: dialled.id, ok: false, error: 'no permission to make calls' });
    const refused = await poll(bar, (t) => /no permission/.test(t), 5000);
    check(/no permission to make calls/.test(refused), "the phone's refusal shows across the top", refused.replace(/\s+/g, ' '));
    await inService(app, 'inbox', `document.querySelector('.call-bar .quiet').click(); 1`, true);
    check((await poll(bar, (t) => t === '', 3000)) === '', '... until it is dismissed');

    await inService(app, 'inbox', `document.querySelector('.call-rows .row[data-call="l1"]').click(); 1`, true);
    const thread = await poll(() => inService<{ tab: string; head: string; line: string }>(app, 'inbox', `({ tab: document.querySelector('.texts').dataset.tab, head: document.querySelector('.thread-head h1')?.textContent ?? '', line: document.querySelector('.call-line')?.textContent ?? '' })`), (t) => t.head === 'Mum', 5000);
    check(thread.head === 'Mum' && thread.tab === 'calls' && /^Incoming call, 1 min 35 s, /.test(thread.line), "a call with a conversation opens it, its calls among its texts, and Calls stays selected", JSON.stringify(thread));
    await screenshot(app, '04m-call-in-thread');
    await inService(app, 'inbox', `(() => { const t = document.querySelector('.composer textarea'); t.focus(); t.value = 'On my w'; t.dispatchEvent(new Event('input')); return 1; })()`, true);
    smsPhone.send({ t: 'callLog', calls: [{ id: 'l3', kind: 'outgoing', number: '+33 6 12 34 56 78', name: 'Mum', key: 'sms|0|s:mum', timeMs: Date.now(), seconds: 12 }] });
    const kept = await poll(
      () => inService<{ line: string; focused: boolean; draft: string }>(app, 'inbox', `({ line: document.querySelector('.call-line')?.textContent ?? '', focused: document.activeElement?.matches('.composer textarea') ?? false, draft: document.querySelector('.composer textarea').value })`),
      (k) => k.line.startsWith('Outgoing call'),
      5000,
    );
    check(kept.focused && kept.draft === 'On my w', 'a call arriving in the open thread leaves the draft being typed focused', JSON.stringify(kept));
    await inService(app, 'inbox', `document.querySelector('.call-button').click(); 1`, true);
    const dialByKey = await smsPhone.next('dial');
    check(dialByKey.key === 'sms|0|s:mum' && dialByKey.number === null, "Call in a conversation's header dials that conversation's number", JSON.stringify(dialByKey));
    smsPhone.send({ t: 'replyResult', id: dialByKey.id, ok: true, error: null });

    // Missed-call notifications: only recent new misses notify, with Call back and Text back.
    check(!bus!.notifications.some((n) => n.summary.startsWith('Missed call')), 'earlier old missed and answered calls raised no missed-call notification');
    const missedNow = Date.now();
    const recentUnknownMiss = callEntry('miss-new', 'missed', { number: '+33 6 44 55 66 77', name: null, key: null, timeMs: missedNow - 10_000 });
    const oldMiss = callEntry('miss-old', 'missed', { number: '+33 6 00 00 00 01', name: null, key: null, timeMs: missedNow - 2 * 3_600_000 });
    const declinedCall = callEntry('dec-new', 'declined', { number: '+33 6 00 00 00 02', name: null, key: null, timeMs: missedNow - 5_000 });
    const missedEventPromise = nextAppEvent<{ serviceId: string; kind?: string; callId?: string; shown: boolean }>(app, 'kainos-notification');
    smsPhone.send({ t: 'callLog', calls: [declinedCall, recentUnknownMiss, oldMiss] });
    const missedEvent = await missedEventPromise;
    check(
      missedEvent.serviceId === 'inbox' && missedEvent.kind === 'missed-call' && missedEvent.callId === 'miss-new' && missedEvent.shown,
      'a recent missed call raises a missed-call notification',
      JSON.stringify(missedEvent),
    );
    const missedBusNote = await poll(async () => bus!.notifications.find((n) => n.summary === 'Missed call from +33 6 44 55 66 77'), Boolean, 5000);
    const hasCallBack = (missedBusNote?.actions.indexOf('Call back') ?? -1) > 0;
    const hasTextBack = (missedBusNote?.actions.indexOf('Text back') ?? -1) > 0;
    check(hasCallBack && hasTextBack, '... with Call back and Text back action buttons', JSON.stringify(missedBusNote?.actions));
    // Re-sending the same log and old entries raises no second notification.
    smsPhone.send({ t: 'callLog', calls: [declinedCall, recentUnknownMiss, oldMiss] });
    await sleep(500);
    const missedCount = bus!.notifications.filter((n) => n.summary.startsWith('Missed call')).length;
    check(missedCount === 1, 'old, declined and repeated call-log entries raise no extra missed-call notification', `count ${missedCount}`);
    // Call back dials that number; Text back prefills New text; clicking opens Calls.
    await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('action', { actionIndex: 0 }));
    const callBackDial = await smsPhone.next('dial');
    check(callBackDial.number === '+33 6 44 55 66 77' && callBackDial.key === null, 'Call back dials the missed caller', JSON.stringify(callBackDial));
    const callBackForm = await poll(() => inService<string>(app, 'inbox', `document.querySelector('#dial-to')?.value ?? ''`), (v) => v === '+33 6 44 55 66 77', 5000);
    check(callBackForm === '+33 6 44 55 66 77', '... and opens Texts on the call form with that number, where a refused call says why', callBackForm);
    smsPhone.send({ t: 'replyResult', id: callBackDial.id, ok: true, error: null });
    await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('action', { actionIndex: 1 }));
    const prefilledNewText = await poll(() => inService<string>(app, 'inbox', `document.querySelector('#new-to')?.value ?? ''`), (v) => v === '+33 6 44 55 66 77', 5000);
    check(prefilledNewText === '+33 6 44 55 66 77', 'Text back for a caller with no conversation opens New text with their number filled in', prefilledNewText);
    await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('click'));
    const callsTabShown = await poll(() => inService<string>(app, 'inbox', `document.querySelector('.texts')?.dataset.tab ?? ''`), (t) => t === 'calls', 5000);
    check(callsTabShown === 'calls', 'clicking a missed-call notification opens Texts on the Calls list', callsTabShown);
    // A missed call with an existing conversation opens that conversation on Text back; a hidden number gets no buttons.
    const mumMissEvent = nextAppEvent<{ serviceId: string; kind?: string; callId?: string; shown: boolean }>(app, 'kainos-notification');
    const mumMiss = callEntry('miss-mum', 'missed', { number: '+33 6 12 34 56 78', name: 'Mum', key: 'sms|0|s:mum', timeMs: Date.now() });
    smsPhone.send({ t: 'callLog', calls: [mumMiss, recentUnknownMiss] });
    await mumMissEvent;
    const mumMissNote = await poll(async () => bus!.notifications.find((n) => n.summary === 'Missed call from Mum'), Boolean, 5000);
    check(mumMissNote !== undefined && mumMissNote.actions.includes('Call back') && mumMissNote.actions.includes('Text back'), 'a missed call from a saved contact names them and shows both actions', JSON.stringify(mumMissNote));
    await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('action', { actionIndex: 1 }));
    const mumOpened = await poll(() => inService<string>(app, 'inbox', `document.querySelector('.thread-head h1')?.textContent ?? ''`), (h) => h === 'Mum', 5000);
    check(mumOpened === 'Mum', 'Text back for a caller with a conversation opens that conversation', mumOpened);
    const hiddenMissEvent = nextAppEvent<{ serviceId: string; kind?: string; callId?: string; shown: boolean }>(app, 'kainos-notification');
    smsPhone.send({ t: 'callLog', calls: [callEntry('miss-hidden', 'missed', { number: null, name: null, key: null, timeMs: Date.now() }), mumMiss] });
    await hiddenMissEvent;
    const hiddenNote = await poll(async () => bus!.notifications.find((n) => n.summary === 'Missed call from a hidden number'), Boolean, 5000);
    check(hiddenNote !== undefined && !hiddenNote.actions.includes('Call back') && !hiddenNote.actions.includes('Text back'), 'a missed call with no number gets no action buttons', JSON.stringify(hiddenNote));
    await inService(app, 'inbox', `document.querySelector('.seg [data-tab="people"]').click(); 1`, true);

    // Contacts: New text's To takes a name, searched on the phone; picking a number fills it in.
    const contacts = [
      { name: 'Marie Dupont', numbers: [{ number: '06 12 34 56 78', label: 'Mobile' }, { number: '+33 1 23 45 67 89', label: 'Work' }] },
      { name: 'Marc Été', numbers: [{ number: '+33612345679', label: null }] },
      { name: 'Paul Martin', numbers: [{ number: '0700000000', label: 'Home' }] },
    ];
    smsPhone.contacts(contacts);
    const typeTo = (value: string, field: 'new-to' | 'dial-to' = 'new-to') =>
      inService(app, 'inbox', `(() => { const to = document.querySelector('#${field}'); to.focus(); to.value = ${JSON.stringify(value)}; to.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`, true);
    const pressInTo = (key: string, field: 'new-to' | 'dial-to' = 'new-to') =>
      inService(app, 'inbox', `document.querySelector('#${field}').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })); 1`);
    const picks = () => inService<string[]>(app, 'inbox', `[...document.querySelectorAll('#new-to-picks:not([hidden]) [role=option]')].map((o) => o.innerText.replace(/\\s+/g, ' ').trim())`);
    await inService(app, 'inbox', `document.querySelector('.new-text').click(); 1`, true);
    await poll(() => inService<boolean>(app, 'inbox', `!!document.querySelector('#new-to')`), Boolean, 3000);
    const toPlaceholder = await inService<string>(app, 'inbox', `document.querySelector('#new-to').placeholder`);
    check(toPlaceholder === 'Name or number', "with a phone that searches its contacts, New text's To asks for a name or number", toPlaceholder);
    const toDescription = () => inService<string | null>(app, 'inbox', `document.querySelector('#new-to').getAttribute('aria-describedby')`);
    check((await toDescription()) === null, 'the number field has no description when neither the contact name nor permission hint is shown');
    await typeTo('mar');
    const listed = await poll(picks, (list) => list.length === 4, 5000);
    check(
      JSON.stringify(listed) === JSON.stringify(['Marc Été +33612345679', 'Marie Dupont Mobile 06 12 34 56 78', 'Marie Dupont Work +33 1 23 45 67 89', 'Paul Martin Home 0700000000']),
      'typing a name lists the matching contacts, each number on its own line with its label',
      JSON.stringify(listed),
    );
    check((await inService<string>(app, 'inbox', `document.querySelector('#new-to').getAttribute('aria-expanded')`)) === 'true', '... as an open combobox');
    await pressInTo('ArrowDown');
    await pressInTo('ArrowDown');
    const activeOption = await inService<string>(app, 'inbox', `document.getElementById(document.querySelector('#new-to').getAttribute('aria-activedescendant'))?.innerText.replace(/\\s+/g, ' ') ?? ''`);
    check(/Marie Dupont Mobile/.test(activeOption), 'the arrow keys move through the list', activeOption);
    await screenshot(app, '04m-contacts-listed');
    await pressInTo('Enter');
    const chosen = await poll(
      () => inService<{ to: string; name: string; open: boolean; body: boolean }>(app, 'inbox', `({ to: document.querySelector('#new-to').value, name: document.querySelector('#new-to-picked').textContent, open: !document.querySelector('#new-to-picks').hidden, body: document.activeElement?.id === 'new-body' })`),
      (v) => v.to !== 'mar',
      3000,
    );
    check(chosen.to === '06 12 34 56 78' && chosen.name === 'Marie Dupont' && !chosen.open && chosen.body, 'Enter picks that number, shows whose it is beside the field and moves on to the text', JSON.stringify(chosen));
    check((await toDescription()) === 'new-to-picked', 'the picked name describes the number field');
    await screenshot(app, '04n-contacts-picked');
    await inService(app, 'inbox', `(() => { const b = document.querySelector('#new-body'); b.value = 'See you at 8'; b.dispatchEvent(new Event('input', { bubbles: true })); b.form.requestSubmit(); return 1; })()`, true);
    const sentToContact = await smsPhone.next('send');
    check(sentToContact.to === '06 12 34 56 78' && sentToContact.text === 'See you at 8', 'the text goes to the number picked', JSON.stringify(sentToContact));
    smsPhone.send({ t: 'replyResult', id: sentToContact.id, ok: true, error: null });
    await typeTo('06 12 34 56 7');
    await poll(picks, (list) => list.length === 2, 5000);
    const edited = await inService<string>(app, 'inbox', `document.querySelector('#new-to-picked').textContent`);
    check(edited === '', 'editing the number takes the name away', edited);
    await pressInTo('Escape');
    check((await picks()).length === 0, 'Escape closes the list');
    smsPhone.contacts('contacts not allowed');
    await typeTo('paul');
    const hint = await poll(() => inService<string>(app, 'inbox', `(() => { const h = document.querySelector('#new-to-hint'); return h.hidden ? '' : h.textContent; })()`), (t) => t !== '', 5000);
    check(/allow contacts/.test(hint) && (await picks()).length === 0, 'a phone without the Contacts permission lists nothing, and a hint says to allow it', hint);
    check((await toDescription()) === 'new-to-hint', 'the permission hint describes the number field when visible');
    await typeTo('');

    // The dial form keeps focus after a pick, so it can expose stale options and pending searches.
    smsPhone.contacts(contacts);
    smsPhone.send({ t: 'callLog', calls: [
      { id: 'contact-prefill', kind: 'missed', number: '+33 6 98 76 54 32', name: null, key: null, timeMs: Date.now(), seconds: 0 },
    ] });
    await inService(app, 'inbox', `
      document.querySelector('.seg [data-tab="calls"]').click();
      document.querySelector('.new-text').click();
      1
    `, true);
    const dialPicker = () => inService<{ value: string; expanded: boolean; count: number; active: string | null }>(app, 'inbox', `({
      value: document.querySelector('#dial-to').value,
      expanded: !document.querySelector('#dial-to-picks').hidden,
      count: document.querySelector('#dial-to-picks').childElementCount,
      active: document.querySelector('#dial-to').getAttribute('aria-activedescendant'),
    })`);
    const searchDial = async () => {
      await typeTo('mar', 'dial-to');
      return poll(dialPicker, (picker) => picker.expanded && picker.count === 4, 5000);
    };
    await searchDial();
    await pressInTo('ArrowDown', 'dial-to');
    const pasted = await inService<{ value: string; accepted: boolean; active: string | null }>(app, 'inbox', `(() => {
      const to = document.querySelector('#dial-to');
      to.value = '+33 6 99 88 77 66';
      to.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }));
      const accepted = to.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { value: to.value, accepted, active: to.getAttribute('aria-activedescendant') };
    })()`, true);
    check(pasted.value === '+33 6 99 88 77 66' && pasted.accepted && pasted.active === null, 'pasting over a highlighted option lets Enter submit the pasted number', JSON.stringify(pasted));

    await searchDial();
    smsPhone.contacts(undefined);
    await inService(app, 'inbox', `(() => {
      const to = document.querySelector('#dial-to');
      to.value = 'ma';
      to.dispatchEvent(new Event('input', { bubbles: true }));
      const option = document.querySelector('#dial-to-picks [role=option]');
      option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      option.click();
      return 1;
    })()`, true);
    await pressInTo('ArrowDown', 'dial-to');
    const dialPick = await dialPicker();
    check(dialPick.value === '+33612345679' && !dialPick.expanded && dialPick.count === 0, 'picking in Call a number removes the old options and ArrowDown cannot reopen them', JSON.stringify(dialPick));
    await sleep(400);
    check(!smsPhone.frames.some((frame) => frame.t === 'findContacts' && frame.query === 'ma'), 'picking during the debounce cancels the pending phone search');

    smsPhone.contacts(contacts);
    await searchDial();
    await inService(app, 'inbox', `document.querySelector('.call-rows .row[data-call="contact-prefill"]').click(); 1`, true);
    await pressInTo('ArrowDown', 'dial-to');
    const otherNumber = await dialPicker();
    check(otherNumber.value === '+33 6 98 76 54 32' && !otherNumber.expanded && otherNumber.count === 0, 'a number prefilled from the call log clears the previous contact options', JSON.stringify(otherNumber));

    await searchDial();
    await inService(app, 'inbox', `document.querySelector('#dial-to').form.requestSubmit(); 1`, true);
    const rejectedName = await inService<string>(app, 'inbox', `document.querySelector('.new-form .composer-note').textContent`);
    check(!(await dialPicker()).expanded && /Type a phone number/.test(rejectedName), 'submitting an unhighlighted list closes it and exposes the number error', rejectedName);

    smsPhone.contacts(undefined);
    await inService(app, 'inbox', `(() => {
      const to = document.querySelector('#dial-to');
      to.value = 'marc';
      to.dispatchEvent(new Event('input', { bubbles: true }));
      to.blur();
      return 1;
    })()`, true);
    await sleep(400);
    check(!smsPhone.frames.some((frame) => frame.t === 'findContacts' && frame.query === 'marc'), 'leaving the number field during the debounce cancels the pending phone search');
    await typeTo('mar', 'dial-to');
    let pendingSearch = await smsPhone.next('findContacts');
    while (pendingSearch.query !== 'mar') pendingSearch = await smsPhone.next('findContacts');
    await inService(app, 'inbox', `(() => {
      const to = document.querySelector('#dial-to');
      to.blur();
      to.focus();
      return 1;
    })()`, true);
    smsPhone.send({ t: 'contactsResult', id: pendingSearch.id, ok: true, error: null, contacts });
    await sleep(400);
    const refocused = await dialPicker();
    check(pendingSearch.query === 'mar' && !refocused.expanded && refocused.count === 0, 'leaving and returning to the number field discards a late phone reply', JSON.stringify(refocused));
    await inService(app, 'inbox', `document.querySelector('.seg [data-tab="people"]').click(); 1`, true);

    // Unread counts come from page titles.
    await inService(app, 'proton-mail', `document.title = '(4) Inbox | Proton Mail'`);
    await inService(app, 'discord', `document.title = '• Discord | #general'`);
    check((await poll(() => tabState(page, 'proton-mail'), (text) => text === 'count:4', 5000)) === 'count:4', 'the Proton tab shows 4');
    check((await poll(() => tabState(page, 'discord'), (text) => text === 'dot:', 5000)) === 'dot:', 'the Discord tab shows a dot for new activity');
    // The window title counts every service: the texts' unread plus Proton's 4 (Discord's marker adds no number).
    const textsUnread = Number((await inService<string>(app, 'inbox', 'document.title')).match(/^\((\d+)\)/)?.[1] ?? 0);
    const expectedTitle = `(${textsUnread + 4}) Kainos Talk`;
    const title = await poll(() => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.getTitle()), (value) => value === expectedTitle, 5000);
    check(title === expectedTitle, "window title adds up the texts and the websites' unread", title);
    await inService(app, 'whatsapp', `document.title = '(99+) WhatsApp'`);
    check((await poll(() => tabState(page, 'whatsapp'), (text) => text === 'count:99+', 5000)) === 'count:99+', 'a capped "(99+)" title shows 99+');
    await inService(app, 'whatsapp', `document.title = 'WhatsApp'`);
    await screenshot(app, '05-unread-badges');

    // Proton's Inbox counter, read from the page. The real selector is unverified (it needs a
    // signed-in page), so this plants a stand-in element to prove the preload-to-badge path.
    await inService(app, 'proton-mail', `document.body.insertAdjacentHTML('beforeend', '<nav id="kainos-smoke-inbox" data-testid="navigation-link:inbox"><span data-testid="navigation-link:unread-count">12</span></nav>'); 1`);
    check((await poll(() => tabState(page, 'proton-mail'), (text) => text === 'count:12', 6000)) === 'count:12', 'the Proton tab follows the Inbox counter in the page over the title (stand-in element)');
    await inService(app, 'proton-mail', `document.querySelector('#kainos-smoke-inbox span').remove(); 1`);
    check((await poll(() => tabState(page, 'proton-mail'), (text) => text === ':', 6000)) === ':', 'the Proton count clears when the Inbox counter disappears');
    await inService(app, 'proton-mail', `document.querySelector('#kainos-smoke-inbox').remove(); 1`);
    check((await poll(() => tabState(page, 'proton-mail'), (text) => text === 'count:4', 6000)) === 'count:4', 'without the Inbox link, Proton falls back to the title');

    // The phone brings texts only, so a website's own notification still shows while it is connected.
    const own = nextAppEvent<{ serviceId: string; muted: boolean; shown: boolean }>(app, 'kainos-notification');
    await inService(app, 'whatsapp', `new Notification('Own'); 1`);
    const ownShown = await own;
    check(ownShown.serviceId === 'whatsapp' && !ownShown.muted && ownShown.shown, "with the phone connected, a website's own notification is shown", JSON.stringify(ownShown));
    await activateTab(page, 'whatsapp');
    const canTestCallDrop = (await status(page, 'whatsapp')) === 'ready';
    if (canTestCallDrop) {
      smsPhone.send({ t: 'call', call: { ...ringing, id: 'call-disconnect', phase: 'active', sinceMs: Date.now() } });
      check(await poll(async () => (await stripView()).visible, Boolean, 5000), 'the call strip is visible before the phone link drops');
    } else skip('hiding the call strip on disconnect', 'WhatsApp did not load');
    smsPhone.close();
    smsPhone = undefined;
    if (canTestCallDrop) {
      check(!(await poll(async () => (await stripView()).visible, (visible) => !visible, 5000)), 'the call strip hides when the phone link drops');
    }
    await poll(() => inService<string>(app, 'inbox', 'document.body.innerText'), (t) => /not connected/.test(t), 5000);
    check((await poll(() => tabState(page, 'inbox'), (t) => t === 'offline:', 5000)) === 'offline:', 'with the phone gone, the Texts tab shows it is not connected');
    const offlineIsland = await page.locator('#phone').innerText();
    check(/Pixel 9\s*not connected/.test(offlineIsland), '... and so does the phone island', offlineIsland.replace(/\s+/g, ' '));

    // Notifications: forwarded when unmuted, clicking focuses the service; dropped when muted.
    await pressShortcut(app, page, 'dock', digit('proton-mail'));
    const shownPromise = nextAppEvent<{ serviceId: string; muted: boolean; shown: boolean }>(app, 'kainos-notification');
    await inService(app, 'whatsapp', `window.__clicked = false; new Notification('Smoke test', { body: 'hello' }).onclick = () => { window.__clicked = true; }; Notification.permission`);
    const shown = await shownPromise;
    check(shown.serviceId === 'whatsapp' && !shown.muted && shown.shown, 'WhatsApp notification becomes a native notification', JSON.stringify(shown));
    const delivered = await poll(async () => bus!.notifications.find((n) => n.summary === 'Smoke test'), Boolean, 5000);
    check(delivered?.body === 'hello', 'the notification reaches the (fake) desktop notification server over D-Bus', JSON.stringify(delivered));
    await app.evaluate(() => ((globalThis as Record<string, unknown>).__kainosLast as { notification: Electron.Notification }).notification.emit('click'));
    await poll(() => activeIndex(page), (index) => index === nth('whatsapp'), 5000);
    check((await activeIndex(page)) === nth('whatsapp'), 'clicking the notification switches to WhatsApp');
    check(await poll(() => inService<boolean>(app, 'whatsapp', 'window.__clicked'), Boolean, 5000), 'the page receives the notification click');
    const mutedPromise = nextAppEvent<{ serviceId: string; muted: boolean; shown: boolean }>(app, 'kainos-notification');
    await inService(app, 'discord', `new Notification('Muted test'); 1`);
    const muted = await mutedPromise;
    check(muted.serviceId === 'discord' && muted.muted && !muted.shown, 'muted Discord notification is not shown', JSON.stringify(muted));
    await sleep(1000);
    check(!bus!.notifications.some((n) => n.summary === 'Muted test'), 'the muted notification never reaches the notification server');
    // A tag replaces the earlier notification with the same tag.
    await inService(app, 'whatsapp', `new Notification('Tagged one', { tag: 'kainos-smoke' }); 1`);
    const first = await poll(async () => bus!.notifications.find((n) => n.summary === 'Tagged one'), Boolean, 5000);
    await inService(app, 'whatsapp', `new Notification('Tagged two', { tag: 'kainos-smoke' }); 1`);
    const second = await poll(async () => bus!.notifications.find((n) => n.summary === 'Tagged two'), Boolean, 5000);
    const replaced = await poll(async () => first !== undefined && bus!.closed.includes(first.id), Boolean, 5000);
    check(Boolean(second) && replaced, 'a second notification with the same tag closes the first', `first ${first?.id}, closed [${bus!.closed.join(', ')}]`);

    // A notification the server expired (NotificationClosed, reason 1) and that is then clicked from the
    // server's history (ActionInvoked "default"): measured on real Electron, the click does not arrive,
    // even with the main-process Notification object still referenced. So the page must not keep it.
    const raised = nextAppEvent<{ serviceId: string }>(app, 'kainos-notification');
    await inService(app, 'whatsapp', `window.__expired = { clicked: 0, closed: 0, before: Notification.live.size }; const n = new Notification('Expires', { body: 'x' }); n.onclick = () => window.__expired.clicked++; n.onclose = () => window.__expired.closed++; 1`);
    await raised;
    await app.evaluate(() => {
      const g = globalThis as unknown as { __kainosLast: { notification: Electron.Notification }; __mainClicks: number };
      g.__mainClicks = 0;
      g.__kainosLast.notification.on('click', () => g.__mainClicks++); // keeps the object alive, too
    });
    const expiring = await poll(async () => bus!.notifications.find((n) => n.summary === 'Expires'), Boolean, 5000);
    bus!.serverCommand(`closed ${expiring!.id} 1`);
    await sleep(500);
    bus!.serverCommand(`action ${expiring!.id} default`);
    await sleep(1500);
    const expired = await inService<{ clicked: number; closed: number; before: number; live: number }>(app, 'whatsapp', `({ ...window.__expired, live: Notification.live.size })`);
    const mainClicks = await app.evaluate(() => (globalThis as unknown as { __mainClicks: number }).__mainClicks);
    check(expired.closed === 1 && expired.clicked === 0 && mainClicks === 0, 'a click on a notification the server already expired does not reach Electron or the page', JSON.stringify({ ...expired, mainClicks }));
    check(expired.live === expired.before, 'and the page has let go of it', JSON.stringify(expired));

    // Links leave for the system browser (intercepted here) and the page stays put.
    const popupPromise = nextAppEvent<string>(app, 'kainos-external');
    await inService(app, 'whatsapp', `window.open('https://example.com/from-whatsapp', '_blank'); 1`);
    check((await popupPromise) === 'https://example.com/from-whatsapp', 'window.open to another site goes to the system browser');
    const before = await serviceUrl(app, 'discord');
    const navPromise = nextAppEvent<string>(app, 'kainos-external');
    await inService(app, 'discord', `location.href = 'https://example.com/from-discord'; 1`);
    check((await navPromise) === 'https://example.com/from-discord', 'a link that navigates away goes to the system browser');
    await sleep(1000);
    check((await serviceUrl(app, 'discord')) === before, 'Discord stays on its own page');
    const windowCount = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    check((await windowCount()) === 1, 'no popup window was opened for an outside link', `${await windowCount()} windows`);
    const sameSite = nextAppEvent<string>(app, 'kainos-external');
    await inService(app, 'discord', `window.open('https://discord.com/blog', '_blank'); 1`);
    check((await sameSite) === 'https://discord.com/blog', 'a same-site Discord link opens in the browser, not a bare popup');
    const blank = await inService<boolean>(app, 'discord', `window.open('about:blank', '_blank') === null`);
    await sleep(500);
    check(blank && (await windowCount()) === 1, 'a blank popup is refused');

    // A captcha host opens as a popup titled with its host; heading elsewhere closes it.
    await inService(app, 'discord', `window.open('https://hcaptcha.com/', '_blank'); 1`);
    check((await poll(windowCount, (count) => count === 2, 10_000)) === 2, 'an hCaptcha link opens as a popup');
    const popupTitle = await poll(
      () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length === 0)?.getTitle() ?? ''),
      (value) => /^(www\.)?hcaptcha\.com — /.test(value),
      20_000,
    );
    check(/^(www\.)?hcaptcha\.com — /.test(popupTitle), "the popup's title names its host", popupTitle);
    const leave = nextAppEvent<string>(app, 'kainos-external');
    await app.evaluate(({ BrowserWindow }) => {
      const popup = BrowserWindow.getAllWindows().find((w) => w.contentView.children.length === 0);
      void popup?.webContents.executeJavaScript(`location.href = 'https://example.com/from-popup'; 1`);
    });
    check((await leave) === 'https://example.com/from-popup', 'a popup heading to another site sends it to the browser');
    check((await poll(windowCount, (count) => count === 1, 5000)) === 1, '... and the popup closes');

    // Permissions the services' own pages now get, and one they still do not.
    await pressShortcut(app, page, 'dock', digit('whatsapp'));
    // Copy is allowed and reading the clipboard stays denied. A site's own Permissions-Policy
    // (WhatsApp sometimes sends one) or a missing focus can refuse first, which proves nothing
    // about Kainos, so each service page is tried and only answers from Kainos count.
    const clipboard = async (call: string) => {
      const results: string[] = [];
      for (const [index, id] of AWAKE_IDS.entries()) {
        // The SMS view is Kainos' own page; it never copies to the clipboard.
        if (id === 'inbox') continue;
        await pressShortcut(app, page, 'dock', index + 1);
        await app.evaluate(({ BaseWindow }, i) => (BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html'))[i] as Electron.WebContentsView).webContents.focus(), index);
        results.push(`${id}: ${await inService<string>(app, id, `${call}.then(() => 'ok', (e) => e.name + ': ' + e.message)`, true)}`);
      }
      return results;
    };
    const writes = await clipboard(`navigator.clipboard.writeText('kainos smoke')`);
    if (writes.some((w) => /permission denied/i.test(w))) check(false, 'a service page may copy to the clipboard', writes.join(' | '));
    else if (writes.some((w) => w.endsWith(': ok'))) check(true, 'a service page may copy to the clipboard (headless clipboard, not yours)', writes.find((w) => w.endsWith(': ok')));
    else skip('a service page may copy to the clipboard', `no page reached the app's handler: ${writes.join(' | ')}`);
    const reads = await clipboard(`navigator.clipboard.readText()`);
    const denied = reads.find((read) => /NotAllowedError: .*permission denied/i.test(read));
    if (reads.some((read) => read.endsWith(': ok'))) check(false, 'a service page may not read the clipboard', reads.join(' | '));
    else if (denied) check(true, 'a service page may not read the clipboard (denied by Kainos)', denied);
    else skip('a service page may not read the clipboard', `no page reached the app's handler: ${reads.join(' | ')}`);
    await pressShortcut(app, page, 'dock', digit('whatsapp'));
    const persisted = await inService<boolean>(app, 'whatsapp', `navigator.storage.persist()`);
    check(persisted, "a service page's storage is marked persistent");
    const [width] = await contentSize(app);
    await sendKey(app, 'whatsapp', 'F6');
    check((await poll(() => dockFocus(page), (index) => index === nth('whatsapp'), 3000)) === nth('whatsapp'), 'the dock has keyboard focus before the page requests fullscreen');
    const entered = await inService<string>(app, 'whatsapp', `document.documentElement.requestFullscreen().then(() => 'ok', (e) => e.name)`, true);
    const covered = async () => {
      const [w, h] = await contentSize(app);
      const b = await viewBounds(app, 'whatsapp');
      return b.y === 0 && b.width === w && b.height === h && (await dockViewBounds(app)) === null;
    };
    const full = await poll(covered, Boolean, 5000);
    check(entered === 'ok' && full, 'a page in fullscreen covers the whole window, dock included', `${entered} ${JSON.stringify(await viewBounds(app, 'whatsapp'))}`);
    info('the window itself went fullscreen with the page', String(await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.isFullScreen())));
    await inService(app, 'whatsapp', `document.exitFullscreen().then(() => 1, () => 0)`, true);
    await pointer(app, 'whatsapp', 'mouseMove', 300, 300);
    const back = async () => {
      const [, h] = await contentSize(app);
      return (await viewBounds(app, 'whatsapp')).height === h && (await dockBounds(app)) === null;
    };
    check(await poll(back, Boolean, 5000), 'after fullscreen the page fills the window and the dock stays hidden', JSON.stringify({ page: await viewBounds(app, 'whatsapp'), dock: await dockViewBounds(app) }));
    await poll(async () => (await contentSize(app))[0], (w) => w === width, 5000);

    // Failed load, light and dark, then retry.
    await pressShortcut(app, page, 'dock', digit('discord'));
    await app.evaluate(({ BaseWindow }) => {
      const view = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html'))[2] as Electron.WebContentsView;
      view.webContents.loadURL('https://kainos-smoke.invalid/').catch(() => undefined);
    });
    check((await poll(() => status(page, 'discord'), (value) => value === 'failed', 20_000)) === 'failed', 'an unreachable page shows the failed state');
    await page.waitForSelector('.notice[data-state="failed"]');
    {
      const [w, h] = await contentSize(app);
      const cover = await dockBounds(app);
      check(cover?.y === 0 && cover.height === h && cover.width === w, 'a failed service: the dock page covers the whole window to say why', JSON.stringify(cover));
      const facts = await page.locator('.facts').innerText();
      const retryNote = await page.locator('.notice .retry-note').innerText();
      check(/kainos-smoke\.invalid/.test(facts) && /ERR_NAME_NOT_RESOLVED/.test(facts), 'the failed screen names the address and the error', facts.replace(/\s+/g, ' '));
      check(/^Trying again in \d+ s\.$/.test(retryNote), 'the failed screen shows the automatic retry countdown', retryNote);
    }
    await screenshot(app, '06-failed-light');
    for (const name of THEME_NAMES) {
      await pickTheme(app, page, name);
      await poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? ''), (t) => t === themeId(name), 3000);
      await measureContrast(`${name}: the failed notice and the dock`, () => page.evaluate(CONTRAST_WALK) as Promise<Measured[]>);
    }
    await pickTheme(app, page, 'Match system');
    await poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? 'none'), (t) => t === 'none', 3000);
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'dark';
    });
    const followsSystem = await poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), Boolean, 3000);
    // Bakelite: the islands are --rail #1f1814 on the --strip #0e0a08.
    const darkDock = () => page.evaluate(() => `${getComputedStyle(document.querySelector('.island')!).backgroundColor} on ${getComputedStyle(document.querySelector('.dock')!).backgroundColor}`);
    const bakelite = 'rgb(31, 24, 20) on rgb(14, 10, 8)';
    if (followsSystem) {
      check((await darkDock()) === bakelite, 'the dock follows the system dark theme (Bakelite)');
    } else {
      skip('the dock follows the system dark theme', 'headless Ozone does not pass nativeTheme to the page');
      await page.emulateMedia({ colorScheme: 'dark' });
      const colours = await darkDock();
      check(colours === bakelite, 'the Bakelite palette applies under an emulated prefers-color-scheme: dark', colours);
    }
      skip('service views paint the theme colour before their page', 'WebContentsView has no getter for its background colour; set in code only');
    await screenshot(app, '07-failed-dark');
    await page.locator('.retry').click();
    check((await poll(() => status(page, 'discord'), (value) => value === 'ready', 60_000)) === 'ready', 'Retry loads Discord again');
    const isWinFocused = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.isFocused());
    if (isWinFocused) check(await poll(() => serviceFocused(app, 'discord'), Boolean, 3000), 'after Retry, keyboard focus is in Discord');
    else skip('after Retry, keyboard focus is in Discord', 'the off-screen window never reports focus, so the app waits for it');

    // Keyboard: F6 from inside the page to its dock tab, then the arrows along the dock.
    await lowerDock(app, 'discord');
    await sendKey(app, 'discord', 'F6');
    check((await poll(() => dockFocus(page), (index) => index === nth('discord'), 5000)) === nth('discord'), 'F6 inside Discord moves focus to its tab in the dock');
    check((await poll(() => raisedDock(page), Boolean, 3000)) && (await dockBounds(app)) !== null, '... and brings the hidden dock up');
    await pointer(app, 'discord', 'mouseMove', 300, 300);
    await sleep(800);
    check((await dockBounds(app)) !== null, 'with keyboard focus in it, the dock stays up whatever the pointer does');
    await page.keyboard.press('ArrowRight');
    check((await dockFocus(page)) === nth('discord') + 1, 'the right arrow moves to the next tab in the dock');
    await page.keyboard.press('ArrowLeft');
    check((await dockFocus(page)) === nth('discord'), '... and the left arrow back');

    // The service menu: by mouse at the pointer, by keyboard at the tab.
    await rightClickTab(app, page, 'discord');
    const byMouse = (await poll(() => menus(app), (all) => all.length > 0, 5000)).at(-1);
    check(byMouse !== undefined && byMouse.x === undefined && byMouse.labels[0] === 'Reload Discord', 'a right-click opens the Discord menu at the pointer', JSON.stringify(byMouse));
    check(
      JSON.stringify(byMouse?.labels.filter(Boolean)) === '["Reload Discord","Hibernate","In the background","Unmute notifications","Move left","Move right","Hide from dock","Sign out of Discord…"]',
      "a website's menu offers Reload, Hibernate, mute, moving and hiding its tab, and Sign out",
      JSON.stringify(byMouse?.labels),
    );
    const box = await tab(page, 'discord').boundingBox();
    await tab(page, 'discord').focus();
    const count = (await menus(app)).length;
    await sendKey(app, 'dock', 'F10', ['shift']);
    let byKey = (await poll(() => menus(app), (all) => all.length > count, 3000)).at(-1);
    let how = 'Shift+F10';
    if ((await menus(app)).length === count) {
      // Chromium did not turn the synthetic Shift+F10 into a contextmenu event here; fire the
      // event the key would have produced, which still has no pointer press before it.
      how = 'a contextmenu event with no pointer press (Shift+F10 not delivered off screen)';
      await tab(page, 'discord').dispatchEvent('contextmenu');
      byKey = (await poll(() => menus(app), (all) => all.length > count, 3000)).at(-1);
    }
    // The dock page sits at the bottom of the window, so its y offset is added to the tab's place.
    const dockAt = await dockBounds(app);
    const expected = box && dockAt ? { x: Math.round(box.x) + dockAt.x, y: Math.round(box.y) + dockAt.y } : undefined;
    check(byKey?.x === expected?.x && byKey?.y === expected?.y, 'a keyboard-opened menu appears at the focused tab, in window coordinates', `${how}: ${JSON.stringify(byKey)} expected ${JSON.stringify(expected)}`);

    // Escape leaves the dock for the page and sends the dock away.
    await tab(page, 'discord').focus();
    await pointer(app, 'dock', 'mouseLeave', 0, 0);
    await sendKey(app, 'dock', 'Escape');
    check((await poll(() => dockBounds(app), (b) => b === null, 3000)) === null, 'Escape in the dock sends it away');
    check(await poll(() => serviceFocused(app, 'discord'), Boolean, 3000), '... and puts keyboard focus back in the page');
    await revealDock(app, page, 'discord');
    await rightClickTab(app, page, 'discord');
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Discord', 5000);

    // Reload is not blocked by a page's "leave site?" prompt.
    await inService(app, 'discord', `window.__kainosMark = 1; addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; }); 1`, true);
    check(await clickMenuItem(app, 'Reload'), 'the menu has Reload');
    const reloaded = await poll(() => inService<boolean>(app, 'discord', 'window.__kainosMark === undefined').catch(() => false), Boolean, 20_000);
    check(reloaded, 'Reload goes through despite a beforeunload prompt');

    // Sign out: a page that writes its login back while unloading, behind a "leave site?"
    // prompt, still ends up signed out.
    await pressShortcut(app, page, 'dock', digit('whatsapp'));
    await inService(
      app,
      'whatsapp',
      `localStorage.setItem('kainosSmoke', 'live');
       document.cookie = 'kainosSmoke=live; max-age=3600; secure';
       addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });
       addEventListener('pagehide', () => { localStorage.setItem('kainosSmoke', 'written-back'); document.cookie = 'kainosSmoke=written-back; max-age=3600; secure'; });
       1`,
      true,
    );
    await revealDock(app, page, 'whatsapp');
    await rightClickTab(app, page, 'whatsapp');
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload WhatsApp', 5000);
    check(await clickMenuItem(app, 'Sign out'), 'the menu has Sign out');
    await poll(() => status(page, 'whatsapp'), (value) => value === 'loading', 10_000);
    // The temporary about:blank page also reports ready, before storage has been cleared.
    // Wait for WhatsApp to return before inspecting its storage.
    const signedOutReady = await poll(async () => {
      const url = await inService<string>(app, 'whatsapp', 'location.href').catch(() => '');
      return url.startsWith('https://web.whatsapp.com/') && (await status(page, 'whatsapp')) === 'ready';
    }, Boolean, 60_000);
    check(signedOutReady, 'WhatsApp loads again after Sign out');
    const stored = await inService<string | null>(app, 'whatsapp', `localStorage.getItem('kainosSmoke')`);
    const cookies = await app.evaluate(({ session }) => session.fromPartition('persist:service-whatsapp').cookies.get({ name: 'kainosSmoke' }));
    check(stored === null && cookies.length === 0, 'Sign out leaves no login behind, even one written back at unload', `localStorage ${stored}, cookies ${cookies.length}`);
    check((await boxes(app)).some((b) => b.message === 'Sign out of WhatsApp?'), 'Sign out asks first');

    // A failed sign-out is reported and the service comes back.
    await app.evaluate(({ session }) => {
      const ses = session.fromPartition('persist:service-proton-mail');
      ses.clearStorageData = () => Promise.reject(new Error('smoke: disk is read-only'));
    });
    await revealDock(app, page, (SERVICE_IDS[await activeIndex(page)] ?? 'whatsapp') as ServiceId);
    await rightClickTab(app, page, 'proton-mail');
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Proton Mail', 5000);
    await clickMenuItem(app, 'Sign out');
    const report = await poll(() => boxes(app), (all) => all.some((b) => b.type === 'error'), 10_000);
    check(report.some((b) => b.type === 'error' && b.message === 'Could not sign out of Proton Mail'), 'a failed sign-out is reported to the user', JSON.stringify(report.at(-1)));
    const afterFailedSignOut = await poll(() => status(page, 'proton-mail'), (value) => value === 'ready', 60_000);
    check(afterFailedSignOut === 'ready', 'Proton Mail loads again after the failed sign-out', `${afterFailedSignOut} at ${await serviceUrl(app, 'proton-mail')}`);
    await page.evaluate(() => undefined);
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'system';
    });
    await page.emulateMedia({ colorScheme: null });

    await pressShortcut(app, page, 'dock', digit('whatsapp'));
    await sleep(2500);
    await lowerDock(app, 'whatsapp');
    await screenshot(app, '08-whatsapp');

    // The dock at the user's window sizes, light and dark: hidden and up over WhatsApp, up over
    // Texts, and always shown. In desktop/.verify/reveal/.
    {
      mkdirSync(join(verify, 'reveal'), { recursive: true });
      const [w0, h0] = await contentSize(app);
      const pages = [page, ...app.windows().filter((candidate) => /\/renderer\/inbox\.html|web\.whatsapp\.com/.test(candidate.url()))];
      const toggleAlways = async () => {
        await page.evaluate(() => (window as unknown as { kainos: { openBarMenu(): void } }).kainos.openBarMenu());
        await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
        await clickMenuItem(app, 'Always show the dock');
      };
      for (const scheme of ['light', 'dark'] as const) {
        await app.evaluate(({ nativeTheme }, source) => {
          nativeTheme.themeSource = source;
        }, scheme);
        for (const candidate of pages) await candidate.emulateMedia({ colorScheme: scheme });
        for (const [width, height] of [[3440, 1440], [1418, 2488]] as const) {
          const shot = (name: string) => screenshot(app, `reveal/${width}x${height}-${scheme}-${name}`);
          await app.evaluate(({ BaseWindow }, { width, height }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(width, height), { width, height });
          await pressShortcut(app, page, 'whatsapp', digit('whatsapp'));
          await lowerDock(app, 'whatsapp');
          await sleep(800);
          await shot('1-whatsapp-hidden');
          await revealDock(app, page, 'whatsapp');
          await shot('2-whatsapp-revealed');
          await pressShortcut(app, page, 'whatsapp', digit('inbox'));
          await lowerDock(app, 'inbox');
          await revealDock(app, page, 'inbox');
          await shot('3-texts-revealed');
          await pressShortcut(app, page, 'inbox', digit('whatsapp'));
          await toggleAlways();
          await poll(() => dockBounds(app), (b) => b?.height === DOCK, 3000);
          await lowerDock(app, 'whatsapp').catch(() => false);
          await sleep(500);
          await shot('4-whatsapp-always-shown');
          await toggleAlways();
          await lowerDock(app, 'whatsapp');
        }
      }
      await app.evaluate(({ nativeTheme }) => {
        nativeTheme.themeSource = 'system';
      });
      for (const candidate of pages) await candidate.emulateMedia({ colorScheme: null });
      await app.evaluate(({ BaseWindow }, [w, h]) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(w!, h!), [w0, h0]);
      await sleep(500);
    }

    // The dock options: keep the dock shown in its own strip, saved with the window state.
    await revealDock(app, page, 'whatsapp');
    await clickInDock(app, page, page.locator('#dock-options'));
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
    const dockOptions = await menuItems(app);
    check(
      JSON.stringify(dockOptions) === '["Always show the dock","(Hidden services)","Choose apps…","Commands…","Catch up","Search across apps…","Settings…","Theme","Quiet","Start at login","(Send files to phone…)","Send copied text to the phone","Folder for phone files (Downloads)…"]',
      'the Kainos mark opens the dock options: Always show the dock, Hidden services, Choose apps…, Theme, Quiet, Start at login, then Send files to phone… (greyed out, the phone is away), Send copied text to the phone, and the folder for phone files',
      JSON.stringify(dockOptions),
    );
    const themeItems = await submenuLabels(app, 'Theme');
    check(JSON.stringify(themeItems) === '["*Match system","Nacre","Switchboard","Daylight","Bakelite","Carbon","Aubergine"]', 'Theme offers Match system (picked) and the six themes', JSON.stringify(themeItems));
    await clickMenuItem(app, 'Always show the dock');
    {
      const [w, h] = await contentSize(app);
      const strip = await poll(() => dockBounds(app), (b) => b?.height === DOCK, 3000);
      const view = await viewBounds(app, 'whatsapp');
      check(JSON.stringify(strip) === JSON.stringify({ x: 0, y: h - DOCK, width: w, height: DOCK }), 'Always show the dock: a 64px strip along the bottom of the window', `${JSON.stringify(strip)} in ${w}x${h}`);
      check(JSON.stringify(view) === JSON.stringify({ x: 0, y: 0, width: w, height: h - DOCK }), "... and the page ends above it, so the dock never covers the page's composer", JSON.stringify(view));
      check(Math.abs((await groupCentre(app, page)) - w / 2) <= 1, '... with the services and the phone together in the middle', String(await groupCentre(app, page)));
      await lowerDock(app, 'whatsapp').catch(() => false);
      await sleep(800);
      check(JSON.stringify(await dockBounds(app)) === JSON.stringify(strip), '... which stays when the pointer goes up into the page');
    }
    await sleep(300);
    await screenshot(app, '09-dock-always');

    // Themes: each one applies at once to the dock and the Texts page and the window behind
    // them, with every text readable. In desktop/.verify/themes/, Texts at 1720×1440.
    {
      mkdirSync(join(verify, 'themes'), { recursive: true });
      const [w0, h0] = await contentSize(app);
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(1720, 1440));
      await pressShortcut(app, page, 'dock', digit('inbox'));
      const background = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.getBackgroundColor().toLowerCase());
      // With the phone gone: the disconnected bar and the dock's "not connected".
      for (const name of THEME_NAMES) {
        await pickTheme(app, page, name);
        const id = themeId(name);
        const applied = await poll(() => themeAttributes(app, page), (t) => t === `dock ${id}, texts ${id}`, 3000);
        check(applied === `dock ${id}, texts ${id}`, `${name} applies to the dock and the Texts page without a restart`, applied);
        const paints = await background();
        check(paints === { nacre: '#0a1b33', switchboard: '#0b1316', daylight: '#ffffff', bakelite: '#15100d', carbon: '#000000', aubergine: '#21152b' }[id], `... and the window behind the pages paints its page colour`, paints);
        await measureContrast(`${name}: the Texts page, phone not connected`, () => inService<Measured[]>(app, 'inbox', CONTRAST_WALK));
        await measureContrast(`${name}: the dock, phone not connected`, () => page.evaluate(CONTRAST_WALK) as Promise<Measured[]>);
      }
      // With the phone back: a thread with a sent reply and a code, for the screenshots.
      smsPhone = await connectPaired(syncPort, deviceId);
      smsPhone.send({
        t: 'conversation',
        conversation: conversation('sms|0|s:garage', 'Garage Delaunay', [
          { id: 'g1', text: 'Your car is ready. We close at 18:30.', timeMs: Date.now() - 3_600_000 },
          { id: 'g2', text: 'Coming at 18:00', timeMs: Date.now() - 3_000_000, outgoing: true },
          { id: 'g4', text: 'Your pickup code is 482913. Keys are at the desk.', timeMs: Date.now() - 60_000 },
        ], 0),
      });
      await poll(() => tabState(page, 'inbox'), (t) => !t.startsWith('offline'), 5000);
      await inService(app, 'inbox', `document.querySelector('.row[data-key="sms|0|s:garage"]').click(); 1`, true);
      await poll(smsText, (t) => t.includes('Coming at 18:00') && t.includes('482'), 5000);
      for (const [i, name] of THEME_NAMES.entries()) {
        await pickTheme(app, page, name);
        await poll(() => themeAttributes(app, page), (t) => t === `dock ${themeId(name)}, texts ${themeId(name)}`, 3000);
        await measureContrast(`${name}: the Texts page`, () => inService<Measured[]>(app, 'inbox', CONTRAST_WALK));
        await measureContrast(`${name}: the dock`, () => page.evaluate(CONTRAST_WALK) as Promise<Measured[]>);
        await sleep(300);
        await screenshot(app, `themes/${i + 1}-${themeId(name)}`);
      }
      smsPhone.close();
      smsPhone = undefined;
      await poll(() => tabState(page, 'inbox'), (t) => t === 'offline:', 5000);
      await pickTheme(app, page, 'Match system');
      const system = await poll(() => themeAttributes(app, page), (t) => t === 'dock none, texts none', 3000);
      check(system === 'dock none, texts none', 'Match system takes the forced theme off both pages', system);
      // Kept for the second launch.
      await pickTheme(app, page, 'Carbon');
      await poll(() => themeAttributes(app, page), (t) => t === 'dock carbon, texts carbon', 3000);
      writeFileSync(join(verify, 'themes', 'contrast.json'), JSON.stringify(contrastLog, null, 2));
      await app.evaluate(({ BaseWindow }, [w, h]) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(w!, h!), [w0, h0]);
      await pressShortcut(app, page, 'dock', digit('whatsapp'));
    }

    // The phone island: forgetting the phone is one menu away from any service.
    smsPhone = await connectPaired(syncPort, deviceId);
    smsPhone.share(fakeFolders());
    await poll(() => page.locator('#phone').innerText(), (t) => /Pixel 9\s*connected/.test(t), 5000);
    await revealActiveDock(app, page);
    await clickInDock(app, page, page.locator('#phone'), 'right');
    await poll(() => menus(app), (all) => all.at(-1)?.labels.includes('Browse phone files…') === true, 5000);
    await clickMenuItem(app, 'Browse phone files…');
    const openFiles = await poll(async () => app.windows().find((w) => w.url().endsWith('/renderer/phone-files.html')), Boolean, 5000);
    await openFiles?.locator('.row', { hasText: 'DCIM' }).click();
    await openFiles?.locator('#current', { hasText: 'DCIM' }).waitFor();
    smsPhone.close();
    smsPhone = undefined;
    await poll(() => page.locator('#phone').innerText(), (t) => t.includes('not connected'), 5000);

    await revealActiveDock(app, page);
    await clickInDock(app, page, page.locator('#phone'), 'right');
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Open Texts', 5000);
    const phoneItems = await menuItems(app);
    check(JSON.stringify(phoneItems) === '["Open Texts","(Ring phone)","(Send files to phone…)","(Browse phone files…)","Connect another phone…","Forget Pixel 9…"]', 'the phone island opens Open Texts, Ring phone, Send files to phone… and Browse phone files… (greyed out, the phone is away), Connect another phone… and Forget this phone', JSON.stringify(phoneItems));
    check(await clickMenuItem(app, 'Forget'), 'the phone menu has Forget');
    check((await boxes(app)).some((b) => b.message === 'Forget Pixel 9?'), 'Forget asks first');
    check(/No phone/.test(await poll(() => page.locator('#phone').innerText(), (t) => /No phone/.test(t), 5000)), 'after Forget, the phone island says there is no phone');
    const resetHeading = await poll(async () => await openFiles?.locator('#current').innerText(), (t) => t === 'Shared folders', 5000);
    check(resetHeading === 'Shared folders', 'forgetting the phone returns the open Phone files window to Shared folders', resetHeading);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/phone-files.html'))?.close());
    await revealActiveDock(app, page);
    await clickInDock(app, page, page.locator('#phone'));
    check((await poll(() => activeIndex(page), (index) => index === nth('inbox'), 3000)) === nth('inbox'), 'with no phone, the phone island opens the Texts page to connect one');
    const forgotten = await poll(() => inService<string>(app, 'inbox', 'document.body.innerText'), (t) => /Connect your phone/.test(t), 5000);
    check(/Connect your phone/.test(forgotten), '... where Texts asks to connect a phone again');
    await pressShortcut(app, page, 'dock', digit('whatsapp'));

    // Streamroom starts hibernated: no page, a moon on its tab. Opening its tab wakes it,
    // Hibernate in its menu closes its page again (and its renderer process with it), Wake
    // brings it back without opening it, and an invite link sent in another service opens in
    // its tab instead of the browser.
    {
      const pageViews = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.contentView.children.filter((v) => !(v as Electron.WebContentsView).webContents.getURL().endsWith('/call-strip.html')).length - 1);
      const roomPages = () =>
        app.evaluate(({ webContents, session }) => webContents.getAllWebContents().filter((c) => !c.isDestroyed() && c.session === session.fromPartition('persist:service-streamroom')).length);
      const savedAsleep = () => (JSON.parse(readFileSync(stateFile, 'utf8')) as { hibernatedServiceIds?: string[] }).hibernatedServiceIds?.join(' ') ?? '';
      const openMenu = async (label: string) => {
        await revealActiveDock(app, page);
        await rightClickTab(app, page, 'streamroom');
        return (await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === label, 5000)).at(-1)?.labels[0] === label;
      };
      check((await status(page, 'streamroom')) === 'hibernated' && (await tabState(page, 'streamroom')) === 'asleep:', 'Streamroom starts hibernated, with a moon on its tab', `${await status(page, 'streamroom')} ${await tabState(page, 'streamroom')}`);
      check((await pageViews()) === AWAKE_IDS.length && (await roomPages()) === 0, '... and has no page while it sleeps', `${await pageViews()} views, ${await roomPages()} Streamroom pages`);
      check(/hibernating/.test((await tab(page, 'streamroom').getAttribute('aria-label')) ?? ''), '... which its tab says to screen readers', String(await tab(page, 'streamroom').getAttribute('aria-label')));
      await lowerDock(app, 'whatsapp');
      await revealDock(app, page, 'whatsapp');
      await page.mouse.move(2, 2);
      await screenshot(app, '05-streamroom-hibernating');

      await clickTab(app, page, 'streamroom');
      const woke = await poll(() => status(page, 'streamroom'), (value) => value === 'ready', 60_000);
      check(woke === 'ready' && (await activeTab(page)) === 'streamroom', 'opening its tab wakes Streamroom and shows it', `${woke}, active ${await activeTab(page)}`);
      check((await pageViews()) === SERVICE_IDS.length && (await tabState(page, 'streamroom')) === ':', '... with a page of its own again and no moon', `${await pageViews()} views`);
      check(!savedAsleep().includes('streamroom'), '... and is saved as awake', savedAsleep());
      check((await inService<string>(app, 'streamroom', 'document.title')) === 'Streamroom stand-in', 'Streamroom shows its server, on this PC over plain http', await serviceUrl(app, 'streamroom'));
      await sleep(1500);
      await screenshot(app, '06-streamroom-awake');

      // Screen sharing: Streamroom and Discord reach the picker (stubbed here to offer nothing,
      // which the page sees as a cancelled share); WhatsApp never does.
      await app.evaluate(({ desktopCapturer }) => {
        const g = globalThis as Record<string, unknown>;
        g.__pickerAsked = 0;
        desktopCapturer.getSources = async () => {
          g.__pickerAsked = (g.__pickerAsked as number) + 1;
          return [];
        };
      });
      const share = (id: ServiceId) => inService<string>(app, id, `navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'shared', (e) => e.name)`, true);
      const roomShare = await share('streamroom');
      const asked = await app.evaluate(() => (globalThis as Record<string, unknown>).__pickerAsked as number);
      // Electron reports a picker closed without a choice as AbortError, a refusal as NotAllowedError.
      check(asked === 1 && roomShare === 'AbortError', 'Streamroom may share the screen: its request opens the picker, and closing it cancels', `${asked} picker, page got ${roomShare}`);
      const discordShare = await share('discord');
      const askedAfterDiscord = await app.evaluate(() => (globalThis as Record<string, unknown>).__pickerAsked as number);
      check(askedAfterDiscord === 2 && discordShare === 'AbortError', 'Discord may share the screen too: its request opens the picker', `${askedAfterDiscord} picker, page got ${discordShare}`);
      const whatsappShare = await share('whatsapp');
      const askedAfterWhatsapp = await app.evaluate(() => (globalThis as Record<string, unknown>).__pickerAsked as number);
      check(askedAfterWhatsapp === 2 && whatsappShare === 'NotAllowedError', 'WhatsApp may not: its request is refused without reaching a picker', `${askedAfterWhatsapp} picker, page got ${whatsappShare}`);

      check(await openMenu('Reload Streamroom'), "Streamroom's menu opens");
      check(
        JSON.stringify(await menuItems(app)) === '["Reload Streamroom","Hibernate","In the background","Mute notifications","Server","Move left","(Move right)","Hide from dock","Sign out of Streamroom…"]',
        "an awake website's menu offers Hibernate",
        JSON.stringify(await menuItems(app)),
      );
      await clickMenuItem(app, 'Hibernate');
      check((await poll(() => status(page, 'streamroom'), (value) => value === 'hibernated', 5000)) === 'hibernated', 'Hibernate puts Streamroom back to sleep');
      check((await poll(() => activeTab(page), (id) => id === 'messenger', 3000)) === 'messenger', '... and, as it was open, opens Messenger, the tab before it', await activeTab(page));
      check((await poll(roomPages, (n) => n === 0, 5000)) === 0 && (await pageViews()) === AWAKE_IDS.length, '... closing its page and renderer process', `${await roomPages()} Streamroom pages`);
      check((await poll(async () => savedAsleep(), (ids) => ids === 'streamroom', 3000)) === 'streamroom', '... and is saved at once', savedAsleep());

      check(await openMenu('Wake Streamroom'), 'a hibernating service offers Wake instead of Reload', JSON.stringify((await menus(app)).at(-1)?.labels));
      check(!(await menuItems(app)).includes('Hibernate'), '... and no Hibernate', JSON.stringify(await menuItems(app)));
      await clickMenuItem(app, 'Wake');
      check((await poll(() => status(page, 'streamroom'), (value) => value === 'ready', 60_000)) === 'ready' && (await activeTab(page)) === 'messenger', 'Wake loads Streamroom where it is, without opening its tab', await activeTab(page));
      await openMenu('Reload Streamroom');
      await clickMenuItem(app, 'Hibernate');
      await poll(() => status(page, 'streamroom'), (value) => value === 'hibernated', 5000);

      // An invite sent in WhatsApp: the link wakes Streamroom straight onto it.
      await pressShortcut(app, page, 'dock', digit('whatsapp'));
      await app.evaluate(({ app: electronApp }) => {
        const g = globalThis as Record<string, unknown>;
        g.__external = [];
        electronApp.on('kainos-external' as 'ready', (url: unknown) => (g.__external as unknown[]).push(url));
      });
      await inService(app, 'whatsapp', `window.open(${JSON.stringify(`${room}/?invite=smoke`)}, '_blank'); 0`, true);
      const joined = await poll(() => activeTab(page), (id) => id === 'streamroom', 5000);
      const at = await poll(() => serviceUrl(app, 'streamroom'), (url) => url.includes('invite=smoke'), 30_000);
      const external = await app.evaluate(() => (globalThis as Record<string, unknown>).__external as string[]);
      check(joined === 'streamroom' && at.startsWith(`${room}/?invite=smoke`) && external.length === 0, 'a Streamroom link opened in WhatsApp wakes Streamroom on that link, not the browser', JSON.stringify({ joined, at, external }));
      await poll(() => status(page, 'streamroom'), (value) => value === 'ready', 60_000);
      await inService(app, 'whatsapp', `window.open('https://example.com/kainos-smoke', '_blank'); 0`, true);
      const others = await poll(() => app.evaluate(() => (globalThis as Record<string, unknown>).__external as string[]), (list) => list.length > 0, 5000);
      check(JSON.stringify(others) === '["https://example.com/kainos-smoke"]', '... while other links still go to the browser', JSON.stringify(others));

      // The Server submenu lists this PC and the added addresses. Add an address… opens a window
      // that reads back what will open, refuses plain http off this PC, and switches the tab.
      {
        const host = new URL(room).host;
        const otherHost = new URL(otherRoom).host;
        const savedRooms = () => JSON.stringify((JSON.parse(readFileSync(stateFile, 'utf8')) as { streamroom?: unknown }).streamroom);
        await pressShortcut(app, page, 'dock', digit('streamroom'));
        check(await openMenu('Reload Streamroom'), "Streamroom's menu opens with its server list");
        const listed = JSON.stringify(await submenuLabels(app, 'Server'));
        const guides = ['', 'Run Streamroom on this PC…', 'Deploy your own on Cloudflare…'];
        check(listed === JSON.stringify(['This PC (localhost:8080)', `*${host}`, '', 'Add an address…', "Change this PC's port…", `Forget ${host}`, ...guides]), '... this PC, then the added address, checked', listed);
        await clickMenuItem(app, 'Server > Add an address…');
        const dialog = await poll(async () => app.windows().find((w) => w.url().includes('/renderer/server.html?mode=address')), Boolean, 10_000);
        check(dialog !== undefined, 'Add an address… opens its window');
        if (dialog) {
          await dialog.waitForSelector('#address');
          const theme = (JSON.parse(readFileSync(stateFile, 'utf8')) as { theme?: string }).theme;
          const shown = await poll(() => dialog.evaluate(() => document.documentElement.getAttribute('data-theme')), (t) => t === (theme === 'system' ? null : theme), 3000);
          check(shown === (theme === 'system' ? null : theme), '... in the theme of the dock', `${shown} for ${theme}`);
          check(await dialog.locator('#submit').isDisabled(), '... and Add and open waits for an address');
          await dialog.fill('#address', 'http://192.168.1.20:8080');
          await dialog.press('#address', 'Enter');
          const refused = await poll(() => dialog.locator('#reading').innerText(), (t) => /this PC/.test(t), 3000);
          check(/only works for a server on this PC/.test(refused) && !dialog.isClosed(), 'plain http on another computer is refused, with the reason', refused);
          await dialog.fill('#address', `localhost:${new URL(otherRoom).port}`);
          const reads = await dialog.locator('#reading').innerText();
          check(reads === `Opens ${otherRoom}`, '... and a typed address reads back what will open', reads);
          await dialog.screenshot({ path: join(verify, '07-add-streamroom-address.png') });
          // The window closes while the key is still being pressed, which is the point.
          await dialog.press('#address', 'Enter').catch(() => {});
          const gone = await poll(async () => dialog.isClosed(), Boolean, 5000);
          const moved = await poll(() => serviceUrl(app, 'streamroom'), (url) => url.startsWith(otherRoom), 15_000);
          check(gone && moved.startsWith(otherRoom), 'Add and open closes the window and opens the new server in the tab', moved);
          check(savedRooms() === JSON.stringify({ current: otherRoom, saved: [room, otherRoom], localPort: 8080 }), '... and saves it after the first', savedRooms());
        }
        check(await openMenu('Reload Streamroom'), "Streamroom's menu lists the new server");
        const relisted = JSON.stringify(await submenuLabels(app, 'Server'));
        check(relisted === JSON.stringify(['This PC (localhost:8080)', host, `*${otherHost}`, '', 'Add an address…', "Change this PC's port…", `Forget ${otherHost}`, ...guides]), '... checked, after the first', relisted);
        // The guides open in the browser (reported, not opened, in this run): the invite check's
        // listener records them, into a fresh list.
        await app.evaluate(() => ((globalThis as Record<string, unknown>).__external = []));
        await clickMenuItem(app, 'Server > Run Streamroom on this PC…');
        const guide = await poll(() => app.evaluate(() => (globalThis as Record<string, unknown>).__external as string[]), (list) => list.length > 0, 5000);
        check(JSON.stringify(guide) === '["https://github.com/HuuTrucNguyen0508/streamroom/blob/main/docs/local.md"]', 'Run Streamroom on this PC… opens the Streamroom guide in the browser', JSON.stringify(guide));
        check(await openMenu('Reload Streamroom'), "Streamroom's menu opens again");
        await clickMenuItem(app, `Server > ${host}`);
        const back = await poll(() => serviceUrl(app, 'streamroom'), (url) => url.startsWith(room), 15_000);
        const backTitle = await poll(() => inService<string>(app, 'streamroom', 'document.title'), (t) => t === 'Streamroom stand-in', 10_000);
        check(back.startsWith(room) && backTitle === 'Streamroom stand-in', 'picking a server in the menu reloads the tab on it', back);
        check(savedRooms() === JSON.stringify({ current: room, saved: [room, otherRoom], localPort: 8080 }), '... and saves the choice', savedRooms());

        // Change this PC's port…: the same window for a port, which moves This PC and opens it.
        const pcPort = new URL(pcRoom).port;
        check(await openMenu('Reload Streamroom'), "Streamroom's menu opens for the port");
        await clickMenuItem(app, "Server > Change this PC's port…");
        const portDialog = await poll(async () => app.windows().find((w) => w.url().includes('/renderer/server.html') && w.url().includes('mode=port')), Boolean, 10_000);
        check(portDialog !== undefined, "Change this PC's port… opens the window for a port");
        if (portDialog) {
          await portDialog.waitForSelector('#address');
          const opened = { title: await portDialog.locator('h1').innerText(), value: await portDialog.inputValue('#address'), button: await portDialog.locator('#submit').innerText() };
          check(JSON.stringify(opened) === JSON.stringify({ title: "Change this PC's port", value: '8080', button: 'Use this port' }), '... titled for it, holding the current port', JSON.stringify(opened));
          await portDialog.fill('#address', '99999');
          await portDialog.press('#address', 'Enter');
          const refused = await poll(() => portDialog.locator('#reading').innerText(), (t) => /65535/.test(t), 3000);
          check(/from 1 to 65535/.test(refused), '... refuses a port out of range, with the reason', refused);
          await portDialog.fill('#address', pcPort);
          const reads = await portDialog.locator('#reading').innerText();
          check(reads === `Opens ${pcRoom}`, '... and reads back the address it will open', reads);
          await portDialog.screenshot({ path: join(verify, '08-change-this-pc-port.png') });
          await portDialog.press('#address', 'Enter').catch(() => {});
          await poll(async () => portDialog.isClosed(), Boolean, 5000);
          const onPc = await poll(() => inService<string>(app, 'streamroom', 'document.title'), (t) => t === 'Streamroom on this PC', 15_000);
          check(onPc === 'Streamroom on this PC', 'Use this port opens This PC on the new port', await serviceUrl(app, 'streamroom'));
          check(savedRooms() === JSON.stringify({ current: pcRoom, saved: [room, otherRoom], localPort: Number(pcPort) }), '... and saves the port', savedRooms());
          check(await openMenu('Reload Streamroom'), "Streamroom's menu shows the new port");
          const moved = JSON.stringify((await submenuLabels(app, 'Server')).slice(0, 3));
          check(moved === JSON.stringify([`*This PC (localhost:${pcPort})`, host, otherHost]), '... as This PC, checked', moved);
          await clickMenuItem(app, `Server > ${host}`);
          await poll(() => serviceUrl(app, 'streamroom'), (url) => url.startsWith(room), 15_000);
        }
        await pressShortcut(app, page, 'dock', digit('whatsapp'));
      }

      // Asleep again for the rest of the run.
      await openMenu('Reload Streamroom');
      await clickMenuItem(app, 'Hibernate');
      await poll(() => status(page, 'streamroom'), (value) => value === 'hibernated', 5000);
      await pressShortcut(app, page, 'dock', digit('whatsapp'));
    }

    // Rearranging the dock: dragging a tab, Alt+arrows, Move left and right, Hide from dock and
    // back. On the floating dock at 1720×1440, dark (Bakelite); shots in desktop/.verify/dock-order/.
    {
      mkdirSync(join(verify, 'dock-order'), { recursive: true });
      const [w0, h0] = await contentSize(app);
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(1720, 1440));
      await app.evaluate(({ nativeTheme }) => {
        nativeTheme.themeSource = 'dark';
      });
      await page.emulateMedia({ colorScheme: 'dark' });
      await pickTheme(app, page, 'Match system');
      const toggleAlways = async () => {
        await page.evaluate(() => (window as unknown as { kainos: { openBarMenu(): void } }).kainos.openBarMenu());
        await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
        await clickMenuItem(app, 'Always show the dock');
      };
      await toggleAlways();
      const [w, h] = await contentSize(app);
      check((await tabOrder(page)) === 'inbox proton-mail discord whatsapp messenger streamroom', 'the dock starts in the services’ own order', await tabOrder(page));
      await pressShortcut(app, page, 'dock', digit('whatsapp'));
      await lowerDock(app, 'whatsapp');
      await revealDock(app, page, 'whatsapp');

      // A release outside the renderer may never deliver pointerup. Returning without the
      // primary button must cancel both a pending press and an already active drag.
      for (const started of [false, true]) {
        await revealDock(app, page, 'whatsapp');
        await page.evaluate((started) => {
          const button = document.querySelector<HTMLButtonElement>('.tab[data-id="discord"]')!;
          const box = button.getBoundingClientRect();
          const init = { bubbles: true, pointerId: 71, isPrimary: true, button: 0, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
          button.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
          if (started) document.dispatchEvent(new PointerEvent('pointermove', { ...init, buttons: 1, clientX: init.clientX + 15 }));
          document.dispatchEvent(new PointerEvent('pointermove', { ...init, buttons: 0, clientX: init.clientX + 30 }));
          // Later movement with the same pointer must not revive the cancelled press.
          document.dispatchEvent(new PointerEvent('pointermove', { ...init, buttons: 1, clientX: init.clientX + 40 }));
        }, started);
        check(!(await page.evaluate(() => 'dragging' in document.getElementById('dock')!.dataset)), `a buttonless return cancels a ${started ? 'started drag' : 'pending press'}`);
        check((await activeTab(page)) === 'whatsapp', 'a missed pointerup does not select the dragged service', await activeTab(page));
        check(await lowerDock(app, 'whatsapp'), 'a missed pointerup does not hold the dock open');
        await revealDock(app, page, 'whatsapp');
        await clickTab(app, page, 'discord');
        check((await poll(() => activeTab(page), (id) => id === 'discord', 3000)) === 'discord', 'a deliberate click after a missed pointerup still selects');
        await pressShortcut(app, page, 'dock', digit('whatsapp'));
      }
      await revealDock(app, page, 'whatsapp');

      // Escape cancels while the mouse is still held. Its later release still clicks the
      // captured button in Chromium, but must not select it, even after the next task.
      const cancelled = (await tab(page, 'discord').boundingBox())!;
      await page.mouse.move(cancelled.x + cancelled.width / 2, cancelled.y + cancelled.height / 2);
      await page.mouse.down();
      check(await tab(page, 'discord').evaluate((button) => button.hasPointerCapture(1)), 'the tab captures the pointer on press, before a drag starts');
      await page.mouse.move(cancelled.x + cancelled.width / 2 + 15, cancelled.y + cancelled.height / 2);
      check(await page.evaluate(() => 'dragging' in document.getElementById('dock')!.dataset), 'the Escape regression starts with an active drag');
      await page.keyboard.press('Escape');
      await sleep(100);
      check(!(await page.evaluate(() => 'dragging' in document.getElementById('dock')!.dataset)), 'Escape cancels the drag while the mouse is held');
      await page.mouse.up();
      await sleep(300);
      check((await activeTab(page)) === 'whatsapp', 'releasing after Escape does not select the dragged service', await activeTab(page));
      check((await tabOrder(page)) === 'inbox proton-mail discord whatsapp messenger streamroom', 'Escape leaves the service order unchanged');
      // Escape counts as keyboard use. Click empty dock space to return to pointer use
      // before checking that a stale drag hold cannot keep the dock open.
      await page.mouse.click(1, 1);
      check(await lowerDock(app, 'whatsapp'), 'Escape cancellation does not hold the dock open');
      await revealDock(app, page, 'whatsapp');
      await clickTab(app, page, 'discord');
      check((await poll(() => activeTab(page), (id) => id === 'discord', 3000)) === 'discord', 'a deliberate click after Escape and release still selects');
      await pressShortcut(app, page, 'dock', digit('whatsapp'));
      await revealDock(app, page, 'whatsapp');

      // Drag Discord along the dock, past WhatsApp.
      const from = (await tab(page, 'discord').boundingBox())!;
      const past = (await tab(page, 'whatsapp').boundingBox())!;
      const y = from.y + from.height / 2;
      await page.mouse.move(from.x + from.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2 + 3, y);
      check(!(await page.evaluate(() => 'dragging' in document.getElementById('dock')!.dataset)), 'a press that moves 3px is not a drag yet');
      await page.mouse.move(past.x + past.width * 0.7, y, { steps: 8 });
      const mid = await page.evaluate(() => {
        const slot = document.querySelector<HTMLElement>('.tabs > .slot')!;
        const whatsapp = document.querySelector<HTMLElement>('.tab[data-id="whatsapp"]')!.parentElement!;
        return { dragging: 'dragging' in document.getElementById('dock')!.dataset, slot: !slot.hidden && slot.getBoundingClientRect().width > 0, whatsapp: whatsapp.style.transform };
      });
      check(mid.dragging && mid.slot && /^translateX\(-\d/.test(mid.whatsapp), 'dragging Discord past WhatsApp: a dashed slot shows where it lands and WhatsApp steps aside', JSON.stringify(mid));
      // The dock loses the pointer and the page reports it up and away: the drag holds the dock
      // up. (A synthetic mouseLeave would cancel the drag's pointer capture, which a real
      // pressed pointer keeps, so the dock page reports the pointer gone itself.)
      await page.evaluate(() => {
        const g = window as unknown as { __dragEnds: string[] };
        g.__dragEnds = [];
        for (const type of ['pointercancel', 'lostpointercapture', 'blur']) addEventListener(type, () => g.__dragEnds.push(type), true);
      });
      await page.evaluate(() => (window as unknown as { kainos: { reportPointer(over: boolean): void } }).kainos.reportPointer(false));
      await pointer(app, 'whatsapp', 'mouseMove', w / 2, h / 2);
      await sleep(1200);
      const held = await page.evaluate(() => ({ dragging: 'dragging' in document.getElementById('dock')!.dataset, ends: (window as unknown as { __dragEnds: string[] }).__dragEnds }));
      check(held.dragging && (await raisedDock(page)) && (await dockBounds(app)) !== null, 'while a tab is dragged, the floating dock stays up with the pointer off it and the page reporting it away', JSON.stringify(held));
      await screenshot(app, 'dock-order/1-dragging-dark');
      await page.mouse.move(past.x + past.width * 0.75, y);
      await page.mouse.up();
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp discord messenger streamroom', 3000)) === 'inbox proton-mail whatsapp discord messenger streamroom', 'dropping Discord after WhatsApp moves its tab there', await tabOrder(page));
      await sleep(300);
      check((await activeTab(page)) === 'whatsapp', 'dropping a tab does not select it', await activeTab(page));
      const savedOrder = () => (JSON.parse(readFileSync(stateFile, 'utf8')) as { serviceOrder?: string[] }).serviceOrder?.join(' ');
      check((await poll(async () => savedOrder(), (o) => o === 'inbox proton-mail whatsapp discord messenger streamroom gmail proton-drive thunderbird', 3000)) === 'inbox proton-mail whatsapp discord messenger streamroom gmail proton-drive thunderbird', '... and the new order is saved at once, Gmail, Proton Drive and Thunderbird (off) still last', savedOrder());
      check(/Discord moved to tab 4 of 6/.test(await announced(page)), '... and screen readers hear where it went', await announced(page));

      // A click with no movement still selects.
      await revealDock(app, page, 'whatsapp');
      await clickTab(app, page, 'messenger');
      check((await poll(() => activeTab(page), (id) => id === 'messenger', 3000)) === 'messenger' && (await tabOrder(page)) === 'inbox proton-mail whatsapp discord messenger streamroom', 'a click without movement still selects the service', await activeTab(page));

      // Ctrl+digits follow the dock as it is now.
      await pressShortcut(app, page, 'dock', 4);
      check((await activeTab(page)) === 'discord', 'after the move, Ctrl+4 opens Discord, the fourth tab', await activeTab(page));
      await pressShortcut(app, page, 'discord', 3);
      check((await activeTab(page)) === 'whatsapp', '... and Ctrl+3 WhatsApp', await activeTab(page));

      // Alt+Right and Alt+Left move the focused tab; plain arrows still only move focus.
      await revealDock(app, page, 'whatsapp');
      await tab(page, 'discord').focus();
      await page.keyboard.press('Alt+ArrowRight');
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp messenger discord streamroom', 3000)) === 'inbox proton-mail whatsapp messenger discord streamroom', 'Alt+Right moves the focused Discord tab one place right', await tabOrder(page));
      check((await dockFocus(page)) === 4, '... keeping keyboard focus on it', String(await dockFocus(page)));
      check(/Discord moved to tab 5 of 6/.test(await poll(() => announced(page), (t) => /tab 5 of 6/.test(t), 2000)), '... and says its new place to screen readers', await announced(page));
      await page.keyboard.press('Alt+ArrowRight');
      await poll(() => tabOrder(page), (o) => o.endsWith('streamroom discord'), 3000);
      await page.keyboard.press('Alt+ArrowRight');
      check(/already the last tab/.test(await poll(() => announced(page), (t) => /last tab/.test(t), 2000)), 'Alt+Right on the last tab says it is already last', await announced(page));
      await page.keyboard.press('Alt+ArrowLeft');
      await poll(() => tabOrder(page), (o) => o.endsWith('discord streamroom'), 3000);
      await page.keyboard.press('Alt+ArrowLeft');
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp discord messenger streamroom', 3000)) === 'inbox proton-mail whatsapp discord messenger streamroom', 'Alt+Left moves it back', await tabOrder(page));
      await page.keyboard.press('ArrowLeft');
      check((await dockFocus(page)) === 2 && (await tabOrder(page)) === 'inbox proton-mail whatsapp discord messenger streamroom', 'Left alone moves focus, not the tab', String(await dockFocus(page)));

      // Move left and right from the tab's menu.
      await revealActiveDock(app, page);
      await rightClickTab(app, page, 'discord');
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Discord', 5000);
      check(JSON.stringify(await menuItems(app)) === '["Reload Discord","Hibernate","In the background","Unmute notifications","Move left","Move right","Hide from dock","Sign out of Discord…"]', "Discord's menu has Hibernate, Move left, Move right and Hide from dock", JSON.stringify(await menuItems(app)));
      await clickMenuItem(app, 'Move left');
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail discord whatsapp messenger streamroom', 3000)) === 'inbox proton-mail discord whatsapp messenger streamroom', 'Move left moves Discord one place left', await tabOrder(page));
      await revealActiveDock(app, page);
      await rightClickTab(app, page, 'discord');
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Discord', 5000);
      await clickMenuItem(app, 'Move right');
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp discord messenger streamroom', 3000)) === 'inbox proton-mail whatsapp discord messenger streamroom', 'Move right moves it back', await tabOrder(page));
      await revealActiveDock(app, page);
      await rightClickTab(app, page, 'inbox');
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Texts', 5000);
      check(JSON.stringify(await menuItems(app)) === '["Reload Texts","Mute notifications","(Move left)","Move right","Sign out of Texts…"]', 'the first tab cannot move left, and Texts cannot be hidden', JSON.stringify(await menuItems(app)));

      // Hide from dock: the active Messenger hands over to Discord before it, not to the
      // hibernating Streamroom after it.
      await revealActiveDock(app, page);
      await clickTab(app, page, 'messenger');
      await poll(() => activeTab(page), (id) => id === 'messenger', 3000);
      await lowerDock(app, 'messenger');
      const full = (await revealDock(app, page, 'messenger'))!;
      await clickInDock(app, page, page.locator('#dock-options'));
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
      check(JSON.stringify(await menuItems(app)) === '["Always show the dock","(Hidden services)","Choose apps…","Commands…","Catch up","Search across apps…","Settings…","Theme","Quiet","Start at login","(Send files to phone…)","Send copied text to the phone","Folder for phone files (Downloads)…"]', 'with nothing hidden, Hidden services is there but greyed out', JSON.stringify(await menuItems(app)));
      await rightClickTab(app, page, 'messenger');
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Messenger', 5000);
      await clickMenuItem(app, 'Hide from dock');
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp discord streamroom', 3000)) === 'inbox proton-mail whatsapp discord streamroom', 'Hide from dock takes the Messenger tab out', await tabOrder(page));
      check((await poll(() => activeTab(page), (id) => id === 'discord', 3000)) === 'discord', '... and, as Messenger was open, opens Discord, the awake tab before it', await activeTab(page));
      check((await status(page, 'streamroom')) === 'hibernated', '... leaving the hibernating Streamroom asleep', String(await status(page, 'streamroom')));
      check((await serviceUrl(app, 'messenger')).startsWith('https://'), '... while Messenger keeps running', await serviceUrl(app, 'messenger'));
      await revealDock(app, page, 'discord');
      const narrow = await poll(() => dockBounds(app), (b) => b !== null && b.width < full.width - 20, 3000);
      check(narrow !== null && narrow.width < full.width - 20 && Math.abs(narrow.x + narrow.width / 2 - w / 2) <= 1, 'the floating dock narrows to the five tabs left, still centred', `${full.width} → ${narrow?.width}`);
      // Off the islands, so no hover shows in the shot.
      await page.mouse.move(2, 2);
      await sleep(300);
      await screenshot(app, 'dock-order/2-messenger-hidden-dark');
      await pressShortcut(app, page, 'dock', 4);
      check((await activeTab(page)) === 'discord', 'with Messenger hidden, Ctrl+4 is Discord, the fourth tab', await activeTab(page));

      // Hidden services brings it back in its old place.
      await revealActiveDock(app, page);
      await clickInDock(app, page, page.locator('#dock-options'));
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
      const hiddenItems = await submenuLabels(app, 'Hidden services');
      check(JSON.stringify(hiddenItems) === '["Show Messenger"]', 'Hidden services lists Messenger', JSON.stringify(hiddenItems));
      await clickMenuItem(app, 'Hidden services > Show Messenger');
      check((await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp discord messenger streamroom', 3000)) === 'inbox proton-mail whatsapp discord messenger streamroom', 'Show Messenger puts its tab back where it was', await tabOrder(page));
      await revealDock(app, page, 'discord');
      const widened = await poll(() => dockBounds(app), (b) => b !== null && Math.abs(b.width - full.width) <= 1, 3000);
      check(widened !== null && Math.abs(widened.width - full.width) <= 1, '... and the floating dock grows back to its full width (within a pixel of rounding)', `${widened?.width} (was ${full.width})`);

      // Hidden again for the second launch.
      await rightClickTab(app, page, 'messenger');
      await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Reload Messenger', 5000);
      await clickMenuItem(app, 'Hide from dock');
      await poll(() => tabOrder(page), (o) => o === 'inbox proton-mail whatsapp discord streamroom', 3000);

      await toggleAlways();
      await pickTheme(app, page, 'Carbon');
      await app.evaluate(({ nativeTheme }) => {
        nativeTheme.themeSource = 'system';
      });
      await page.emulateMedia({ colorScheme: null });
      await app.evaluate(({ BaseWindow }, [w1, h1]) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.setContentSize(w1!, h1!), [w0, h0]);
      await sleep(500);
    }

    // With a tray host, closing the window hides it to the tray instead of quitting.
    await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.close());
    const hidden = await poll(() => app.evaluate(({ BaseWindow }) => !BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.isVisible()), Boolean, 5000);
    check(hidden, 'with a tray host, closing the window hides it to the tray');
    check(bus!.trayItems.length > 0, 'the tray icon registers with the tray host', bus!.trayItems.join('; '));

    await app.evaluate(({ BaseWindow }) => {
      const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!;
      win.show();
      win.setBounds({ x: 120, y: 90, width: 1100, height: 720 });
    });
    check((await pressShortcut(app, page, 'dock', digit('proton-mail'))) === nth('proton-mail'), `Ctrl+${digit('proton-mail')} switches back to Proton Mail before quitting`);
    await sleep(800);
    await sendKey(app, 'dock', 'Q', ['control']);
    quitByKey = await exits(app, 10_000);
    check(quitByKey, 'Ctrl+Q quits the app');
  } finally {
    smsPhone?.close();
    await shutdown(app);
  }

  const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
  check(saved.activeServiceId === 'proton-mail', 'saves the last active service on quit', String(saved.activeServiceId));
  check(JSON.stringify(saved.bounds) === JSON.stringify({ x: 120, y: 90, width: 1100, height: 720 }), 'saves window size and position', JSON.stringify(saved.bounds));
  check(JSON.stringify(saved.mutedServiceIds) === '["discord"]', 'keeps the muted list', JSON.stringify(saved.mutedServiceIds));
  check(saved.theme === 'carbon', 'saves the picked theme', String(saved.theme));
  check(JSON.stringify(saved.serviceOrder) === '["inbox","proton-mail","whatsapp","discord","messenger","streamroom","gmail","proton-drive","thunderbird"]' && JSON.stringify(saved.hiddenServiceIds) === '["messenger"]', 'saves the dock order and the hidden Messenger', JSON.stringify({ serviceOrder: saved.serviceOrder, hiddenServiceIds: saved.hiddenServiceIds }));
  check(JSON.stringify(saved.hibernatedServiceIds) === '["streamroom"]', 'saves Streamroom as hibernating', JSON.stringify(saved.hibernatedServiceIds));
  check(saved.dockAlwaysShown === true && !('dockAlign' in saved) && !('barSide' in saved) && !('barAutoHide' in saved), 'saves Always show the dock, and nothing of the old alignment or side bar', JSON.stringify({ dockAlwaysShown: saved.dockAlwaysShown, dockAlign: saved.dockAlign, barSide: saved.barSide }));

  // Second launch, then the tray host goes away (a desktop with no tray): closing quits.
  // The host is only switched off after launch: without one at startup, Electron's tray falls
  // back to GTK, which crashes with no display. The app asks the session again at close time.
  app = await launch(profile);
  try {
    const page = await dockPage(app);
    bus!.setTrayHost(false);
    check((await activeIndex(page)) === nth('proton-mail'), 'second launch opens on Proton Mail');
    check((await tabOrder(page)) === 'inbox proton-mail whatsapp discord streamroom', 'second launch keeps the dragged order, with Messenger still hidden', await tabOrder(page));
    check((await status(page, 'streamroom')) === 'hibernated', 'second launch keeps Streamroom hibernating', String(await status(page, 'streamroom')));
    await stubMenusAndDialogs(app);
    await poll(() => status(page, 'proton-mail'), (value) => value === 'ready', 60_000);
    const [w, h] = await contentSize(app);
    const kept = await poll(() => dockBounds(app), (b) => b?.height === DOCK, 5000);
    check(JSON.stringify(kept) === JSON.stringify({ x: 0, y: h - DOCK, width: w, height: DOCK }), 'second launch keeps the dock shown in its strip', JSON.stringify(kept));
    const relaunched = await poll(() => themeAttributes(app, page), (t) => t === 'dock carbon, texts carbon', 5000);
    check(relaunched === 'dock carbon, texts carbon', 'second launch keeps Carbon on the dock and the Texts page', relaunched);
    const relaunchedBackground = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.getBackgroundColor().toLowerCase());
    check(relaunchedBackground === '#000000', "... and paints the window in Carbon's black from the start", relaunchedBackground);
    await clickInDock(app, page, page.locator('#dock-options'));
    await poll(() => menus(app), (all) => all.at(-1)?.labels[0] === 'Always show the dock', 5000);
    await clickMenuItem(app, 'Always show the dock');
    await pointer(app, 'dock', 'mouseLeave', 0, 0);
    await pointer(app, 'proton-mail', 'mouseMove', w / 2, h / 2);
    const gone = await poll(() => dockBounds(app), (b) => b === null, 3000);
    check(gone === null && (await viewBounds(app, 'proton-mail')).height === h, 'switching it off again hides the dock and gives the page the whole window');
    const bounds = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.getBounds());
    check(bounds.width === 1100 && bounds.height === 720, 'second launch restores the window size', JSON.stringify(bounds));
    await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.close()).catch(() => undefined);
    check(await exits(app, 10_000), 'with no tray host, closing the window quits');
  } finally {
    await shutdown(app);
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  failures.push('smoke test crashed');
} finally {
  bus?.stop();
}
if (warnings.length) console.log(`\n${warnings.length} live-site warning(s):\n- ${warnings.join('\n- ')}`);
console.log(failures.length ? `\n${failures.length} check(s) failed:\n- ${failures.join('\n- ')}` : '\nAll smoke checks passed.');
process.exit(failures.length ? 1 : 0);
