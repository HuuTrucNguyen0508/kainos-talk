import { Notification, app, ipcMain, nativeImage, type NativeImage, type Session, type WebContents } from 'electron';
import { Channel } from '../shared/ipc.ts';
import { iconAllowed, parseNotificationRequest } from '../shared/notification-request.ts';
import { IconCache } from './icon-cache.ts';
import { NotificationBook } from './notification-book.ts';
import { silenced, type QuietNow } from './quiet.ts';
import type { ServiceRuntime } from './service-runtime.ts';

const MAX_ICON_BYTES = 512 * 1024;
/**
 * During quiet, how long a page's notification waits for its page to ring: a call's notification
 * and its ringtone come together, in either order, and a call breaks through quiet.
 */
const RING_GRACE_MS = 1500;

export interface NotificationHost {
  runtimeFor(contents: WebContents): ServiceRuntime | undefined;
  isMuted(serviceId: string): boolean;
  /** Why quiet is on now, if it is. */
  quiet(): QuietNow | undefined;
  held(serviceId: string): void;
  /** Whether the service's page rings for a call. */
  ringing(serviceId: string): boolean;
  /** Brings the window forward on the service. */
  focusService(serviceId: string): void;
  readonly fallbackIcon: NativeImage;
}

/** Reads at most `limit` bytes; undefined if the body is longer. */
async function readCapped(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

/**
 * A sender's avatar, fetched only from the service's own image hosts: no cookies, no redirects,
 * at most 512 KB, within 3 s. Anything else gets the app icon.
 */
async function fetchIcon(ses: Session, iconHosts: readonly string[], url: string): Promise<NativeImage | undefined> {
  if (!iconAllowed(iconHosts, url)) return undefined;
  try {
    const response = await ses.fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3000) });
    if (!response.ok || !response.body) return undefined;
    if (Number(response.headers.get('content-length') ?? 0) > MAX_ICON_BYTES) return undefined;
    const bytes = await readCapped(response.body, MAX_ICON_BYTES);
    if (!bytes) return undefined;
    const image = nativeImage.createFromBuffer(bytes);
    return image.isEmpty() ? undefined : image;
  } catch {
    return undefined;
  }
}

const iconCaches = new WeakMap<Session, IconCache<NativeImage>>();
function loadIcon(ses: Session, hosts: readonly string[], url: string): Promise<NativeImage | undefined> {
  if (!iconAllowed(hosts, url)) return Promise.resolve(undefined);
  let cache = iconCaches.get(ses);
  if (!cache) {
    cache = new IconCache<NativeImage>();
    iconCaches.set(ses, cache);
  }
  return cache.get(url, () => fetchIcon(ses, hosts, url));
}

/** Whether `held` stays true for `ms`, checked every 100 ms; false as soon as it is not. */
async function heldFor(held: () => boolean, ms: number): Promise<boolean> {
  const until = performance.now() + ms;
  while (held()) {
    if (performance.now() >= until) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Shows page notifications as native ones, unless the service is muted or Kainos is quiet (a
 * page ringing for a call still shows). Clicking one opens
 * the service and passes the click back to the page, so it can open the right chat.
 * Each one emits an app 'kainos-notification' event, which the smoke test listens to.
 */
export function forwardNotifications(host: NotificationHost): void {
  const book = new NotificationBook<{ close(): void }>();

  ipcMain.on(Channel.notificationShow, async (event, raw: unknown) => {
    const contents = event.sender;
    if (contents.isDestroyed()) return;
    const runtime = host.runtimeFor(contents);
    const request = parseNotificationRequest(raw);
    if (!runtime || !request) return;
    const serviceId = runtime.service.id;
    const sender = contents.id;
    book.begin(sender, request.id);
    const held = () => !contents.isDestroyed() && !host.isMuted(serviceId)
      && silenced(host.ringing(serviceId) ? 'web-call' : 'page', host.quiet());
    const stillHeld = held() && (await heldFor(held, RING_GRACE_MS));
    if (contents.isDestroyed() || host.runtimeFor(contents) !== runtime) {
      book.abandon(sender, request.id);
      return;
    }
    const muted = host.isMuted(serviceId);
    const quiet = !muted && stillHeld;
    let ended = false;
    const closePage = () => {
      if (ended) return;
      ended = true;
      if (!contents.isDestroyed()) contents.send(Channel.notificationClose, request.id);
    };
    if (muted || quiet || !Notification.isSupported()) {
      const pending = book.abandon(sender, request.id);
      closePage();
      if (quiet && pending) host.held(serviceId);
      app.emit('kainos-notification', { serviceId, muted, quiet, notification: undefined });
      return;
    }
    const icon = (await loadIcon(contents.session, runtime.service.iconHosts, request.icon)) ?? host.fallbackIcon;
    // The page closed while its icon loaded (its service hibernated, or was signed out).
    if (contents.isDestroyed() || host.runtimeFor(contents) !== runtime) {
      book.abandon(sender, request.id);
      return;
    }
    const notification = new Notification({ title: request.title, body: request.body, silent: request.silent, icon });
    const item = {
      close: () => {
        notification.close();
        book.ended(sender, request.id, item);
        closePage();
      },
    };
    notification.on('close', () => {
      book.ended(sender, request.id, item);
      closePage();
    });
    if (!book.show(sender, request.id, request.tag, item)) {
      closePage();
      return;
    }
    notification.on('click', () => {
      host.focusService(serviceId);
      if (!contents.isDestroyed()) contents.send(Channel.notificationClick, request.id);
    });
    notification.show();
    app.emit('kainos-notification', { serviceId, muted, quiet, notification });
  });

  ipcMain.on(Channel.notificationClose, (event, id: unknown) => {
    if (typeof id === 'number') book.close(event.sender.id, id);
  });
}
