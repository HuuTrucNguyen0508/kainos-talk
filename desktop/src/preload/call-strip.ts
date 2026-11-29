// Preload for the strip over the tab on screen while a call is on: exposes window.kainosCall and nothing else.
import { contextBridge, ipcRenderer } from 'electron';
import { Channel, type CallStripState } from '../shared/ipc.ts';
import { followTheme } from './theme.ts';

export interface CallStripApi {
  onFocus(listener: () => void): void;
  onState(listener: (state: CallStripState) => void): void;
  /** Switches the tab between its own call and its chats. */
  toggle(): void;
  /** Ends the phone's call. */
  hangUp(): void;
  /** Mutes or unmutes this PC on the phone's call. */
  /** Opens Texts, where the phone's call is. */
  openTexts(): void;
}

const api: CallStripApi = {
  onFocus: (listener) => ipcRenderer.on(Channel.focusCallStrip, () => listener()),
  onState: (listener) => ipcRenderer.on(Channel.callStrip, (_event, state: CallStripState) => listener(state)),
  toggle: () => ipcRenderer.send(Channel.callToggle),
  hangUp: () => ipcRenderer.send(Channel.callHangUp),
  openTexts: () => ipcRenderer.send(Channel.callOpenTexts),
};

contextBridge.exposeInMainWorld('kainosCall', api);
followTheme();
