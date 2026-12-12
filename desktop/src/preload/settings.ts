import { contextBridge, ipcRenderer } from 'electron';
import { SettingsChannel, type SettingsApi, type SettingsState } from '../shared/settings.ts';
import { followTheme } from './theme.ts';

const api: SettingsApi = {
  onState(listener) {
    ipcRenderer.on(SettingsChannel.state, (_event, state: SettingsState) => listener(state));
    ipcRenderer.send(SettingsChannel.ready);
  },
  change: (change) => ipcRenderer.send(SettingsChannel.change, change),
};
contextBridge.exposeInMainWorld('kainosSettings', api);
followTheme();
