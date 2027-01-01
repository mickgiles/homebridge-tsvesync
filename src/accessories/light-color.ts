import { type Color, ColorMode, DeviceStatus, hsvToRgb, isOnStatus } from 'tsvesync';
import { clamp, isNum } from '../util/values';

/** 6500 K, the coolest white (100%). */
export const MIRED_MIN = 154;
/** 2700 K, the warmest white (0%). */
export const MIRED_MAX = 370;
const MIRED_SPAN = MIRED_MAX - MIRED_MIN;
/** The single temperature offered by color bulbs whose white cannot be tuned. */
export const FIXED_WHITE_MIRED = MIRED_MIN;

export const miredToPercent = (mired: number): number =>
  Math.round(((MIRED_MAX - clamp(mired, MIRED_MIN, MIRED_MAX)) / MIRED_SPAN) * 100);

export const percentToMired = (percent: number | null | undefined): number | null =>
  isNum(percent) ? Math.round(MIRED_MAX - (clamp(percent, 0, 100) / 100) * MIRED_SPAN) : null;

/** Whole number within range. Drivers truncate fractions. */
export const whole = (v: unknown, max = 100): number => clamp(Math.round(Number(v)), 0, max);

/** On/off status as a boolean, or null when unknown. */
export function flag(status: string | null | undefined): boolean | null {
  if (isOnStatus(status)) return true;
  return status === DeviceStatus.OFF ? false : null;
}

const COLOR_MODES: readonly string[] = [ColorMode.COLOR, ColorMode.HSV, ColorMode.RGB];
export const isColorMode = (mode: string | null | undefined): boolean => COLOR_MODES.includes(mode ?? '');

export interface Tint { hue: number; saturation: number }

/** Used to fill in the other component when no color has ever been seen. */
export const DEFAULT_TINT: Tint = { hue: 0, saturation: 100 };

const keyOf = (c: Color): string => `${c.hsv.hue}/${c.hsv.saturation}/${c.rgb.red}/${c.rgb.green}/${c.rgb.blue}`;

/** Whether `seen` is what `tint` looks like after the device's rounding and 8-bit RGB quantization. */
function resembles(tint: Tint, seen: Color): boolean {
  const { hue, saturation, value } = seen.hsv;
  const turn = Math.abs(tint.hue - hue) % 360;
  if (Math.abs(tint.saturation - saturation) <= 1 && (saturation === 0 || Math.min(turn, 360 - turn) <= 1)) return true;
  const want = hsvToRgb(tint.hue, tint.saturation, value);
  const slack = 2 + value / 25;
  return (['red', 'green', 'blue'] as const).every((k) => Math.abs(want[k] - seen.rgb[k]) <= slack);
}

const usable = (c: Color | null | undefined): c is Color => !!c && c.hsv.value > 0;

/**
 * Last hue and saturation of a light in color mode. Devices lose hue at zero saturation, lose
 * both when black or in white mode, and round what they report, so the remembered pair stands
 * in for the reported one as long as the two describe the same color.
 */
export class TintMemory {
  private tint: Tint | null = null;
  private anchor: string | null = null;

  constructor(saved?: unknown) {
    const s = saved as Partial<Tint> | null | undefined;
    if (s && isNum(s.hue) && isNum(s.saturation)) this.tint = { hue: whole(s.hue, 360), saturation: whole(s.saturation) };
  }

  /** The color to show for what the device reports. Does not change the memory. */
  resolve(seen: Color | null | undefined): Tint | null {
    if (!usable(seen)) return this.tint;
    const t = this.tint;
    if (t && (this.anchor === keyOf(seen) || resembles(t, seen))) return t;
    const { hue, saturation } = seen.hsv;
    return { hue: saturation === 0 && t ? t.hue : hue, saturation };
  }

  /** Adopt what the device reports. */
  observe(seen: Color | null | undefined): Tint | null {
    const t = this.resolve(seen);
    if (t && usable(seen)) this.remember(t, seen);
    return t;
  }

  /** Record the color just applied and how the device reports it. */
  remember(tint: Tint, seen: Color | null | undefined): void {
    this.tint = { hue: tint.hue, saturation: tint.saturation };
    this.anchor = usable(seen) ? keyOf(seen) : null;
  }

  /** Fill in whichever component a write left out. */
  complete(seen: Color | null | undefined, hue?: number, saturation?: number): Tint {
    return completeTint(this.resolve(seen), hue, saturation);
  }
}

/** Fill in whichever component a write left out from `base`. */
export function completeTint(base: Tint | null, hue?: number, saturation?: number): Tint {
  const b = base ?? DEFAULT_TINT;
  return { hue: hue ?? b.hue, saturation: saturation ?? b.saturation };
}
