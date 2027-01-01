export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

export const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** `v` clamped into range, or null when unknown. */
export const bounded = (v: number | null | undefined, min: number, max: number): number | null => (isNum(v) ? clamp(v, min, max) : null);

/** HomeKit booleans arrive as true/false or 1/0. */
export const toBool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';

/** Position (1-based) of `level` in `levels` as a percentage. 0 when the level is below the first. */
export function levelToPercent(level: number | null | undefined, levels: readonly number[]): number | null {
  if (!isNum(level) || !levels.length) return null;
  if (level < levels[0]) return 0;
  let idx = 0;
  levels.forEach((l, i) => { if (level >= l) idx = i; });
  return Math.round(((idx + 1) / levels.length) * 100);
}

/** Nearest level for a percentage above 0. */
export function percentToLevel(percent: number, levels: readonly number[]): number {
  const idx = clamp(Math.round((percent / 100) * levels.length), 1, levels.length) - 1;
  return levels[idx];
}

/** 'quietNight' or 'quiet_night' -> 'Quiet Night'. */
export function titleCase(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
}

export const slug = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
