import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCOUNT_PROVIDERS, accountService, addToOrder, isAccountProvider, newAccount, parseAccounts, selectedAccounts } from './accounts.ts';
import { findService, partitionFor } from './services.ts';

test('account tabs inherit the provider, never another login, even when reusing a vacant number', () => {
  for (const provider of ACCOUNT_PROVIDERS) {
    const base = findService(provider)!;
    const second = newAccount(provider, []);
    const third = newAccount(provider, [second]);
    const replacement = newAccount(provider, [third]);
    const tab = accountService(second);
    assert.deepEqual({ ...base, id: second.id, name: base.name + ' 2', account: second }, tab);
    assert.equal(third.number, 3);
    assert.equal(replacement.number, 2);
    assert.equal(new Set([base, tab, accountService(third), accountService(replacement)].map(partitionFor)).size, 4);
    assert.deepEqual(addToOrder(['other', provider, second.id, 'last'], [second], third), ['other', provider, second.id, third.id, 'last']);
  }
});

test('rejects invalid providers, ambiguous numbers and forged or repeated partition ids', () => {
  for (const id of ['inbox', 'thunderbird', 'streamroom', 'proton-drive']) assert.equal(isAccountProvider(id), false);
  const a = newAccount('gmail', []);
  const b = newAccount('gmail', [a]);
  const c = newAccount('discord', []);
  assert.deepEqual(parseAccounts([
    undefined, [], { ...a, id: 'gmail' }, { ...a, id: 'gmail-../discord' }, { ...c, provider: 'gmail' },
    { ...a, number: 1 }, { ...a, number: 2.4 }, { ...a, number: '2' }, a,
    { ...a, number: 3 }, { ...b, number: 2 }, b, c,
  ], ['gmail']), [a, b]);
});

test('retrying a partially saved choice does not register the same login twice', () => {
  const first = newAccount('gmail', []);
  const second = newAccount('gmail', [first]);
  const drafts = [first, second];
  const raw = ['gmail', first.id, second.id, first.id, 'unknown'];
  const services = [{ id: 'gmail' }, first];
  const ids = ['gmail', first.id, second.id];
  assert.deepEqual(selectedAccounts(services, drafts, raw), { ids, added: [second] });
  assert.deepEqual(selectedAccounts([...services, second], drafts, raw), { ids, added: [] });
});
