import type { Service } from 'homebridge';
import { type Color, ColorMode, type VeSyncBulb, type VeSyncSwitch, hsvToRgb } from 'tsvesync';
import { bounded, isNum, toBool } from '../util/values';
import { BaseAccessory } from './base';
import {
  DEFAULT_TINT, FIXED_WHITE_MIRED, MIRED_MAX, MIRED_MIN, type Tint, TintMemory, completeTint, flag, isColorMode, miredToPercent,
  percentToMired, whole,
} from './light-color';

interface Writes {
  on: boolean;
  brightness: number;
  hue: number;
  saturation: number;
  /** Percent, 0 warm to 100 cool. */
  colorTemp: number;
  backlightOn: boolean;
  backlightHue: number;
  backlightSaturation: number;
}

const FULL = 100;

const isBulb = (d: VeSyncBulb | VeSyncSwitch): d is VeSyncBulb => d.productType === 'bulb';

/** Bulbs and dimmer switches. */
export class LightAccessory extends BaseAccessory<VeSyncBulb | VeSyncSwitch, Writes> {
  private bulb: VeSyncBulb | null = null;
  private dimmer: VeSyncSwitch | null = null;
  private dimmable = false;
  private tunable = false;
  /** A color bulb with a separate white mode of one fixed temperature. */
  private fixedWhite = false;
  private lastLevel: number | null = null;
  private tint = new TintMemory();
  private backlightTint = new TintMemory();
  private hasBacklight = false;

  private get inColor(): boolean { return !!this.bulb && isColorMode(this.bulb.state.colorMode); }
  private get inWhite(): boolean { return this.bulb?.state.colorMode === ColorMode.WHITE; }

  /** Brightness in effect for the current mode. */
  private get level(): number | null {
    return bounded(this.bulb ? this.bulb.level : this.device.state.brightness, 0, FULL);
  }

  /** The level to carry into another mode: the one asked for, else the current or last known one. */
  private levelFor(level?: number): number {
    const current = this.level;
    return level ?? (current !== null && current > 0 ? whole(current) : this.lastLevel ?? FULL);
  }

  /** Color the bulb shows. What it reports in white mode is left over or a placeholder. */
  private get seen(): Color | null {
    return this.bulb && !this.inWhite ? this.bulb.state.color : null;
  }

  /** HomeKit draws a light from its hue and saturation, so white is reported that way too. */
  private get shown(): Tint | null {
    if (!this.inWhite) return this.tint.resolve(this.seen);
    // Zero saturation selects white again when a controller replays these values.
    if (this.fixedWhite) return { hue: this.tint.resolve(null)?.hue ?? DEFAULT_TINT.hue, saturation: 0 };
    const mired = percentToMired(this.bulb?.state.colorTemp);
    if (mired === null) return null;
    const { hue, saturation } = this.hap.ColorUtils.colorTemperatureToHueAndSaturation(mired);
    return { hue, saturation };
  }

  protected setup(): void {
    const d = this.device;
    if (isBulb(d)) this.bulb = d;
    else this.dimmer = d;
    this.dimmable = this.supports('brightness');
    this.tunable = !!this.bulb && this.supports('colorTemp');
    this.fixedWhite = !!this.bulb && !this.tunable && this.dimmable && this.supports('color')
      && this.bulb.state.colorModes.includes(ColorMode.WHITE);

    const svc = this.service(this.S.Lightbulb);
    this.bind(svc, this.C.On, {
      get: () => flag(d.state.deviceStatus),
      write: (v) => ({ on: toBool(v) }),
    });
    if (this.dimmable) {
      const cached = svc.characteristics.find((c) => c.UUID === this.C.Brightness.UUID)?.value;
      if (isNum(cached) && cached > 0) this.lastLevel = whole(cached);
      this.bind(svc, this.C.Brightness, {
        // Some lights report 0 while off; keep showing the level they will come back at.
        get: () => { const l = this.level; return l === 0 ? this.lastLevel ?? 0 : l; },
        write: (v) => ({ brightness: whole(v) }),
      });
    }
    const bulb = this.bulb;
    if (bulb && this.supports('color')) {
      this.tint = new TintMemory(this.load('color'));
      this.bindTint(svc, () => this.shown, (hue) => ({ hue }), (saturation) => ({ saturation }));
    }
    // Bound after hue and saturation, which HomeKit expects to change first.
    if (bulb && this.tunable) {
      this.bind(svc, this.C.ColorTemperature, {
        get: () => percentToMired(bulb.state.colorTemp),
        write: (v) => ({ colorTemp: miredToPercent(Number(v)) }),
        props: { minValue: MIRED_MIN, maxValue: MIRED_MAX, minStep: 1 },
      });
    } else if (this.fixedWhite) {
      this.bind(svc, this.C.ColorTemperature, {
        get: () => FIXED_WHITE_MIRED,
        write: () => ({ colorTemp: miredToPercent(FIXED_WHITE_MIRED) }),
        props: { minValue: FIXED_WHITE_MIRED, maxValue: FIXED_WHITE_MIRED, minStep: 1 },
      });
    }

    if (this.dimmer && this.extra('settings')) this.addDimmerSettings(this.dimmer);
    this.addTimer();

    // Saving waits for the first poll, when the accessory is registered.
    this.observe(false);
    this.onPoll(async () => this.observe());
  }

  private bindTint(svc: Service, get: () => Tint | null, hue: (v: number) => Partial<Writes>, saturation: (v: number) => Partial<Writes>): void {
    this.bind(svc, this.C.Hue, { get: () => get()?.hue, write: (v) => hue(whole(v, 360)) });
    this.bind(svc, this.C.Saturation, { get: () => get()?.saturation, write: (v) => saturation(whole(v)) });
  }

  private addDimmerSettings(d: VeSyncSwitch): void {
    if (this.supports('indicatorLight')) {
      this.addSwitch('Indicator Light', 'indicator-light', () => flag(d.state.indicatorStatus), {
        set: (on) => this.cmd('set indicator light', d.toggleIndicatorLight(on)),
      });
    }
    if (this.supports('backlightColor')) {
      this.hasBacklight = true;
      this.backlightTint = new TintMemory(this.load('backlightColor'));
      const svc = this.service(this.S.Lightbulb, 'Backlight', 'backlight');
      this.bind(svc, this.C.On, { get: () => flag(d.state.backlightStatus), write: (v) => ({ backlightOn: toBool(v) }) });
      this.bindTint(svc, () => this.backlightTint.resolve(d.state.backlightColor),
        (backlightHue) => ({ backlightHue }), (backlightSaturation) => ({ backlightSaturation }));
    }
  }

  /** Remember the level and colors in effect. */
  private observe(persist = true): void {
    const level = this.dimmable ? this.level : null;
    if (level !== null && level > 0) this.lastLevel = whole(level);
    const keep = (key: string, t: Tint | null) => { if (t && persist) this.save(key, t); };
    if (this.bulb && this.supports('color')) keep('color', this.tint.observe(this.seen));
    if (this.hasBacklight) keep('backlightColor', this.backlightTint.observe(this.dimmer?.state.backlightColor));
  }

  protected override async apply(b: Partial<Writes>): Promise<void> {
    let error: unknown = null;
    // The load and the backlight are independent: a failure of one does not stop the other.
    try {
      await this.applyLight(b);
    } catch (e) { error = e; }
    try {
      if (this.dimmer && this.hasBacklight) await this.applyBacklight(this.dimmer, b);
    } catch (e) { error ??= e; }
    this.observe();
    if (error) throw error;
  }

  /** Off wins, a lone 0% means off, and any other write implies on. */
  private async applyLight(b: Partial<Writes>): Promise<void> {
    const { on, brightness, hue, saturation, colorTemp } = b;
    // A light shows either a color or white. A batch that carries both is a white scene.
    // Controllers that only send color ask for fixed white with zero saturation.
    const white = colorTemp !== undefined || (this.fixedWhite && saturation === 0);
    const colored = !white && (hue !== undefined || saturation !== undefined);
    if (on === undefined && brightness === undefined && !white && !colored) return;

    const level = brightness !== undefined && brightness > 0 ? brightness : undefined;
    const adjusts = level !== undefined || colored || white;
    if (on === false || (on === undefined && !adjusts)) {
      await this.power(false);
      return;
    }

    if (on) await this.power(true);
    else await this.ensureOn();

    if (!adjusts) {
      await this.restoreLevel();
      return;
    }
    if (colored && this.bulb) {
      await this.applyColor(this.bulb, hue, saturation, level);
    } else if (white && this.fixedWhite && this.bulb) {
      // `setBrightness` selects white mode at this level; `setWhiteMode` would force full brightness.
      await this.cmd('set white mode', this.bulb.setBrightness(this.levelFor(level)));
    } else {
      if (colorTemp !== undefined && this.bulb) await this.cmd('set color temperature', this.bulb.setColorTemp(colorTemp));
      if (level !== undefined) await this.setLevel(level);
    }
    if (!this.device.isOn) this.pollSoon();
  }

  /** Fill in the component a color write left out, from what HomeKit shows. */
  private completeColor(hue?: number, saturation?: number): Tint {
    if (this.tunable && this.inWhite) return completeTint(this.shown, hue, saturation);
    const tint = this.tint.complete(this.seen, hue, saturation);
    // On fixed-white bulbs a lone hue asks for a color, so it needs some saturation.
    if (this.fixedWhite && tint.saturation === 0) tint.saturation = DEFAULT_TINT.saturation;
    return tint;
  }

  private async applyColor(bulb: VeSyncBulb, hue?: number, saturation?: number, level?: number): Promise<void> {
    const tint = this.completeColor(hue, saturation);
    await this.cmd('set color', bulb.setHsv(tint.hue, tint.saturation, this.levelFor(level)));
    this.tint.remember(tint, this.seen);
    // Fallback: the color command carries the level, but a bulb may still report another one afterwards.
    if (level !== undefined && this.level !== level) await this.setLevel(level);
  }

  private async setLevel(level: number): Promise<void> {
    const kept = this.inColor ? this.tint.resolve(this.seen) : null;
    await this.cmd('set brightness', this.bulb ? this.bulb.setLevel(level) : this.device.setBrightness(level));
    if (kept && this.inColor) this.tint.remember(kept, this.seen);
  }

  /** After a plain power-on, bring back the last level if the light was left at 0%. */
  private async restoreLevel(): Promise<void> {
    if (!this.dimmable) return;
    const level = this.level;
    if (level === 0 && this.lastLevel !== null) await this.setLevel(this.lastLevel);
    else if (!level) this.pollSoon();
  }

  private async applyBacklight(d: VeSyncSwitch, b: Partial<Writes>): Promise<void> {
    const { backlightOn: on, backlightHue: hue, backlightSaturation: saturation } = b;
    const colored = hue !== undefined || saturation !== undefined;
    if (on === undefined && !colored) return;
    if (on === false || !colored) {
      await this.cmd('set backlight', d.setBacklightStatus(on === true));
    } else {
      const tint = this.backlightTint.complete(d.state.backlightColor, hue, saturation);
      const { red, green, blue } = hsvToRgb(tint.hue, tint.saturation, FULL);
      await this.cmd('set backlight color', d.setBacklightColor(red, green, blue));
      this.backlightTint.remember(tint, d.state.backlightColor);
    }
  }
}
