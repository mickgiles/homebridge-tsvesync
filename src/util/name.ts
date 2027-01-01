export const DEFAULT_NAME = 'VeSync Device';
export const MAX_NAME_LENGTH = 64;

const DISALLOWED = /[^\p{L}\p{M}\p{N} ',.-]/gu;
/** Variation selectors, the keycap mark, and marks with nothing to sit on. */
const STRAY_MARKS = /[\u20e3\ufe00-\ufe0f]|(?<![\p{L}\p{M}\p{N}])\p{M}+/gu;
const LEADING = /^[^\p{L}\p{N}]+/u;
const TRAILING = /[^\p{L}\p{M}\p{N}]+$/u;

const trim = (s: string) => s.replace(LEADING, '').replace(TRAILING, '');

function clean(name: unknown): string {
  if (typeof name !== 'string') return '';
  return trim(name.normalize('NFC').replace(STRAY_MARKS, '').replace(/[‘’ʼ]/g, "'").replace(DISALLOWED, ' ').replace(/\s+/g, ' '));
}

function cap(name: string, max: number): string {
  if (name.length <= max) return name;
  let out = name.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return trim(out);
}

/**
 * Reduce a device name to what HomeKit accepts: letters, digits, spaces and ' , . -,
 * starting and ending with a letter or digit, at most 64 characters including `suffix`.
 */
export function sanitizeName(name: unknown, suffix = '', fallback = DEFAULT_NAME): string {
  const tail = suffix ? ` ${suffix}` : '';
  const base = cap(clean(name), MAX_NAME_LENGTH - tail.length) || cap(clean(fallback), MAX_NAME_LENGTH - tail.length) || DEFAULT_NAME;
  return base + tail;
}

/** First candidate usable as a Model or SerialNumber (2 to 64 characters). */
export function identifier(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) {
    const v = (c ?? '').trim().slice(0, 64);
    if (v.length >= 2) return v;
  }
  return 'Unknown';
}

/** HomeKit wants x[.y[.z]]. Returns null when the firmware string has no such prefix. */
export function firmwareVersion(v: string | null | undefined): string | null {
  const m = /^v?(\d+(?:\.\d+){0,2})/i.exec((v ?? '').trim());
  return m ? m[1] : null;
}
