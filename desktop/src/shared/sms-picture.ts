/** A single JPEG. A conversation also pins the number shown in the preview. */
export interface Picture {
  readonly key: string | null;
  readonly to: string;
  readonly jpeg: string;
  readonly caption: string;
}

export type PictureResult =
  | { readonly status: 'sent'; readonly error: null }
  | { readonly status: 'failed' | 'unknown'; readonly error: string };

export type PictureDraft = Picture & { readonly generation: number };
export type PictureOutcome = PictureResult & { readonly previousPhone?: true };

export const MAX_PICTURE_BYTES = 270_000;
export const MAX_CAPTION = 1000;

export function pictureNumber(raw: string): string | undefined {
  if (raw.length > 40 || !/^\+?[0-9 ().-]+$/.test(raw.trim())) return undefined;
  const number = raw.trim().replace(/[ ().-]/g, '');
  return /^\+?[0-9]{7,15}$/.test(number) ? number : undefined;
}

export function isPictureKey(key: unknown): key is string {
  return typeof key === 'string' && /^sms\|t:\d{1,19}$/.test(key);
}
