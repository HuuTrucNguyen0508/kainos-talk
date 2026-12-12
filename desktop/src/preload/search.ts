import { contextBridge, ipcRenderer } from 'electron';
import { SearchChannel, type SearchApi, type SearchState } from '../shared/search.ts';
import { followTheme } from './theme.ts';

const api: SearchApi = {
  onState(listener) {
    ipcRenderer.on(SearchChannel.state, (_event, state: SearchState) => {
      listener(state);
      ipcRenderer.send(SearchChannel.rendered, state.revision);
    });
  },
  query: (text) => ipcRenderer.send(SearchChannel.query, text),
  open: (revision, kind, index) => ipcRenderer.send(SearchChannel.open, revision, kind, index),
};
contextBridge.exposeInMainWorld('kainosSearch', api);
followTheme();
