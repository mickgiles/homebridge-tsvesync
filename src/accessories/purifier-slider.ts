import { PurifierModes } from 'tsvesync';
import { clamp, isNum, titleCase } from '../util/values';

/** One position of the speed slider. */
export type Notch = { mode: 'sleep' | 'turbo' } | { mode: 'manual'; level: number };

/** Slider positions from slowest to fastest: sleep, each manual fan level, turbo. */
export function sliderNotches(modes: readonly string[], levels: readonly number[]): Notch[] {
  const out: Notch[] = [];
  if (modes.includes(PurifierModes.SLEEP)) out.push({ mode: 'sleep' });
  for (const level of [...levels].sort((a, b) => a - b)) out.push({ mode: 'manual', level });
  if (modes.includes(PurifierModes.TURBO)) out.push({ mode: 'turbo' });
  return out;
}

/** Integer step for a slider with `count` notches. */
export const sliderStep = (count: number): number => (count > 0 && 100 % count === 0 ? 100 / count : 1);

/**
 * 1-based notch for a percentage, by the equal-width range it falls in. Controllers can keep
 * sending values on an older grid after minStep changes; ranges map those correctly too.
 */
export function percentToNotch(percent: number, count: number): number {
  if (!isNum(percent) || percent <= 0 || count <= 0) return 0;
  return clamp(Math.ceil((percent * count) / 100 - 1e-9), 1, count);
}

/** Percentage reported for a 1-based notch. Rounded down so it maps back to the same notch. */
export const notchToPercent = (notch: number, count: number): number => (notch > 0 && count > 0 ? Math.floor((notch * 100) / count) : 0);

/** 1-based notch showing a mode and fan level, or 0 when the fan is idle. */
export function notchFor(notches: readonly Notch[], mode: string, level: number | null | undefined): number {
  const byMode = notches.findIndex((n) => n.mode !== 'manual' && n.mode === mode);
  if (byMode >= 0) return byMode + 1;
  if (!isNum(level)) return 0;
  let found = 0;
  notches.forEach((n, i) => { if (n.mode === 'manual' && level >= n.level) found = i + 1; });
  return found;
}

/** 'on' and 'off' as booleans; anything else is unknown. */
export const statusFlag = (status: string | null | undefined): boolean | null => (status === 'on' ? true : status === 'off' ? false : null);

/** Readable labels for a group of options, without the leading words they all share. */
export function optionLabels(options: readonly string[]): string[] {
  const words = options.map((o) => titleCase(o).split(' '));
  let shared = 0;
  if (words.length > 1) {
    while (words.every((w) => w.length > shared + 1 && w[shared] === words[0][shared])) shared++;
  }
  return words.map((w) => w.slice(shared).join(' '));
}
