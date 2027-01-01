import { NightlightModes, PurifierAutoPreference, PurifierModes, type PurifierState, isNightlightOn } from 'tsvesync';
import type { SettleGroup } from '../link';
import { clamp, isNum, slug, titleCase, toBool } from '../util/values';
import { PurifierBaseAccessory, hasAirQuality } from './airQuality';
import { CommandError, refusalCode } from './base';
import { type Notch, notchFor, notchToPercent, optionLabels, percentToNotch, sliderNotches, sliderStep, statusFlag } from './purifier-slider';

type AutoTypeKey = `auto:${string}`;
type PrefKey = `pref:${string}`;

interface Writes {
  active: boolean;
  target: number;
  speed: number;
  pet: boolean;
  light: boolean;
  brightness: number;
  [key: AutoTypeKey]: boolean;
  [key: PrefKey]: boolean;
}
type Batch = Partial<Writes>;

/** What one batch asks the purifier to run. */
type Intent = { mode: 'auto' | 'manual' | 'sleep' | 'turbo' | 'pet'; level?: number; autoType?: string };

/** How long commanded values are kept on purifiers that report no status lag of their own. */
const SETTLE_SECONDS = 30;
type Field = keyof PurifierState;
/**
 * The running fan level can differ from the chosen one (Eleva Quiet Period), and a stale read can show a
 * running level the plugin never saw. So where the chosen level is reported, it alone decides. On every
 * model, a read from before a change of mode or power says nothing about the level.
 */
function levelGroup(reportsSetLevel: boolean): SettleGroup {
  const fields: Field[] = ['fanSetLevel', 'fanLevel'];
  const dependsOn: Field[] = ['mode', 'deviceStatus'];
  return reportsSetLevel ? { fields, lead: fields[0], dependsOn } : { fields, dependsOn };
}
/** Most purifiers report a room size of 0 outside 'efficient'. */
const PREFERENCE_GROUP: Field[] = ['autoPreferenceType', 'autoRoomSize'];
/** Refusal because the purifier is off. */
const DEVICE_OFF_CODE = 11005000;
/** Refusal of a display command while light detection controls the display (Vital 100S). */
const NOT_SUPPORTED_CODE = 11017000;
const DIM_BRIGHTNESS = 50;
const ROOM_SIZE_KEY = 'autoRoomSize';

const autoKey = (t: string): AutoTypeKey => `auto:${t}`;
const prefKey = (p: string): PrefKey => `pref:${p}`;
const isAutomatic = (mode: string | null) => mode === PurifierModes.AUTO || mode === PurifierModes.PET;
const positive = (v: unknown): number | undefined => (isNum(v) && v > 0 ? v : undefined);

export class PurifierAccessory extends PurifierBaseAccessory<Writes> {
  private notches: Notch[] = [];
  private autoTypes: string[] = [];
  private preferences: string[] = [];
  private hasAuto = false;

  protected setup(): void {
    const d = this.device;
    const { Active, CurrentAirPurifierState: Current, TargetAirPurifierState: Target } = this.C;
    this.hasAuto = d.modes.includes(PurifierModes.AUTO);
    this.notches = sliderNotches(d.modes, d.fanLevels);
    // Commanded values stay in driver state while reads lag, so later commands build on them too.
    this.settleFor((positive(d.statusLagSeconds) ?? SETTLE_SECONDS) * 1000);
    this.link.settleGroups = [levelGroup(d.reportsFanSetLevel), PREFERENCE_GROUP];

    const svc = this.service(this.S.AirPurifier);
    this.bind(svc, Active, { get: () => (d.isOn ? Active.ACTIVE : Active.INACTIVE), write: (v) => ({ active: toBool(v) }) });
    this.bind(svc, Current, { get: () => (d.isOn ? Current.PURIFYING_AIR : Current.INACTIVE) });
    this.bind(svc, Target, {
      get: () => {
        const mode = this.mode();
        return mode === null ? null : isAutomatic(mode) ? Target.AUTO : Target.MANUAL;
      },
      write: (v) => ({ target: Number(v) }),
      props: { validValues: this.hasAuto ? [Target.MANUAL, Target.AUTO] : [Target.MANUAL] },
    });
    if (this.notches.length) {
      this.bind(svc, this.C.RotationSpeed, {
        get: () => this.speed(),
        write: (v) => ({ speed: clamp(Number(v), 0, 100) }),
        props: { minValue: 0, maxValue: 100, minStep: sliderStep(this.notches.length) },
      });
    }
    this.addChildLock(svc, () => d.state.childLock, (on) => d.toggleChildLock(on));
    if (this.supports('filterLife')) this.addFilter(() => d.state.filterLife, { reset: () => d.resetFilter() });
    if (this.supports('carbonFilterLife')) this.addFilter(() => d.state.carbonFilterLife, { name: 'Carbon Filter', subtype: 'carbon-filter' });

    if (d.modes.includes(PurifierModes.PET) && this.extra('modes', true)) {
      this.addSwitch('Pet Mode', 'pet-mode', () => d.isOn && this.mode() === PurifierModes.PET, { write: (on) => ({ pet: on }) });
    }

    if (!this.config.separateAirQuality && hasAirQuality(d)) this.addAirQuality(true, this.extra('sensors'));

    // Drivers record a change in displaySetStatus only.
    this.addDisplay(() => (statusFlag(d.state.displaySetStatus) === null ? d.state.displayStatus : d.state.displaySetStatus), (on) => this.setDisplay(on));
    this.addTimer();
    this.addNightlight();
    this.addAutoOptions();
    this.addSettings();
  }

  // ---- state ----

  private mode(): string | null {
    const mode = String(this.device.state.mode ?? '').toLowerCase();
    return mode && mode !== PurifierModes.UNKNOWN ? mode : null;
  }

  private validLevel(level: number | null | undefined): level is number {
    return isNum(level) && this.device.fanLevels.includes(level);
  }

  private level(): number | null {
    const { fanLevel, fanSetLevel } = this.device.state;
    // Right after power-on the running level can still be the idle value cached while off.
    if (this.mode() === PurifierModes.MANUAL && !this.validLevel(fanLevel) && this.validLevel(fanSetLevel)) return fanSetLevel;
    return fanLevel;
  }

  private speed(): number | null {
    if (!this.device.isOn) return 0;
    const level = this.level();
    const notch = notchFor(this.notches, this.mode() ?? '', level);
    if (!notch && !isNum(level)) return null;
    return notchToPercent(notch, this.notches.length);
  }

  // ---- writes ----

  protected override async apply(batch: Batch): Promise<void> {
    // Each group is independent, so one failure does not drop the others.
    let failure: { error: unknown } | null = null;
    for (const run of [() => this.applyPurifier(batch), () => this.applyPreference(batch), () => this.applyNightlight(batch)]) {
      try { await run(); } catch (error) { failure ??= { error }; }
    }
    if (failure) throw failure.error;
  }

  /**
   * Resolve a batch into one intent. Off wins. A 0% slider means off only on its own. A mode
   * switch turned on is the most specific request, then explicit AUTO, then the slider, then MANUAL.
   */
  private async applyPurifier(b: Batch): Promise<void> {
    const d = this.device;
    const { AUTO, MANUAL } = this.C.TargetAirPurifierState;
    const chosen = [...this.autoTypes].reverse().find((t) => b[autoKey(t)] === true);

    if (b.active === false) return this.power(false);
    let speed = b.speed;
    if (speed === 0) {
      if (!b.active && b.target === undefined && !b.pet && chosen === undefined) return this.power(false);
      speed = undefined;
    }

    let intent: Intent | null = null;
    if (b.pet) intent = { mode: 'pet' };
    else if (chosen !== undefined) intent = { mode: 'auto', autoType: chosen };
    else if (b.target === AUTO) intent = { mode: 'auto' };
    else if (speed !== undefined) intent = this.notches[percentToNotch(speed, this.notches.length) - 1];
    else if (b.target === MANUAL) intent = { mode: 'manual' };

    const wasOn = d.isOn;
    if (b.active) await this.power(true);

    // Turning a mode switch off only matters when that mode is running.
    if (!intent && d.isOn) {
      const mode = this.mode();
      const type = d.state.autoModeType;
      if (b.pet === false && mode === PurifierModes.PET) intent = { mode: this.hasAuto ? 'auto' : 'manual' };
      else if (mode === PurifierModes.AUTO && type && b[autoKey(type)] === false) intent = { mode: 'manual' };
    }

    if (!intent) {
      if (b.active && !wasOn) this.checkKnown();
      return;
    }
    await this.ensureOn();
    await this.run(intent);
    this.checkKnown();
  }

  /** Fetch status the driver could not fill in. Devices with lagging status would only return old values. */
  private checkKnown(): void {
    if (positive(this.device.statusLagSeconds)) return;
    const mode = this.mode();
    if (mode === null || (mode === PurifierModes.MANUAL && !this.validLevel(this.level()))) this.pollSoon();
  }

  private run({ mode, level, autoType }: Intent): Promise<void> {
    const d = this.device;
    if (level !== undefined) return this.cmd(`set fan speed ${level}`, d.setFanSpeed(level));
    if (autoType !== undefined) return this.cmd(`set auto mode ${autoType}`, d.setAutoModeType(autoType));
    const commands = {
      auto: () => d.setAutoMode(),
      manual: () => d.setManualMode(),
      sleep: () => d.setSleepMode(),
      turbo: () => d.setTurboMode(),
      pet: () => d.setPetMode(),
    };
    return this.cmd(`set ${mode} mode`, commands[mode]());
  }

  // ---- display ----

  /** Some models refuse display commands while off or asleep, where the display is dark anyway. */
  private async setDisplay(on: boolean): Promise<boolean> {
    const d = this.device;
    const earlier = d.lastResponse;
    if (await d.toggleDisplay(on)) return true;
    const r = d.lastResponse;
    const code = r === earlier ? null : refusalCode(r);
    if (code === null) return false;
    if (code === DEVICE_OFF_CODE || !d.isOn || this.mode() === PurifierModes.SLEEP) {
      this.log.debug(`Display change ignored [${code}]`);
      return true;
    }
    if (code === NOT_SUPPORTED_CODE && this.supports('lightDetection') && statusFlag(d.state.lightDetectionSwitch)) {
      // `cmd` reports this as the reason the display change failed.
      throw new CommandError(`light detection controls the display. Turn light detection off to change it [${code}]`);
    }
    return false;
  }

  // ---- night light ----

  private addNightlight(): void {
    const d = this.device;
    if (!this.supports('nightlight') || !this.extra('nightlight')) return;
    const svc = this.service(this.S.Lightbulb, 'Night Light', 'night-light');
    const status = () => { const s = d.state.nightlightStatus; return s && s !== NightlightModes.UNKNOWN ? s : null; };
    this.bind(svc, this.C.On, {
      get: () => { const s = status(); return s === null ? null : isNightlightOn(s); },
      write: (v) => ({ light: toBool(v) }),
    });
    if (!d.nightlightModes.includes(NightlightModes.DIM)) return;
    this.bind(svc, this.C.Brightness, {
      get: () => { const s = status(); return s === null ? null : s === NightlightModes.DIM ? DIM_BRIGHTNESS : isNightlightOn(s) ? 100 : 0; },
      write: (v) => ({ brightness: Number(v) }),
      props: { minValue: 0, maxValue: 100, minStep: DIM_BRIGHTNESS },
    });
  }

  private async applyNightlight({ light, brightness }: Batch): Promise<void> {
    if (light === undefined && brightness === undefined) return;
    const d = this.device;
    let mode: string;
    if (light === false || (light === undefined && !brightness)) mode = NightlightModes.OFF;
    else if (brightness) mode = brightness <= DIM_BRIGHTNESS ? NightlightModes.DIM : NightlightModes.ON;
    else mode = d.state.nightlightStatus === NightlightModes.DIM ? NightlightModes.DIM : NightlightModes.ON;
    await this.cmd('set night light', d.setNightlightMode(mode));
  }

  // ---- auto preferences ----

  private addAutoOptions(): void {
    const d = this.device;
    if (!this.extra('autoPreference')) return;
    if (this.supports('autoPreference')) {
      this.preferences = [...d.autoPreferences];
      for (const p of this.preferences) {
        this.addSwitch(`Auto ${titleCase(p)}`, `auto-${slug(p)}`, () => {
          const cur = d.state.autoPreferenceType;
          return cur ? cur === p : null;
        }, { write: (on) => ({ [prefKey(p)]: on }) });
      }
      this.onPoll(async () => this.rememberRoomSize());
    }
    if (this.supports('autoModeType')) {
      this.autoTypes = [...d.autoModeTypes];
      const labels = optionLabels(this.autoTypes);
      this.autoTypes.forEach((t, i) => {
        this.addSwitch(`Auto ${labels[i]}`, `auto-${slug(t)}`,
          () => d.isOn && this.mode() === PurifierModes.AUTO && d.state.autoModeType === t,
          { write: (on) => ({ [autoKey(t)]: on }) });
      });
    }
  }

  /** Devices report a room size of 0 outside 'efficient', so keep the last one used. */
  private rememberRoomSize(): void {
    const { autoPreferenceType, autoRoomSize } = this.device.state;
    const size = positive(autoRoomSize);
    if (size && autoPreferenceType === PurifierAutoPreference.EFFICIENT) this.save(ROOM_SIZE_KEY, size);
  }

  private async applyPreference(b: Batch): Promise<void> {
    if (!this.preferences.length) return;
    const d = this.device;
    const cur = d.state.autoPreferenceType;
    const fallback: string = PurifierAutoPreference.DEFAULT;
    let next = [...this.preferences].reverse().find((p) => b[prefKey(p)] === true);
    if (next === undefined && cur && cur !== fallback && b[prefKey(cur)] === false && this.preferences.includes(fallback)) next = fallback;
    if (next === undefined) return;

    this.rememberRoomSize();
    // 'efficient' needs a room size. Without a known one the driver's default applies.
    const size = positive(d.state.autoRoomSize) ?? positive(this.load<number>(ROOM_SIZE_KEY));
    await this.cmd(`set auto preference ${next}`, size ? d.setAutoPreference(next, size) : d.setAutoPreference(next));
  }

  // ---- settings ----

  private addSettings(): void {
    if (!this.extra('settings')) return;
    const d = this.device;
    const add = (cap: string, name: string, get: () => boolean | null, set: (on: boolean) => Promise<boolean>) => {
      if (this.supports(cap)) this.addSwitch(name, slug(cap), get, { set: (on) => this.cmd(`set ${name.toLowerCase()}`, set(on)) });
    };
    add('lightDetection', 'Light Detection', () => statusFlag(d.state.lightDetectionSwitch), (on) => d.toggleLightDetection(on));
    add('buzzer', 'Buzzer', () => statusFlag(d.state.buzzerStatus), (on) => d.toggleBuzzer(on));
    add('quietPeriod', 'Quiet Period', () => d.state.quietPeriodSwitch, (on) => d.toggleQuietPeriod(on));

    if (!this.supports('autoClean')) return;
    // A self-cleaning run ends by itself. The next poll reports the time left.
    this.addSwitch('Auto Clean', 'auto-clean', () => d.state.autoCleanStatus, {
      set: async (on) => {
        await this.cmd(on ? 'start auto clean' : 'stop auto clean', d.toggleAutoClean(on));
        this.cancel('auto-clean');
      },
    });
    this.onPoll(async () => {
      const left = positive(d.state.autoCleanRemaining);
      if (d.state.autoCleanStatus && left) this.later('auto-clean', (left + 5) * 1000, () => this.pollSoon(0));
      else this.cancel('auto-clean');
    });
  }
}
