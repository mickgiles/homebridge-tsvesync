import { type AutoStopBand, DeviceStatus, HumidifierModes, hsvToRgb, isOnStatus, rgbToHsv } from 'tsvesync';
import { clamp, isNum } from '../util/values';

/** On/off status as a boolean, or null when unknown. */
export function flag(status: string | null | undefined): boolean | null {
  if (isOnStatus(status)) return true;
  return status === DeviceStatus.OFF ? false : null;
}

/** Whole number within range. */
export const whole = (v: unknown, min = 0, max = 100): number => clamp(Math.round(Number(v)), min, max);

/** Integer slider step for `count` levels. */
export const sliderStep = (count: number): number => (count > 0 && 100 % count === 0 ? 100 / count : 1);

/** Modes in which the humidifier regulates humidity by itself. */
export const isAutomatic = (mode: string | null | undefined): boolean => mode === HumidifierModes.AUTO || mode === HumidifierModes.HUMIDITY;

export interface ModePlan {
  /** Modes in which a chosen target humidity applies, the usual one first. */
  targets: readonly string[];
  manual: string | null;
  /** Modes reachable only through their own switch. */
  extra: string[];
}

/** Assign the device's modes to HomeKit controls. */
export function planModes(modes: readonly string[], targets: readonly string[]): ModePlan {
  const manual = modes.includes(HumidifierModes.MANUAL) ? HumidifierModes.MANUAL : null;
  const extra = modes.filter((m) => m !== targets[0] && m !== manual && m !== HumidifierModes.UNKNOWN);
  return { targets, manual, extra };
}

/** An automatic mode that picks a target of its own, such as the Superior 6000S's auto. */
export const selfRegulates = (plan: ModePlan, mode: string | null): boolean =>
  mode !== null && isAutomatic(mode) && plan.targets.length > 0 && !plan.targets.includes(mode);

/** What a humidifier was doing, and at which target, before its target alone was changed. */
export interface PauseOrigin { paused: boolean; target: number }

/**
 * Whether a humidifier is likely paused at `target`. A unit that has just started (`origin` null) runs until the
 * humidity reaches the upper edge of the band. Otherwise it stays as it was at `origin`, unless the target moved
 * in the direction that explains a change and the humidity is at or past the matching edge.
 */
export function estimatePause({ stop, resume }: AutoStopBand, humidity: number, target: number, origin: PauseOrigin | null): boolean {
  const stops = humidity >= target + stop;
  if (!origin) return stops;
  if (!origin.paused) return target < origin.target && stops;
  // Without a band both edges meet, and the unit resumes only below the target.
  const resumes = !stops && humidity <= target + resume;
  return !(target > origin.target && resumes);
}

/** Position 1-100 on a slider for a device brightness between `min` and 100. */
export function toSlider(level: number, min: number): number {
  if (min <= 1 || min >= 100) return whole(level, 1);
  return Math.round(1 + ((clamp(level, min, 100) - min) * 99) / (100 - min));
}

/** Device brightness between `min` and 100 for slider position 1-100. */
export function fromSlider(position: number, min: number): number {
  if (min <= 1 || min >= 100) return whole(position, 1);
  return Math.round(min + ((clamp(position, 1, 100) - 1) * (100 - min)) / 99);
}

export interface Tint { hue: number; saturation: number }
export type Rgb = [number, number, number];

export const tintToRgb = ({ hue, saturation }: Tint): Rgb => {
  const { red, green, blue } = hsvToRgb(hue % 360, saturation, 100);
  return [red, green, blue];
};

/** Fill in whichever component a write left out. A hue chosen on white gets full saturation, or it would stay white. */
export function completeTint(base: Tint | null, hue?: number, saturation?: number): Tint {
  const b = base ?? { hue: 0, saturation: 0 };
  if (saturation !== undefined) return { hue: hue ?? b.hue, saturation };
  return { hue: hue ?? b.hue, saturation: Math.round(b.saturation) > 0 ? b.saturation : 100 };
}

/** Hue and saturation of a color, or null for black. */
export function rgbToTint([r, g, b]: Rgb): Tint | null {
  if (Math.max(r, g, b) <= 0) return null;
  const { hue, saturation } = rgbToHsv(r, g, b);
  return { hue, saturation };
}

const near = (a: Rgb, b: Rgb): boolean => {
  const top = Math.max(...b);
  return a.every((c, i) => Math.abs(c - (b[i] * 255) / top) <= 6);
};

/**
 * Remembers the hue and saturation last chosen. RGB loses the hue of white and rounds the
 * rest, so the remembered pair is shown while the reported color still matches it.
 */
export class TintMemory {
  private tint: Tint | null = null;

  constructor(saved?: unknown) {
    const s = saved as Partial<Tint> | null | undefined;
    if (s && isNum(s.hue) && isNum(s.saturation)) this.tint = { hue: whole(s.hue, 0, 360), saturation: whole(s.saturation) };
  }

  resolve(seen: Rgb | null): Tint | null {
    const now = seen && rgbToTint(seen);
    if (!seen || !now) return this.tint;
    if (this.tint && near(tintToRgb(this.tint), seen)) return this.tint;
    return now.saturation === 0 && this.tint ? { hue: this.tint.hue, saturation: 0 } : now;
  }

  remember(tint: Tint): void { this.tint = tint; }
}
