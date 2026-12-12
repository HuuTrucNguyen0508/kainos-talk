import { MAX_CAPTION, MAX_PICTURE_BYTES, pictureNumber, type PictureResult } from '../shared/sms-picture.ts';
import type { SmsApi, SmsState } from '../shared/sms.ts';

interface Destination {
  readonly key: string | null;
  readonly number: string;
  readonly name: string;
}

const ACCEPT = ['image/jpeg', 'image/png', 'image/webp'];
const SOURCE_LIMIT = 20 * 1024 * 1024;

async function prepare(file: File, preview: HTMLCanvasElement): Promise<string> {
  const image = await createImageBitmap(file);
  try {
    const ctx = preview.getContext('2d')!;
    for (const longest of [1600, 1200, 900, 640]) {
      const scale = Math.min(1, longest / Math.max(image.width, image.height));
      preview.width = Math.max(1, Math.round(image.width * scale));
      preview.height = Math.max(1, Math.round(image.height * scale));
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, preview.width, preview.height);
      ctx.drawImage(image, 0, 0, preview.width, preview.height);
      for (const quality of [0.85, 0.65]) {
        const jpeg = preview.toDataURL('image/jpeg', quality).split(',')[1]!;
        if (jpeg.length <= MAX_PICTURE_BYTES / 3 * 4) return jpeg;
      }
    }
    throw new Error('Image too large');
  } finally {
    image.close();
  }
}

function notice(message: string): void {
  document.querySelector('.mms-notice')?.remove();
  const bar = document.createElement('div');
  bar.className = 'mms-notice';
  bar.setAttribute('role', 'status');
  const dismiss = document.createElement('button');
  dismiss.className = 'quiet';
  dismiss.textContent = 'Dismiss';
  dismiss.onclick = () => bar.remove();
  bar.append(message, dismiss);
  document.body.append(bar);
}

/** One preview owns its recipient, caption and JPEG. The SMS draft stays in the underlying form. */
export function pictureComposer(api: SmsApi) {
  let state: SmsState | undefined;
  let sending = false;
  let pairing = 0;
  let refresh: (() => void) | undefined;

  function available(target: Destination): boolean {
    return !!state?.phone?.canSendPicture && !state.pairing && (target.key === null ||
      state.conversations.some((c) => c.key === target.key && c.pictureTo === target.number));
  }

  async function show(files: FileList, target: Destination): Promise<void> {
    if (sending) return notice('Your phone is still sending the previous MMS.');
    if (document.querySelector('.mms[open]')) return;
    if (!available(target)) return notice('Connect a phone that supports picture messages and choose one phone number.');
    const file = files[0];
    if (!file || files.length !== 1 || !ACCEPT.includes(file.type) || file.size > SOURCE_LIMIT) {
      return notice('Choose one JPEG, PNG or WebP up to 20 MB.');
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'mms';
    dialog.setAttribute('aria-labelledby', 'mms-heading');
    const heading = document.createElement('h2');
    heading.id = 'mms-heading';
    heading.textContent = target.name ? `Picture for ${target.name}` : 'New picture message';
    const number = document.createElement('input');
    number.className = 'input';
    number.type = 'tel';
    number.autocomplete = 'off';
    number.setAttribute('aria-label', 'MMS recipient');
    number.placeholder = 'Phone number';
    number.readOnly = target.key !== null;
    number.value = target.number;
    const preview = document.createElement('canvas');
    preview.setAttribute('role', 'img');
    preview.setAttribute('aria-label', 'Picture preview');
    const caption = document.createElement('textarea');
    caption.className = 'input';
    caption.rows = 2;
    caption.placeholder = 'Add a caption (optional)';
    caption.setAttribute('aria-label', 'MMS caption');
    caption.maxLength = MAX_CAPTION;
    const note = document.createElement('p');
    note.setAttribute('role', 'status');
    note.textContent = 'Preparing picture…';
    const actions = document.createElement('footer');
    const remove = document.createElement('button');
    remove.className = 'quiet';
    remove.textContent = 'Remove picture';
    remove.onclick = () => dialog.close();
    const send = document.createElement('button');
    send.textContent = 'Send MMS';
    send.disabled = true;
    actions.append(remove, send);
    dialog.append(heading, number, preview, caption, note, actions);
    dialog.onclose = () => {
      if (refresh === updateDialog) refresh = undefined;
      dialog.remove();
    };
    document.body.append(dialog);
    dialog.showModal();
    (pictureNumber(number.value) ? caption : number).focus();
    let jpeg: string | undefined;
    let failure = '';
    const updateDialog = () => {
      if (!jpeg || sending) return;
      const valid = !!pictureNumber(number.value);
      send.disabled = !available(target) || !valid;
      note.textContent = !available(target) ? 'The phone or recipient changed. Check the conversation.'
        : !valid ? 'Enter one phone number with 7 to 15 digits.'
        : failure || `MMS via ${state!.phone!.name}. Carrier charges may apply.`;
    };
    refresh = updateDialog;
    number.oninput = () => {
      failure = '';
      note.className = '';
      updateDialog();
    };
    try {
      jpeg = await prepare(file, preview);
    } catch {
      preview.remove();
      caption.remove();
      send.remove();
      note.textContent = 'Could not read this picture. Choose a smaller JPEG, PNG or WebP.';
      return;
    }
    if (!dialog.open) return;
    updateDialog();
    send.onclick = async () => {
      const to = pictureNumber(number.value);
      if (sending || !to || !jpeg || !available(target)) return;
      const originalPairing = pairing;
      sending = true;
      send.disabled = number.disabled = caption.disabled = true;
      note.className = '';
      note.textContent = 'Waiting for your phone…';
      remove.textContent = 'Hide';
      const result: PictureResult = await api.sendPicture({ key: target.key, to, jpeg, caption: caption.value })
        .catch(() => ({ status: 'unknown', error: 'The phone did not answer.' }));
      sending = false;
      if (!state?.phone || pairing !== originalPairing) {
        return notice(result.status === 'sent' ? 'The previous phone sent the MMS.'
          : result.status === 'failed' ? 'The previous phone could not send the MMS.'
          : 'MMS unconfirmed. Check the previous phone before sending again.');
      }
      const message = result.status === 'sent' ? `MMS sent to ${to}.`
        : result.status === 'unknown' ? `MMS to ${to} unconfirmed. Check your phone before sending again.`
        : `MMS to ${to} failed. ${result.error}`;
      if (!dialog.open || result.status === 'sent') {
        dialog.close();
        notice(message);
        return;
      }
      note.textContent = failure = message;
      note.className = 'mms-problem';
      remove.textContent = result.status === 'unknown' ? 'Close' : 'Remove picture';
      if (result.status === 'unknown') {
        jpeg = undefined;
        send.remove();
      } else {
        number.disabled = caption.disabled = false;
        send.disabled = !available(target);
      }
    };
  }

  return {
    update(s: SmsState) {
      const lostPhone = state?.phone && !s.phone;
      state = s;
      refresh?.();
      if (lostPhone) {
        pairing++;
        document.querySelector<HTMLDialogElement>('.mms')?.close();
        document.querySelector('.mms-notice')?.remove();
      }
    },
    bind(form: HTMLFormElement, button: HTMLButtonElement, destination: () => Destination | undefined) {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = ACCEPT.join(',');
      input.hidden = true;
      form.append(input);
      button.onclick = () => input.click();
      const receive = (files: FileList) => {
        const target = destination();
        if (!target) return notice('Choose a conversation with one phone number.');
        void show(files, target);
      };
      input.onchange = () => {
        if (input.files?.length) receive(input.files);
        input.value = '';
      };
      form.addEventListener('paste', (event) => {
        if (!event.clipboardData?.files.length) return;
        event.preventDefault();
        receive(event.clipboardData.files);
      });
      form.addEventListener('dragover', (event) => {
        if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
      });
      form.addEventListener('drop', (event) => {
        if (!event.dataTransfer?.files.length) return;
        event.preventDefault();
        receive(event.dataTransfer.files);
      });
    },
  };
}
