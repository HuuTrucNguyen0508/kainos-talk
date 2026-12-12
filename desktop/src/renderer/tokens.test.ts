// tokens.css against the theme table, and the WCAG 2 contrast of every theme's token pairs,
// including the 50% hover mix and the lightbox scrim, which no rendered walk sees.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SERVICES } from '../shared/services.ts';
import { SYSTEM_THEME, THEMES, type ThemeId } from '../shared/theme.ts';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');
const inboxCss = readFileSync(new URL('./inbox.css', import.meta.url), 'utf8');
const filesCss = readFileSync(new URL('./phone-files.css', import.meta.url), 'utf8');

/** Every innermost rule: its selector and its declarations by property. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector!.replace(/\/\*[^]*?\*\//g, '').split(';').at(-1)!.trim(),
  props: new Map([...body!.replace(/\/\*[^]*?\*\//g, '').matchAll(/([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()])),
}));
const block = (selector: string) => {
  const found = rules.filter((rule) => rule.selector.split(/,\s*/).includes(selector));
  assert.equal(found.length, 1, `one rule for ${selector}`);
  return found[0]!.props;
};
const themeBlock = (id: ThemeId) => block(`:root[data-theme='${id}']`);

test('every theme in the table has one token block, with the same tokens as the others', () => {
  const names = (id: ThemeId) => [...themeBlock(id).keys()].sort().join(' ');
  for (const theme of THEMES) {
    assert.equal(names(theme.id), names('daylight'), theme.id);
    assert.deepEqual(block(`.theme-sample[data-scheme='${theme.id}']`), themeBlock(theme.id));
  }
  assert.equal(themeBlock('carbon').size, 31);
});

test("each block's --surface and color-scheme match the table main paints with", () => {
  for (const theme of THEMES) {
    assert.equal(themeBlock(theme.id).get('--surface'), theme.surface, theme.id);
    assert.equal(themeBlock(theme.id).get('color-scheme'), theme.kind, theme.id);
  }
});

test('with no theme picked, the page is Daylight, or Bakelite under a dark system', () => {
  const light = rules.find((rule) => rule.selector.split(/,\s*/).includes(`:root[data-theme='${SYSTEM_THEME.light}']`))!;
  assert.deepEqual(light.selector.split(/,\s*/), [':root', ":root[data-theme='daylight']", ".theme-sample[data-scheme='daylight']"]);
  assert.deepEqual(block(':root:not([data-theme])'), themeBlock(SYSTEM_THEME.dark));
  assert.match(css, /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme\]\)/);
});

const rgb = (hex: string): number[] => hex.match(/[a-f\d]{2}/gi)!.map((channel) => parseInt(channel, 16));
const luminance = (channels: readonly number[]): number =>
  channels.reduce((sum, channel, i) => {
    const s = channel / 255;
    return sum + [0.2126, 0.7152, 0.0722][i]! * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  }, 0);
const ratio = (a: readonly number[], b: readonly number[]): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

test('the Texts page still paints hover, search matches and the lightbox from the tokens this test measures', () => {
  assert.match(inboxCss, /background: color-mix\(in srgb, var\(--surface\) 50%, var\(--rail\)\);/);
  assert.match(inboxCss, /mark\.match \{[^}]*background: var\(--well\);[^}]*color: var\(--ink\);[^}]*box-shadow: inset 0 -2px var\(--accent\);/);
  assert.match(inboxCss, /\.bubble\[data-found\] \{[^}]*outline: 2px solid var\(--accent\);/);
  assert.match(inboxCss, /\.lightbox \{[^}]*color: #ffffff;/);
  assert.match(inboxCss, /\.lightbox::backdrop \{\s*background: var\(--scrim\);/);
});

test('the dock paints the quiet moon from the tokens this test measures', () => {
  const dockCss = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  assert.match(dockCss, /\.mark-button \{\s*--behind: var\(--rail\);/);
  assert.match(dockCss, /\.mark-button:hover \{\s*--behind: var\(--well\);\s*background: var\(--behind\);/);
  assert.match(dockCss, /\.quiet-mark \{[^}]*background: var\(--behind\);[^}]*color: var\(--mark\);/);
});

test('the Phone files window paints its hovered and picked rows from the tokens this test measures', () => {
  assert.match(filesCss, /\.row:hover \{\s*background: color-mix\(in srgb, var\(--surface\) 50%, var\(--rail\)\);/);
  assert.match(filesCss, /\.row\[aria-selected='true'\] \{\s*background: var\(--raised\);\s*box-shadow: inset 3px 0 0 var\(--accent\);/);
});

test('every theme reaches 4.5:1 for text and 3:1 for controls and marks', () => {
  for (const theme of THEMES) {
    const props = themeBlock(theme.id);
    const token = (name: string) => rgb(props.get(`--${name}`) ?? assert.fail(`${theme.id} has no --${name}`));
    const hover = token('surface').map((v, i) => (v + token('rail')[i]!) / 2);
    const [, r, g, b, alpha] = props.get('--scrim')!.match(/rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/)!.map(Number);
    // A white photo under the scrim is the worst case for the lightbox's white fallback text.
    const scrim = [r!, g!, b!].map((v) => v * alpha! + 255 * (1 - alpha!));
    const text: [string, number[], number[]][] = [
      ['ink on page', token('ink'), token('surface')],
      ['ink on pane and island', token('ink'), token('rail')],
      ['ink on received bubble and fields', token('ink'), token('raised')],
      ['ink on active tab and avatar', token('ink'), token('well')],
      ['ink on hovered row', token('ink'), hover],
      ['secondary on page', token('ink-soft'), token('surface')],
      ['secondary on pane and island', token('ink-soft'), token('rail')],
      ['secondary on received bubble, placeholder, disabled Send', token('ink-soft'), token('raised')],
      ['secondary on hovered row', token('ink-soft'), hover],
      ['sent bubble text', token('sent-ink'), token('sent')],
      ['sent bubble time', token('sent-meta'), token('sent')],
      ['unread count', token('unread-ink'), token('unread')],
      ['buttons', token('accent-ink'), token('accent')],
      ['accent text on page', token('accent'), token('surface')],
      ['code digits', token('chip-ink'), token('chip')],
      ['Copy on the code chip', token('accent'), token('chip')],
      ['alert on island', token('alert'), token('rail')],
      ['alert on page', token('alert'), token('surface')],
      ['alert on the call bar (call sound, a failed action)', token('alert'), token('well')],
      ['alert badge icon', token('alert-ink'), token('alert')],
      ['battery level on the hovered phone island', token('ink-soft'), token('well')],
      ['low battery on the phone island', token('alert'), token('rail')],
      ['low battery on the hovered phone island', token('alert'), token('well')],
      ['call strip: caller name', token('ink'), token('strip')],
      ['call strip: clock', token('ink-soft'), token('strip')],
      ['call strip: a failed End call', token('alert'), token('strip')],
      ['disconnected bar text', token('ink'), token('alert-wash')],
      ['disconnected bar hint', token('ink-soft'), token('alert-wash')],
      ['lightbox fallback text (white photo)', rgb('#ffffff'), scrim],
      ['search match highlight text', token('ink'), token('well')],
      ['Phone files: saved download on a picked row', token('accent'), token('raised')],
      ['Phone files: saved download on a hovered row', token('accent'), hover],
      ['Phone files: failed download on a picked row', token('alert'), token('raised')],
      ['Phone files: failed download on a hovered row', token('alert'), hover],
    ];
    const marks: [string, number[], number[]][] = [
      ['field border on page', token('outline'), token('surface')],
      ['field border on pane', token('outline'), token('rail')],
      ['chip border', token('chip-edge'), token('chip')],
      ['unread pill on island', token('unread'), token('rail')],
      ['unread pill by the active tab', token('unread'), token('well')],
      ['focus ring and selection bar on pane', token('accent'), token('rail')],
      ['quiet button border on pane', token('outline'), token('rail')],
      ['quiet button border on the call bar', token('outline'), token('well')],
      ['lamp on the call strip', token('accent'), token('strip')],
      ['active tab bar with icons only', token('accent'), token('well')],
      ['Kainos mark on island', token('mark'), token('rail')],
      ['quiet moon by the Kainos mark', token('mark'), token('rail')],
      ['quiet moon by the hovered Kainos mark', token('mark'), token('well')],
      ['charging battery and bolt on the phone island', token('accent'), token('rail')],
      ['charging battery and bolt on the hovered phone island', token('accent'), token('well')],
      ['search match highlight underline', token('accent'), token('well')],
      ['jumped-to bubble ring on page', token('accent'), token('surface')],
      ['Phone files: pick box on a hovered row', token('outline'), hover],
      ['Phone files: selection bar and filled pick box on a picked row', token('accent'), token('raised')],
    ];
    for (const [use, fg, bg] of text) assert.ok(ratio(fg, bg) >= 4.5, `${theme.name}: ${use} ${ratio(fg, bg).toFixed(2)}:1`);
    for (const [use, fg, bg] of marks) assert.ok(ratio(fg, bg) >= 3, `${theme.name}: ${use} ${ratio(fg, bg).toFixed(2)}:1`);
  }
});

const sheet = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
/** Each `:root[data-theme='nacre'] <selector>` rule in a stylesheet, by its selector. */
const nacreRules = (name: string) => new Map([...sheet(name).matchAll(/:root\[data-theme='nacre'\] ([^{,]+?)\s*\{([^}]*)\}/g)].map(([, selector, body]) => [selector!, body!]));
/** A translucent white or ice wash over an opaque colour. */
const over = (base: readonly number[], [r, g, b]: readonly number[], alpha: number) => base.map((v, i) => [r!, g!, b!][i]! * alpha + v * (1 - alpha));

test("Nacre's own shapes paint from the colours this test measures", () => {
  const dock = nacreRules('./styles.css');
  assert.match(dock.get(".tab[aria-current='page']")!, /background: linear-gradient\(140deg, #c7f5ff, #9dbdf9\) #b4d9fb;[^}]*color: #10213d;/);
  assert.match(dock.get(".tab[aria-current='page'] .state")!, /color: #2f4d6c;/);
  assert.match(dock.get(".tab[aria-current='page'] .count")!, /box-shadow: 0 0 0 2px #10213d;/);
  assert.match(dock.get('.tab:hover')!, /background: var\(--nacre-chip\);/);
  assert.match(sheet('./styles.css'), /--nacre-chip: rgb\(157 220 255 \/ 0.11\);/);
  const panel = nacreRules('./panel.css');
  assert.match(panel.get('nav button[aria-pressed=true]')!, /border-color: rgb\(169 239 255 \/ 0.6\);\s*background: rgb\(157 220 255 \/ 0.11\);\s*color: var\(--ink\);/);
  assert.match(panel.get('body')!, /linear-gradient\(172deg, #16304e, var\(--rail\) 38%, #0d203a\)/);
  assert.match(sheet('./tokens.css'), /:root\[data-theme='nacre'\] \.primary \{[^}]*background: linear-gradient\(110deg, #f3ffff, #9fe7ff\) #c9f3ff;/);
});

test("Nacre's glass reaches 4.5:1 for text and 3:1 for marks where the tokens alone do not say", () => {
  const props = themeBlock('nacre');
  const token = (name: string) => rgb(props.get(`--${name}`)!);
  const chip = over(token('rail'), rgb('#9ddcff'), 0.11);
  const text: [string, number[], number[]][] = [
    ['active tab name, light end', rgb('#10213d'), rgb('#c7f5ff')],
    ['active tab name, dark end', rgb('#10213d'), rgb('#9dbdf9')],
    ['active tab name on its solid ground', rgb('#10213d'), rgb('#b4d9fb')],
    ['main button on its solid ground', token('accent-ink'), rgb('#c9f3ff')],
    ['hovered tab name', token('ink'), chip],
    ['unread count', token('unread-ink'), token('unread')],
    ['main button, both ends', token('accent-ink'), rgb('#9fe7ff')],
    ['main button, light end', token('accent-ink'), rgb('#f3ffff')],
    ['panel tab on the picked chip', token('ink'), chip],
    ['panel tab unpicked, top of the panel', token('ink-soft'), rgb('#16304e')],
    ['panel text at the bottom of the panel', token('ink-soft'), rgb('#0d203a')],
  ];
  const marks: [string, number[], number[]][] = [
    ['moon or failure on the active tab, dark end', rgb('#2f4d6c'), rgb('#9dbdf9')],
    ['ink ring round a badge on the active tab', rgb('#10213d'), rgb('#9dbdf9')],
    ['ice ring of the picked panel tab', over(token('rail'), rgb('#a9efff'), 0.6), token('rail')],
    ['ice ring of the picked panel tab, top of the panel', over(rgb('#16304e'), rgb('#a9efff'), 0.6), rgb('#16304e')],
    ['active tab against its island', rgb('#9dbdf9'), token('rail')],
  ];
  for (const [use, fg, bg] of text) assert.ok(ratio(fg, bg) >= 4.5, `Nacre: ${use} ${ratio(fg, bg).toFixed(2)}:1`);
  for (const [use, fg, bg] of marks) assert.ok(ratio(fg, bg) >= 3, `Nacre: ${use} ${ratio(fg, bg).toFixed(2)}:1`);
});

/** The pilot lamps' colours, as docs/pilot-lamps/spec.md fixes them: the tile, then the lit colour for the dark themes. */
const LAMPS = {
  inbox: ['#0E6B66', '#5FAFA8'],
  'proton-mail': ['#6D4AFF', '#938DFF'],
  discord: ['#5865F2', '#8194FF'],
  whatsapp: ['#15924F', '#49B872'],
  messenger: ['#0866FF', '#659CFF'],
  streamroom: ['#3D3670', '#9995D8'],
  gmail: ['#C5221F', '#FF6457'],
} as const;

test('every service that can report unread has its lamp colours from the spec; the others have no lit colour', () => {
  const lit = Object.fromEntries(SERVICES.filter((service) => service.icon.lit).map((service) => [service.id, [service.icon.color, service.icon.lit]]));
  assert.deepEqual(lit, LAMPS);
});

test("a lamp's bezel is the theme's --surface on Daylight and its --strip on the dark themes; only Daylight keeps the tile colour", () => {
  for (const theme of THEMES) {
    const props = themeBlock(theme.id);
    assert.equal(props.get('--lamp-bezel'), props.get(theme.kind === 'light' ? '--surface' : '--strip'), theme.id);
    assert.equal(props.get('--lamp-lit'), theme.kind === 'light' ? '0%' : '100%', theme.id);
  }
});

test('the dock paints lamps from the tokens this test measures', () => {
  const dockCss = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  assert.match(dockCss, /\.lamp \{[^}]*background: color-mix\(in srgb, var\(--lit\) var\(--lamp-lit\), var\(--brand\)\);[^}]*box-shadow: 0 0 0 1px var\(--lamp-bezel\);/);
  assert.match(dockCss, /@keyframes lamp-warm \{\s*from \{\s*background: var\(--lamp-bezel\);/);
});

test("each lamp's core stands out from its bezel: 4.5:1 on the dark themes, 3:1 on Daylight", () => {
  for (const theme of THEMES) {
    const bezel = rgb(themeBlock(theme.id).get('--lamp-bezel')!);
    for (const [id, [tile, lit]] of Object.entries(LAMPS)) {
      const core = rgb(theme.kind === 'light' ? tile : lit);
      const floor = theme.kind === 'light' ? 3 : 4.5;
      assert.ok(ratio(core, bezel) >= floor, `${theme.name}: ${id} lamp ${ratio(core, bezel).toFixed(2)}:1`);
    }
  }
  // The spec's measured extremes.
  assert.equal(ratio(rgb('#15924F'), rgb('#ffffff')).toFixed(2), '4.00');
  assert.equal(ratio(rgb('#FF6457'), rgb('#0e0a08')).toFixed(2), '6.77');
  assert.equal(ratio(rgb('#FF6457'), rgb('#170e1f')).toFixed(2), '6.45');
});
