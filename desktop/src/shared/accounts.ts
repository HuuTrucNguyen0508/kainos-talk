import { findService, type ServiceDefinition } from './services.ts';

export const ACCOUNT_PROVIDERS = ['proton-mail', 'discord', 'whatsapp', 'messenger', 'gmail'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];

/** Extra tabs only. The original login always keeps the provider's id and partition. */
export interface Account {
  readonly provider: AccountProvider;
  readonly id: string;
  /** A stable, visible distinction even in the icon-only dock. Never used to name storage. */
  readonly number: number;
}

export function isAccountProvider(value: unknown): value is AccountProvider {
  return ACCOUNT_PROVIDERS.some((id) => id === value);
}

export function newAccount(provider: AccountProvider, existing: readonly Account[]): Account {
  const used = new Set(existing.filter((account) => account.provider === provider).map((account) => account.number));
  let number = 2;
  while (used.has(number)) number++;
  return { provider, number, id: `${provider}-${crypto.randomUUID()}` };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function parseAccounts(raw: unknown, providers: readonly string[]): Account[] {
  if (!Array.isArray(raw)) return [];
  const accounts: Account[] = [];
  const ids = new Set<string>();
  const numbers = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { provider, id, number } = item;
    if (!isAccountProvider(provider) || !providers.includes(provider)) continue;
    const prefix = provider + '-';
    if (typeof id !== 'string' || !id.startsWith(prefix) || !uuid.test(id.slice(prefix.length)) || ids.has(id)) continue;
    if (!Number.isSafeInteger(number) || number < 2 || numbers.has(provider + number)) continue;
    ids.add(id);
    numbers.add(provider + number);
    accounts.push({ provider, id, number });
  }
  return accounts;
}

export function accountService(account: Account): ServiceDefinition {
  const base = findService(account.provider)!;
  return { ...base, id: account.id, name: `${base.name} ${account.number}`, account };
}

/** Keep an added account next to its siblings without reordering any existing tab. */
export function addToOrder(order: readonly string[], accounts: readonly Account[], account: Account): string[] {
  const siblings = new Set(accounts.filter((other) => other.provider === account.provider).map((other) => other.id));
  const index = order.findLastIndex((id) => id === account.provider || siblings.has(id));
  return order.toSpliced(index + 1, 0, account.id);
}

export function selectedAccounts(services: readonly { id: string }[], drafts: readonly Account[], selected: readonly unknown[]) {
  const chosen = new Set(selected);
  const known = new Set(services.map(({ id }) => id));
  const added = drafts.filter(({ id }) => chosen.has(id) && !known.has(id));
  const ids = [...known].filter((id) => chosen.has(id)).concat(added.map(({ id }) => id));
  return { ids, added };
}
