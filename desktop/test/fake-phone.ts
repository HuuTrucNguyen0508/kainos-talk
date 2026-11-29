// A stand-in for the Kainos phone app: speaks the SMS sync protocol over TLS, the way the
// Android SyncClient does (trust on first use while pairing, then the pinned certificate).
import { randomUUID, randomBytes } from 'node:crypto';
import { connect, type TLSSocket } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { generate } from 'selfsigned';
import { MAX_BROWSE_ENTRIES, MAX_CHUNK_BYTES, MAX_CONTACTS, SYNC_VERSION, certFingerprint, pairingCode, pairingCommit, parseContactsRequest, parseFilesRequest, type CallEntry, type CallKind, type CallPhase, type Contact, type LiveCall, type PcFrame, type PhoneEntry, type SyncConversation } from '../src/shared/sync-protocol.ts';

/** A phone's own key and self-signed certificate, as the Android app keeps in its key store. */
export interface PhoneIdentity {
  readonly key: string;
  readonly cert: string;
  readonly fingerprint: string;
}

export async function newIdentity(name = 'Fake phone'): Promise<PhoneIdentity> {
  const pems = await generate([{ name: 'commonName', value: name }], { keyType: 'ec', curve: 'P-256', algorithm: 'sha256' });
  return { key: pems.private, cert: pems.cert, fingerprint: new X509Certificate(pems.cert).fingerprint256.replaceAll(':', '') };
}

/** A file or folder in the fake phone's shared folders. */
export type FakeNode = { readonly name: string; readonly mtimeMs?: number } & (
  | { readonly dir: true; readonly children: readonly FakeNode[] }
  | { readonly dir: false; readonly data: Buffer; readonly mime?: string }
);

/** Folders first, then by name ignoring case, as the phone lists them. */
const byPhoneOrder = (a: FakeNode, b: FakeNode) => Number(b.dir) - Number(a.dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase());

/**
 * The phone's side of browse and fetch over `shared` (the folders the user added on the phone):
 * shared folder n is `r<n>`, and a ref is `r<n>:` plus the path below it.
 */
function answerFiles(frame: Extract<PcFrame, { t: 'browse' | 'fetch' }>, shared: readonly FakeNode[], send: (frame: unknown) => void): void {
  const fail = (error: string) => send(frame.t === 'browse' ? { t: 'browseResult', id: frame.id, ok: false, error, path: [], parent: null, entries: [], total: 0 } : { t: 'replyResult', id: frame.id, ok: false, error });
  const entry = (ref: string, node: FakeNode): PhoneEntry => ({ ref, name: node.name, dir: node.dir, size: node.dir ? null : node.data.length, mtimeMs: node.mtimeMs ?? 1_764_400_000_000, mime: node.dir ? null : (node.mime ?? null) });
  if (frame.t === 'browse' && frame.ref === null) {
    const entries = shared.map((node, i) => entry(`r${i + 1}:`, node));
    return send({ t: 'browseResult', id: frame.id, ok: true, error: null, path: [], parent: null, entries: entries.slice(frame.offset, frame.offset + MAX_BROWSE_ENTRIES), total: entries.length });
  }
  const match = /^r(\d+):(.*)$/.exec(frame.ref ?? '');
  const root = match ? shared[Number(match[1]) - 1] : undefined;
  if (!match || !root) return fail('folder no longer shared');
  const steps = match[2] === '' ? [] : match[2]!.split('/');
  let node: FakeNode | undefined = root;
  for (const step of steps) node = node?.dir ? node.children.find((child) => child.name === step) : undefined;
  if (!node) return fail('no such file');
  const rootId = `r${match[1]}`;
  if (frame.t === 'fetch') {
    if (node.dir) return fail("folders can't be fetched");
    send({ t: 'replyResult', id: frame.id, ok: true, error: null });
    const id = randomUUID();
    const chunks: unknown[] = [];
    for (let at = 0; at < node.data.length; at += MAX_CHUNK_BYTES) chunks.push({ t: 'fileChunk', id, data: node.data.subarray(at, at + MAX_CHUNK_BYTES).toString('base64') });
    send({ t: 'fileOffer', id, name: node.name, size: node.data.length, mime: node.mime ?? null, fetch: frame.id });
    for (const chunk of chunks) send(chunk);
    return send({ t: 'fileEnd', id });
  }
  if (!node.dir) return fail('not a folder');
  const here = steps.join('/');
  const entries = [...node.children].sort(byPhoneOrder).map((child) => entry(`${rootId}:${here === '' ? '' : `${here}/`}${child.name}`, child));
  send({
    t: 'browseResult',
    id: frame.id,
    ok: true,
    error: null,
    path: [root.name, ...steps],
    parent: steps.length === 0 ? null : `${rootId}:${steps.slice(0, -1).join('/')}`,
    entries: entries.slice(frame.offset, frame.offset + MAX_BROWSE_ENTRIES),
    total: entries.length,
  });
}

/**
 * The phone's side of `findContacts` over `book`, or the error it answers with: contacts whose
 * name holds the query (ignoring case), or one of whose numbers holds its digits; by name, at most 20.
 */
function answerContacts(frame: Extract<PcFrame, { t: 'findContacts' }>, book: readonly Contact[] | string, send: (frame: unknown) => void): void {
  if (typeof book === 'string') return send({ t: 'contactsResult', id: frame.id, ok: false, error: book, contacts: [] });
  const query = frame.query.toLowerCase();
  const digits = frame.query.replace(/\D/g, '');
  const matches = book
    .filter((contact) => contact.name.toLowerCase().includes(query) || (digits !== '' && contact.numbers.some((n) => n.number.replace(/\D/g, '').includes(digits))))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  send({ t: 'contactsResult', id: frame.id, ok: true, error: null, contacts: matches.slice(0, MAX_CONTACTS) });
}

/** The fake phone's identity, unless a test brings another (an impostor, say). */
export const phoneIdentity = await newIdentity();

export interface FakePhoneLink {
  readonly frames: PcFrame[];
  readonly fingerprint: string;
  send(frame: unknown): void;
  /** Writes text as it is, with no newline added: a frame still on its way. */
  sendRaw(text: string): void;
  /** Sends several frames in one write, so the PC reads them in one go. */
  sendAll(frames: readonly unknown[]): void;
  /** Resolves with the next frame of this type. */
  next<T extends PcFrame['t']>(type: T, timeoutMs?: number): Promise<Extract<PcFrame, { t: T }>>;
  /** Whether pings are answered; turn off to play a phone that has vanished. */
  answerPings: boolean;
  /** Whether a ring is answered `ok` at once; turn off to answer it by hand, or not at all. */
  answerRings: boolean;
  /**
   * Shares these folders with the PC: from then on browse and fetch are answered from them, and a
   * fetched file is sent as a real transfer. Until then, browse and fetch wait in `frames`.
   */
  share(folders: readonly FakeNode[] | undefined): void;
  /**
   * The phone's address book from then on, or the error it answers searches with (`"contacts not
   * allowed"`, say). Until then, `findContacts` waits in `frames`.
   */
  contacts(book: readonly Contact[] | string | undefined): void;
  close(): void;
  readonly closed: Promise<void>;
}

export function link(port: number, identity: PhoneIdentity | null = phoneIdentity, host = '127.0.0.1'): Promise<FakePhoneLink> {
  return new Promise((resolve, reject) => {
    const socket: TLSSocket = connect({ host, port, rejectUnauthorized: false, minVersion: 'TLSv1.3', ...(identity && { key: identity.key, cert: identity.cert }) }, () => {
      const frames: PcFrame[] = [];
      const waiters: { type: string; resolve: (frame: PcFrame) => void }[] = [];
      let buffer = '';
      let answerPings = true;
      let answerRings = true;
      let shared: readonly FakeNode[] | undefined;
      let book: readonly Contact[] | string | undefined;
      const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          const frame = JSON.parse(line) as PcFrame;
          buffer = buffer.slice(end + 1);
          if (frame.t === 'browse' || frame.t === 'fetch') {
            // As the phone does: a request of a known type that fails its checks closes the link.
            const request = parseFilesRequest(line);
            if (!request) return void socket.destroy();
            if (shared) {
              answerFiles(request, shared, send);
              continue;
            }
          }
          if (frame.t === 'findContacts') {
            const request = parseContactsRequest(line);
            if (!request) return void socket.destroy();
            if (book !== undefined) {
              answerContacts(request, book, send);
              continue;
            }
          }
          if (frame.t === 'ping' && answerPings) socket.write('{"t":"pong"}\n');
          if (frame.t === 'ring' && answerRings) socket.write(`${JSON.stringify({ t: 'replyResult', id: frame.id, ok: true, error: null })}\n`);
          const waiter = waiters.findIndex((w) => w.type === frame.t);
          if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(frame);
          else frames.push(frame);
        }
      });
      const closed = new Promise<void>((done) => socket.on('close', () => done()));
      resolve({
        frames,
        fingerprint: certFingerprint(socket.getPeerX509Certificate()!.raw),
        send,
        sendRaw: (text) => socket.write(text),
        sendAll: (all) => socket.write(all.map((frame) => `${JSON.stringify(frame)}\n`).join('')),
        next: (type, timeoutMs = 5000) =>
          new Promise((done, fail) => {
            const queued = frames.findIndex((frame) => frame.t === type);
            if (queued >= 0) return done(frames.splice(queued, 1)[0] as never);
            const timer = setTimeout(() => fail(new Error(`no ${type} frame`)), timeoutMs);
            waiters.push({ type, resolve: (frame) => (clearTimeout(timer), done(frame as never)) });
          }),
        get answerPings() {
          return answerPings;
        },
        set answerPings(value) {
          answerPings = value;
        },
        get answerRings() {
          return answerRings;
        },
        set answerRings(value) {
          answerRings = value;
        },
        share: (folders) => {
          shared = folders;
        },
        contacts: (answer) => {
          book = answer;
        },
        close: () => socket.destroy(),
        closed,
      });
    });
    socket.on('error', reject);
  });
}

/**
 * Pairs as protocol 7 does: commits to its nonce, learns the PC's, then reveals its own. Returns
 * the code the phone would show. `confirm` is the phone user pressing "Codes match"; `paired`
 * resolves once the PC side has pressed Connect as well.
 */
export async function startPairing(port: number, device = 'Fake phone', identity: PhoneIdentity = phoneIdentity) {
  const phone = await link(port, identity);
  const nonce = randomBytes(16).toString('base64');
  phone.send({ t: 'pair', v: SYNC_VERSION, device, commit: pairingCommit(nonce) });
  const { nonce: pcNonce } = await phone.next('pairCode');
  phone.send({ t: 'pairNonce', nonce });
  const code = pairingCode(phone.fingerprint, identity.fingerprint, nonce, pcNonce);
  return { phone, code, confirm: () => phone.send({ t: 'pairConfirm' }), paired: () => phone.next('paired', 10_000) };
}

/** What the Kainos phone app on protocol 7 can do. */
export const PHONE_CAPS = ['battery', 'ring', 'files', 'contacts'];

export async function connectPaired(port: number, deviceId: string, identity: PhoneIdentity = phoneIdentity, caps: readonly string[] = PHONE_CAPS): Promise<FakePhoneLink> {
  const phone = await link(port, identity);
  phone.send({ t: 'hello', v: SYNC_VERSION, deviceId, caps });
  await phone.next('welcome');
  return phone;
}

export function conversation(key: string, title: string, texts: { id: string; text: string; timeMs: number; outgoing?: boolean; status?: string }[], unread = 1): SyncConversation {
  return {
    key,
    title,
    isGroup: false,
    sender: 'person',
    unread,
    lastActivityMs: Math.max(...texts.map((t) => t.timeMs)),
    canReply: true,
    messages: texts.map((t) => ({
      id: t.id,
      sender: t.outgoing ? null : title,
      text: t.text,
      timeMs: t.timeMs,
      outgoing: t.outgoing === true,
      status: t.status ?? (t.outgoing ? 'sent' : 'incoming'),
      media: null,
      image: null,
    })),
  };
}

/** The call on the phone, as a `call` frame carries it: an incoming call from a number with no conversation. */
export function liveCall(id: string, phase: CallPhase, overrides: Partial<Omit<LiveCall, 'id' | 'phase'>> = {}): LiveCall {
  return { id, phase, direction: 'incoming', number: '+33 6 98 76 54 32', name: null, key: null, sinceMs: Date.now(), ...overrides };
}

export function callEntry(id: string, kind: CallKind, overrides: Partial<Omit<CallEntry, 'id' | 'kind'>> = {}): CallEntry {
  return {
    id,
    kind,
    number: '+33 6 98 76 54 32',
    name: null,
    key: null,
    timeMs: Date.now(),
    seconds: kind === 'incoming' || kind === 'outgoing' ? 30 : 0,
    ...overrides,
  };
}
