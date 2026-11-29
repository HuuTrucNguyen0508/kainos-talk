import type { SyncConversation } from '../shared/sync-protocol.ts';

/** The Texts page's two lists: conversations with people, and notices from automated senders. */
export interface TextsLists {
  readonly people: readonly SyncConversation[];
  readonly notices: readonly SyncConversation[];
}

/** Splits the phone's conversations (newest first, kept in order) by who sent them. */
export function splitBySender(conversations: readonly SyncConversation[]): TextsLists {
  return {
    people: conversations.filter((c) => c.sender !== 'service'),
    notices: conversations.filter((c) => c.sender === 'service'),
  };
}

export function unreadIn(list: readonly SyncConversation[]): number {
  return list.reduce((sum, c) => sum + c.unread, 0);
}

/** Conversations whose name or any message contains the query, ignoring case. */
export function matching(list: readonly SyncConversation[], query: string): readonly SyncConversation[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter((c) => c.title.toLowerCase().includes(q) || c.messages.some((m) => m.text.toLowerCase().includes(q)));
}
