import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { PHONE_CAPS, callEntry, connectPaired, conversation, link, newIdentity, phoneIdentity, startPairing, type FakeNode } from '../../test/fake-phone.ts';
import type { FileOutcome } from './file-transfer.ts';
import { startSmsSync, type SmsSync } from './sms-sync.ts';
import { MIN_SYNC_VERSION, PC_CAPS, SYNC_VERSION, frameHash, pairingCode, pairingCommit, type CallEntry, type LiveCall, type SyncConversation, type SyncMessage } from '../shared/sync-protocol.ts';
import { LINK_LOST, NO_ANSWER } from '../shared/sms.ts';

const dir = mkdtempSync(join(tmpdir(), 'kainos-sync-'));
const port = 48_500 + Math.floor(Math.random() * 400);
const incoming: [SyncConversation, SyncMessage][] = [];
const missedCalls: CallEntry[] = [];
let changes = 0;
const received: [FileOutcome, string | undefined][] = [];
const fetchFailures: [string, string][] = [];
let linksLost = 0;
let receivedAtLinkLoss = 0;
let phonesChanged = 0;
const sync: Promise<SmsSync> = startSmsSync({
  dir,
  port,
  advertise: false,
  downloads: () => join(dir, 'downloads'),
  onChange: () => changes++,
  onIncoming: (c, m) => incoming.push([c, m]),
  onMissedCall: (entry) => missedCalls.push(entry),
  onFileReceived: (outcome, fetch) => received.push([outcome, fetch]),
  onFetchFailed: (id, error) => fetchFailures.push([id, error]),
  onLinkLost: () => {
    linksLost++;
    receivedAtLinkLoss = received.length;
  },
  onPhoneChanged: () => phonesChanged++,
});
after(async () => {
  await (await sync).stop();
  rmSync(dir, { recursive: true, force: true });
});
const until = async (probe: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!probe() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return probe();
};

let deviceId = '';

test('pairing needs the same code confirmed on both screens, and keeps only certificates', async () => {
  const server = await sync;
  assert.deepEqual(server.state().phone, null);
  const { phone, code, confirm, paired } = await startPairing(port, 'Pixel 9');
  assert.ok(await until(() => server.state().pairing !== null));
  assert.deepEqual(server.state().pairing, { device: 'Pixel 9', code, pcAccepted: false, phoneConfirmed: false });
  server.answerPairing(true, code === '000000' ? '000001' : '000000');
  assert.equal(server.state().pairing?.pcAccepted, false, 'a click for another code does nothing');
  server.answerPairing(true, code);
  assert.ok(await until(() => server.state().pairing?.pcAccepted === true));
  assert.equal(server.state().phone, null, 'not paired until the phone confirms too');
  confirm();
  deviceId = (await paired()).deviceId;
  await phone.closed;
  assert.deepEqual(server.state().phone, { generation: 1, name: 'Pixel 9', connected: false, battery: null, canRing: false, canBrowse: false, canFindContacts: false, canSendPicture: false });
  const stored = JSON.parse(readFileSync(join(dir, 'phone.json'), 'utf8'));
  assert.equal(stored.fingerprint, phoneIdentity.fingerprint);
  assert.deepEqual(Object.keys(stored).sort(), ['fingerprint', 'id', 'name'], 'no secret of any kind');
});

test('while a phone is paired, another may ask to pair only after Connect another phone', async () => {
  const server = await sync;
  const stranger = await link(port, await newIdentity('Stranger'));
  stranger.send({ t: 'pair', v: SYNC_VERSION, device: 'Stranger', commit: pairingCommit('x') });
  assert.equal((await stranger.next('denied')).reason, 'paired');
  await stranger.closed;
  assert.equal(server.state().pairing, null, 'nothing shows on the PC');
});

test('a refused pairing and a second request while one is pending are turned away', async () => {
  const server = await sync;
  server.allowPairing();
  const first = await startPairing(port, 'Stranger');
  const second = await link(port);
  second.send({ t: 'pair', v: SYNC_VERSION, device: 'Another', commit: pairingCommit('x') });
  await second.next('pairRefused');
  first.confirm();
  assert.ok(await until(() => server.state().pairing?.phoneConfirmed === true));
  server.answerPairing(false, first.code);
  await first.phone.next('pairRefused');
  assert.equal(server.state().phone?.name, 'Pixel 9', 'the paired phone is kept');
  const later = await link(port, await newIdentity('Later'));
  later.send({ t: 'pair', v: SYNC_VERSION, device: 'Later', commit: pairingCommit('y') });
  assert.equal((await later.next('denied')).reason, 'paired', "Don't connect closes Connect another phone");
  await later.closed;
});

test('the paired phone itself may pair again, after Forget on the phone', async () => {
  const server = await sync;
  const again = await startPairing(port, 'Pixel 9');
  assert.ok(await until(() => server.state().pairing !== null));
  server.answerPairing(false, again.code);
  await again.phone.next('pairRefused');
});

/** A phone that sent `pair` with the commitment of `nonce`, and got the PC's nonce back. */
/** A pairing that ended before its code showed holds the next one off for 2 s. */
const pastCooldown = () => new Promise((r) => setTimeout(r, 2_100));
async function committed(nonce: string, device = 'Pixel 9') {
  const phone = await link(port);
  phone.send({ t: 'pair', v: SYNC_VERSION, device, commit: pairingCommit(nonce) });
  const { nonce: pcNonce } = await phone.next('pairCode');
  return { phone, pcNonce };
}

test('pairing shows nothing on the PC until the phone reveals the nonce it committed to', async () => {
  const server = await sync;
  const { phone, pcNonce } = await committed('bm9uY2UtMQ==');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.state().pairing, null, 'no code before the nonce');
  phone.send({ t: 'pairNonce', nonce: 'bm9uY2UtMQ==' });
  const code = pairingCode(phone.fingerprint, phoneIdentity.fingerprint, 'bm9uY2UtMQ==', pcNonce);
  assert.ok(await until(() => server.state().pairing?.code === code), 'the code covers both nonces');
  server.answerPairing(false, code);
  await phone.next('pairRefused');
  await phone.closed;
});

test('a nonce that is not the one committed to ends pairing, and so does one out of turn', async () => {
  const server = await sync;
  const wrong = await committed('bm9uY2UtMQ==');
  wrong.phone.send({ t: 'pairNonce', nonce: 'bm9uY2UtMg==' });
  await wrong.phone.next('pairRefused');
  await wrong.phone.closed;
  assert.equal(server.state().pairing, null);

  // Each try tells a device in the middle whether its code would match: the next waits 2 s.
  const tooSoon = await link(port);
  tooSoon.send({ t: 'pair', v: SYNC_VERSION, device: 'Pixel 9', commit: pairingCommit('bm9uY2UtMQ==') });
  await tooSoon.next('pairRefused');
  await tooSoon.closed;
  await pastCooldown();

  const early = await link(port);
  // A pair right behind it, in the same write, is not read once the link is refused.
  early.sendRaw(`${JSON.stringify({ t: 'pairNonce', nonce: 'bm9uY2UtMQ==' })}\n${JSON.stringify({ t: 'pair', v: SYNC_VERSION, device: 'Pixel 9', commit: pairingCommit('bm9uY2UtMQ==') })}\n`);
  await early.next('pairRefused');
  await early.closed;
  assert.equal(early.frames.some((frame) => frame.t === 'pairCode'), false, 'no pairing started behind the refusal');

  const confirmFirst = await committed('bm9uY2UtMQ==');
  confirmFirst.phone.send({ t: 'pairConfirm' });
  await confirmFirst.phone.next('pairRefused');
  await confirmFirst.phone.closed;
  await pastCooldown();

  const twice = await committed('bm9uY2UtMQ==');
  twice.phone.send({ t: 'pairNonce', nonce: 'bm9uY2UtMQ==' });
  assert.ok(await until(() => server.state().pairing !== null));
  twice.phone.send({ t: 'pairNonce', nonce: 'bm9uY2UtMQ==' });
  await twice.phone.next('pairRefused');
  await twice.phone.closed;
  assert.equal(server.state().pairing, null, 'a second nonce ends it too');
});

test('another device using the paired phone id is denied, and so is one with no certificate', async () => {
  const impostor = await newIdentity('Impostor');
  const phone = await link(port, impostor);
  phone.send({ t: 'hello', v: SYNC_VERSION, deviceId });
  assert.equal((await phone.next('denied')).reason, 'unknown phone');
  await phone.closed;
  const bare = await link(port, null).catch(() => undefined);
  if (bare) await bare.closed;
});

test('texts flow from the phone, replies and reads go back', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  const old = Date.now() - 3_600_000;
  phone.send({ t: 'conversation', conversation: conversation('sms|0|s:garage', 'Garage', [{ id: 'm1', text: 'Car ready', timeMs: old }]) });
  assert.ok(await until(() => server.state().conversations.length === 1));
  assert.equal(incoming.length, 0, 'a text from before the connection does not notify');

  const now = Date.now();
  phone.send({
    t: 'conversation',
    conversation: conversation('sms|0|s:garage', 'Garage', [
      { id: 'm1', text: 'Car ready', timeMs: old },
      { id: 'm2', text: 'We close at 18:30', timeMs: now },
    ], 2),
  });
  assert.ok(await until(() => incoming.length === 1));
  assert.equal(incoming[0]![1].text, 'We close at 18:30');

  assert.equal(server.reply('sms|0|s:garage', 'Coming at 18:00'), true);
  const reply = await phone.next('reply');
  assert.deepEqual({ key: reply.key, text: reply.text }, { key: 'sms|0|s:garage', text: 'Coming at 18:00' });
  assert.deepEqual(server.state().sending, ['sms|0|s:garage']);
  phone.send({ t: 'replyResult', id: reply.id, ok: false, error: 'notification gone' });
  assert.ok(await until(() => server.state().failures['sms|0|s:garage'] === 'notification gone'));
  assert.deepEqual(server.state().sending, []);
  assert.deepEqual(server.state().returned['sms|0|s:garage'], { id: reply.id, text: 'Coming at 18:00' }, 'the failed text goes back to its box');
  assert.equal(server.reply('sms|0|s:garage', 'Coming at 18:15'), true);
  assert.equal(server.state().returned['sms|0|s:garage'], undefined, 'until the next send');
  const again = await phone.next('reply');
  phone.send({ t: 'replyResult', id: again.id, ok: true, error: null });
  assert.ok(await until(() => server.state().sending.length === 0));
  assert.equal(server.state().returned['sms|0|s:garage'], undefined, 'a text that went out does not come back');

  server.markRead('sms|0|s:garage');
  assert.equal((await phone.next('read')).key, 'sms|0|s:garage');
  assert.equal(server.state().conversations[0]!.unread, 0);
  assert.equal(server.reply('sms|0|s:unknown', 'x'), false, 'no reply to a conversation the phone never sent');

  // Pictures are fetched on demand, once, then cached.
  const picture = server.image('mms-part:7');
  const ask = await phone.next('getImage');
  assert.equal(ask.id, 'mms-part:7');
  phone.send({ t: 'image', id: 'mms-part:7', mime: 'image/jpeg', data: 'AAEC', error: null });
  assert.deepEqual(await picture, Buffer.from([0, 1, 2]));
  assert.deepEqual(await server.image('mms-part:7'), Buffer.from([0, 1, 2]));
  const missing = server.image('mms-part:8');
  await phone.next('getImage');
  phone.send({ t: 'image', id: 'mms-part:8', mime: null, data: null, error: 'not available' });
  assert.equal(await missing, null);

  assert.equal(server.send('+33 6 12 34 56 78', 'New number, who dis'), true);
  const send = await phone.next('send');
  assert.deepEqual({ to: send.to, text: send.text }, { to: '+33 6 12 34 56 78', text: 'New number, who dis' });
  assert.equal(server.state().newText.sending, true);
  phone.send({ t: 'replyResult', id: send.id, ok: false, error: 'no permission to send texts' });
  assert.ok(await until(() => server.state().newText.failure === 'no permission to send texts'));
  assert.deepEqual(server.state().newText.returned, { id: send.id, text: 'New number, who dis', to: '+33 6 12 34 56 78' }, 'the text goes back with its number');
  assert.equal(server.send('call me', 'x'), false, 'not a phone number');

  phone.send({ t: 'removed', key: 'sms|0|s:garage' });
  assert.ok(await until(() => !server.state().conversations.some((c) => c.key === 'sms|0|s:garage')));
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a call rings on the PC, is answered and hung up from it, and dials out by number or conversation', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.answer(), false, 'nothing rings');
  assert.equal(server.hangUp(), false, 'no call to end');

  const ringing: LiveCall = { id: 'c1', phase: 'ringing', direction: 'incoming', number: '+33612345678', name: 'Maman', key: 'sms|0|s:mum', sinceMs: 1000 };
  phone.send({ t: 'call', call: ringing });
  assert.ok(await until(() => server.state().call?.phase === 'ringing'));
  assert.deepEqual(server.state().call, ringing);
  assert.equal(server.dial({ number: '0612345678' }), false, 'no second call while one rings');

  assert.equal(server.answer(), true);
  assert.equal(server.hangUp(), false, 'one call action at a time');
  const answer = await phone.next('answer');
  assert.equal(answer.call, 'c1', 'the answer names the call the PC showed');
  assert.equal(server.state().callAction.pending, true);
  phone.send({ t: 'replyResult', id: answer.id, ok: true, error: null });
  phone.send({ t: 'call', call: { ...ringing, phase: 'active', sinceMs: 2000 } });
  assert.ok(await until(() => server.state().call?.phase === 'active'));
  assert.deepEqual(server.state().callAction, { pending: false, failure: null });
  assert.equal(server.answer(), false, 'an active call is not answered again');

  assert.equal(server.hangUp(), true);
  const hangUp = await phone.next('hangUp');
  assert.deepEqual({ call: hangUp.call, phase: hangUp.phase }, { call: 'c1', phase: 'active' });
  phone.send({ t: 'replyResult', id: hangUp.id, ok: true, error: null });
  phone.send({ t: 'call', call: null });
  phone.send({ t: 'callLog', calls: [{ id: '9', kind: 'incoming', number: '+33612345678', name: 'Maman', key: 'sms|0|s:mum', timeMs: 1000, seconds: 64 }] });
  assert.ok(await until(() => server.state().call === null && server.state().calls.length === 1));
  assert.equal(server.state().calls[0]!.seconds, 64);

  assert.equal(server.dial({ number: 'not a number' }), false);
  assert.equal(server.dial({ key: 'sms|0|s:unknown' }), false, 'only a conversation the phone sent');
  assert.equal(server.dial({ number: ' +33 6 12 34 56 78 ' }), true);
  const dial = await phone.next('dial');
  assert.deepEqual({ number: dial.number, key: dial.key }, { number: '+33 6 12 34 56 78', key: null });
  phone.send({ t: 'replyResult', id: dial.id, ok: false, error: 'no permission to make calls' });
  assert.ok(await until(() => server.state().callAction.failure === 'no permission to make calls'));

  phone.send({ t: 'conversation', conversation: conversation('sms|0|s:mum', 'Maman', [{ id: 'x1', text: 'Appelle-moi', timeMs: 1 }]) });
  assert.ok(await until(() => server.state().conversations.some((c) => c.key === 'sms|0|s:mum')));
  assert.equal(server.dial({ key: 'sms|0|s:mum' }), true);
  assert.equal(server.dial({ key: 'sms|0|s:mum' }), false, 'a second dial while the first is on its way is dropped');
  const byKey = await phone.next('dial');
  assert.deepEqual({ number: byKey.number, key: byKey.key }, { number: null, key: 'sms|0|s:mum' });
  assert.equal(server.state().callAction.failure, null, 'a new action clears the last failure');

  phone.send({ t: 'call', call: { ...ringing, id: 'c2' } });
  assert.ok(await until(() => server.state().call?.id === 'c2'));
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
  assert.equal(server.state().call, null, 'a phone gone means no call the PC can show');
});

test('recent new missed calls fire onMissedCall once, survive reconnect replay without repeating, and cap at 3', async () => {
  const server = await sync;
  missedCalls.length = 0;
  const phone = await connectPaired(port, deviceId);
  const now = Date.now();
  const recent = callEntry('miss-1', 'missed', { timeMs: now - 30_000, name: 'Maman', number: '+33612345678', key: 'sms|0|s:mum' });
  const old = callEntry('miss-old', 'missed', { timeMs: now - 20 * 60_000 });
  const declined = callEntry('dec-1', 'declined', { timeMs: now - 10_000 });
  const answered = callEntry('inc-1', 'incoming', { timeMs: now - 5_000 });

  phone.send({ t: 'callLog', calls: [answered, declined, recent, old] });
  assert.ok(await until(() => missedCalls.length === 1));
  assert.equal(missedCalls[0]!.id, 'miss-1');

  // Re-sending the same log does not re-notify.
  phone.send({ t: 'callLog', calls: [answered, declined, recent, old] });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(missedCalls.length, 1);

  // Reconnecting and replaying the log (even after an empty log) does not re-notify.
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
  const again = await connectPaired(port, deviceId);
  again.send({ t: 'callLog', calls: [] });
  assert.ok(await until(() => server.state().calls.length === 0));
  again.send({ t: 'callLog', calls: [recent, old] });
  assert.ok(await until(() => server.state().calls.length === 2));
  assert.equal(missedCalls.length, 1);

  // Four new recent misses at once notify only the 3 newest, newest first.
  const burst = [
    callEntry('burst-4', 'missed', { timeMs: now - 40_000 }),
    callEntry('burst-2', 'missed', { timeMs: now - 20_000 }),
    callEntry('burst-1', 'missed', { timeMs: now - 10_000 }),
    callEntry('burst-3', 'missed', { timeMs: now - 30_000 }),
  ];
  again.send({ t: 'callLog', calls: [...burst, recent] });
  assert.ok(await until(() => missedCalls.length === 4));
  assert.deepEqual(
    missedCalls.slice(1).map((e) => e.id),
    ['burst-1', 'burst-2', 'burst-3'],
  );
  again.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a picture cut off by a disconnect is asked for again on the next connection', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  const cut = server.image('mms-part:9');
  await phone.next('getImage');
  phone.close();
  assert.equal(await cut, null);
  assert.ok(await until(() => server.state().phone?.connected === false));
  const again = await connectPaired(port, deviceId);
  const picture = server.image('mms-part:9');
  assert.equal((await again.next('getImage')).id, 'mms-part:9');
  again.send({ t: 'image', id: 'mms-part:9', mime: 'image/jpeg', data: 'AAEC', error: null });
  assert.deepEqual(await picture, Buffer.from([0, 1, 2]));
  again.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a phone back on a new link before the old one closed gets its pictures on the new one', async () => {
  const server = await sync;
  const old = await connectPaired(port, deviceId);
  const stranded = server.image('mms-part:10');
  await old.next('getImage');
  const fresh = await connectPaired(port, deviceId);
  assert.equal(await stranded, null, 'the request on the old link ends with it');
  const picture = server.image('mms-part:10');
  assert.equal((await fresh.next('getImage')).id, 'mms-part:10');
  fresh.send({ t: 'image', id: 'mms-part:10', mime: 'image/jpeg', data: 'AAEC', error: null });
  assert.deepEqual(await picture, Buffer.from([0, 1, 2]));
  fresh.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('mail and chats from other apps, as an older phone still sends them, are dropped without closing the connection', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  const incomingBefore = incoming.length;
  const other = { ...conversation('whatsapp|0|s:allot', 'Allotment crew', [{ id: 'w1', text: 'Shed key?', timeMs: Date.now() }]), source: 'whatsapp', sourceLabel: 'WhatsApp' };
  phone.sendAll([
    { t: 'conversation', conversation: other },
    { t: 'conversation', conversation: { ...other, key: 'sms|0|s:says-sms', source: 'sms', sourceLabel: 'SMS', title: 'Says SMS' } },
    { t: 'mail', mail: { key: 'protonmail|0|halden', source: 'protonmail', sender: 'Halden Housing', subject: 'Minutes', timeMs: Date.now(), read: false, actions: ['archive'], requested: null } },
    { t: 'mailRemoved', key: 'protonmail|0|halden' },
    { t: 'conversation', conversation: conversation('sms|0|s:no-source', 'No source', [{ id: 'n1', text: 'From an old phone', timeMs: Date.now() }]) },
  ]);
  assert.ok(await until(() => server.state().conversations.some((c) => c.key === 'sms|0|s:no-source')));
  assert.deepEqual(
    server.state().conversations.map((c) => c.key).filter((key) => key.includes('allot') || key.includes('says-sms') || key.includes('no-source')).sort(),
    ['sms|0|s:no-source', 'sms|0|s:says-sms'],
    'the WhatsApp chat is not stored; one that says sms, or says nothing, is',
  );
  assert.equal(incoming.length - incomingBefore, 2, 'only the two texts notify');
  assert.equal(server.state().phone?.connected, true, 'nothing here is a reason to disconnect');
  phone.sendAll([{ t: 'removed', key: 'sms|0|s:says-sms' }, { t: 'removed', key: 'sms|0|s:no-source' }]);
  assert.ok(await until(() => !server.state().conversations.some((c) => c.key.includes('no-source'))));
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a burst of frames is one change, but every new text still notifies', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  await new Promise((r) => setImmediate(r));
  const [changesBefore, incomingBefore] = [changes, incoming.length];
  phone.sendAll(Array.from({ length: 20 }, (_, i) => ({ t: 'conversation', conversation: conversation(`sms|0|s:burst${i}`, `Burst ${i}`, [{ id: `b${i}`, text: 'hi', timeMs: Date.now() }]) })));
  assert.ok(await until(() => server.state().conversations.filter((c) => c.key.startsWith('sms|0|s:burst')).length === 20));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(changes - changesBefore, 1);
  assert.equal(incoming.length - incomingBefore, 20);
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a reconnect is welcomed with the hash of every frame the PC still holds', async () => {
  const server = await sync;
  const first = await connectPaired(port, deviceId);
  const chat = { t: 'conversation', conversation: conversation('sms|0|s:held', 'Held', [{ id: 'h1', text: 'Still here', timeMs: 1 }]) };
  const read = { t: 'conversation', conversation: conversation('sms|0|s:readhere', 'Read here', [{ id: 'h2', text: 'Seen on the PC', timeMs: 1 }]) };
  first.sendAll([chat, read]);
  assert.ok(await until(() => server.state().conversations.some((c) => c.key === 'sms|0|s:readhere')));
  server.markRead('sms|0|s:readhere');
  await first.next('read');
  first.close();
  assert.ok(await until(() => server.state().phone?.connected === false));

  const again = await link(port);
  again.send({ t: 'hello', v: SYNC_VERSION, deviceId });
  const welcome = await again.next('welcome');
  assert.equal(welcome.conversations['sms|0|s:held'], frameHash(JSON.stringify(chat)), 'the hash of the line as it came in');
  assert.equal(welcome.conversations['sms|0|s:readhere'], '', 'changed on the PC since: the phone sends it again');
  assert.equal('mails' in welcome, false, 'the PC holds no mail, so it lists none');
  assert.deepEqual(Object.keys(welcome.conversations).sort(), server.state().conversations.map((c) => c.key).sort(), 'every key the PC holds');

  again.sendAll([{ t: 'removed', key: 'sms|0|s:held' }]);
  assert.ok(await until(() => !server.state().conversations.some((c) => c.key === 'sms|0|s:held')));
  again.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a ping with no reply drops the phone after the grace period; an answered one keeps it', async () => {
  const server = await sync;
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const phone = await connectPaired(port, deviceId);
    assert.equal(server.state().phone?.connected, true);

    mock.timers.tick(60_000);
    await phone.next('ping');
    await new Promise<void>((r) => setImmediate(r)); // the pong travels over the real socket
    await new Promise<void>((r) => setImmediate(r));
    mock.timers.tick(30_000);
    assert.equal(server.state().phone?.connected, true, 'it answered: still connected');

    phone.answerPings = false;
    mock.timers.tick(30_000); // the next ping goes out
    await phone.next('ping');
    mock.timers.tick(19_000);
    assert.equal(server.state().phone?.connected, true, 'inside the grace period');
    mock.timers.tick(1_000);
    for (let turn = 0; turn < 20 && server.state().phone?.connected; turn++) await new Promise<void>((r) => setImmediate(r));
    assert.equal(server.state().phone?.connected, false, 'no reply: dropped 80 s after its last answer');
  } finally {
    mock.timers.reset();
  }
});

test('a phone still sending data is not dropped for a late pong; silence still is', async () => {
  const server = await sync;
  // Real time on the socket: the mocked clock stays where the test put it.
  const settle = async () => {
    const end = performance.now() + 40;
    while (performance.now() < end) await new Promise<void>((r) => setImmediate(r));
  };
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const phone = await connectPaired(port, deviceId);
    phone.answerPings = false;
    mock.timers.tick(60_000);
    await phone.next('ping');
    // A large picture on a slow link: chunks keep coming for 45 s, each inside the grace period.
    for (let chunk = 0; chunk < 3; chunk++) {
      phone.sendRaw('{"t":"conversation","padding":"xxxxxxxx');
      await settle();
      mock.timers.tick(15_000);
      assert.equal(server.state().phone?.connected, true, `chunk ${chunk}: data is still arriving`);
    }
    // The last chunk came at 90 s and the clock is at 105 s: 109 s is still inside its 20 s grace.
    mock.timers.tick(4_000);
    await settle();
    assert.equal(server.state().phone?.connected, true, 'inside the grace since the last chunk');
    mock.timers.tick(1_000);
    for (let turn = 0; turn < 20 && server.state().phone?.connected; turn++) await new Promise<void>((r) => setImmediate(r));
    assert.equal(server.state().phone?.connected, false, 'then silence for 20 s drops it');
  } finally {
    mock.timers.reset();
  }
});

test('one frame still arriving after 150 s is not taken for a dead connection', async () => {
  const server = await sync;
  const settle = async () => {
    const end = performance.now() + 40;
    while (performance.now() < end) await new Promise<void>((r) => setImmediate(r));
  };
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const phone = await connectPaired(port, deviceId);
    phone.answerPings = false;
    // A picture under 8 KB/s: one frame trickling in for 210 s, past the 150 s check, with pings
    // going out at 60, 120 and 180 s while it does.
    phone.sendRaw('{"t":"conversation","padding":"');
    for (let chunk = 0; chunk < 14; chunk++) {
      await settle();
      mock.timers.tick(15_000);
      assert.equal(server.state().phone?.connected, true, `${(chunk + 1) * 15} s: data is still arriving`);
      phone.sendRaw('xxxxxxxx');
    }
  } finally {
    mock.timers.reset();
  }
});

test('another protocol version is told apart from a forgotten phone, and shown on the PC', async () => {
  const server = await sync;
  // The notice shows while the phone is away: end the link an earlier test left open.
  (await connectPaired(port, deviceId)).close();
  assert.ok(await until(() => server.state().phone?.connected === false));
  const stranger = await link(port, await newIdentity('Stranger'));
  stranger.send({ t: 'hello', v: MIN_SYNC_VERSION - 1, deviceId });
  assert.equal((await stranger.next('denied')).reason, 'version');
  await stranger.closed;
  assert.equal(server.state().phone?.otherVersion, undefined, 'only the paired phone is reported');

  // Protocol 6's hello and pair, as an older phone sends them.
  const phone = await link(port);
  phone.send({ t: 'hello', v: 6, deviceId });
  assert.equal((await phone.next('denied')).reason, 'version');
  await phone.closed;
  assert.ok(await until(() => server.state().phone?.otherVersion === 'older'));
  const again = await startPairing(port, 'Pixel 9');
  assert.ok(await until(() => server.state().pairing !== null));
  assert.equal(server.state().phone?.otherVersion, undefined, 'pairing again with this version clears it, even if then cancelled');
  server.answerPairing(false, again.code);
  await again.phone.next('pairRefused');
  const repair = await link(port);
  repair.send({ t: 'pair', v: 6, device: 'Pixel 9', nonce: 'bm9uY2U=' });
  assert.equal((await repair.next('denied')).reason, 'version');
  await repair.closed;
  assert.ok(await until(() => server.state().phone?.otherVersion === 'older'), 'pairing again after Forget on the phone says it too');

  const updated = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.otherVersion, undefined, 'gone once the versions match');
  const key = server.state().conversations[0]?.key;
  assert.ok(key, 'an earlier test left a conversation');
  const title = server.state().conversations.find((c) => c.key === key)!.title;
  const thread = (texts: Parameters<typeof conversation>[2]) => conversation(key, title, texts);
  const settle = () => new Promise((r) => setTimeout(r, 100));
  // The same words went out once already.
  updated.send({ t: 'conversation', conversation: thread([{ id: 'old', text: 'Are you there?', timeMs: Date.now() - 60_000, outgoing: true }]) });
  assert.ok(await until(() => server.state().conversations.find((c) => c.key === key)?.messages[0]?.id === 'old'));

  // The link drops with a reply on its way: it may have gone out, and it comes back to the box.
  assert.equal(server.reply(key, 'Are you there?'), true);
  const pending = await updated.next('reply');
  updated.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
  assert.equal(server.state().failures[key], 'phone disconnected', 'the earlier bubble proves nothing');
  assert.deepEqual(server.state().returned[key], { id: pending.id, text: 'Are you there?' });

  // Back again: frames without a new bubble, or with one still sending, keep the warning (a retry
  // could send it twice); one showing it sent settles it.
  let link2 = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  const old = { id: 'old', text: 'Are you there?', timeMs: Date.now() - 60_000, outgoing: true };
  link2.send({ t: 'conversation', conversation: thread([old, { id: 'x1', text: 'Something else', timeMs: Date.now() }]) });
  link2.send({ t: 'conversation', conversation: thread([old, { id: 'x2', text: 'Are you there?', timeMs: Date.now(), outgoing: true, status: 'sending' }]) });
  await settle();
  assert.equal(server.state().failures[key], 'phone disconnected', 'still unknown');
  assert.equal(server.state().returned[key]?.text, 'Are you there?');
  link2.send({ t: 'conversation', conversation: thread([old, { id: 'x2', text: 'Are you there?', timeMs: Date.now(), outgoing: true }]) });
  assert.ok(await until(() => server.state().failures[key] === undefined));
  assert.equal(server.state().returned[key], undefined, 'it went out: not put back');
  assert.equal(server.state().sentAfterAll[key], pending.id, '... and taken out of the box');

  // A new bubble that failed on the phone is a plain failure, and the text stays to go back.
  assert.equal(server.reply(key, 'Second try'), true);
  const second = await link2.next('reply');
  assert.equal(server.state().sentAfterAll[key], undefined, 'a new send ends the last one');
  link2.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
  link2 = await connectPaired(port, deviceId);
  link2.send({ t: 'conversation', conversation: thread([old, { id: 'x3', text: 'Second try', timeMs: Date.now(), outgoing: true, status: 'failed' }]) });
  assert.ok(await until(() => server.state().failures[key] === 'the phone could not send it'));
  assert.deepEqual(server.state().returned[key], { id: second.id, text: 'Second try' });
  link2.close();
  assert.ok(await until(() => server.state().phone?.connected === false));

  // Typed just as the link dropped: never left, and comes back too.
  assert.equal(server.reply(key, 'Hello?'), false);
  assert.equal(server.state().failures[key], 'phone not connected');
  assert.equal(server.state().returned[key]?.text, 'Hello?');
});

test('a probe after waking drops a link that no longer answers, and keeps one that does', async () => {
  const server = await sync;
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const phone = await connectPaired(port, deviceId);
    assert.equal(server.state().phone?.connected, true);
    server.probe();
    await phone.next('ping');
    await new Promise<void>((r) => setImmediate(r)); // the pong travels over the real socket
    await new Promise<void>((r) => setImmediate(r));
    mock.timers.tick(25_000);
    assert.equal(server.state().phone?.connected, true, 'it answered: still connected');

    phone.answerPings = false;
    server.probe();
    await phone.next('ping');
    mock.timers.tick(20_000);
    for (let turn = 0; turn < 20 && server.state().phone?.connected; turn++) await new Promise<void>((r) => setImmediate(r));
    assert.equal(server.state().phone?.connected, false, 'no answer within the grace: dropped, not a minute later');
  } finally {
    mock.timers.reset();
  }
});

test('a newer phone talks down to this PC: its hello is welcomed with this version and caps', async () => {
  const server = await sync;
  const phone = await link(port);
  phone.send({ t: 'hello', v: SYNC_VERSION + 1, deviceId, caps: [...PHONE_CAPS, 'somethingNew'] });
  const welcome = await phone.next('welcome');
  assert.deepEqual({ v: welcome.v, caps: welcome.caps }, { v: SYNC_VERSION, caps: PC_CAPS });
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.canRing, true);
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a frame of a type this PC does not know is dropped and the link stays', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.sendAll([{ t: 'somethingNew', x: 1 }, { t: 'conversation', conversation: conversation('sms|0|s:after', 'After', [{ id: 'a1', text: 'Still here', timeMs: 1 }]) }]);
  assert.ok(await until(() => server.state().conversations.some((c) => c.key === 'sms|0|s:after')));
  assert.equal(server.state().phone?.connected, true);
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test("the phone's battery shows while it is connected, and goes with the link", async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.battery, null, 'none until the phone sends it');
  phone.send({ t: 'battery', level: 82, charging: true });
  assert.ok(await until(() => server.state().phone?.battery?.level === 82));
  assert.deepEqual(server.state().phone?.battery, { level: 82, charging: true });
  phone.send({ t: 'battery', level: 14, charging: false });
  assert.ok(await until(() => server.state().phone?.battery?.level === 14));
  assert.equal(server.state().phone?.battery?.charging, false);
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
  assert.equal(server.state().phone?.battery, null);
  const back = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.battery, null, 'a new link starts without the old reading');
  back.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('Ring phone reaches the phone, and a refusal or a lost link is told', async () => {
  const server = await sync;
  assert.equal(server.ring(), false, 'no phone connected');
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canRing === true));
  assert.equal(server.ring(), true);
  await phone.next('ring');
  assert.ok(await until(() => !server.state().ringAction.pending));
  assert.deepEqual(server.state().ringAction, { pending: false, failure: null });

  phone.answerRings = false;
  const textFailures = server.state().failures;
  assert.equal(server.ring(), true);
  assert.equal(server.ring(), false, 'one ring on its way at a time');
  assert.equal(server.state().ringAction.pending, true);
  assert.deepEqual(server.state().sending, [], 'a ring is no text being sent');
  const refused = await phone.next('ring');
  phone.send({ t: 'replyResult', id: refused.id, ok: false, error: 'no alarm sound' });
  assert.ok(await until(() => server.state().ringAction.failure === 'no alarm sound'));
  assert.deepEqual(server.state().failures, textFailures, 'not a conversation failure');

  assert.equal(server.ring(), true);
  assert.equal(server.state().ringAction.failure, null, 'a new ring clears the last failure');
  await phone.next('ring');
  phone.close();
  assert.ok(await until(() => server.state().ringAction.failure === LINK_LOST));
  assert.equal(server.state().phone?.canRing, false, 'away, it cannot ring');
});

test('a ring the phone never answers fails after the reply timeout', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canRing === true));
  phone.answerRings = false;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    assert.equal(server.ring(), true);
    mock.timers.tick(29_000);
    assert.equal(server.state().ringAction.pending, true);
    mock.timers.tick(1_000);
    assert.deepEqual(server.state().ringAction, { pending: false, failure: NO_ANSWER });
  } finally {
    mock.timers.reset();
  }
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a phone without the ring capability is not offered Ring phone', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId, phoneIdentity, ['battery']);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.canRing, false);
  assert.equal(server.ring(), false);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!phone.frames.some((frame) => frame.t === 'ring'), 'nothing sent');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

/** What the fake phone shares in the files tests: two folders, one of them too big for one page. */
const photo = Buffer.from('JPEG bytes of a summer photo');
const sharedFolders: FakeNode[] = [
  {
    name: 'DCIM',
    dir: true,
    children: [
      { name: 'notes.txt', dir: false, data: Buffer.from('notes'), mime: 'text/plain' },
      { name: 'Camera', dir: true, children: [{ name: 'IMG été.jpg', dir: false, data: photo, mime: 'image/jpeg', mtimeMs: 1_764_401_234_567 }] },
      { name: 'archive', dir: true, children: [] },
    ],
  },
  { name: 'Documents', dir: true, children: Array.from({ length: 1234 }, (_, i) => ({ name: `doc-${String(i).padStart(4, '0')}.txt`, dir: false as const, data: Buffer.from(String(i)) })) },
];

test("a phone that can't share folders is not asked to browse", async () => {
  const server = await sync;
  assert.deepEqual(await server.browse(null, 0), { ok: false, error: 'phone not connected' });
  const phone = await connectPaired(port, deviceId, phoneIdentity, ['battery', 'ring']);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.canBrowse, false);
  const browsed = await server.browse(null, 0);
  assert.equal(browsed.ok, false);
  assert.match(browsed.ok ? '' : browsed.error, /update Kainos Talk on the phone/);
  assert.equal((await server.fetch('r1:a', 'unavailable')).ok, false);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!phone.frames.some((frame) => frame.t === 'browse' || frame.t === 'fetch'), 'nothing sent');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('browse lists the shared folders, then a folder and a subfolder, folders first', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.share(sharedFolders);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  const top = await server.browse(null, 0);
  assert.deepEqual(top.ok && { path: top.path, parent: top.parent, names: top.entries.map((e) => e.name), total: top.total }, { path: [], parent: null, names: ['DCIM', 'Documents'], total: 2 });
  const dcim = await server.browse(top.ok ? top.entries[0]!.ref : '', 0);
  assert.ok(dcim.ok);
  assert.deepEqual({ path: dcim.path, parent: dcim.parent, names: dcim.entries.map((e) => e.name) }, { path: ['DCIM'], parent: null, names: ['archive', 'Camera', 'notes.txt'] });
  assert.deepEqual(dcim.entries[2], { ref: 'r1:notes.txt', name: 'notes.txt', dir: false, size: 5, mtimeMs: 1_764_400_000_000, mime: 'text/plain' });
  const camera = await server.browse(dcim.entries[1]!.ref, 0);
  assert.ok(camera.ok);
  assert.deepEqual({ path: camera.path, parent: camera.parent, total: camera.total }, { path: ['DCIM', 'Camera'], parent: 'r1:', total: 1 });
  assert.deepEqual(camera.entries[0], { ref: 'r1:Camera/IMG été.jpg', name: 'IMG été.jpg', dir: false, size: photo.length, mtimeMs: 1_764_401_234_567, mime: 'image/jpeg' });
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a big folder comes 500 entries at a time', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.share(sharedFolders);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  const pages = await Promise.all([0, 500, 1000].map((offset) => server.browse('r2:', offset)));
  assert.deepEqual(pages.map((page) => page.ok && [page.entries.length, page.total, page.entries[0]!.name]), [[500, 1234, 'doc-0000.txt'], [500, 1234, 'doc-0500.txt'], [234, 1234, 'doc-1000.txt']]);
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test("the phone's refusals come back in its words", async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.share(sharedFolders);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  assert.deepEqual(await server.browse('r9:', 0), { ok: false, error: 'folder no longer shared' });
  assert.deepEqual(await server.browse('r1:notes.txt', 0), { ok: false, error: 'not a folder' });
  assert.deepEqual(await server.fetch('r1:Camera', 'folder'), { ok: false, error: "folders can't be fetched" });
  assert.equal(server.state().phone?.connected, true, 'the link stays');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a fetched file lands in the folder for phone files', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.share(sharedFolders);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  const before = received.length;
  assert.deepEqual(await server.fetch('r1:Camera/IMG été.jpg', 'photo-1'), { ok: true, error: null });
  assert.equal((await phone.next('fileResult')).ok, true);
  assert.ok(await until(() => received.length === before + 1));
  const path = join(dir, 'downloads', 'IMG été.jpg');
  assert.deepEqual(received.at(-1), [{ ok: true, name: 'IMG été.jpg', path }, 'photo-1']);
  assert.ok(readFileSync(path).equals(photo), 'byte for byte');
  // A second download keeps the first file and reports its own request ID.
  await server.fetch('r1:Camera/IMG été.jpg', 'photo-2');
  assert.ok(await until(() => received.length === before + 2));
  assert.deepEqual(received.at(-1), [{ ok: true, name: 'IMG été (1).jpg', path: join(dir, 'downloads', 'IMG été (1).jpg') }, 'photo-2']);
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a browse the phone never answers fails after the reply timeout', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  mock.timers.enable({ apis: ['setTimeout'] });
  let browsed;
  try {
    browsed = server.browse(null, 0);
    mock.timers.tick(30_000);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(await browsed, { ok: false, error: NO_ANSWER });
  const late = await phone.next('browse');
  phone.send({ t: 'browseResult', id: late.id, ok: true, error: null, path: [], parent: null, entries: [], total: 0 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.state().phone?.connected, true, 'a late answer is dropped, and the link stays');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a fetch can be acknowledged after the browse deadline and still receive a queued failure', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  const id = 'slow-fetch';
  mock.timers.enable({ apis: ['setTimeout'] });
  let fetched;
  try {
    fetched = server.fetch('r1:notes.txt', id);
    mock.timers.tick(30_000);
  } finally {
    mock.timers.reset();
  }
  await phone.next('fetch');
  phone.send({ t: 'replyResult', id, ok: true, error: null });
  assert.deepEqual(await fetched, { ok: true, error: null });
  phone.send({ t: 'fetchFailed', id, error: 'folder no longer shared' });
  assert.ok(await until(() => fetchFailures.some(([key, error]) => key === id && error === 'folder no longer shared')));
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('replacing a live link signals its loss without changing the paired phone', async () => {
  const server = await sync;
  const old = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  const fetched = server.fetch('r1:notes.txt', 'old-link');
  await old.next('fetch');
  const before = linksLost;
  const identity = phonesChanged;
  const current = await connectPaired(port, deviceId);
  assert.deepEqual(await fetched, { ok: false, error: LINK_LOST });
  assert.equal(linksLost, before + 1);
  assert.equal(phonesChanged, identity);
  assert.equal(server.state().phone?.connected, true);
  await old.closed;
  assert.equal(linksLost, before + 1);
  current.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('reconnecting ends a finishing download before reporting the old link lost', { timeout: 5000 }, async (t) => {
  const closing = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const open = fs.open;
  const override = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.part')) {
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => {
        closing.resolve();
        await ready.promise;
        return close();
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    ready.resolve();
    override.mock.restore();
    syncBuiltinESMExports();
  });

  const server = await sync;
  const old = await connectPaired(port, deviceId);
  const before = received.length;
  const downloads = join(dir, 'downloads');
  await fs.mkdir(downloads, { recursive: true });
  const saved = readdirSync(downloads).sort();
  old.send({ t: 'fileOffer', id: 'pending', fetch: 'reconnecting', name: 'pending.txt', size: 0, mime: null });
  old.send({ t: 'fileEnd', id: 'pending' });
  await closing.promise;

  const current = await connectPaired(port, deviceId);
  t.after(() => current.close());
  const outcomesAtLinkLoss = received.slice(before, receivedAtLinkLoss);
  ready.resolve();
  await old.closed;
  assert.ok(await until(() => !readdirSync(downloads).some((name) => name.endsWith('.part'))));
  assert.deepEqual(outcomesAtLinkLoss.map(([outcome, fetch]) => [outcome.ok, fetch]), [[false, 'reconnecting']]);
  assert.deepEqual(received.slice(before), outcomesAtLinkLoss);
  assert.deepEqual(readdirSync(downloads).sort(), saved);
  current.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a lost link settles every browse and fetch still waiting', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canBrowse === true));
  const browsed = server.browse('r1:', 0);
  const fetched = server.fetch('r1:notes.txt', 'waiting');
  assert.equal((await phone.next('browse')).ref, 'r1:');
  assert.equal((await phone.next('fetch')).ref, 'r1:notes.txt');
  const before = linksLost;
  phone.close();
  assert.deepEqual(await browsed, { ok: false, error: LINK_LOST });
  assert.equal(linksLost, before + 1);
  assert.deepEqual(await fetched, { ok: false, error: LINK_LOST });
  assert.equal(server.state().phone?.canBrowse, false, 'away, nothing can be browsed');
});

const addressBook = [
  { name: 'Marie Dupont', numbers: [{ number: '06 12 34 56 78', label: 'Mobile' }, { number: '+33 1 23 45 67 89', label: 'Work' }] },
  { name: 'Marc Été', numbers: [{ number: '+33612345679', label: null }] },
  { name: 'Paul Martin', numbers: [{ number: '0700000000', label: 'Home' }] },
];

test('a contacts search goes to the phone trimmed, and its matches come back as they are', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.contacts(addressBook);
  assert.ok(await until(() => server.state().phone?.canFindContacts === true));
  const found = await server.findContacts('  mar ');
  assert.deepEqual(found, { ok: true, contacts: [addressBook[1], addressBook[0], addressBook[2]] });
  assert.deepEqual(await server.findContacts('zzz'), { ok: true, contacts: [] });
  assert.deepEqual(await server.findContacts('   '), { ok: false, error: 'invalid search' }, 'nothing to search for');
  assert.deepEqual(await server.findContacts('q'.repeat(101)), { ok: false, error: 'invalid search' }, 'too long a search');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test("the phone's refusal to search its contacts comes back in its words", async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  phone.contacts('contacts not allowed');
  assert.ok(await until(() => server.state().phone?.canFindContacts === true));
  assert.deepEqual(await server.findContacts('mar'), { ok: false, error: 'contacts not allowed' });
  assert.equal(server.state().phone?.connected, true, 'the link stays');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a contacts search the phone never answers fails after the reply timeout', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canFindContacts === true));
  mock.timers.enable({ apis: ['setTimeout'] });
  let found;
  try {
    found = server.findContacts('mar');
    mock.timers.tick(30_000);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(await found, { ok: false, error: NO_ANSWER });
  const late = await phone.next('findContacts');
  assert.equal(late.query, 'mar');
  phone.send({ t: 'contactsResult', id: late.id, ok: true, error: null, contacts: [] });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.state().phone?.connected, true, 'a late answer is dropped, and the link stays');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a newer contacts search ends the one still waiting, whose late answer is dropped', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canFindContacts === true));
  const older = server.findContacts('mar');
  const first = await phone.next('findContacts');
  const newer = server.findContacts('mari');
  assert.deepEqual(await older, { ok: false, error: 'replaced by a newer search' }, 'ended at once, not at the timeout');
  const second = await phone.next('findContacts');
  assert.equal(second.query, 'mari');
  phone.send({ t: 'contactsResult', id: first.id, ok: true, error: null, contacts: [addressBook[1]] });
  phone.send({ t: 'contactsResult', id: second.id, ok: true, error: null, contacts: [addressBook[0]] });
  assert.deepEqual(await newer, { ok: true, contacts: [addressBook[0]] });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.state().phone?.connected, true, 'the late answer is dropped, and the link stays');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test("a phone that can't search its contacts is not asked to", async () => {
  const server = await sync;
  assert.deepEqual(await server.findContacts('mar'), { ok: false, error: 'phone not connected' });
  const phone = await connectPaired(port, deviceId, phoneIdentity, ['battery', 'ring', 'files']);
  assert.ok(await until(() => server.state().phone?.connected === true));
  assert.equal(server.state().phone?.canFindContacts, false);
  const found = await server.findContacts('mar');
  assert.equal(found.ok, false);
  assert.match(found.ok ? '' : found.error, /update Kainos Talk on the phone/);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!phone.frames.some((frame) => frame.t === 'findContacts'), 'nothing sent');
  phone.close();
  assert.ok(await until(() => server.state().phone?.connected === false));
});

test('a malformed contacts result closes the link, and the search fails', async () => {
  const server = await sync;
  const phone = await connectPaired(port, deviceId);
  assert.ok(await until(() => server.state().phone?.canFindContacts === true));
  const found = server.findContacts('mar');
  const asked = await phone.next('findContacts');
  // A failure must not list contacts.
  phone.send({ t: 'contactsResult', id: asked.id, ok: false, error: 'contacts not allowed', contacts: addressBook });
  await phone.closed;
  assert.deepEqual(await found, { ok: false, error: LINK_LOST });
  assert.ok(await until(() => server.state().phone?.connected === false));
  assert.equal(server.state().phone?.canFindContacts, false, 'away, nothing can be searched');
});

test('only an opted-in phone receives an explicit picture, with a matching number and a fresh id', async () => {
  const server = await sync;
  const { request } = JSON.parse(readFileSync(new URL('../../../protocol/picture-messaging.json', import.meta.url), 'utf8'));
  const { key, to, jpeg, caption } = request;
  const picture = { key, to, jpeg, caption, generation: server.state().phone!.generation };
  const old = await connectPaired(port, deviceId);
  assert.equal((await server.sendPicture({ ...picture, key: null })).status, 'failed');
  assert.equal(old.frames.some((f) => f.t === 'sendPicture'), false);
  old.close();
  await old.closed;
  const phone = await connectPaired(port, deviceId, phoneIdentity, ['sendPicture']);
  assert.equal(server.state().phone?.canSendPicture, true);
  const chat = { ...conversation(key, 'Jo', [{ id: 'mms1', text: 'Hi', timeMs: 100 }]), pictureTo: to };
  phone.send({ t: 'conversation', conversation: { ...chat, isGroup: true } });
  assert.ok(await until(() => server.state().conversations.some((c) => c.key === key && c.isGroup)));
  assert.equal((await server.sendPicture(picture)).status, 'failed');
  phone.send({ t: 'conversation', conversation: chat });
  assert.ok(await until(() => server.state().conversations.some((c) => c.pictureTo === to)));
  for (const patch of [{ to: '+44612345678' }, { key: 'sms|t:41' }, { key: null, to: '123;999' },
    { jpeg: 'not an image' }, { jpeg: jpeg.repeat(1000) }, { caption: 'x'.repeat(1001) }]) {
    assert.equal((await server.sendPicture({ ...picture, ...patch })).status, 'failed');
  }
  const pending = server.sendPicture(picture);
  const first = await phone.next('sendPicture');
  assert.deepEqual(first, { ...request, id: first.id });
  assert.equal((await server.sendPicture(picture)).status, 'failed');
  phone.send({ t: 'replyResult', id: first.id, ok: true, error: null });
  phone.send({ t: 'pictureResult', id: first.id, status: 'failed', error: 'Mobile data disabled.' });
  assert.deepEqual(await pending, { status: 'failed', error: 'Mobile data disabled.' });
  const next = server.sendPicture({ ...picture, key: null, caption: '' });
  const second = await phone.next('sendPicture');
  assert.notEqual(first.id, second.id);
  phone.send({ t: 'pictureResult', id: first.id, status: 'failed', error: 'Stale' });
  phone.send({ t: 'pictureResult', id: second.id, status: 'sent', error: null });
  assert.deepEqual(await next, { status: 'sent', error: null });
  assert.equal(JSON.stringify(server.state()).includes(jpeg), false);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const timedOut = server.sendPicture(picture);
    mock.timers.tick(135_000);
    assert.deepEqual(await timedOut, { status: 'unknown', error: NO_ANSWER });
  } finally {
    mock.timers.reset();
  }
  await phone.next('sendPicture');
  const disconnected = server.sendPicture(picture);
  await phone.next('sendPicture');
  assert.equal(phone.frames.some((f) => ['sendPicture', 'send', 'reply', 'fileOffer'].includes(f.t)), false);
  phone.close();
  assert.deepEqual(await disconnected, { status: 'unknown', error: LINK_LOST });
});

test('a malformed frame closes the connection', async () => {
  const phone = await link(port);
  phone.send({ t: 'hello', v: SYNC_VERSION });
  await phone.closed;
});

test('forgetting the phone locks it out', async () => {
  const server = await sync;
  const old = await connectPaired(port, deviceId);
  const before = phonesChanged;
  server.forgetPhone();
  const accepted = server.sendFiles([join(dir, 'phone.json')]);
  await old.closed;
  assert.equal(accepted, false, 'the forgotten phone cannot accept new sends');
  assert.equal(phonesChanged, before + 1);
  assert.equal(server.state().phone, null);
  const phone = await link(port);
  phone.send({ t: 'hello', v: SYNC_VERSION, deviceId });
  await phone.next('denied');
  assert.ok(changes > 0);
});

test('a phone that takes the place of another starts with none of its call log or pictures', async () => {
  const server = await sync;
  const first = await startPairing(port, 'Pixel 9');
  assert.ok(await until(() => server.state().pairing !== null));
  server.answerPairing(true, first.code);
  first.confirm();
  const firstId = (await first.paired()).deviceId;
  await first.phone.closed;
  const old = await connectPaired(port, firstId, phoneIdentity, [...PHONE_CAPS, 'sendPicture']);
  old.send({ t: 'callLog', calls: [{ id: '9', kind: 'incoming', number: '+33612345678', name: 'Maman', key: null, timeMs: 1000, seconds: 64 }] });
  assert.ok(await until(() => server.state().calls.length === 1));
  const cached = server.image('mms-part:1');
  await old.next('getImage');
  old.send({ t: 'image', id: 'mms-part:1', mime: 'image/jpeg', data: 'AAEC', error: null });
  assert.ok(await cached);

  assert.equal(server.send('+33 6 12 34 56 78', 'Still there?'), true);
  await old.next('send');
  assert.equal(server.state().newText.sending, true);

  const generation = server.state().phone!.generation;
  const { request } = JSON.parse(readFileSync(new URL('../../../protocol/picture-messaging.json', import.meta.url), 'utf8'));
  const draft = { ...request, key: null, generation };
  const sending = server.sendPicture(draft);
  await old.next('sendPicture');
  const pendingFetch = server.fetch('r1:notes.txt', 'before-replacement');
  await old.next('fetch');
  const before = phonesChanged;
  server.allowPairing();
  const galaxy = await newIdentity('Galaxy');
  const next = await startPairing(port, 'Pixel 9', galaxy);
  assert.ok(await until(() => server.state().pairing !== null));
  server.answerPairing(true, next.code);
  next.confirm();
  const nextId = (await next.paired()).deviceId;
  await next.phone.closed;
  assert.equal(phonesChanged, before + 1);
  assert.deepEqual(await sending, { status: 'unknown', error: LINK_LOST, previousPhone: true });
  assert.deepEqual(await pendingFetch, { ok: false, error: LINK_LOST });
  assert.deepEqual(server.state().calls, []);
  assert.deepEqual(server.state().newText, { sending: false, failure: null, returned: null }, 'nothing pending or failed from the old phone');
  await old.closed;
  assert.deepEqual(server.state().newText, { sending: false, failure: null, returned: null }, '... also once its link has closed');
  const phone = await connectPaired(port, nextId, galaxy, [...PHONE_CAPS, 'sendPicture']);
  assert.ok(await until(() => !!server.state().phone?.canSendPicture));
  assert.notEqual(server.state().phone!.generation, generation, 'a replacement with the same name starts a new pairing');
  const refused = await server.sendPicture(draft);
  assert.equal(refused.status, 'failed');
  assert.match(refused.error!, /phone changed/);
  const asked = server.image('mms-part:1');
  assert.equal((await phone.next('getImage')).id, 'mms-part:1', 'the old phone\'s picture is not served from the cache');
  phone.send({ t: 'image', id: 'mms-part:1', mime: null, data: null, error: 'not available' });
  assert.equal(await asked, null);
  assert.equal(phone.frames.some((f) => f.t === 'sendPicture'), false);
  phone.close();
});
