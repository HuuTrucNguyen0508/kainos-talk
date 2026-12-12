import { THEMES, type ThemeChoice } from './theme.ts';

export interface SettingsState {
  theme: ThemeChoice;
  dock: boolean;
  reducedMotion: boolean;
  login: boolean;
  keys: boolean | undefined;
  quiet: string | undefined;
  apps: { id: string; name: string; muted: boolean }[];
  phone: string | undefined;
  clipboard: boolean;
  folder: string;
}

export type SettingsChange =
  | { kind: 'theme'; value: ThemeChoice }
  | { kind: 'dock' | 'reducedMotion' | 'login' | 'keys' | 'clipboard'; value: boolean }
  | { kind: 'mute'; id: string; value: boolean }
  | { kind: 'quiet'; value: 0 | 30 | 60 | 'manual' }
  | { kind: 'apps' | 'phone' | 'folder' | 'catch-up' };

export function parseSettingsChange(raw: unknown): SettingsChange | undefined {
  if (!raw || typeof raw !== 'object' || !('kind' in raw)) return;
  const { kind } = raw;
  const value = 'value' in raw ? raw.value : undefined;
  switch (kind) {
    case 'theme': {
      const theme = value === 'system' ? value : THEMES.find((t) => t.id === value)?.id;
      if (theme) return { kind, value: theme };
      return;
    }
    case 'quiet':
      if (value === 0 || value === 30 || value === 60 || value === 'manual') return { kind, value };
      return;
    case 'dock': case 'reducedMotion': case 'login': case 'keys': case 'clipboard':
      if (typeof value === 'boolean') return { kind, value };
      return;
    case 'mute':
      if ('id' in raw && typeof raw.id === 'string' && typeof value === 'boolean') return { kind, id: raw.id, value };
      return;
    case 'apps': case 'phone': case 'folder': case 'catch-up':
      return { kind };
  }
}

export const SettingsChannel = {
  ready: 'settings:ready',
  state: 'settings:state',
  change: 'settings:change',
  motion: 'settings:motion',
  getMotion: 'settings:get-motion',
} as const;

export interface SettingsApi {
  onState(listener: (state: SettingsState) => void): void;
  change(change: SettingsChange): void;
}
