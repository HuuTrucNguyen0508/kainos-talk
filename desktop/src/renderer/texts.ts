import type { SyncConversation, SyncMessage } from '../shared/sync-protocol.ts';

/** The Texts page's two lists: conversations with people, and notices from automated senders. */
export interface TextsLists {
  readonly people: readonly SyncConversation[];
  readonly notices: readonly SyncConversation[];
}

/** A half-open UTF-16 character range inside a string. */
export interface TextRange {
  readonly start: number;
  readonly end: number;
}

/** Display text and the highlight ranges within it. */
export interface PreviewSnippet {
  readonly text: string;
  readonly ranges: readonly TextRange[];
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

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const MAX_PREVIEW_RANGES = 8;

function fold(text: string): string {
  return text.toLowerCase().replaceAll('ς', 'σ');
}

/** Conversations whose name or any message contains the query, ignoring case. */
export function matching(list: readonly SyncConversation[], query: string): readonly SyncConversation[] {
  const q = fold(query.trim());
  if (!q) return list;
  return list.filter((c) => fold(c.title).includes(q) || c.messages.some((m) => fold(m.text).includes(q)));
}

/**
 * The newest matching message, unless the title already matches.
 * Title matches keep the latest preview and open the thread normally.
 */
export function matchingMessage(conversation: SyncConversation, query: string): SyncMessage | undefined {
  const q = fold(query.trim());
  if (!q || fold(conversation.title).includes(q)) return undefined;
  let best: SyncMessage | undefined;
  for (const message of conversation.messages) {
    if (!fold(message.text).includes(q)) continue;
    if (!best || message.timeMs >= best.timeMs) best = message;
  }
  return best;
}

/** Maps increasing offsets in the folded string back to the original UTF-16 offsets. */
function sourceOffsets(text: string, foldedLength: number): (index: number) => number {
  if (foldedLength === text.length) return (index) => index;

  // U+0130 is the only character whose default lowercase mapping expands.
  let expansion = text.indexOf('İ');
  let extra = 0;
  return (index) => {
    while (expansion !== -1 && expansion + extra < index) {
      extra++;
      expansion = text.indexOf('İ', expansion + 1);
    }
    return index - extra;
  };
}

function* matchRanges(text: string, segments: Intl.Segments, query: string): Generator<TextRange, undefined> {
  const folded = fold(text);
  const sourceOffset = sourceOffsets(text, folded.length);
  let from = 0;
  while (true) {
    const at = folded.indexOf(query, from);
    if (at === -1) return undefined;
    from = at + query.length;
    const start = segments.containing(sourceOffset(at))!;
    const end = segments.containing(sourceOffset(from - 1))!;
    yield { start: start.index, end: end.index + end.segment.length };
  }
}

/** A conversation's name in full with its matches marked: unlike a preview, a name is never cut. */
export function titleMarks(text: string, query: string): PreviewSnippet {
  const q = fold(query.trim());
  if (!q) return { text, ranges: [] };
  const ranges: TextRange[] = [];
  for (const match of matchRanges(text, graphemes.segment(text), q)) {
    const previous = ranges.at(-1);
    if (previous && match.start < previous.end) {
      ranges[ranges.length - 1] = { start: previous.start, end: Math.max(previous.end, match.end) };
      continue;
    }
    if (ranges.length === 8) break;
    ranges.push(match);
  }
  return { text, ranges };
}

interface PreviewOptions {
  readonly lines: 1 | 3;
  readonly prefix?: string;
}

/** Keeps the first match near the start and bounds the text and marks to the row's visible lines. */
export function previewSnippet(text: string, query: string, { lines, prefix = '' }: PreviewOptions): PreviewSnippet {
  const q = fold(query.trim());
  if (!q) return { text: prefix + text, ranges: [] };
  const segments = graphemes.segment(text);
  const matches = matchRanges(text, segments, q);
  const first = matches.next().value;
  if (!first) return { text: prefix + text, ranges: [] };

  const budget = (lines === 1 ? 32 : 110) - prefix.length;
  const maxLead = (lines === 1 ? 14 : 36) - prefix.length;
  const lead = Math.max(0, Math.min(maxLead, budget - (first.end - first.start) - 2));
  let target = Math.max(0, first.start - lead);
  if (target > 0 && !/\s/.test(text[target - 1]!)) {
    const space = /\s+(?=\S)/u.exec(text.slice(target, first.start + 1));
    if (space) target += space.index + space[0].length;
  }

  const beforeStart = segments.containing(target - 1);
  const start = beforeStart ? beforeStart.index + beforeStart.segment.length : 0;
  const limit = start + budget - Number(start > 0);
  const beforeEnd = segments.containing(limit - 1);
  const firstGraphemeEnd = first.start + segments.containing(first.start)!.segment.length;
  const end = limit >= text.length ? text.length : Math.max(
    firstGraphemeEnd,
    beforeEnd?.index ?? first.start,
  );
  const head = prefix + (start > 0 ? '…' : '');
  const shift = head.length - start;
  const ranges: TextRange[] = [];
  for (let match: TextRange | undefined = first; match && match.start < end; match = matches.next().value) {
    const next = { start: match.start + shift, end: Math.min(match.end, end) + shift };
    const previous = ranges.at(-1);
    if (previous && next.start < previous.end) {
      ranges[ranges.length - 1] = { start: previous.start, end: next.end };
    } else {
      if (ranges.length === MAX_PREVIEW_RANGES) break;
      ranges.push(next);
    }
    if (match.end >= end) break;
  }
  return { text: head + text.slice(start, end) + (end < text.length ? '…' : ''), ranges };
}
