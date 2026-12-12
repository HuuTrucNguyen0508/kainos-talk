import type { ServiceIcon } from './services.ts';

export type PanelTab = 'commands' | 'phone' | 'catch-up';

export interface PanelRow {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly badge?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly brand?: ServiceIcon;
  readonly searchOnly?: boolean;
  readonly icon: 'app' | 'phone' | 'quiet' | 'folder' | 'ring' | 'text' | 'calls' | 'keys' | 'clipboard' | 'clear' | 'next' | 'settings' | 'search';
}

export interface PanelState {
  readonly tab: PanelTab;
  readonly heading: string;
  readonly detail: string;
  readonly count: number;
  readonly rows: readonly PanelRow[];
}

export const PanelChannel = {
  state: 'panel:state',
  ready: 'panel:ready',
  run: 'panel:run',
  tab: 'panel:tab',
} as const;

export interface PanelApi {
  onState(listener: (state: PanelState, reset: boolean) => void): void;
  run(id: string): void;
  tab(tab: PanelTab): void;
}
