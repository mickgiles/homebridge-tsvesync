import { DeviceStatus, FanModes, type VeSyncFanBase, isOnStatus } from 'tsvesync';
import { isNum, levelToPercent, percentToLevel, slug, titleCase, toBool } from '../util/values';
import { BaseAccessory } from './base';

interface Writes {
  active: boolean;
  speed: number;
  swing: boolean;
  /** Legacy alias of `swing`, from RotationDirection. */
  direction: boolean;
  vertical: boolean;
  /** One key per mode switch, so several switches can share a batch. */
  [mode: `mode:${string}`]: boolean;
}

const MODE_KEY = 'mode:';
const NORMAL: string = FanModes.NORMAL;

/** Mode switches shown by default, in 1.x order. 'fan-mode' keeps the identity of the old Fan Mode switch. */
const MODES: { mode: string; name: string; subtype: string }[] = [
  { mode: FanModes.TURBO, name: 'Turbo Mode', subtype: 'fan-mode' },
  { mode: FanModes.AUTO, name: 'Auto Mode', subtype: 'auto-mode' },
  { mode: FanModes.ECO, name: 'Eco Mode', subtype: 'eco-mode' },
  { mode: FanModes.SLEEP, name: 'Sleep Mode', subtype: 'sleep-mode' },
];

/** On/off status as a boolean, or null when unknown. */
function flag(status: string | null | undefined): boolean | null {
  if (isOnStatus(status)) return true;
  return status === DeviceStatus.OFF ? false : null;
}

/** The configured setting wins over the momentary state, which drops while the fan is off or asleep. */
const setting = (configured: string | null, actual: string | null): string | null => (flag(configured) === null ? actual : configured);

const bit = (v: boolean | null): number | null => (v === null ? null : Number(v));

/** Levoit tower and pedestal fans. */
export class FanAccessory extends BaseAccessory<VeSyncFanBase, Writes> {
  private temperatureMissing = false;
  /** Last known speed in percent. */
  private lastSpeed: number | null = null;

  private get levels(): readonly number[] { return this.device.fanLevels; }

  /** `state.mode` holds a key of `device.modes`. */
  private get mode(): string | null {
    const mode = this.device.state.mode;
    return mode !== null && Object.hasOwn(this.device.modes, mode) ? mode : null;
  }

  private get on(): boolean | null { return flag(this.device.state.deviceStatus); }

  /** The manual setpoint where the fan reports one, otherwise the running level. */
  private get level(): number | null {
    const { fanSetLevel, fanLevel } = this.device.state;
    const level = fanSetLevel ?? fanLevel;
    // Fans report 0 or -1 while stopped, which lingers in the cache after power-on.
    return isNum(level) && this.levels.length > 0 && level >= this.levels[0] ? level : null;
  }

  /**
   * Speed to show, in percent. It stays in place while the fan is off, because the Home app
   * answers a 0% reading by turning the fan on at full speed.
   */
  private get speed(): number | null {
    return levelToPercent(this.level, this.levels) ?? this.lastSpeed;
  }

  private get oscillates(): boolean {
    return this.supports('oscillation') || this.supports('horizontalOscillation') || this.supports('verticalOscillation');
  }

  private get swinging(): boolean | null {
    const s = this.device.state;
    return flag(this.supports('horizontalOscillation') ? s.horizontalOscillationStatus : setting(s.oscillationSetStatus, s.oscillationStatus));
  }

  protected setup(): void {
    const d = this.device;
    const s = d.state;
    const C = this.C;
    const svc = this.service(this.S.Fanv2);

    this.bind(svc, C.Active, { get: () => bit(this.on), write: (v) => ({ active: toBool(v) }) });
    this.bind(svc, C.CurrentFanState, {
      get: () => {
        const on = this.on;
        return on === null ? null : on ? C.CurrentFanState.BLOWING_AIR : C.CurrentFanState.INACTIVE;
      },
    });

    if (this.levels.length > 0) {
      const cached = svc.characteristics.find((c) => c.UUID === C.RotationSpeed.UUID)?.value;
      if (isNum(cached) && cached >= 1 && cached <= 100) this.lastSpeed = Math.round(cached);
      this.onPoll(async () => { this.lastSpeed = this.speed; });
      this.bind(svc, C.RotationSpeed, {
        get: () => this.speed,
        write: (v) => ({ speed: Number(v) }),
        props: { minValue: 0, maxValue: 100, minStep: 1 },
      });
    }

    const twoAxis = this.supports('horizontalOscillation');
    if (twoAxis || this.supports('oscillation')) {
      this.bind(svc, C.SwingMode, { get: () => bit(this.swinging), write: (v) => ({ swing: toBool(v) }) });
    }
    if (!twoAxis && this.supports('oscillation')) {
      // 1.x used the direction control to toggle oscillation. Existing automations may still write it.
      const dir = C.RotationDirection;
      this.bind(svc, dir, {
        get: () => {
          const on = this.swinging;
          return on === null ? null : on ? dir.CLOCKWISE : dir.COUNTER_CLOCKWISE;
        },
        write: (v) => ({ direction: Number(v) === dir.CLOCKWISE }),
      });
    }

    this.addModes();

    if (this.supports('verticalOscillation')) {
      this.addSwitch('Vertical Oscillation', 'vertical-oscillation', () => flag(s.verticalOscillationStatus), { write: (on) => ({ vertical: on }) });
    }
    this.addDisplay(() => setting(s.displaySetStatus, s.displayStatus), (on) => d.toggleDisplay(on), true);
    this.addTimer();
    if (this.supports('mute') && this.extra('settings')) {
      this.addSwitch('Mute', 'mute', () => flag(setting(s.muteSetStatus, s.muteStatus)), { set: (on) => this.cmd('set mute', d.toggleMute(on)) });
    }

    if (this.supports('temperature') && this.extra('sensors', true)) {
      this.addTemperature(() => s.temperatureCelsius);
      this.onPoll(async () => this.checkTemperature());
    }
  }

  private addModes(): void {
    const modes = Object.keys(this.device.modes).filter((m) => m !== NORMAL);
    // Without a normal mode there is nothing to return to when a switch is turned off.
    if (!Object.hasOwn(this.device.modes, NORMAL)) return;
    const known = MODES.filter((m) => modes.includes(m.mode));
    const others = modes.filter((m) => !MODES.some((k) => k.mode === m))
      .map((mode) => ({ mode, name: `${titleCase(mode)} Mode`, subtype: `${slug(mode)}-mode` }));
    const shown = [...(this.extra('modes', true) ? known : []), ...(this.extra('modes') ? others : [])];
    for (const { mode, name, subtype } of shown) {
      this.addSwitch(name, subtype, () => {
        const on = this.on;
        if (!on) return on;
        const current = this.mode;
        return current === null ? null : current === mode;
      }, { write: (on) => ({ [`${MODE_KEY}${mode}`]: on }) });
    }
  }

  protected override async apply(batch: Partial<Writes>): Promise<void> {
    // Oscillation follows power, so a scene that turns the fan on and starts swinging works.
    // A scene that turns the fan off leaves oscillation alone.
    const turnedOff = await this.applyPower(batch);
    if (turnedOff) return;
    const d = this.device;
    const swing = batch.swing ?? batch.direction;
    if (swing !== undefined) {
      await this.cmd('set oscillation', this.supports('horizontalOscillation') ? d.toggleHorizontalOscillation(swing) : d.toggleOscillation(swing));
    }
    if (batch.vertical !== undefined) await this.cmd('set vertical oscillation', d.toggleVerticalOscillation(batch.vertical));
  }

  /**
   * Explicit power-off wins. Otherwise an enabled mode wins over the speed, and a 0% speed
   * turns the fan off only when nothing in the batch asks for it to run.
   * Resolves true when the batch turned the fan off.
   */
  private async applyPower(batch: Partial<Writes>): Promise<boolean> {
    const d = this.device;
    const { active, speed } = batch;
    const modes = new Map<string, boolean>();
    for (const [k, v] of Object.entries(batch)) if (k.startsWith(MODE_KEY)) modes.set(k.slice(MODE_KEY.length), v === true);
    const enabled = [...modes].reverse().find(([, on]) => on)?.[0];

    if (active === false || (speed === 0 && active !== true && enabled === undefined)) {
      await this.power(false);
      return true;
    }

    const wasOn = d.isOn;
    // Turning a fan on can repeat the speed it was showing. That is no request to leave its mode.
    const echoed = active === true && !wasOn && speed !== undefined && Math.round(speed) === this.speed;
    const faster = speed !== undefined && speed > 0 && !echoed;

    const current = this.mode;
    const hasNormal = Object.hasOwn(d.modes, NORMAL);
    const leaves = current !== null && modes.get(current) === false;
    const target = enabled ?? ((leaves || faster) && hasNormal ? NORMAL : undefined);

    if (active === true) await this.power(true);
    else if (enabled !== undefined || faster) await this.ensureOn();

    const changesMode = target !== undefined && target !== current;
    const setsSpeed = faster && enabled === undefined;
    try {
      if (changesMode) await this.cmd(`set ${target} mode`, d.setMode(target));
      if (setsSpeed) await this.cmd('set fan speed', d.setFanSpeed(percentToLevel(speed, this.levels)));
    } finally {
      this.lastSpeed = this.speed;
      // The driver cannot know the speed, or the side effects on oscillation, that a new mode or power-on brings.
      // Turbo starts oscillation on tower fans, and some turn it back on whenever they power on.
      const stale = this.oscillates || d.state.fanSetLevel === null || this.level === null;
      if (d.isOn && stale && (!wasOn || changesMode)) this.pollSoon();
    }
    return false;
  }

  private checkTemperature(): void {
    const t = this.device.state.temperatureCelsius;
    const missing = !isNum(t) || t < -50 || t > 100;
    if (missing === this.temperatureMissing) return;
    this.temperatureMissing = missing;
    if (missing) this.log.warn(`Temperature reading unavailable (${isNum(t) ? `${Math.round(t)} °C is out of range` : 'no reading'})`);
    else this.log.info('Temperature readings restored');
  }
}
