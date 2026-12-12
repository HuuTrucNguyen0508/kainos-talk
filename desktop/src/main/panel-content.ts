import type { ServiceIcon } from '../shared/services.ts';
import type { SmsState } from '../shared/sms.ts';
import type { PanelTab } from '../shared/panel.ts';
import type { CatchUp, Destination } from './catch-up.ts';
import type { Action, PanelContent } from './panel.ts';

export interface Controls {
  apps: readonly { id: string; name: string; icon: ServiceIcon; unread: string }[];
  inbox: SmsState | undefined;
  clipboard: boolean;
  keys: boolean | undefined;
  hasUnread: boolean;
  quiet: string | undefined;
  catchUp: CatchUp;
  open(to: Destination): void;
  next(): void;
  choose(): void;
  settings(): void;
  search(): void;
  show(tab: PanelTab): void;
  send(): void;
  browse(): void;
  ring(): void;
  changePhone(): void;
  forgetPhone(): void;
  toggleClipboard(): void;
  /** May open a dialog saying the keys are taken; the panel stays open behind it. */
  toggleKeys(): Promise<unknown> | undefined;
  toggleQuiet(): void;
  refresh(): void;
}

function caughtUp(c: Controls): PanelContent {
  const count = c.catchUp.total;
  const rows: Action[] = c.catchUp.groups.map(({ id, to, count }) => {
    const service = c.apps.find((app) => app.id === to.service);
    const thread = to.kind === 'text' ? c.inbox?.conversations.find((item) => item.key === to.key) : undefined;
    const label = to.kind === 'calls' ? 'Missed calls' : thread?.title || service?.name || 'Texts';
    return {
      id: 'held-' + id, label, badge: String(count),
      icon: to.kind === 'service' ? 'app' : to.kind,
      ...(to.kind === 'service' && service && { brand: service.icon }),
      detail: thread ? 'Open conversation' : to.kind === 'calls' ? 'Open call history' : 'Open ' + label,
      run() {
        c.catchUp.dismiss(id);
        c.open(to.kind === 'text' && !thread ? { kind: 'service', service: 'inbox' } : to);
      },
    };
  });
  if (count) rows.push({
    id: 'clear', icon: 'clear', label: 'Dismiss all', detail: 'Leaves unread messages alone', stay: true,
    run() { c.catchUp.clear(); c.refresh(); },
  });
  return { heading: 'While you were away', detail: c.quiet ?? 'Notifications held during Quiet, newest first.', count, rows };
}

export function panelContent(tab: PanelTab, c: Controls): PanelContent {
  if (tab === 'catch-up') return caughtUp(c);
  const count = c.catchUp.total;
  const texts = c.apps.some((app) => app.id === 'inbox');
  const phone = texts ? c.inbox?.phone : null;
  const connected = !!phone?.connected;
  const openTexts = () => c.open({ kind: 'service', service: 'inbox' });
  const link: Action = texts
    ? { id: 'pair', icon: 'phone', label: 'Connect your phone', detail: 'Open setup in Texts', run: openTexts }
    : { id: 'choose', icon: 'app', label: 'Choose apps', detail: 'Turn on Texts to connect a phone', run: c.choose };
  const shared: Action[] = phone ? [
    { id: 'send', icon: 'folder', label: 'Send files to phone', disabled: !connected, run: c.send },
    { id: 'browse', icon: 'folder', label: 'Browse phone files', disabled: !phone.canBrowse, run: c.browse,
      ...(!phone.canBrowse && connected && { detail: 'Update Kainos Talk on your phone to browse folders.' }) },
    { id: 'ring', icon: 'ring', label: 'Ring phone', detail: 'Full volume for 30 seconds, even on silent', disabled: !phone.canRing || !!c.inbox?.ringAction.pending, run: c.ring },
  ] : [];
  if (tab === 'phone') {
    if (!phone) return { count, heading: 'Connect your phone', detail: 'Bring texts, calls and files to this PC.', rows: [link] };
    const battery = phone.battery ? ' · ' + phone.battery.level + '%' + (phone.battery.charging ? ' charging' : ' battery') : '';
    const audio = c.inbox?.callAudio;
    let sound = 'View call history';
    if (connected) {
      sound = 'Pair over Bluetooth for PC audio';
      if (audio?.kind === 'connected') sound = 'Bluetooth audio connected';
      if (audio?.kind === 'connecting') sound = 'Connecting Bluetooth audio…';
    }
    return {
      count, heading: phone.name.slice(0, 60),
      detail: connected ? 'Connected' + battery : phone.otherVersion ? 'Update Kainos Talk on the phone.' : 'Offline. Check Wi-Fi or Tailscale on both devices.',
      rows: [
        { id: 'texts', icon: 'text', label: 'Open Texts', detail: 'Messages and contacts', run: openTexts },
        { id: 'calls', icon: 'calls', label: 'Calls', detail: sound, run: () => c.open({ kind: 'calls', service: 'inbox' }) },
        ...shared,
        { id: 'clipboard', icon: 'clipboard', label: 'Copy from PC to phone', detail: 'Automatically send newly copied text when connected', checked: c.clipboard, stay: true, run: c.toggleClipboard },
        { id: 'replace', icon: 'phone', label: 'Connect another phone…', run: c.changePhone },
        { id: 'forget', icon: 'clear', label: 'Forget this phone…', run: c.forgetPhone },
      ],
    };
  }
  const rows: Action[] = c.apps.map(({ id, name, icon, unread }) => ({
    id: 'app-' + id, icon: 'app', brand: icon, label: name, badge: unread, run: () => c.open({ kind: 'service', service: id }),
  }));
  const recent: Action[] = phone ? (c.inbox?.conversations ?? []).slice(0, 50).map(({ key, title }) => ({
    id: 'thread-' + key, icon: 'text', label: title, detail: 'Open conversation', searchOnly: true,
    run: () => c.open({ kind: 'text', service: 'inbox', key }),
  })) : [];
  return {
    count, heading: 'Commands', detail: 'Switch apps, find recent conversations or run an action.',
    rows: [
      { id: 'next', icon: 'next', label: 'Open next unread', disabled: !c.hasUnread, badge: 'Ctrl+J', run: c.next },
      { id: 'catch-up', icon: 'quiet', label: 'Catch up', badge: count ? String(count) : '', stay: true, run: () => c.show('catch-up') },
      { id: 'search', icon: 'search', label: 'Search across apps', badge: 'Ctrl+Shift+F', run: c.search },
      { id: 'settings', icon: 'settings', label: 'Settings', badge: 'Ctrl+,', run: c.settings },
      ...rows,
      ...recent,
      ...(phone ? [{ id: 'phone', icon: 'phone' as const, label: 'Phone controls', detail: phone.name.slice(0, 60), stay: true, run: () => c.show('phone') }, ...shared] : texts ? [link] : []),
      { id: 'quiet', icon: 'quiet', label: c.quiet ? 'Turn off Quiet' : 'Quiet for 30 minutes', detail: c.quiet ?? 'Hold notifications except calls', stay: true, run: c.toggleQuiet },
      { id: 'choose', icon: 'app', label: 'Choose apps…', run: c.choose },
      { id: 'keys', icon: 'keys', label: 'Global shortcuts',
        ...(c.keys === undefined
          ? { disabled: true, detail: 'On Wayland, bind kainos-talk --commands and kainos-talk --next-unread in your desktop settings.' }
          : { checked: c.keys, detail: 'Ctrl+Alt+P for commands, Ctrl+Alt+J for next unread' }),
        stay: true, run: c.toggleKeys },
    ],
  };
}
