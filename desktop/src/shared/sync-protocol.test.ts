import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MAX_BROWSE_ENTRIES, MAX_CONTACTS, MAX_CONTACT_NUMBERS, PC_CAPS, frameHash, isLocalAddress, isTailnetAddress, pairingCode, pairingCommit, tailnetAddresses, parseContactsRequest, parseFilesRequest, parsePhoneFrame, safeFileName, type PcFrame } from './sync-protocol.ts';

const vectors = JSON.parse(readFileSync(new URL('../../../protocol/sms-sync-vectors.json', import.meta.url), 'utf8')) as {
  pairing: { pcFingerprint: string; phoneFingerprint: string; phoneNonce: string; pcNonce: string; code: string }[];
  addresses: { local: string[]; remote: string[]; tailnet: string[]; notTailnet: string[] };
  frameHash: { frame: string; hash: string }[];
  conversationFrames: { frame: string; sender: string }[];
  callFrames: { frame: string; call: unknown }[];
  callLogFrames: { frame: string; calls: unknown[] }[];
  transferFrames: { frame: string; from: 'either' | 'phone'; parsed: PcFrame }[];
  invalidTransferFrames: string[];
  fileNames: { offered: string; saved: string }[];
  pairingCommit: { nonce: string; commit: string }[];
  protocol7Frames: { frame: string; from: 'phone' | 'pc'; parsed: unknown }[];
  invalidProtocol7Frames: string[];
  unknownFrames: string[];
  filesFrames: { frame: string; from: 'phone' | 'pc'; parsed: unknown }[];
  invalidFilesFrames: string[];
  contactsFrames: { frame: string; from: 'phone' | 'pc'; parsed: unknown }[];
  invalidContactsFrames: string[];
};

test('pairing codes match the shared vectors', () => {
  for (const v of vectors.pairing) assert.equal(pairingCode(v.pcFingerprint, v.phoneFingerprint, v.phoneNonce, v.pcNonce), v.code);
});

test('frame hashes match the shared vectors', () => {
  for (const v of vectors.frameHash) assert.equal(frameHash(v.frame), v.hash, v.frame);
});

test('a conversation frame parses to the sender kind the vectors name', () => {
  assert.deepEqual(vectors.conversationFrames.map((v) => v.sender), ['service', 'person', 'person', 'person', 'person']);
  for (const v of vectors.conversationFrames) {
    const parsed = parsePhoneFrame(v.frame);
    assert.equal(parsed?.t === 'conversation' && parsed.conversation.sender, v.sender, v.frame);
  }
});

test('only local addresses count as local', () => {
  for (const address of vectors.addresses.local) assert.equal(isLocalAddress(address), true, address);
  for (const address of vectors.addresses.remote) assert.equal(isLocalAddress(address), false, address);
});

test('Tailscale addresses are told apart from the rest', () => {
  for (const address of vectors.addresses.tailnet) assert.equal(isTailnetAddress(address), true, address);
  for (const address of vectors.addresses.notTailnet) assert.equal(isTailnetAddress(address), false, address);
});

test('the welcome lists only Tailscale addresses, IPv4 first', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1', internal: true }],
    wlan0: [{ address: '192.168.1.20', internal: false }, { address: 'fe80::1', internal: false }],
    tailscale0: [{ address: 'fd7a:115c:a1e0::1234', internal: false }, { address: '100.101.102.103', internal: false }],
    docker0: [{ address: '172.17.0.1', internal: false }],
  };
  assert.deepEqual(tailnetAddresses(interfaces), ['100.101.102.103', 'fd7a:115c:a1e0::1234']);
  assert.deepEqual(tailnetAddresses({ wlan0: [{ address: '192.168.1.20', internal: false }] }), []);
  // A carrier's 100.64/10 addresses on another interface don't push Tailscale's out.
  const crowded = {
    wwan0: ['100.64.0.1', '100.64.0.2', '100.64.0.3', '100.64.0.4'].map((address) => ({ address, internal: false })),
    Tailscale: [{ address: 'fd7a:115c:a1e0::1234', internal: false }, { address: '100.101.102.103', internal: false }],
  };
  assert.deepEqual(tailnetAddresses(crowded).slice(0, 2), ['100.101.102.103', 'fd7a:115c:a1e0::1234']);
});

test('phone frames are checked field by field', () => {
  assert.deepEqual(parsePhoneFrame('{"t":"pong"}'), { t: 'pong' });
  assert.equal(parsePhoneFrame('{"t":"hello","v":2}'), undefined);
  assert.deepEqual(parsePhoneFrame('{"t":"hello","v":2,"deviceId":"d"}'), { t: 'hello', v: 2, deviceId: 'd', caps: [] }, 'an old hello parses, to be denied its version');
  assert.equal(parsePhoneFrame('not json'), undefined);
  assert.equal(parsePhoneFrame('{"t":"conversation","conversation":{"key":"k","title":"T","isGroup":false,"unread":1,"lastActivityMs":1,"canReply":true,"messages":[{"id":1}]}}'), undefined);
  const ok = parsePhoneFrame('{"t":"conversation","conversation":{"key":"k","title":"T","isGroup":false,"unread":2.7,"lastActivityMs":1,"canReply":true,"messages":[{"id":"a","sender":null,"text":"hi","timeMs":1,"outgoing":true,"status":"sent","media":null}]}}');
  assert.equal(ok?.t === 'conversation' && ok.conversation.unread, 2);
});

test('mail frames and chats of other apps parse to an ignored frame, not to a refusal', () => {
  assert.deepEqual(parsePhoneFrame('{"t":"mail","mail":{"key":"protonmail|0|a","subject":"Hi"}}'), { t: 'ignored' });
  assert.deepEqual(parsePhoneFrame('{"t":"mailRemoved","key":"protonmail|0|a"}'), { t: 'ignored' });
  const chat = (source: string) =>
    `{"t":"conversation","conversation":{"source":"${source}","key":"k","title":"T","isGroup":false,"unread":1,"lastActivityMs":1,"canReply":true,"messages":[]}}`;
  for (const source of ['whatsapp', 'whatsapp-business', 'discord', 'messenger', 'protonmail', 'signal']) {
    assert.deepEqual(parsePhoneFrame(chat(source)), { t: 'ignored' }, source);
  }
  assert.equal(parsePhoneFrame(chat('sms'))?.t, 'conversation');
  assert.equal(parsePhoneFrame(chat('sms').replace('"source":"sms",', ''))?.t, 'conversation', 'a phone from before sources named none');
  assert.equal(parsePhoneFrame('{"t":"conversation","conversation":{"key":"k","messages":[]}}'), undefined, 'a malformed text is still refused');
});

test('call frames parse to the calls the vectors name', () => {
  assert.equal(vectors.callFrames.length, 3);
  for (const v of vectors.callFrames) assert.deepEqual(parsePhoneFrame(v.frame), { t: 'call', call: v.call }, v.frame);
  assert.equal(vectors.callLogFrames.length, 2);
  for (const v of vectors.callLogFrames) assert.deepEqual(parsePhoneFrame(v.frame), { t: 'callLog', calls: v.calls }, v.frame);
});

test('a call frame with a field out of range is refused', () => {
  const call = { id: 'c', phase: 'ringing', direction: 'incoming', number: null, name: null, key: null, sinceMs: 1 };
  const frame = (patch: object) => JSON.stringify({ t: 'call', call: { ...call, ...patch } });
  assert.equal(parsePhoneFrame(frame({}))?.t, 'call');
  assert.equal(parsePhoneFrame(frame({ phase: 'held' })), undefined);
  assert.equal(parsePhoneFrame(frame({ direction: 'sideways' })), undefined);
  assert.equal(parsePhoneFrame(frame({ number: '1'.repeat(41) })), undefined);
  assert.equal(parsePhoneFrame(frame({ sinceMs: '1' })), undefined);
  assert.equal(parsePhoneFrame(frame({ sinceMs: 1e300 })), undefined, 'a time no Date can show');
  assert.equal(parsePhoneFrame('{"t":"call"}'), undefined);

  const entry = { id: 'e', kind: 'missed', number: null, name: null, key: null, timeMs: 1, seconds: 2.9 };
  const log = (entries: object[]) => JSON.stringify({ t: 'callLog', calls: entries });
  assert.deepEqual(parsePhoneFrame(log([entry])), { t: 'callLog', calls: [{ ...entry, seconds: 2 }] });
  assert.equal(parsePhoneFrame(log([{ ...entry, kind: 'voicemail' }])), undefined);
  assert.equal(parsePhoneFrame(log([{ ...entry, timeMs: -1e17 }])), undefined);
  assert.equal(parsePhoneFrame(log(Array.from({ length: 101 }, () => entry))), undefined);
});

test('transfer frames parse to what the vectors name, and the PC builds those it sends exactly', () => {
  assert.equal(vectors.transferFrames.length, 9);
  for (const v of vectors.transferFrames) {
    assert.deepEqual(parsePhoneFrame(v.frame), v.parsed, v.frame);
    // Only the phone shares text; every other frame the PC sends too, keys in the order given.
    if (v.from === 'either') assert.equal(JSON.stringify(v.parsed), v.frame);
  }
});

test('transfer frames out of range are refused', () => {
  assert.equal(vectors.invalidTransferFrames.length, 17);
  for (const frame of vectors.invalidTransferFrames) assert.equal(parsePhoneFrame(frame), undefined, frame.slice(0, 120));
  assert.equal(parsePhoneFrame('{"t":"fileChunk","id":"f1","data":"not base64!"}'), undefined);
  assert.equal(parsePhoneFrame(`{"t":"clip","text":"${'x'.repeat(100_000)}"}`)?.t, 'clip', 'the longest text');
  assert.equal(parsePhoneFrame(`{"t":"fileChunk","id":"f1","data":"${'A'.repeat(349_528)}"}`)?.t, 'fileChunk', 'a full 256 KiB chunk');
});

test('an offered file name is saved under the name the vectors give', () => {
  for (const v of vectors.fileNames) assert.equal(safeFileName(v.offered), v.saved, JSON.stringify(v.offered));
});

test('the pairing commitment matches the shared vectors', () => {
  assert.equal(vectors.pairingCommit.length, 3);
  for (const v of vectors.pairingCommit) assert.equal(pairingCommit(v.nonce), v.commit, v.nonce);
});

test('protocol 7 frames: the phone\'s parse exactly, and the PC builds its own exactly', () => {
  assert.equal(vectors.protocol7Frames.length, 6);
  for (const v of vectors.protocol7Frames) {
    if (v.from === 'phone') {
      assert.deepEqual(parsePhoneFrame(v.frame), v.parsed, v.frame);
    } else {
      // Built the way sms-sync builds it, keys in its order.
      const ring: PcFrame = { t: 'ring', id: (v.parsed as { id: string }).id };
      assert.equal(JSON.stringify(ring), v.frame);
    }
  }
  assert.deepEqual(PC_CAPS, ['battery', 'ring', 'files', 'contacts', 'sendPicture']);
});

test('protocol 7 frames that fail their checks are refused', () => {
  assert.equal(vectors.invalidProtocol7Frames.length, 11);
  for (const frame of vectors.invalidProtocol7Frames) assert.equal(parsePhoneFrame(frame), undefined, frame);
  assert.equal(parsePhoneFrame(`{"t":"hello","v":7,"deviceId":"d","caps":${JSON.stringify(Array.from({ length: 21 }, (_, i) => `c${i}`))}}`), undefined, 'at most 20 caps');
  assert.equal(parsePhoneFrame(`{"t":"hello","v":7,"deviceId":"d","caps":["${'c'.repeat(41)}"]}`), undefined, 'each at most 40 characters');
  assert.equal(parsePhoneFrame('{"t":"hello","v":7,"deviceId":"d","caps":[""]}'), undefined, 'and not empty');
});

test('an old pair parses only so it can be denied its version', () => {
  assert.deepEqual(parsePhoneFrame('{"t":"pair","v":6,"device":"Pixel 9","nonce":"bm9uY2U="}'), { t: 'pair', v: 6, device: 'Pixel 9', commit: null });
  assert.equal(parsePhoneFrame('{"t":"pair","v":6,"device":"Pixel 9"}'), undefined);
});

test('frame types neither side knows are ignored, but the PC\'s own types from the phone are refused', () => {
  assert.equal(vectors.unknownFrames.length, 2);
  for (const frame of vectors.unknownFrames) assert.deepEqual(parsePhoneFrame(frame), { t: 'ignored' }, frame);
  assert.equal(parsePhoneFrame('{"t":"ring","id":"r-1"}'), undefined, 'the phone never sends ring');
  assert.equal(parsePhoneFrame('{"t":"welcome"}'), undefined);
  assert.equal(parsePhoneFrame('{"x":1}'), undefined, 'a frame with no type');
});

test("files frames: the phone's parse exactly, and the PC builds its own exactly", () => {
  assert.ok(vectors.filesFrames.length > 0);
  for (const v of vectors.filesFrames) {
    if (v.from === 'phone') {
      assert.deepEqual(parsePhoneFrame(v.frame), v.parsed, v.frame);
      continue;
    }
    // Built the way sms-sync builds it, keys in its order; the phone's check reads it back.
    const parsed = v.parsed as Extract<PcFrame, { t: 'browse' | 'fetch' }>;
    const built: PcFrame = parsed.t === 'browse' ? { t: 'browse', id: parsed.id, ref: parsed.ref, offset: parsed.offset } : { t: 'fetch', id: parsed.id, ref: parsed.ref };
    assert.equal(JSON.stringify(built), v.frame);
    assert.deepEqual(parseFilesRequest(v.frame), v.parsed, v.frame);
  }
});

test('files frames that fail their checks are refused', () => {
  assert.ok(vectors.invalidFilesFrames.length > 0);
  for (const frame of vectors.invalidFilesFrames) {
    const t = (JSON.parse(frame) as { t: string }).t;
    if (t === 'browse' || t === 'fetch') assert.equal(parseFilesRequest(frame), undefined, frame);
    else assert.equal(parsePhoneFrame(frame), undefined, frame);
  }
  const entry = { ref: 'r1:a', name: 'a', dir: false, size: 1, mtimeMs: 0, mime: null };
  const result = (patch: object) => JSON.stringify({ t: 'browseResult', id: 'b1', ok: true, error: null, path: [], parent: null, entries: [entry], total: 1, ...patch });
  assert.equal(parsePhoneFrame(result({}))?.t, 'browseResult');
  assert.equal(parsePhoneFrame(result({ entries: [{ ...entry, name: 'a\u0000b' }] })), undefined, 'a NUL in a name');
  assert.equal(parsePhoneFrame(result({ entries: [{ ...entry, name: 'n'.repeat(256) }] })), undefined, 'a name over 255');
  assert.equal(parsePhoneFrame(result({ entries: [{ ...entry, size: 1.5 }] })), undefined, 'a fractional size');
  assert.equal(parsePhoneFrame(result({ entries: [{ ...entry, mtimeMs: -1 }] })), undefined, 'a time before 1970');
  assert.equal(parsePhoneFrame(result({ entries: [{ ...entry, ref: '' }] })), undefined, 'an empty ref');
  assert.equal(parsePhoneFrame(result({ entries: [{ ...entry, ref: 'r'.repeat(1001) }] })), undefined, 'a ref over 1000');
  assert.equal(parsePhoneFrame(result({ path: ['a/b'] })), undefined, 'a path name with a slash');
  assert.equal(parsePhoneFrame(result({ parent: '' })), undefined, 'an empty parent');
  assert.equal(parsePhoneFrame(result({ total: 2.5 })), undefined);
  assert.equal(parsePhoneFrame(result({ entries: Array.from({ length: MAX_BROWSE_ENTRIES }, () => entry) }))?.t, 'browseResult', '500 entries');
  assert.equal(parsePhoneFrame(result({ entries: Array.from({ length: MAX_BROWSE_ENTRIES + 1 }, () => entry) })), undefined, '501 entries');
  assert.equal(parseFilesRequest(`{"t":"fetch","id":"g1","ref":"${'r'.repeat(1000)}"}`)?.t, 'fetch', 'the longest ref');
  assert.equal(parsePhoneFrame('{"t":"browse","id":"b1","ref":null,"offset":0}'), undefined, 'the phone never sends browse');
  assert.equal(parsePhoneFrame('{"t":"fetch","id":"g1","ref":"r1:a"}'), undefined, 'nor fetch');
});

test("contacts frames: the phone's parse exactly, and the PC builds its own exactly", () => {
  assert.ok(vectors.contactsFrames.length > 0);
  for (const v of vectors.contactsFrames) {
    if (v.from === 'phone') {
      assert.deepEqual(parsePhoneFrame(v.frame), v.parsed, v.frame);
      continue;
    }
    // Built the way sms-sync builds it, keys in its order; the phone's check reads it back.
    const parsed = v.parsed as Extract<PcFrame, { t: 'findContacts' }>;
    const built: PcFrame = { t: 'findContacts', id: parsed.id, query: parsed.query };
    assert.equal(JSON.stringify(built), v.frame);
    assert.deepEqual(parseContactsRequest(v.frame), v.parsed, v.frame);
  }
});

test('contacts frames that fail their checks are refused', () => {
  assert.ok(vectors.invalidContactsFrames.length > 0);
  for (const frame of vectors.invalidContactsFrames) {
    if ((JSON.parse(frame) as { t: string }).t === 'findContacts') assert.equal(parseContactsRequest(frame), undefined, frame);
    else assert.equal(parsePhoneFrame(frame), undefined, frame);
  }
  const contact = { name: 'A', numbers: [{ number: '123', label: null }] };
  const result = (patch: object) => JSON.stringify({ t: 'contactsResult', id: 'c1', ok: true, error: null, contacts: [contact], ...patch });
  assert.equal(parsePhoneFrame(result({ contacts: Array.from({ length: MAX_CONTACTS }, () => contact) }))?.t, 'contactsResult', '20 contacts');
  const numbers = Array.from({ length: MAX_CONTACT_NUMBERS }, () => ({ number: '1'.repeat(40), label: 'l'.repeat(40) }));
  assert.equal(parsePhoneFrame(result({ contacts: [{ name: 'n'.repeat(200), numbers }] }))?.t, 'contactsResult', 'the longest name, numbers and labels');
  assert.equal(parsePhoneFrame(result({ ok: false, error: 'e'.repeat(200), contacts: [] }))?.t, 'contactsResult', 'the longest error');
  assert.equal(parsePhoneFrame(result({ contacts: [{ ...contact, numbers: [{ number: '123', label: 7 }] }] })), undefined, 'a label that is not text');
  assert.equal(parseContactsRequest(`{"t":"findContacts","id":"c1","query":"${'q'.repeat(100)}"}`)?.t, 'findContacts', 'the longest query');
  assert.equal(parsePhoneFrame('{"t":"findContacts","id":"c1","query":"mar"}'), undefined, 'the phone never sends findContacts');
});

test('picture results match Android, reject contradictory statuses and require a unique request id', () => {
  const { request, sent, unknown } = JSON.parse(readFileSync(new URL('../../../protocol/picture-messaging.json', import.meta.url), 'utf8'));
  for (const result of [sent, unknown]) assert.deepEqual(parsePhoneFrame(JSON.stringify(result)), result);
  for (const frame of [request, { ...sent, id: '' }, { ...sent, status: 'failed' }, { ...sent, error: 'failed' },
    { ...unknown, error: '' }, { ...unknown, error: 'x'.repeat(201) }, { ...sent, status: 'delivered' }]) {
    assert.equal(parsePhoneFrame(JSON.stringify(frame)), undefined);
  }
});
