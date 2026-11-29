// Preload for the Phone files window: exposes window.kainosFiles and nothing else.
import { contextBridge, ipcRenderer } from 'electron';
import { PhoneFilesChannel, type PhoneFilesApi, type PhoneFilesState } from '../shared/phone-files.ts';
import { followTheme } from './theme.ts';

const api: PhoneFilesApi = {
  getState: () => ipcRenderer.invoke(PhoneFilesChannel.getState),
  onState: (listener) => ipcRenderer.on(PhoneFilesChannel.state, (_event, state: PhoneFilesState) => listener(state)),
  browse: (ref, offset) => ipcRenderer.invoke(PhoneFilesChannel.browse, ref, offset),
  fetch: (ref, name) => ipcRenderer.send(PhoneFilesChannel.fetch, ref, name),
  showInFolder: (ref) => ipcRenderer.send(PhoneFilesChannel.showInFolder, ref),
};

contextBridge.exposeInMainWorld('kainosFiles', api);
followTheme();
