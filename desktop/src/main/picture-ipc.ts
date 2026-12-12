import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { SmsChannel } from '../shared/sms.ts';
import type { PictureOutcome } from '../shared/sms-picture.ts';
import type { SmsSync } from './sms-sync.ts';

export function registerPictureIpc(fromSms: (event: IpcMainInvokeEvent) => boolean, current: () => SmsSync | undefined): void {
  ipcMain.handle(SmsChannel.sendPicture, (event, picture: unknown): Promise<PictureOutcome> | PictureOutcome => {
    const sync = fromSms(event) && event.senderFrame === event.sender.mainFrame && current();
    return sync ? sync.sendPicture(picture) : { status: 'failed', error: 'Open Texts and connect your phone.' };
  });
}
