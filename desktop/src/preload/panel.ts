import { contextBridge, ipcRenderer } from 'electron';
import { PanelChannel, type PanelApi, type PanelState } from '../shared/panel.ts';
import { followTheme } from './theme.ts';

const api: PanelApi = {
  onState(listener) {
    ipcRenderer.on(PanelChannel.state, (_event, state: PanelState, reset: boolean) => listener(state, reset));
    ipcRenderer.send(PanelChannel.ready);
  },
  run: (id) => ipcRenderer.send(PanelChannel.run, id),
  tab: (tab) => ipcRenderer.send(PanelChannel.tab, tab),
};
contextBridge.exposeInMainWorld('kainosPanel', api);
followTheme();
