import { MAX_CAPTION, MAX_PICTURE_BYTES, isPictureKey, pictureNumber, type PictureDraft, type PictureOutcome } from '../shared/sms-picture.ts';
import { randomBytes, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { announce } from './mdns.ts';
import { createTransfers, isFileFrame, type FileOutcome, type TransferWire, type Transfers } from './file-transfer.ts';
import { newMissedCalls } from './missed-calls.ts';
import { join } from 'node:path';
import { createServer, type TLSSocket } from 'node:tls';
import {
  MAX_FRAME_BYTES,
  MAX_TEXT_CHARS,
  MIN_SYNC_VERSION,
  PC_CAPS,
  SYNC_PORT,
  SYNC_SERVICE,
  SYNC_VERSION,
  frameHash,
  isLocalAddress,
  isTailnetAddress,
  tailnetAddresses,
  pairingCode,
  pairingCommit,
  parsePhoneFrame,
  isBrowseOffset,
  isRequestId,
  isContactQuery,
  type BrowseResult,
  type ContactsResult,
  type CallEntry,
  type LiveCall,
  type PcFrame,
  type PhoneFrame,
  type SyncConversation,
  type SyncMessage,
} from '../shared/sync-protocol.ts';
import { LINK_LOST, NO_ANSWER, isPhoneNumber, mayHaveSent, type CallAudio, type PhoneBattery, type Returned, type SmsState } from '../shared/sms.ts';

function isPicture(value: unknown): value is PictureDraft {
  if (!value || typeof value !== 'object') return false;
  const { generation, key, to, caption, jpeg } = value as Partial<PictureDraft>;
  if (!Number.isSafeInteger(generation)) return false;
  if (key !== null && !isPictureKey(key)) return false;
  if (typeof to !== 'string' || pictureNumber(to) !== to || typeof caption !== 'string' || caption.length > MAX_CAPTION) return false;
  if (typeof jpeg !== 'string' || jpeg.length > MAX_PICTURE_BYTES / 3 * 4 || !jpeg.startsWith('/9j/')) return false;
  const data = Buffer.from(jpeg, 'base64');
  return data.toString('base64') === jpeg && data.at(-2) === 0xff && data.at(-1) === 0xd9;
}

export interface SmsSyncOptions {
  /** Where the certificate and the paired phone are kept. */
  readonly dir: string;
  readonly port?: number;
  /** Advertise the PC on the network with mDNS. */
  readonly advertise?: boolean;
  readonly onChange: () => void;
  /** A message arrived that the user has not seen. */
  readonly onIncoming: (conversation: SyncConversation, message: SyncMessage) => void;
  /** A new recent missed call appeared in the phone's call log. */
  readonly onMissedCall?: (entry: CallEntry) => void;
  /** Missed calls already notified, kept by the caller so a restart of the sync doesn't repeat them. */
  readonly notifiedMissed?: Set<string>;
  /** Whether call sound reaches this PC; kept outside, by the Bluetooth link. */
  readonly callAudio?: () => CallAudio | null;
  /** Where files from the phone go, asked as each one starts: the folder the user chose. */
  readonly downloads: () => string;
  /** The phone sent its clipboard. */
  readonly onClip?: (text: string) => void;
  /** Text or a link was shared from the phone. */
  readonly onShareText?: (text: string) => void;
  readonly onFileReceived?: (outcome: FileOutcome, fetch?: string) => void;
  readonly onFetchFailed?: (id: string, error: string) => void;
  readonly onLinkLost?: () => void;
  readonly onPhoneChanged?: () => void;
  /** A file sent with `sendFiles` reached the phone, or did not. */
  readonly onFileSent?: (outcome: FileOutcome) => void;
  /** A phone was paired, maybe in place of another: what the page holds of that one is stale. */
  readonly onPaired?: () => void;
}

export interface SmsSync {
  state(): SmsState;
  /** Sends a reply through the phone; false when no phone is connected. */
  reply(key: string, text: string): boolean;
  markRead(key: string): void;
  /** Answers the pairing request that shows `code`; a newer request with another code is left alone. */
  answerPairing(accept: boolean, code: string): void;
  /** Lets a phone pair for the next two minutes although one is paired already, which it replaces. */
  allowPairing(): void;
  forgetPhone(): void;
  /** Sends a new text to a number through the phone; false when no phone is connected. */
  send(to: string, text: string): boolean;
  sendPicture(picture: unknown): Promise<PictureOutcome>;
  /** Answers the ringing call; false when no phone is connected or nothing rings. */
  answer(): boolean;
  /** Ends the call, or declines it while it rings. */
  hangUp(): boolean;
  /** Calls a number, or the one number of a text conversation, from the phone. */
  dial(to: { readonly number: string } | { readonly key: string }): boolean;
  /** Rings the phone loudly; false when it can't ring (not connected, no `ring`) or a ring is on its way. */
  ring(): boolean;
  /** Puts text on the phone's clipboard; false when no phone is connected or the text is empty or too long. */
  sendClip(text: string): boolean;
  /** Sends files to the phone's Downloads, one at a time; false when no phone is connected. */
  sendFiles(paths: readonly string[]): boolean;
  /** A picture from a message (JPEG bytes); fetched from the phone once, then cached. */
  image(id: string): Promise<Buffer | null>;
  /**
   * A page of a folder the phone shares, from `offset`; `ref` null lists the shared folders.
   * Fails, without asking, when the phone can't browse (`canBrowse` in the state).
   */
  browse(ref: string | null, offset: number): Promise<BrowseResult>;
  /** Asks the phone for a file; once it says yes, the file arrives like one shared from it. */
  fetch(ref: string, id: string): Promise<{ readonly ok: boolean; readonly error: string | null }>;
  /**
   * The phone's contacts matching a name or number. Fails, without asking, when the phone can't
   * search them (`canFindContacts` in the state). The answer is handed back and never kept.
   */
  findContacts(query: string): Promise<ContactsResult>;
  /**
   * Asks the connected phone for a pong now, and drops the link if none comes in the usual grace.
   * For when the PC wakes: its timers stood still while it slept, so the next ping is far off.
   */
  probe(): void;
  /** Closes the server and every connection. */
  stop(): Promise<void>;
}

interface PairedPhone {
  readonly id: string;
  readonly name: string;
  /** SHA-256 of the phone's own certificate: the only one it may connect with. */
  readonly fingerprint: string;
}

/**
 * A phone asking to pair. `committed`: it sent `pair` with its commitment and got this PC's nonce;
 * nothing shows yet. `shown`: its nonce matched the commitment, and both screens show the code.
 */
type Pairing = { readonly line: Line; readonly device: string; readonly phoneFingerprint: string; readonly timer: NodeJS.Timeout } & (
  | { readonly phase: 'committed'; readonly commit: string; readonly pcNonce: string }
  | { readonly phase: 'shown'; readonly code: string; pcAccepted: boolean; phoneConfirmed: boolean }
);

interface Tls {
  readonly key: string;
  readonly cert: string;
}

const PAIRING_TIMEOUT_MS = 120_000;
/** A phone reveals its nonce as soon as it has this PC's: a pairing still committed after this ends. */
const COMMITTED_TIMEOUT_MS = 10_000;
/**
 * After a pairing ends before its code showed, the next must wait this long. Each try tells a
 * device in the middle whether this PC's code would match the one it holds on the phone, one
 * chance in a million; unthrottled, it could try thousands a second.
 */
const PAIRING_COOLDOWN_MS = 2_000;
/** The failures and pending map's key for a new text (not a conversation). */
const NEW_TEXT = '\u0000new';
/** The failures and pending map's key for a call action (answer, hang up, dial). */
const CALL = '\u0000call';
/** The failures and pending map's key for Ring phone. */
const RING = '\u0000ring';
const REPLY_TIMEOUT_MS = 30_000;
// Allow the phone's two-minute MMS callback timeout to arrive first.
const PICTURE_TIMEOUT_MS = 135_000;
/** Why a browse or fetch fails on a phone whose Kainos Talk can't share folders. */
const CANNOT_BROWSE = 'update Kainos Talk on the phone to browse its files';
/** Why a contacts search fails on a phone whose Kainos Talk can't search its contacts. */
const CANNOT_FIND_CONTACTS = 'update Kainos Talk on the phone to search its contacts';
/** How a contacts search ends when a newer one is sent: the phone answers only the newest. */
const SUPERSEDED = 'replaced by a newer search';
type Answer = Extract<PhoneFrame, { t: 'browseResult' | 'replyResult' | 'contactsResult' | 'pictureResult' }>;
/** What each request the phone answers by its id is answered with. */
const EXPECTS = { browse: 'browseResult', fetch: 'replyResult', findContacts: 'contactsResult', sendPicture: 'pictureResult' } as const satisfies Record<string, Answer['t']>;
/** Why a text failed when the phone's thread shows it could not send it. */
const NOT_SENT_ON_PHONE = 'the phone could not send it';
const IMAGE_TIMEOUT_MS = 20_000;
/** Bytes of pictures kept in memory; the oldest go first. */
const IMAGE_CACHE_BYTES = 24 * 1024 * 1024;
/** Under the phone's 90 s read timeout; each ping wakes the phone's Wi-Fi, so no more often. */
const PING_EVERY_MS = 60_000;
/** The phone answers a ping at once; none within this long and it is gone. */
const PONG_GRACE_MS = 20_000;
/** A connection that is not a connected phone (pairing, or one that never said hello) and went quiet. */
const DEAD_AFTER_MS = 150_000;
/** How long Connect another phone lets a phone ask to pair. */
const PAIRING_OPEN_MS = 120_000;

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Written through a temporary file, readable by this user only. */
function writeJson(file: string, value: unknown): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}


async function loadTls(dir: string): Promise<Tls> {
  const file = join(dir, 'tls.json');
  const saved = readJson<Tls>(file);
  if (saved?.key && saved.cert) return saved;
  const { generate } = await import('selfsigned');
  const notBeforeDate = new Date(Date.now() - 86_400_000);
  const notAfterDate = new Date(notBeforeDate.getTime() + 20 * 365 * 86_400_000);
  const pems = await generate([{ name: 'commonName', value: 'Kainos Talk' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
  });
  const tls = { key: pems.private, cert: pems.cert };
  writeJson(file, tls);
  return tls;
}

/** One line-delimited JSON connection. */
class Line implements TransferWire {
  private buffer = '';
  readonly socket: TLSSocket;
  constructor(socket: TLSSocket, onFrame: (frame: PhoneFrame, line: string) => void) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      // Only the new data can hold the end of the line: a file chunk comes in many pieces.
      let from = this.buffer.length;
      this.buffer += chunk;
      if (this.buffer.length > MAX_FRAME_BYTES) return socket.destroy();
      let end: number;
      while ((end = this.buffer.indexOf('\n', from)) >= 0) {
        from = 0;
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        const frame = parsePhoneFrame(line);
        if (!frame) return socket.destroy();
        onFrame(frame, line);
        // Refused or denied: the lines sent after that frame are not read.
        if (socket.writableEnded || socket.destroyed) return;
      }
    });
  }
  /** False when the socket's buffer is full. */
  send(frame: PcFrame): boolean {
    return this.socket.destroyed || this.socket.write(`${JSON.stringify(frame)}\n`);
  }
  drained(): Promise<void> {
    const { socket } = this;
    if (socket.destroyed || !socket.writableNeedDrain) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        socket.off('drain', done);
        socket.off('close', done);
        resolve();
      };
      socket.on('drain', done);
      socket.on('close', done);
    });
  }
  pause(): void {
    this.socket.pause();
  }
  resume(): void {
    this.socket.resume();
  }
}

/**
 * The PC end of SMS sync: a TLS server on the local network that the paired phone connects to.
 * Texts are kept in memory only. They outlive a dropped connection: the welcome tells the phone
 * what is held, and the phone sends only what changed.
 */
export async function startSmsSync(options: SmsSyncOptions): Promise<SmsSync> {
  mkdirSync(options.dir, { recursive: true });
  const tls = await loadTls(options.dir);
  const fingerprint = new X509Certificate(tls.cert).fingerprint256.replaceAll(':', '');
  let generation = 0;
  const phoneFile = join(options.dir, 'phone.json');
  // A phone paired before certificates (protocol 1, a shared secret) must pair again.
  let phone = readJson<PairedPhone>(phoneFile) ?? undefined;
  if (phone && !phone.fingerprint) phone = undefined;
  const port = options.port ?? SYNC_PORT;

  let listenError: string | undefined;
  let connection: Line | undefined;
  /** Each phone link's ping, to send one out of turn. */
  const pings = new WeakMap<Line, () => void>();
  /** The connected phone's files. */
  let transfers: Transfers | undefined;
  let connectedAt = 0;
  /** What the connected phone can do, from its hello. */
  let phoneCaps: ReadonlySet<string> = new Set();
  /** The connected phone's battery, once it sent one. */
  let battery: PhoneBattery | null = null;
  let pairing: Pairing | undefined;

  function disconnectPhone(): void {
    const oldConnection = connection;
    const oldTransfers = transfers;
    connection = undefined;
    transfers = undefined;
    oldTransfers?.close();
    oldConnection?.socket.destroy();
  }

  /** Pairing ends once the user confirmed the code on both screens. */
  function finishPairing(): void {
    if (pairing?.phase !== 'shown' || !pairing.pcAccepted) return;
    // Waiting for the phone shows on the PC only after Connect; before it, nothing changes there.
    if (!pairing.phoneConfirmed) return changed();
    const { line, device, phoneFingerprint } = pairing;
    phone = { id: randomUUID(), name: device, fingerprint: phoneFingerprint };
    writeJson(phoneFile, phone);
    disconnectPhone();
    dropPhoneData();
    pairingOpenUntil = 0;
    options.onPaired?.();
    line.send({ t: 'paired', deviceId: phone.id });
    line.socket.end();
    endPairing();
  }
  const conversations = new Map<string, SyncConversation>();
  /**
   * The `frameHash` of the frame each conversation came in, by its key. One changed here (marked
   * read) has none, so the phone sends it again.
   */
  const hashes = new Map<string, string>();
  const seen = new Set<string>();
  /** A text a request carried: for a reply, also the messages its conversation held before it. */
  type Sent = { readonly text: string; readonly to?: string; readonly before?: ReadonlySet<string> };
  const replies = new Map<string, { key: string; timer: NodeJS.Timeout; sent: Sent | undefined }>();
  const failures = new Map<string, string>();
  /** The last text that failed under each key, until the next send there: the page puts it back. */
  const returned = new Map<string, Returned & Sent>();
  /** A returned text the phone showed it sent after all, by key: its id, for the page to take out. */
  const sentAfterAll = new Map<string, string>();
  /**
   * What the phone's copy of a conversation says of a text sent there: a new bubble with it,
   * sent or failed, or none yet (also while it is still sending).
   */
  function outcomeOnPhone(key: string, sent: Sent): 'sent' | 'failed' | undefined {
    const bubbles = conversations.get(key)?.messages.filter((m) => m.outgoing && !sent.before?.has(m.id) && m.text.trim() === sent.text.trim() && m.status !== 'sending') ?? [];
    // One that went out wins over one that failed: the text may have been sent again on the phone.
    if (bubbles.some((m) => m.status !== 'failed')) return 'sent';
    return bubbles.length > 0 ? 'failed' : undefined;
  }
  /** Files a request's failure, and the text it carried to go back in its box. */
  function fail(key: string, why: string, id: string, sent: Sent | undefined): void {
    // The link went before the answer, but the phone's thread may already tell.
    if (sent?.before && mayHaveSent(why)) {
      const outcome = outcomeOnPhone(key, sent);
      if (outcome === 'sent') return;
      if (outcome === 'failed') why = NOT_SENT_ON_PHONE;
    }
    failures.set(key, why);
    if (sent) returned.set(key, { id, ...sent });
  }
  let call: LiveCall | null = null;
  let callLog: readonly CallEntry[] = [];
  /** Missed-call ids already notified since Kainos started (in memory only). */
  const notifiedMissed = options.notifiedMissed ?? new Set<string>();
  /** Recent pictures, oldest first, so the cache can drop the oldest. */
  const images = new Map<string, Buffer>();
  let imageBytes = 0;
  const imageWaiters = new Map<string, ((picture: Buffer | null) => void)[]>();
  /** Browses, fetches, pictures and contacts searches the phone has not answered, by request ID. A fetch has no reply deadline. */
  const asked = new Map<string, { readonly expects: Answer['t']; readonly timer: NodeJS.Timeout | undefined; readonly settle: (answer: Answer | string) => void }>();
  /** While a phone is paired, another may ask to pair only until then (after Connect another phone). */
  let pairingOpenUntil = 0;
  /** The paired phone's protocol version, when it last knocked with one this PC doesn't speak. */
  let phoneVersion: number | undefined;

  /** Everything the paired phone sent, dropped when it is forgotten or another phone takes its place. */
  function dropPhoneData(): void {
    generation++;
    for (const pending of replies.values()) clearTimeout(pending.timer);
    replies.clear();
    failures.clear();
    returned.clear();
    sentAfterAll.clear();
    phoneVersion = undefined;
    conversations.clear();
    hashes.clear();
    seen.clear();
    callLog = [];
    notifiedMissed.clear();
    call = null;
    images.clear();
    imageBytes = 0;
    settleImageWaiters();
    settleAsked();
    options.onPhoneChanged?.();
  }
  /** The phone's connection is gone (or replaced): what waited on it fails, and asks again next time. */
  function connectionLost(): void {
    // Out of touch, the PC can't tell when the call ends; a stale ringing bar is worse than none.
    call = null;
    battery = null;
    for (const [id, pending] of replies) {
      clearTimeout(pending.timer);
      fail(pending.key, LINK_LOST, id, pending.sent);
      replies.delete(id);
    }
    settleImageWaiters();
    settleAsked();
    options.onLinkLost?.();
  }
  function settleAsked(): void {
    for (const { timer, settle } of asked.values()) {
      clearTimeout(timer);
      settle(LINK_LOST);
    }
    asked.clear();
  }
  /** Requests for pictures that will not come now: on a new connection they are asked for again. */
  function settleImageWaiters(): void {
    for (const waiters of imageWaiters.values()) for (const done of waiters) done(null);
    imageWaiters.clear();
  }

  // A reconnect brings the whole inbox as one frame per conversation; the app hears of it once.
  let changeQueued: NodeJS.Immediate | undefined;
  const changed = () => {
    changeQueued ??= setImmediate(() => {
      changeQueued = undefined;
      options.onChange();
    });
  };
  const sockets = new Set<TLSSocket>();
  let withdraw: (() => Promise<void>) | undefined;

  /** Until then, a `pair` is refused: see PAIRING_COOLDOWN_MS. */
  let pairingCooldownUntil = 0;
  function endPairing(): void {
    if (!pairing) return;
    if (pairing.phase === 'committed') pairingCooldownUntil = Date.now() + PAIRING_COOLDOWN_MS;
    clearTimeout(pairing.timer);
    pairing = undefined;
    changed();
  }
  function refusePairing(line: Line): void {
    line.send({ t: 'pairRefused' });
    line.socket.end();
    if (pairing?.line === line) endPairing();
  }
  /** The phone's nonce: it must be the one it committed to before it learned this PC's. */
  function revealNonce(line: Line, nonce: string): void {
    if (pairing?.line !== line || pairing.phase !== 'committed') return refusePairing(line);
    const { commit, pcNonce, device, phoneFingerprint, timer } = pairing;
    if (!timingSafeEqual(Buffer.from(pairingCommit(nonce)), Buffer.from(commit))) return refusePairing(line);
    const code = pairingCode(fingerprint, phoneFingerprint, nonce, pcNonce);
    // The code shows now: the user gets the whole pairing time from here.
    clearTimeout(timer);
    pairing = { line, device, phoneFingerprint, timer: setTimeout(() => refusePairing(line), PAIRING_TIMEOUT_MS), phase: 'shown', code, pcAccepted: false, phoneConfirmed: false };
    changed();
  }

  function receive(frame: PhoneFrame, line: string): void {
    if (frame.t === 'ignored') return;
    if (frame.t === 'clip') return options.onClip?.(frame.text);
    if (frame.t === 'shareText') return options.onShareText?.(frame.text);
    if (frame.t === 'conversation') {
      const { conversation } = frame;
      conversations.set(conversation.key, conversation);
      hashes.set(conversation.key, frameHash(line));
      for (const message of conversation.messages) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        // Texts the phone sends again on connecting are old news; only new ones notify.
        if (!message.outgoing && message.timeMs >= connectedAt - 30_000) options.onIncoming(conversation, message);
      }
      const back = returned.get(conversation.key);
      const failure = failures.get(conversation.key);
      if (back && failure && mayHaveSent(failure)) {
        // The phone may have sent it after all. A new bubble with it settles that: sent, the text
        // is not put back (or is taken out of the box); failed, it is a plain failure. Without one,
        // the warning stays: a retry could send it twice.
        const outcome = outcomeOnPhone(conversation.key, back);
        if (outcome === 'sent') {
          failures.delete(conversation.key);
          returned.delete(conversation.key);
          sentAfterAll.set(conversation.key, back.id);
        } else if (outcome === 'failed') {
          failures.set(conversation.key, NOT_SENT_ON_PHONE);
        }
      } else {
        failures.delete(conversation.key);
      }
    } else if (frame.t === 'image') {
      const picture = frame.data ? Buffer.from(frame.data, 'base64') : null;
      if (picture) {
        imageBytes += picture.length - (images.get(frame.id)?.length ?? 0);
        images.delete(frame.id);
        images.set(frame.id, picture);
        while (imageBytes > IMAGE_CACHE_BYTES) {
          const [oldest, bytes] = images.entries().next().value!;
          images.delete(oldest);
          imageBytes -= bytes.length;
        }
      }
      for (const done of imageWaiters.get(frame.id) ?? []) done(picture);
      imageWaiters.delete(frame.id);
      return;
    } else if (frame.t === 'call') {
      call = frame.call;
    } else if (frame.t === 'callLog') {
      const previous = callLog;
      callLog = frame.calls;
      for (const entry of newMissedCalls(previous, callLog, notifiedMissed, Date.now())) {
        notifiedMissed.add(entry.id);
        options.onMissedCall?.(entry);
      }
    } else if (frame.t === 'battery') {
      battery = { level: frame.level, charging: frame.charging };
    } else if (frame.t === 'removed') {
      conversations.delete(frame.key);
      hashes.delete(frame.key);
      failures.delete(frame.key);
      returned.delete(frame.key);
      sentAfterAll.delete(frame.key);
    } else if (frame.t === 'fetchFailed') {
      if (canBrowse()) {
        const request = asked.get(frame.id);
        if (request?.expects === 'replyResult') {
          asked.delete(frame.id);
          request.settle({ t: 'replyResult', id: frame.id, ok: false, error: frame.error });
        }
        options.onFetchFailed?.(frame.id, frame.error);
      }
      return;
    } else if (frame.t === 'browseResult' || frame.t === 'replyResult' || frame.t === 'contactsResult' || frame.t === 'pictureResult') {
      const request = asked.get(frame.id);
      if (request?.expects === frame.t) {
        asked.delete(frame.id);
        clearTimeout(request.timer);
        return request.settle(frame);
      }
      if (frame.t !== 'replyResult') return;
      const pending = replies.get(frame.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      replies.delete(frame.id);
      if (!frame.ok) fail(pending.key, frame.error ?? 'failed', frame.id, pending.sent);
    }
    changed();
  }

  const pendingUnder = (key: string) => [...replies.values()].some((pending) => pending.key === key);
  /** One call action at a time: a second click before the phone answers is dropped. */
  const callPending = () => pendingUnder(CALL);
  const canRing = () => connection !== undefined && phoneCaps.has('ring');
  const canBrowse = () => connection !== undefined && phoneCaps.has('files');
  const canSendPicture = () => connection !== undefined && phoneCaps.has('sendPicture');
  const canFindContacts = () => connection !== undefined && phoneCaps.has('contacts');

  /** Sends a frame the phone answers by its id, and resolves with the answer, or why none came. */
  function ask(frame: Extract<PcFrame, { t: keyof typeof EXPECTS }>): Promise<Answer | string> {
    const { id } = frame;
    return new Promise((settle) => {
      // A fetch is answered once the user allowed it on the phone, which may take a while.
      const timer = frame.t !== 'fetch' ? setTimeout(() => {
        asked.delete(id);
        settle(NO_ANSWER);
      }, frame.t === 'sendPicture' ? PICTURE_TIMEOUT_MS : REPLY_TIMEOUT_MS) : undefined;
      asked.set(id, { expects: EXPECTS[frame.t], timer, settle });
      connection!.send(frame);
    });
  }

  /**
   * Sends a frame the phone answers with a `replyResult`, and files its outcome under [key]: a
   * conversation, a new text or a call action. No answer in time counts as a failure.
   */
  function request(key: string, frame: (id: string) => PcFrame, sent?: Sent): true {
    const id = randomUUID();
    failures.delete(key);
    returned.delete(key);
    sentAfterAll.delete(key);
    replies.set(id, {
      key,
      sent,
      timer: setTimeout(() => {
        replies.delete(id);
        fail(key, NO_ANSWER, id, sent);
        changed();
      }, REPLY_TIMEOUT_MS),
    });
    connection!.send(frame(id));
    changed();
    return true;
  }
  /** A text that could not even leave: no phone is connected. */
  function notSent(key: string, sent: Sent): false {
    fail(key, 'phone not connected', randomUUID(), sent);
    changed();
    return false;
  }

  // Each phone proves itself with its own self-signed certificate, checked against the one it
  // paired with, so no CA is involved and no shared secret exists.
  const server = createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false }, (socket) => {
    if (!isLocalAddress(socket.remoteAddress ?? '')) return socket.destroy();
    const peer = socket.getPeerX509Certificate();
    if (!peer) return socket.destroy();
    const phoneFingerprint = peer.fingerprint256.replaceAll(':', '');
    sockets.add(socket);
    let lastHeard = Date.now();
    let pongDue: NodeJS.Timeout | undefined;
    let pongPending = false;
    const armPongGrace = () => {
      clearTimeout(pongDue);
      pongDue = setTimeout(() => socket.destroy(), PONG_GRACE_MS);
    };
    let role: 'unknown' | 'pairing' | 'phone' = 'unknown';
    let ownTransfers: Transfers | undefined;
    const first = setTimeout(() => role === 'unknown' && socket.destroy(), 10_000);
    const line: Line = new Line(socket, (frame, text) => {
      lastHeard = Date.now();
      pongPending = false;
      clearTimeout(pongDue);
      if (role === 'phone') {
        if (connection !== line) return;
        return isFileFrame(frame) ? ownTransfers?.receive(frame) : receive(frame, text);
      }
      if (role === 'pairing') {
        if (frame.t === 'pairNonce') return revealNonce(line, frame.nonce);
        if (frame.t !== 'pairConfirm') return;
        // Codes match before the phone revealed its nonce: no code was shown to match.
        if (pairing?.line !== line || pairing.phase !== 'shown') return refusePairing(line);
        pairing.phoneConfirmed = true;
        return finishPairing();
      }
      clearTimeout(first);
      // A nonce comes only after this PC answered a pair with its own.
      if (frame.t === 'pairNonce') return refusePairing(line);
      const supported = (frame.t === 'pair' || frame.t === 'hello') && frame.v >= MIN_SYNC_VERSION;
      // The paired phone, back with a version this PC speaks (to pair again): no longer another version.
      const pairedCert = phone !== undefined && timingSafeEqual(Buffer.from(phoneFingerprint), Buffer.from(phone.fingerprint));
      if (supported && pairedCert && phoneVersion !== undefined) {
        phoneVersion = undefined;
        changed();
      }
      if (frame.t === 'pair' && frame.commit !== null) {
        // Pairing happens on the Wi-Fi, where the phone finds this PC. Over Tailscale only the
        // paired phone connects: other people's devices on a shared tailnet can't ask to pair.
        if (isTailnetAddress(socket.remoteAddress ?? '')) {
          line.send({ t: 'denied', reason: 'tailnet' });
          return socket.end();
        }
        // A paired phone is replaced only when the user asked for that on this PC: any device on
        // the network can ask to pair, and a paired one gets the clipboard, links and files.
        // The paired phone itself may pair again (after Forget on the phone); it keeps its key.
        if (phone && phoneFingerprint !== phone.fingerprint && Date.now() > pairingOpenUntil) {
          line.send({ t: 'denied', reason: 'paired' });
          return socket.end();
        }
        if (pairing || Date.now() < pairingCooldownUntil) return refusePairing(line);
        role = 'pairing';
        const pcNonce = randomBytes(16).toString('base64');
        line.send({ t: 'pairCode', nonce: pcNonce });
        // Nothing shows on this PC until the phone's nonce matches its commitment.
        pairing = { line, device: frame.device, phoneFingerprint, timer: setTimeout(() => refusePairing(line), COMMITTED_TIMEOUT_MS), phase: 'committed', commit: frame.commit, pcNonce };
        return;
      }
      if (frame.t === 'hello' && supported && phone && frame.deviceId === phone.id) {
        if (timingSafeEqual(Buffer.from(phoneFingerprint), Buffer.from(phone.fingerprint))) {
          role = 'phone';
          // A phone back on a new link before its old one closed: the old one's requests end now.
          if (connection) {
            disconnectPhone();
            connectionLost();
          }
          connection = line;
          connectedAt = Date.now();
          phoneVersion = undefined;
          phoneCaps = new Set(frame.caps);
          battery = null;
          ownTransfers = transfers = createTransfers({
            wire: line,
            dir: options.downloads,
            onReceived: (outcome, fetch) => options.onFileReceived?.(outcome, fetch),
            onSent: (outcome) => options.onFileSent?.(outcome),
          });
          const held = Object.fromEntries([...conversations.keys()].map((key) => [key, hashes.get(key) ?? '']));
          line.send({ t: 'welcome', v: SYNC_VERSION, caps: PC_CAPS, name: hostname(), conversations: held, tailnet: tailnetAddresses(networkInterfaces()) });
          changed();
          return;
        }
      }
      // An older protocol version is not a forgotten phone: the phone keeps trying, and
      // reconnects once it is updated. A newer one talks down to this PC, so it is never refused.
      const wrongVersion = (frame.t === 'hello' || frame.t === 'pair') && !supported;
      // Said on this PC too, where the user is, but only for the paired phone (connecting, or
      // pairing again after Forget on the phone): any device can knock.
      if (wrongVersion && pairedCert && phoneVersion !== frame.v) {
        phoneVersion = frame.v;
        changed();
      }
      line.send({ t: 'denied', reason: wrongVersion ? 'version' : frame.t === 'hello' ? 'unknown phone' : 'unsupported' });
      socket.end();
    });
    const sendPing = () => {
      if (role !== 'phone') return;
      line.send({ t: 'ping' });
      // A whole frame from the phone, the pong included, cancels this; so does a pause in the data
      // shorter than the grace, since a big picture on a slow link is a frame still arriving.
      pongPending = true;
      armPongGrace();
    };
    pings.set(line, sendPing);
    const ping = setInterval(() => {
      if (Date.now() - lastHeard > DEAD_AFTER_MS) return socket.destroy();
      sendPing();
    }, PING_EVERY_MS);
    // Any data is a sign of life, not only a whole frame: a picture on a slow link can take longer
    // than DEAD_AFTER_MS to arrive.
    socket.on('data', () => {
      lastHeard = Date.now();
      if (pongPending) armPongGrace();
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      sockets.delete(socket);
      clearInterval(ping);
      clearTimeout(pongDue);
      clearTimeout(first);
      if (pairing?.line === line) endPairing();
      ownTransfers?.close();
      if (transfers === ownTransfers) transfers = undefined;
      if (connection === line) {
        connection = undefined;
        connectionLost();
        changed();
      }
    });
  });
  server.on('tlsClientError', () => undefined);
  server.on('error', (error: NodeJS.ErrnoException) => {
    listenError = error.code === 'EADDRINUSE' ? `port ${port} is in use` : error.message;
    changed();
  });
  server.listen(port, '::');

  let stopped = false;
  if (options.advertise !== false) {
    // The phone finds this PC by its certificate fingerprint, never by a remembered address:
    // the router may hand the PC a new one at any time. The window does not wait for it.
    announce({ name: `Kainos Talk on ${hostname()}`, type: SYNC_SERVICE, port, txt: { v: String(SYNC_VERSION), fp: fingerprint } }).then(
      (done) => {
        if (stopped) void done();
        else withdraw = done;
      },
      (error: unknown) => console.warn('SMS sync: not announced on the network', error),
    );
  }

  return {
    state(): SmsState {
      return {
        name: hostname(),
        listening: listenError ? { ok: false, error: listenError } : { ok: true, port },
        phone: phone
          ? { generation, name: phone.name, connected: connection !== undefined, battery: connection ? battery : null, canRing: canRing(), canBrowse: canBrowse(), canFindContacts: canFindContacts(), canSendPicture: canSendPicture(), ...(phoneVersion !== undefined && !connection ? { otherVersion: 'older' as const } : {}) }
          : null,
        pairing: pairing?.phase === 'shown' ? { device: pairing.device, code: pairing.code, pcAccepted: pairing.pcAccepted, phoneConfirmed: pairing.phoneConfirmed } : null,
        conversations: [...conversations.values()].sort((a, b) => b.lastActivityMs - a.lastActivityMs),
        call,
        calls: callLog,
        callAction: { pending: callPending(), failure: failures.get(CALL) ?? null },
        ringAction: { pending: pendingUnder(RING), failure: failures.get(RING) ?? null },
        callAudio: options.callAudio?.() ?? null,
        sending: [...new Set([...replies.values()].map((pending) => pending.key).filter((key) => key !== RING))],
        failures: Object.fromEntries([...failures].filter(([key]) => key !== NEW_TEXT && key !== CALL && key !== RING)),
        returned: Object.fromEntries([...returned].filter(([key]) => key !== NEW_TEXT).map(([key, { id, text }]) => [key, { id, text }])),
        sentAfterAll: Object.fromEntries(sentAfterAll),
        newText: {
          sending: [...replies.values()].some((pending) => pending.key === NEW_TEXT),
          failure: failures.get(NEW_TEXT) ?? null,
          returned: ((back) => (back ? { id: back.id, text: back.text, to: back.to ?? '' } : null))(returned.get(NEW_TEXT)),
        },
      };
    },
    probe() {
      if (connection) pings.get(connection)?.();
    },
    reply(key, text) {
      // Gone from the phone meanwhile: the page still hears back, so its Send is not left waiting.
      if (!conversations.has(key)) {
        changed();
        return false;
      }
      // The link can drop between Send and here: the page cleared its box, so the text goes back.
      if (!connection) return notSent(key, { text });
      const before = new Set(conversations.get(key)!.messages.map((m) => m.id));
      return request(key, (id) => ({ t: 'reply', id, key, text }), { text, before });
    },
    send(to, text) {
      if (!isPhoneNumber(to) || !text.trim()) return false;
      if (!connection) return notSent(NEW_TEXT, { text, to: to.trim() });
      return request(NEW_TEXT, (id) => ({ t: 'send', id, to: to.trim(), text }), { text, to: to.trim() });
    },
    async sendPicture(picture) {
      if (!isPicture(picture)) return { status: 'failed', error: 'Choose a JPEG and one phone number.' };
      if (picture.generation !== generation) return { status: 'failed', error: 'The phone changed. Open the picture again.', previousPhone: true };
      if (!canSendPicture()) return { status: 'failed', error: connection ? 'Update Kainos Talk on the phone to send pictures.' : 'The phone is disconnected.' };
      const { to, key, caption, jpeg } = picture;
      if (key !== null && conversations.get(key)?.pictureTo !== to) {
        return { status: 'failed', error: 'The conversation no longer has this one number.' };
      }
      if ([...asked.values()].some((request) => request.expects === 'pictureResult')) {
        return { status: 'failed', error: 'Another MMS is in progress.' };
      }
      const answer = await ask({ t: 'sendPicture', id: randomUUID(), key, to, jpeg, caption });
      if (picture.generation !== generation) return { status: 'unknown', error: LINK_LOST, previousPhone: true };
      if (typeof answer === 'string') return { status: 'unknown', error: answer };
      if (answer.t !== 'pictureResult') return { status: 'unknown', error: 'Unexpected answer from the phone.' };
      return answer.status === 'sent' ? { status: 'sent', error: null } : { status: answer.status, error: answer.error };
    },
    answer() {
      if (!connection || call?.phase !== 'ringing' || callPending()) return false;
      const ringing = call.id;
      return request(CALL, (id) => ({ t: 'answer', id, call: ringing }));
    },
    hangUp() {
      if (!connection || !call || callPending()) return false;
      const { id: current, phase } = call;
      return request(CALL, (id) => ({ t: 'hangUp', id, call: current, phase }));
    },
    dial(to) {
      if (!connection || call || callPending()) return false;
      if ('key' in to) return conversations.has(to.key) && request(CALL, (id) => ({ t: 'dial', id, number: null, key: to.key }));
      return isPhoneNumber(to.number) && request(CALL, (id) => ({ t: 'dial', id, number: to.number.trim(), key: null }));
    },
    ring() {
      return canRing() && !pendingUnder(RING) && request(RING, (id) => ({ t: 'ring', id }));
    },
    sendClip(text) {
      if (!connection || text.length === 0 || text.length > MAX_TEXT_CHARS) return false;
      connection.send({ t: 'clip', text });
      return true;
    },
    sendFiles(paths) {
      if (!transfers) return false;
      transfers.send(paths);
      return true;
    },
    image(id) {
      const cached = images.get(id);
      if (cached) return Promise.resolve(cached);
      if (!connection) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiting = imageWaiters.get(id);
        const done = (picture: Buffer | null) => {
          clearTimeout(timer);
          resolve(picture);
        };
        // A request given up on ends every wait on it, so the next one asks the phone again.
        const timer = setTimeout(() => {
          const all = imageWaiters.get(id) ?? [done];
          imageWaiters.delete(id);
          for (const other of all) other(null);
        }, IMAGE_TIMEOUT_MS);
        if (waiting) return waiting.push(done);
        imageWaiters.set(id, [done]);
        connection!.send({ t: 'getImage', id });
      });
    },
    async browse(ref, offset) {
      if (!canBrowse()) return { ok: false, error: connection ? CANNOT_BROWSE : 'phone not connected' };
      if (!isBrowseOffset(offset)) return { ok: false, error: 'invalid page offset' };
      const answer = await ask({ t: 'browse', id: randomUUID(), ref, offset });
      if (typeof answer === 'string') return { ok: false, error: answer };
      if (answer.t !== 'browseResult') return { ok: false, error: 'the phone answered something else' };
      const { ok, error, path, parent, entries, total } = answer;
      return ok ? { ok, path, parent, entries, total } : { ok, error: error ?? 'failed' };
    },
    async fetch(ref, id) {
      if (!canBrowse()) return { ok: false, error: connection ? CANNOT_BROWSE : 'phone not connected' };
      if (!isRequestId(id) || asked.has(id) || replies.has(id)) return { ok: false, error: 'invalid request id' };
      const answer = await ask({ t: 'fetch', id, ref });
      if (typeof answer === 'string') return { ok: false, error: answer };
      if (answer.t !== 'replyResult') return { ok: false, error: 'the phone answered something else' };
      return answer.ok ? { ok: true, error: null } : { ok: false, error: answer.error ?? 'failed' };
    },
    async findContacts(query) {
      if (!canFindContacts()) return { ok: false, error: connection ? CANNOT_FIND_CONTACTS : 'phone not connected' };
      const trimmed = typeof query === 'string' ? query.trim() : '';
      if (!isContactQuery(trimmed)) return { ok: false, error: 'invalid search' };
      // The phone answers only the newest search, so an older one ends now instead of at the
      // reply timeout. Its answer, if one is already on the way, finds no request and is dropped.
      for (const [id, request] of asked) {
        if (request.expects !== 'contactsResult') continue;
        asked.delete(id);
        clearTimeout(request.timer);
        request.settle(SUPERSEDED);
      }
      const answer = await ask({ t: 'findContacts', id: randomUUID(), query: trimmed });
      if (typeof answer === 'string') return { ok: false, error: answer };
      if (answer.t !== 'contactsResult') return { ok: false, error: 'the phone answered something else' };
      return answer.ok ? { ok: true, contacts: answer.contacts } : { ok: false, error: answer.error ?? 'failed' };
    },
    markRead(key) {
      const conversation = conversations.get(key);
      if (!conversation || conversation.unread === 0) return;
      conversations.set(key, { ...conversation, unread: 0 });
      hashes.delete(key);
      connection?.send({ t: 'read', key });
      changed();
    },
    answerPairing(accept, code) {
      if (pairing?.phase !== 'shown' || pairing.code !== code) return;
      if (accept) {
        pairing.pcAccepted = true;
        return finishPairing();
      }
      // Refusing a stranger closes Connect another phone too; the user can open it again.
      pairingOpenUntil = 0;
      refusePairing(pairing.line);
    },
    allowPairing() {
      pairingOpenUntil = Date.now() + PAIRING_OPEN_MS;
    },
    forgetPhone() {
      phone = undefined;
      writeJson(phoneFile, null);
      disconnectPhone();
      dropPhoneData();
      changed();
    },
    stop() {
      stopped = true;
      clearImmediate(changeQueued);
      void withdraw?.();
      if (pairing) clearTimeout(pairing.timer);
      for (const pending of replies.values()) clearTimeout(pending.timer);
      settleAsked();
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
