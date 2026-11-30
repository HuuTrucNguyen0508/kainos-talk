import { DOCK_FLOAT, LAMP_HEIGHT, type LampSpan, type ServiceSnapshot } from '../shared/ipc.ts';

/**
 * Pilot lamps: while the auto-hiding dock is hidden, each service with something unread shows a
 * small lit cap on the window's bottom edge, under where its tile sits when the dock comes up
 * (docs/pilot-lamps/spec.md). This module decides which light and where; main.ts draws them.
 */

/** A bar for a counted unread, a nub for unread without a number. */
export type LampKind = 'bar' | 'nub';

/**
 * Sizes in CSS pixels: the core's widths, the bezel round its top and sides, and the gap between
 * clamped nubs. The core is LAMP_HEIGHT less the bezel tall.
 */
export const LAMP = { bar: 20, nub: 8, bezel: 1, gap: 4 } as const;

/** What a tab shows after its name (renderer main.ts renderState): failed, phone offline, hibernating, a count, a dot, muted, or nothing. */
export type TabStateKind = 'failed' | 'offline' | 'asleep' | 'count' | 'dot' | 'muted' | '';

export function tabStateKind(service: ServiceSnapshot, phoneOffline: boolean): TabStateKind {
  if (service.status.kind === 'failed') return 'failed';
  if (phoneOffline) return 'offline';
  if (service.status.kind === 'hibernated') return 'asleep';
  if (service.unread.kind === 'count') return 'count';
  if (service.unread.kind === 'marker') return 'dot';
  return service.muted ? 'muted' : '';
}

/** A lamp follows the tab's badge: a count lights a bar, a dot a nub; a state icon in its place, none. */
export function lampKind(service: ServiceSnapshot, phoneOffline: boolean): LampKind | undefined {
  const kind = tabStateKind(service, phoneOffline);
  return kind === 'count' ? 'bar' : kind === 'dot' ? 'nub' : undefined;
}

/** A lit service's tile, as the dock lays it out: `centre` in pixels from the group's left edge. */
export interface LitTile {
  readonly id: string;
  readonly kind: LampKind;
  readonly centre: number;
}

/** A lamp's core in window pixels; its bezel adds LAMP.bezel round the top and sides. */
export interface PlacedLamp {
  readonly id: string;
  readonly kind: LampKind;
  readonly left: number;
  readonly width: number;
}

/**
 * The window x of the floating dock's group: main centres the view on the window
 * (main/bar.ts layoutBar) and the dock page centres the group in it.
 */
export function groupLeft(room: number, groupWidth: number): number {
  const view = Math.min(room, Math.ceil(groupWidth) + 2 * DOCK_FLOAT.margin);
  return Math.floor((room - view) / 2) + (view - groupWidth) / 2;
}

const outer = (kind: LampKind) => LAMP[kind] + 2 * LAMP.bezel;

/**
 * Centres each lamp under its tile, `offset` being the group's window x. A tile scrolled out of
 * the tab list's sight (`list`, from the group's left edge) is clamped to that end of the list
 * as a nub, LAMP.gap from its neighbour. Left edges land on whole pixels so the bezel stays sharp.
 */
export function placeLamps(tiles: readonly LitTile[], list: { readonly start: number; readonly end: number }, offset: number): PlacedLamp[] {
  const before = tiles.filter((tile) => tile.centre < list.start);
  const after = tiles.filter((tile) => tile.centre > list.end);
  const step = outer('nub') + LAMP.gap;
  const half = outer('nub') / 2;
  const centred = tiles.map((tile) => {
    const early = before.indexOf(tile);
    const late = after.indexOf(tile);
    if (early >= 0) return { id: tile.id, kind: 'nub' as const, centre: list.start + half + early * step };
    if (late >= 0) return { id: tile.id, kind: 'nub' as const, centre: list.end - half - (after.length - 1 - late) * step };
    return tile;
  });
  const placed: PlacedLamp[] = [];
  for (const lamp of centred) {
    const width = LAMP[lamp.kind];
    let left = Math.round(offset + lamp.centre - width / 2);
    // Only a clamped nub can crowd a neighbour; tiles are at least 42px apart.
    const previous = placed.at(-1);
    if (previous) left = Math.max(left, previous.left + previous.width + 2 * LAMP.bezel + LAMP.gap);
    placed.push({ id: lamp.id, kind: lamp.kind, left, width });
  }
  if (after.length > 0) {
    let right = Math.floor(offset + list.end) - LAMP.bezel;
    for (let index = placed.length - 1; index >= 0; index--) {
      const lamp = placed[index]!;
      const left = Math.min(lamp.left, right - lamp.width);
      placed[index] = { ...lamp, left };
      right = left - 2 * LAMP.bezel - LAMP.gap;
    }
  }
  return placed;
}

/** The window strip the lamps' view must cover, bezels included; null with none lit. */
export function lampSpan(lamps: readonly Pick<PlacedLamp, 'left' | 'width'>[]): LampSpan | null {
  if (lamps.length === 0) return null;
  const x = Math.min(...lamps.map((lamp) => lamp.left)) - LAMP.bezel;
  const right = Math.max(...lamps.map((lamp) => lamp.left + lamp.width)) + LAMP.bezel;
  return { x, width: right - x };
}
