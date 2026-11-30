/**
 * Quiet: Kainos shows no desktop notifications for a while, except calls. The user turns it on
 * from the tray for a time or until they turn it off; it also comes on by itself while a tab
 * shares the screen, so nothing private pops up in front of the people watching.
 */

/** The user's own quiet, as saved: until a time (ms since the epoch), or until turned off. */
export type UserQuiet = { readonly kind: 'timed'; readonly endsAt: number } | { readonly kind: 'manual' };

/** What decides quiet now. Only `user` is saved; the share is seen again after a restart. */
export interface QuietState {
  readonly user: UserQuiet | undefined;
  /** A tab shares the screen. */
  readonly sharing: boolean;
  /** Turn off quiet was chosen during this share: no automatic quiet until it ends. */
  readonly shareWaived: boolean;
}

export const NO_QUIET: QuietState = { user: undefined, sharing: false, shareWaived: false };

/** A saved quiet is untrusted input: a known kind, and a timed one with a real end. */
export function parseUserQuiet(raw: unknown): UserQuiet | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  if (!('kind' in raw)) return undefined;
  if (raw.kind === 'manual') return { kind: raw.kind };
  if (raw.kind === 'timed' && 'endsAt' in raw) {
    const { endsAt } = raw;
    if (typeof endsAt === 'number' && endsAt > 0 && endsAt <= 8.64e15) return { kind: raw.kind, endsAt };
  }
  return undefined;
}

/** Quiet for `minutes` from `now`, or until turned off without them. */
export function quietFor(minutes: number | undefined, now: number): UserQuiet {
  return minutes === undefined ? { kind: 'manual' } : { kind: 'timed', endsAt: now + minutes * 60_000 };
}

/** The user's quiet still on at `now`: a timed one whose end has come is over. */
export function userQuietAt(user: UserQuiet | undefined, now: number): UserQuiet | undefined {
  return user?.kind === 'timed' && user.endsAt <= now ? undefined : user;
}

/** A share starting or ending. Once it ends, the next share brings quiet again. */
export function withSharing(state: QuietState, sharing: boolean): QuietState {
  return { ...state, sharing, shareWaived: sharing && state.shareWaived };
}

/** Turn off quiet: the user's own ends, and so does the automatic one, for this share. */
export function turnedOff(state: QuietState): QuietState {
  return { user: undefined, sharing: state.sharing, shareWaived: state.sharing };
}

/** Why quiet is on at `now`, if it is. */
export interface QuietNow {
  readonly user: UserQuiet | undefined;
  /** On because a tab shares the screen. */
  readonly sharing: boolean;
}

export function quietAt(state: QuietState, now: number): QuietNow | undefined {
  const user = userQuietAt(state.user, now);
  const sharing = state.sharing && !state.shareWaived;
  return user || sharing ? { user, sharing } : undefined;
}

/**
 * What a desktop notification is about. A call breaks through quiet, ringing on the phone or in a
 * tab: it matters more than quiet, and it waits for no one.
 */
export type NoticeKind = 'page' | 'text' | 'missed-call' | 'backup' | 'phone-call' | 'web-call';

export function breaksThrough(kind: NoticeKind): boolean {
  return kind === 'phone-call' || kind === 'web-call';
}

/** Whether quiet keeps this notification from showing. */
export function silenced(kind: NoticeKind, quiet: QuietNow | undefined): boolean {
  return quiet !== undefined && !breaksThrough(kind);
}

/** How long until the user's timed quiet ends, to come back then; none for any other. */
export function untilQuietEnds(user: UserQuiet | undefined, now: number): number | undefined {
  return user?.kind === 'timed' && user.endsAt > now ? user.endsAt - now : undefined;
}

/**
 * Says quiet is on and until when, for the tray and the dock: "Quiet until 14:30", "Quiet until
 * you turn it off", "Quiet while you share your screen". `time` writes a clock time.
 */
export function quietLabel(quiet: QuietNow | undefined, time: (at: number) => string): string | undefined {
  if (!quiet) return undefined;
  const user = quiet.user;
  if (user?.kind === 'manual') return 'Quiet until you turn it off';
  if (user?.kind === 'timed') return `Quiet until ${time(user.endsAt)}${quiet.sharing ? ' and while you share your screen' : ''}`;
  return 'Quiet while you share your screen';
}
