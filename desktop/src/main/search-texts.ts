import { previewSnippet } from '../renderer/texts.ts';
import type { TextResult } from '../shared/search.ts';
import type { SyncConversation } from '../shared/sync-protocol.ts';

const fold = (text: string) => text.toLowerCase().replaceAll('ς', 'σ');

/** One row per conversation, in inbox order. The phone sends messages oldest first. */
export function searchTexts(conversations: readonly SyncConversation[], query: string) {
  const needle = fold(query.trim());
  const hits: { key: string; messageId: string | undefined; row: TextResult }[] = [];
  if (!needle) return { hits, more: false };
  for (const conversation of conversations) {
    const match = conversation.messages.findLast((message) =>
      fold(message.text).includes(needle) || (message.sender && fold(message.sender).includes(needle)));
    if (!match && !fold(conversation.title).includes(needle)) continue;
    if (hits.length === 100) return { hits, more: true };
    const message = match ?? conversation.messages.at(-1);
    const body = message?.text || message?.media || '';
    const preview = previewSnippet(body, needle, { lines: 3 }).text;
    hits.push({
      key: conversation.key,
      messageId: match?.id,
      row: {
        title: conversation.title,
        sender: message?.sender ?? null,
        preview: preview.length > 200 ? preview.slice(0, 199).toWellFormed() + '…' : preview,
      },
    });
  }
  return { hits, more: false };
}
