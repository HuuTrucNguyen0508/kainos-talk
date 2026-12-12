import { isPictureKey, pictureNumber, type Picture, type PictureResult } from './sms-picture.ts';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * SMS sync between the Kainos phone app (client) and this PC (server): JSON frames, one per
 * line, over TLS on the local network or the user's Tailscale network. `protocol/sms-sync-vectors.json` at the repo root holds
 * test vectors the phone's tests check too.
 */
/**
 * 2: each side proves itself with its own certificate (mutual TLS); no shared secret.
 * 3: every source the phone reads (chats and mail), not only texts. Since then the PC keeps
 *    texts only and ignores the rest, so the number stays: a phone on 3 or 4 still connects.
 * 4: the welcome lists what the PC still holds, so a reconnect sends only what changed.
 *    A conversation's `sender` is additive: an older phone leaves it out and it parses as `person`.
 * 5: phone calls (`call`, `callLog`, `answer`, `hangUp`, `dial`). An older PC closes the connection
 *    on a frame type it does not know, so the number moves and both apps update together.
 * 6: clipboard text, text shared from the phone and files both ways (`clip`, `shareText`,
 *    `fileOffer`, `fileChunk`, `fileEnd`, `fileResult`, `fileCancel`). Again both apps update together.
 * 7: the phone commits to its pairing nonce first (`pair.commit`, then `pairNonce`); `hello` and
 *    `welcome` list capabilities; battery and Ring phone. From 7 on, a frame type a side does not
 *    know is ignored, so new features are additive: a newer phone talks down to this PC.
 */
export const SYNC_VERSION = 7;
/** The oldest phone this PC talks to; a newer one is welcome. */
export const MIN_SYNC_VERSION = 7;
/** What a side can do beyond the base protocol; each uses a feature only when the other lists it. */
export type Capability = 'battery' | 'ring' | 'files' | 'contacts' | 'sendPicture';
/** This PC's capabilities, sent in the welcome. */
export const PC_CAPS: readonly Capability[] = ['battery', 'ring', 'files', 'contacts', 'sendPicture'];
export const SYNC_PORT = 48090;
/** mDNS service type: `_kainos-talk._tcp`. */
export const SYNC_SERVICE = 'kainos-talk';
/** A frame longer than this closes the connection. */
export const MAX_FRAME_BYTES = 1_500_000;

/**
 * The 6-digit code both screens show while pairing. It covers both devices' certificates, so a
 * device in the middle (with certificates of its own) makes the two codes differ. The phone
 * commits to its nonce (`pairingCommit`) before it learns the PC's, so neither nonce can be picked
 * to make the codes match.
 */
export function pairingCode(pcFingerprint: string, phoneFingerprint: string, phoneNonce: string, pcNonce: string): string {
  const digest = createHash('sha256').update(`${pcFingerprint.toUpperCase()}:${phoneFingerprint.toUpperCase()}:${phoneNonce}:${pcNonce}`, 'utf8').digest();
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

/** What the phone sends in `pair`: the lower-case hex SHA-256 of its nonce's UTF-8 bytes. */
export function pairingCommit(nonce: string): string {
  return createHash('sha256').update(nonce, 'utf8').digest('hex');
}

/** SHA-256 of a DER certificate, upper-case hex without separators. */
export function certFingerprint(der: Uint8Array): string {
  return createHash('sha256').update(der).digest('hex').toUpperCase();
}

/**
 * What the PC holds of a conversation: the first 8 bytes of the SHA-256 of the frame
 * line it came in (UTF-8, no newline), in lower-case hex. The phone hashes the line it would
 * send; a different hash only means the phone sends it again.
 */
export function frameHash(line: string): string {
  return createHash('sha256').update(line, 'utf8').digest().subarray(0, 8).toString('hex');
}

/**
 * Private, link-local and loopback addresses, plus Tailscale's (100.64.0.0/10, and fd7a:… inside
 * fc00::/7): the only ones either side talks to.
 */
export function isLocalAddress(address: string): boolean {
  const ip = unmapped(address);
  if (isIP(ip) === 4) {
    const [a = -1, b = -1] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || isTailnetAddress(ip);
  }
  if (isIP(ip) === 6) {
    const lower = ip.toLowerCase();
    return lower === '::1' || /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower);
  }
  return false;
}

/** An address Tailscale hands out: 100.64.0.0/10, or fd7a:115c:a1e0::/48. */
export function isTailnetAddress(address: string): boolean {
  const ip = unmapped(address);
  if (isIP(ip) === 4) {
    const [a = -1, b = -1] = ip.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
  }
  return isIP(ip) === 6 && /^fd7a:115c:a1e0:/i.test(ip);
}

/** At most this many Tailscale addresses go in a welcome. */
export const MAX_TAILNET_ADDRESSES = 4;

/**
 * This PC's Tailscale addresses for the welcome: the phone keeps them and tries them when the PC
 * isn't on its Wi-Fi. Matched by range, since the interface's name differs by system, but one
 * named Tailscale comes first, so a carrier's 100.64/10 addresses can't crowd it out. IPv4 first.
 */
export function tailnetAddresses(interfaces: Readonly<Record<string, readonly { address: string; internal: boolean }[] | undefined>>): string[] {
  const found = Object.entries(interfaces)
    .flatMap(([name, infos]) => (infos ?? []).map((info) => ({ ...info, tailscale: /tailscale/i.test(name) })))
    .filter((info) => !info.internal && isTailnetAddress(info.address))
    .sort((a, b) => Number(b.tailscale) - Number(a.tailscale) || Number(a.address.includes(':')) - Number(b.address.includes(':')))
    .map((info) => info.address);
  return [...new Set(found)].slice(0, MAX_TAILNET_ADDRESSES);
}

function unmapped(address: string): string {
  return address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
}

export interface SyncMessage {
  readonly id: string;
  readonly sender: string | null;
  readonly text: string;
  readonly timeMs: number;
  readonly outgoing: boolean;
  /** incoming, sending, sent, confirmed or failed. */
  readonly status: string;
  /** A media label such as "image" when the text is empty or a caption. */
  readonly media: string | null;
  /** A picture the PC can fetch with `getImage`. */
  readonly image: string | null;
}

/**
 * Who a conversation is with. `service` is an automated sender: an alphanumeric sender ID or a
 * short code that is not a saved contact. Everything else, groups included, is `person`.
 */
export type SenderKind = 'person' | 'service';

/** A text conversation (SMS or RCS) from the phone's messages app. */
export interface SyncConversation {
  readonly key: string;
  readonly title: string;
  readonly isGroup: boolean;
  readonly sender: SenderKind;
  readonly unread: number;
  readonly lastActivityMs: number;
  /** The phone still has this conversation's notification, so a reply can go out. */
  readonly canReply: boolean;
  readonly pictureTo?: string;
  /** Oldest first, at most the last 200. */
  readonly messages: readonly SyncMessage[];
}

/** Android tells a normal app only ringing and off the hook, so a call placed is `active` at once. */
export type CallPhase = 'ringing' | 'active';

/** The call on the phone right now. */
export interface LiveCall {
  readonly id: string;
  readonly phase: CallPhase;
  readonly direction: 'incoming' | 'outgoing';
  /** Null for a hidden number, or a call placed on the phone before its number is known. */
  readonly number: string | null;
  /** The saved contact's name. */
  readonly name: string | null;
  /** The text conversation with this number, when there is one. */
  readonly key: string | null;
  readonly sinceMs: number;
}

export type CallKind = 'incoming' | 'outgoing' | 'missed' | 'declined';

/** One line of the phone's call log. */
export interface CallEntry {
  readonly id: string;
  readonly kind: CallKind;
  readonly number: string | null;
  readonly name: string | null;
  readonly key: string | null;
  readonly timeMs: number;
  /** How long it lasted; 0 for a call nobody answered. */
  readonly seconds: number;
}

export const MAX_CALL_LOG = 100;

/** Longest clipboard or shared text, in UTF-16 units (JavaScript's and Kotlin's `length`). */
export const MAX_TEXT_CHARS = 100_000;
/** Largest file either side offers: 2 GiB. */
export const MAX_FILE_BYTES = 2_147_483_648;
/** Most bytes one `fileChunk` carries, before base64. */
export const MAX_CHUNK_BYTES = 262_144;
/** A full chunk in base64. */
const MAX_CHUNK_BASE64 = 349_528;

/**
 * Clipboard text and files, which travel both ways. One file at a time each way: the sender
 * waits for `fileResult` before it offers the next one.
 */
export type TransferFrame =
  | { readonly t: 'clip'; readonly text: string }
  /** A file follows. `name` is untrusted: the receiver saves it under `safeFileName(name)`. */
  | { readonly t: 'fileOffer'; readonly id: string; readonly name: string; readonly size: number; readonly mime: string | null; readonly fetch?: string }
  /** The next bytes of the open file, in base64. */
  | { readonly t: 'fileChunk'; readonly id: string; readonly data: string }
  | { readonly t: 'fileEnd'; readonly id: string }
  /** How a file the other side sent ended. */
  | { readonly t: 'fileResult'; readonly id: string; readonly ok: boolean; readonly error: string | null }
  /** Either side stops a transfer; the receiver deletes what it has. */
  | { readonly t: 'fileCancel'; readonly id: string };

/** Most entries one `browseResult` lists; the rest come with a later `offset`. */
export const MAX_BROWSE_ENTRIES = 500;

/** One file or folder in a folder the phone shares. */
export interface PhoneEntry {
  /** Opaque to the PC: handed back in `browse` or `fetch`. */
  readonly ref: string;
  readonly name: string;
  readonly dir: boolean;
  /** Bytes; null for a folder, or a size the phone doesn't know. */
  readonly size: number | null;
  readonly mtimeMs: number | null;
  readonly mime: string | null;
}

/** A folder's listing: its place under the shared folder, and one page of what it holds. */
export interface Listing {
  /** Folder names from the shared folder down to this one; empty for the list of shared folders. */
  readonly path: readonly string[];
  /** The ref to go up; null at a shared folder (whose parent is the top list) and at the top. */
  readonly parent: string | null;
  /** Folders first, then by name, from the offset asked for. */
  readonly entries: readonly PhoneEntry[];
  /** How many entries the folder holds in all. */
  readonly total: number;
}

/** What a browse came to. */
export type BrowseResult = ({ readonly ok: true } & Listing) | { readonly ok: false; readonly error: string };

/** Most contacts one `contactsResult` lists. */
export const MAX_CONTACTS = 20;
/** Most numbers one contact lists. */
export const MAX_CONTACT_NUMBERS = 10;
/** Longest `findContacts` query, after the PC trims it. */
export const MAX_CONTACT_QUERY = 100;

/** One of a contact's numbers, as stored on the phone; `label` such as "Mobile", or null. */
export interface ContactNumber {
  readonly number: string;
  readonly label: string | null;
}

/** A contact that matched a search: only those with a number, ordered by name. */
export interface Contact {
  readonly name: string;
  readonly numbers: readonly ContactNumber[];
}

/** What a contacts search came to. */
export type ContactsResult = { readonly ok: true; readonly contacts: readonly Contact[] } | { readonly ok: false; readonly error: string };

/** Frames the phone sends. */
export type PhoneFrame =
  | ({ readonly t: 'pictureResult'; readonly id: string } & PictureResult)
  /** `commit` is `pairingCommit` of the nonce the phone sends later; null only from a phone before 7, to be denied. */
  | { readonly t: 'pair'; readonly v: number; readonly device: string; readonly commit: string | null }
  /** The phone's nonce, sent once the PC answered `pair` with its own. */
  | { readonly t: 'pairNonce'; readonly nonce: string }
  /** `caps`: empty from a phone before 7. */
  | { readonly t: 'hello'; readonly v: number; readonly deviceId: string; readonly caps: readonly string[] }
  /** The phone's battery, after the welcome and whenever it changes. */
  | { readonly t: 'battery'; readonly level: number; readonly charging: boolean }
  /** The phone's user saw the same code on both screens. */
  | { readonly t: 'pairConfirm' }
  | { readonly t: 'conversation'; readonly conversation: SyncConversation }
  | { readonly t: 'removed'; readonly key: string }
  /**
   * A frame an older phone sends that the PC no longer keeps (mail, or a chat from another app),
   * or one of a type this PC does not know yet. It is read and dropped; closing the connection on
   * it would cut off a phone that is only out of date, or newer.
   */
  | { readonly t: 'ignored' }
  | { readonly t: 'replyResult'; readonly id: string; readonly ok: boolean; readonly error: string | null }
  | { readonly t: 'pong' }
  /** The call on the phone changed; null when it ended. */
  | { readonly t: 'call'; readonly call: LiveCall | null }
  /** The newest calls, newest first. */
  | { readonly t: 'callLog'; readonly calls: readonly CallEntry[] }
  /** A picture the PC asked for: JPEG in base64, or why it is missing. */
  | { readonly t: 'image'; readonly id: string; readonly mime: string | null; readonly data: string | null; readonly error: string | null }
  /** Text or a link shared from the phone: a link opens on the PC, other text goes on its clipboard. */
  | { readonly t: 'shareText'; readonly text: string }
  /** The answer to a `browse`: on failure `ok` is false, `error` says why and the listing is empty. */
  | { readonly t: 'fetchFailed'; readonly id: string; readonly error: string }
  | ({ readonly t: 'browseResult'; readonly id: string; readonly ok: boolean; readonly error: string | null } & Listing)
  /** The answer to a `findContacts`: on failure `ok` is false, `error` says why and `contacts` is empty. */
  | { readonly t: 'contactsResult'; readonly id: string; readonly ok: boolean; readonly error: string | null; readonly contacts: readonly Contact[] }
  | TransferFrame;

/** Frames the PC sends. */
export type PcFrame =
  | ({ t: 'sendPicture'; id: string } & Picture)
  | { t: 'pairCode'; nonce: string }
  | { t: 'paired'; deviceId: string }
  | { t: 'pairRefused' }
  /**
   * Every conversation key the PC holds, with the `frameHash` of the frame it came in.
   * An empty hash means the PC changed it since (marked it read, say), so it is sent again.
   */
  /**
   * `tailnet`: this PC's Tailscale addresses (`tailnetAddresses`), so the phone can reach it off
   * the Wi-Fi. Additive: an older phone ignores it, so the version stays.
   */
  | { t: 'welcome'; v: number; caps: readonly Capability[]; name: string; conversations: Record<string, string>; tailnet: string[] }
  | { t: 'denied'; reason: string }
  | { t: 'reply'; id: string; key: string; text: string }
  | { t: 'read'; key: string }
  /** A new text to a number, sent by the phone itself (needs SMS access on the phone). */
  | { t: 'send'; id: string; to: string; text: string }
  | { t: 'ping' }
  | { t: 'getImage'; id: string }
  /**
   * Answers the ringing call. Each call action names the call and the phase the PC showed, so the
   * phone refuses one that changed meanwhile, and is answered with a `replyResult` of the same id.
   */
  | { t: 'answer'; id: string; call: string }
  /** Ends the call, or declines it while it rings. */
  | { t: 'hangUp'; id: string; call: string; phase: CallPhase }
  /** Calls a number, or the one number of a text conversation: exactly one of the two is set. */
  | { t: 'dial'; id: string; number: string | null; key: string | null }
  /** Rings the phone loudly, through silent and Do not disturb; answered with a `replyResult`. */
  | { t: 'ring'; id: string }
  /** Lists a folder the phone shares (`ref` null: the shared folders), from `offset`; answered with a `browseResult`. */
  | { t: 'browse'; id: string; ref: string | null; offset: number }
  /** Asks for a file: answered with a `replyResult`, then the file comes as a `fileOffer`. */
  | { t: 'fetch'; id: string; ref: string }
  /** Searches the phone's contacts by name or number (`query` trimmed); answered with a `contactsResult`. */
  | { t: 'findContacts'; id: string; query: string }
  | TransferFrame;

/** Types only the PC sends: one from the phone is a broken frame, not an unknown one. */
const PC_ONLY: ReadonlySet<unknown> = new Set(['pairCode', 'paired', 'pairRefused', 'welcome', 'denied', 'reply', 'read', 'send', 'ping', 'getImage', 'answer', 'hangUp', 'dial', 'ring', 'browse', 'fetch', 'findContacts', 'sendPicture'] satisfies Exclude<PcFrame, TransferFrame>['t'][]);

const str = (value: unknown, max = 10_000): value is string => typeof value === 'string' && value.length <= max;
const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const bool = (value: unknown): value is boolean => typeof value === 'boolean';
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseMessage(raw: unknown): SyncMessage | undefined {
  if (!record(raw)) return undefined;
  const { id, sender, text, timeMs, outgoing, status, media } = raw;
  const image = raw.image ?? null;
  if (!str(id, 200) || !(sender === null || str(sender, 500)) || !str(text) || !num(timeMs) || !bool(outgoing) || !str(status, 20)) return undefined;
  if (!(media === null || str(media, 20)) || !(image === null || str(image, 100))) return undefined;
  return { id, sender, text, timeMs, outgoing, status, media, image };
}

function parseConversation(raw: unknown): SyncConversation | undefined {
  if (!record(raw)) return undefined;
  const { key, title, isGroup, unread, lastActivityMs, canReply, messages } = raw;
  if (!str(key, 500) || !str(title, 500) || !bool(isGroup) || !num(unread) || !num(lastActivityMs) || !bool(canReply)) return undefined;
  if (!Array.isArray(messages) || messages.length > 200) return undefined;
  const parsed = messages.map(parseMessage);
  if (parsed.some((message) => message === undefined)) return undefined;
  const pictureTo = !isGroup && canReply && isPictureKey(key) && str(raw.pictureTo, 16) && pictureNumber(raw.pictureTo) === raw.pictureTo
    ? raw.pictureTo : undefined;
  // Missing (an older phone) or unknown: treat it as a person, who gets a reply box.
  return { key, title, isGroup, ...(pictureTo && { pictureTo }), sender: raw.sender === 'service' ? 'service' : 'person', unread: Math.max(0, Math.floor(unread)), lastActivityMs, canReply, messages: parsed as SyncMessage[] };
}

const nullable = (value: unknown, max: number): value is string | null => value === null || str(value, max);
/** A time a `Date` can hold, so formatting it can't throw. */
const time = (value: unknown): value is number => num(value) && Math.abs(value) <= 8.64e15;

function parseLiveCall(raw: unknown): LiveCall | null | undefined {
  if (raw === null) return null;
  if (!record(raw)) return undefined;
  const { id, phase, direction, number, name, key, sinceMs } = raw;
  if (!str(id, 100) || (phase !== 'ringing' && phase !== 'active') || (direction !== 'incoming' && direction !== 'outgoing')) return undefined;
  if (!nullable(number, 40) || !nullable(name, 500) || !nullable(key, 500) || !time(sinceMs)) return undefined;
  return { id, phase, direction, number, name, key, sinceMs };
}

const CALL_KINDS: readonly unknown[] = ['incoming', 'outgoing', 'missed', 'declined'] satisfies CallKind[];

function parseCallEntry(raw: unknown): CallEntry | undefined {
  if (!record(raw)) return undefined;
  const { id, kind, number, name, key, timeMs, seconds } = raw;
  if (!str(id, 100) || !CALL_KINDS.includes(kind) || !nullable(number, 40) || !nullable(name, 500) || !nullable(key, 500) || !time(timeMs) || !num(seconds)) return undefined;
  return { id, kind: kind as CallKind, number, name, key, timeMs, seconds: Math.max(0, Math.floor(seconds)) };
}

const text = (value: unknown): value is string => str(value, MAX_TEXT_CHARS) && value.length > 0;
const COMMIT = /^[0-9a-f]{64}$/;
const nonce = (value: unknown): value is string => str(value, 100) && value.length > 0;

/** At most 20 names of 1 to 40 characters; missing (a phone before 7) is none. */
function parseCaps(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 20) return undefined;
  return raw.every((cap) => str(cap, 40) && cap.length > 0) ? (raw as string[]) : undefined;
}
/** Standard base64 with padding, as both apps write it. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** A ref the phone hands out: 1 to 1000 characters. */
export const isFileRef = (value: unknown): value is string => str(value, 1000) && value.length > 0;
/** A file or folder name: 1 to 255 characters, with no `/` or NUL. */
export const isEntryName = (value: unknown): value is string => str(value, 255) && value.length > 0 && !/[/\u0000]/.test(value);
/** Where a page of a listing starts. */
export const isBrowseOffset = (value: unknown): value is number => isCount(value) && value <= 0x7fff_ffff;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export const isRequestId = (value: unknown): value is string => str(value, 100) && value.length > 0;
/** A size or time that is a whole number of at least 0, or not known. */
const count = (value: unknown): value is number | null => value === null || isCount(value);

function parseEntry(raw: unknown): PhoneEntry | undefined {
  if (!record(raw)) return undefined;
  const { ref, name, dir, size, mtimeMs, mime } = raw;
  if (!isFileRef(ref) || !isEntryName(name) || !bool(dir) || !count(size) || !count(mtimeMs) || !nullable(mime, 255)) return undefined;
  if (mtimeMs !== null && !time(mtimeMs)) return undefined;
  return { ref, name, dir, size, mtimeMs, mime };
}

function parseBrowseResult(raw: Record<string, unknown>): PhoneFrame | undefined {
  const { id, ok, error, path, parent, entries, total } = raw;
  if (!isRequestId(id) || !bool(ok) || !nullable(error, 100) || !(parent === null || isFileRef(parent)) || !isCount(total)) return undefined;
  if (!Array.isArray(path) || path.length > 1000 || !path.every(isEntryName)) return undefined;
  if (!Array.isArray(entries) || entries.length > MAX_BROWSE_ENTRIES) return undefined;
  const parsed = entries.map(parseEntry);
  if (!parsed.every((entry) => entry !== undefined)) return undefined;
  return { t: 'browseResult', id, ok, error, path: path as string[], parent, entries: parsed as PhoneEntry[], total };
}

/**
 * A `browse` or `fetch` as the phone reads it, checked field by field: the Android app's rules,
 * which the fake phone in the tests applies too.
 */
export function parseFilesRequest(line: string): Extract<PcFrame, { t: 'browse' | 'fetch' }> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!record(raw) || !isRequestId(raw.id)) return undefined;
  if (raw.t === 'browse') return (raw.ref === null || isFileRef(raw.ref)) && isBrowseOffset(raw.offset) ? { t: 'browse', id: raw.id, ref: raw.ref, offset: raw.offset } : undefined;
  if (raw.t === 'fetch') return isFileRef(raw.ref) ? { t: 'fetch', id: raw.id, ref: raw.ref } : undefined;
  return undefined;
}

/** A search the PC may send: 1 to 100 characters, not only spaces. */
export const isContactQuery = (value: unknown): value is string => str(value, MAX_CONTACT_QUERY) && value.trim().length > 0;
const filled = (value: unknown, max: number): value is string => str(value, max) && value.length > 0;

function parseContact(raw: unknown): Contact | undefined {
  if (!record(raw) || !filled(raw.name, 200) || !Array.isArray(raw.numbers) || raw.numbers.length === 0 || raw.numbers.length > MAX_CONTACT_NUMBERS) return undefined;
  const numbers: ContactNumber[] = [];
  for (const entry of raw.numbers as unknown[]) {
    if (!record(entry) || !filled(entry.number, 40) || !(entry.label === null || filled(entry.label, 40))) return undefined;
    numbers.push({ number: entry.number, label: entry.label });
  }
  return { name: raw.name, numbers };
}

function parseContactsResult(raw: Record<string, unknown>): PhoneFrame | undefined {
  const { id, ok, error, contacts } = raw;
  if (!isRequestId(id) || !bool(ok) || !Array.isArray(contacts) || contacts.length > MAX_CONTACTS) return undefined;
  // Success has no error; a failure has a short one and no contacts.
  if (ok ? error !== null : !filled(error, 200) || contacts.length > 0) return undefined;
  const parsed = contacts.map(parseContact);
  if (!parsed.every((contact) => contact !== undefined)) return undefined;
  return { t: 'contactsResult', id, ok, error: error as string | null, contacts: parsed as Contact[] };
}

/** A `findContacts` as the phone reads it: the Android app's rules, which the fake phone applies too. */
export function parseContactsRequest(line: string): Extract<PcFrame, { t: 'findContacts' }> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  return record(raw) && raw.t === 'findContacts' && isRequestId(raw.id) && isContactQuery(raw.query) ? { t: 'findContacts', id: raw.id, query: raw.query } : undefined;
}

function parseTransfer(raw: Record<string, unknown>): TransferFrame | undefined {
  switch (raw.t) {
    case 'clip':
      return text(raw.text) ? { t: 'clip', text: raw.text } : undefined;
    case 'fileOffer': {
      const { id, name, size, mime, fetch } = raw;
      if (!isRequestId(id) || ('fetch' in raw && !isRequestId(fetch)) || !str(name, 255) || name.length === 0 || !nullable(mime, 255)) return undefined;
      if (typeof size !== 'number' || !Number.isInteger(size) || size < 0 || size > MAX_FILE_BYTES) return undefined;
      return { t: 'fileOffer', id, name, size, mime, ...(isRequestId(fetch) && { fetch }) };
    }
    case 'fileChunk':
      return str(raw.id, 100) && str(raw.data, MAX_CHUNK_BASE64) && BASE64.test(raw.data) ? { t: 'fileChunk', id: raw.id, data: raw.data } : undefined;
    case 'fileEnd':
      return str(raw.id, 100) ? { t: 'fileEnd', id: raw.id } : undefined;
    case 'fileResult':
      return str(raw.id, 100) && bool(raw.ok) && nullable(raw.error, 100) ? { t: 'fileResult', id: raw.id, ok: raw.ok, error: raw.error } : undefined;
    case 'fileCancel':
      return str(raw.id, 100) ? { t: 'fileCancel', id: raw.id } : undefined;
    default:
      return undefined;
  }
}

/**
 * The name a received file is saved under: what follows the last `/` or `\`, without control
 * characters or surrounding spaces, and `file` when nothing usable is left.
 */
export function safeFileName(offered: string): string {
  const name = offered.slice(Math.max(offered.lastIndexOf('/'), offered.lastIndexOf('\\')) + 1).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return name === '' || name === '.' || name === '..' ? 'file' : name;
}

/** One line from the phone: untrusted input, checked field by field. */
export function parsePhoneFrame(line: string): PhoneFrame | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!record(raw)) return undefined;
  switch (raw.t) {
    case 'pair': {
      if (!num(raw.v) || !str(raw.device, 100)) return undefined;
      // Before 7 the phone sent its nonce here; such a pair parses only to be denied its version.
      if (raw.v < MIN_SYNC_VERSION) return str(raw.nonce, 100) ? { t: 'pair', v: raw.v, device: raw.device, commit: null } : undefined;
      return typeof raw.commit === 'string' && COMMIT.test(raw.commit) ? { t: 'pair', v: raw.v, device: raw.device, commit: raw.commit } : undefined;
    }
    case 'pairNonce':
      return nonce(raw.nonce) ? { t: 'pairNonce', nonce: raw.nonce } : undefined;
    case 'hello': {
      const caps = parseCaps(raw.caps);
      return num(raw.v) && str(raw.deviceId, 100) && caps ? { t: 'hello', v: raw.v, deviceId: raw.deviceId, caps } : undefined;
    }
    case 'battery': {
      const { level, charging } = raw;
      return typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 100 && bool(charging) ? { t: 'battery', level, charging } : undefined;
    }
    case 'pairConfirm':
      return { t: 'pairConfirm' };
    case 'conversation': {
      // A missing source is a phone from before chats of other apps travelled; those say 'sms'.
      if (record(raw.conversation) && raw.conversation.source !== undefined && raw.conversation.source !== 'sms') return { t: 'ignored' };
      const conversation = parseConversation(raw.conversation);
      return conversation ? { t: 'conversation', conversation } : undefined;
    }
    case 'mail':
    case 'mailRemoved':
      return { t: 'ignored' };
    case 'removed':
      return str(raw.key, 500) ? { t: 'removed', key: raw.key } : undefined;
    case 'pictureResult': {
      const { id, status, error } = raw;
      if (!str(id, 36) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return undefined;
      if (status === 'sent' && error === null) return { t: 'pictureResult', id, status, error };
      if ((status === 'failed' || status === 'unknown') && filled(error, 200)) return { t: 'pictureResult', id, status, error };
      return undefined;
    }
    case 'replyResult':
      return isRequestId(raw.id) && bool(raw.ok) && (raw.error === null || str(raw.error, 100))
        ? { t: 'replyResult', id: raw.id, ok: raw.ok, error: raw.error as string | null }
        : undefined;
    case 'pong':
      return { t: 'pong' };
    case 'call': {
      const call = parseLiveCall(raw.call);
      return call === undefined ? undefined : { t: 'call', call };
    }
    case 'callLog': {
      if (!Array.isArray(raw.calls) || raw.calls.length > MAX_CALL_LOG) return undefined;
      const calls = raw.calls.map(parseCallEntry);
      return calls.every((entry) => entry !== undefined) ? { t: 'callLog', calls: calls as CallEntry[] } : undefined;
    }
    case 'image': {
      const { id, mime, data, error } = raw;
      if (!str(id, 100) || !(mime === null || mime === 'image/jpeg') || !(data === null || str(data, MAX_FRAME_BYTES)) || !(error === null || str(error, 100))) return undefined;
      return { t: 'image', id, mime, data, error };
    }
    case 'shareText':
      return text(raw.text) ? { t: 'shareText', text: raw.text } : undefined;
    case 'fetchFailed':
      return isRequestId(raw.id) && str(raw.error, 100) && raw.error.length > 0 ? { t: 'fetchFailed', id: raw.id, error: raw.error } : undefined;
    case 'browseResult':
      return parseBrowseResult(raw);
    case 'contactsResult':
      return parseContactsResult(raw);
    case 'clip':
    case 'fileOffer':
    case 'fileChunk':
    case 'fileEnd':
    case 'fileResult':
    case 'fileCancel':
      return parseTransfer(raw);
    default:
      return typeof raw.t !== 'string' || PC_ONLY.has(raw.t) ? undefined : { t: 'ignored' };
  }
}
