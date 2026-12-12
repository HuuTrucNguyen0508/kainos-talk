// Preload for the inbox page: exposes window.kainosSms and nothing else, and reports the
// pointer at the bottom edge for the auto-hiding dock.
import { contextBridge, ipcRenderer } from 'electron';
import { SmsChannel, type SmsApi, type SmsState } from '../shared/sms.ts';
import { reportBottomEdge } from './bottom-edge.ts';
import { followTheme } from './theme.ts';

const api: SmsApi = {
  getState: () => ipcRenderer.invoke(SmsChannel.getState),
  onState: (listener) => ipcRenderer.on(SmsChannel.state, (_event, state: SmsState) => listener(state)),
  reply: (key, text) => ipcRenderer.send(SmsChannel.reply, key, text),
  markRead: (key) => ipcRenderer.send(SmsChannel.markRead, key),
  answerPairing: (accept, code) => ipcRenderer.send(SmsChannel.answerPairing, accept === true, code),
  forgetPhone: () => ipcRenderer.send(SmsChannel.forgetPhone),
  sendPicture: (picture) => ipcRenderer.invoke(SmsChannel.sendPicture, picture),
  send: (to, text) => ipcRenderer.send(SmsChannel.send, to, text),
  answer: () => ipcRenderer.send(SmsChannel.answer),
  hangUp: () => ipcRenderer.send(SmsChannel.hangUp),
  connectCallAudio: () => ipcRenderer.send(SmsChannel.connectCallAudio),
  dial: (to) => ipcRenderer.send(SmsChannel.dial, to),
  findContacts: (query) => ipcRenderer.invoke(SmsChannel.findContacts, query),
  copyCode: (code) => ipcRenderer.send(SmsChannel.copyCode, code),
  onOpenKey: (listener) => ipcRenderer.on(SmsChannel.openKey, (_event, key: string, messageId?: string) => listener(key, messageId)),
  onOpenCalls: (listener) => ipcRenderer.on(SmsChannel.openCalls, () => listener()),
  onOpenNewText: (listener) => ipcRenderer.on(SmsChannel.openNewText, (_event, number: string) => listener(number)),
  onOpenDial: (listener) => ipcRenderer.on(SmsChannel.openDial, (_event, number: string) => listener(number)),
  onShown: (listener) => ipcRenderer.on(SmsChannel.shown, (_event, shown: boolean) => listener(shown === true)),
};

contextBridge.exposeInMainWorld('kainosSms', api);
reportBottomEdge();
followTheme();
