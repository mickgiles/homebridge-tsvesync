import { HumidifierModes, type VeSyncHumidifier } from 'tsvesync';
import { bounded, clamp, isNum, levelToPercent, percentToLevel, slug, titleCase, toBool } from '../util/values';
import { BaseAccessory, refusalCode } from './base';
import {
  type ModePlan, type PauseOrigin, type Rgb, TintMemory, completeTint, estimatePause, flag, fromSlider, planModes, selfRegulates,
  sliderStep, tintToRgb, toSlider, whole,
} from './humidifier-util';

type ModeKey = `mode:${string}`;

interface Writes {
  active: boolean;
  /** TargetHumidifierDehumidifierState. */
  targetState: number;
  mist: number;
  target: number;
  warmOn: boolean;
  warm: number;
  lightOn: boolean;
  brightness: number;
  hue: number;
  saturation: number;
  [key: ModeKey]: boolean;
}
type Batch = Partial<Writes>;

/** Progress of one batch of humidifier commands. */
interface Run {
  /** The batch asks the unit to run and has not powered it on yet. */
  mayWake: boolean;
  /** A mode command was accepted. */
  modeSent: boolean;
  /** Power, mode or target changed. */
  changed: boolean;
  /** The unit was powered on. */
  started: boolean;
  /** The mode changed or a drying cycle ended. */
  switched: boolean;
}

/** A failed command and the code with which the device itself refused it. */
interface Failure { error: unknown; code: number | null }

/** A commanded value that is shown while status reads may predate the command. */
interface Kept {
  value: unknown;
  read: () => unknown;
  /** Values that such reads may show. null when that cannot be told, so that any other value counts. */
  earlier: Set<unknown> | null;
  until: number;
}

const modeKey = (mode: string): ModeKey => `mode:${mode}`;

/** Least time for which commanded values outrank a status read that may predate them. */
const HOLD_MS = 30000;
/** Held values that bear on whether the unit is paused. */
const PAUSE_INPUTS = ['power', 'mode', 'target', 'drying', 'autoStop'];
/** Held values that the unit may change by itself on entering another mode. */
const LEVELS = ['mist', 'warm'];
const FULL = 100;
/**
 * Errors with which humidifiers refuse a setting in their current mode: a target in manual
 * (11016000) or sleep (11018000), a mist level in auto (11022000).
 */
const WRONG_MODE_CODES = [11016000, 11018000, 11022000];
const DEVICE_OFF_CODE = 11005000;

const positive = (v: unknown): number | null => (isNum(v) && v > 0 ? v : null);
const wrongMode = (code: number | null): boolean => code !== null && WRONG_MODE_CODES.includes(code);

/**
 * Levoit humidifiers. Target state 1 stands for the modes that follow the user's target, because
 * the Home app shows the humidity slider only there, and 0 for the others. `legacyHumidifierModes` swaps them.
 */
export class HumidifierAccessory extends BaseAccessory<VeSyncHumidifier, Writes> {
  private plan: ModePlan = { targets: [], manual: null, extra: [] };
  /** Target state that stands for the modes in `plan.targets`. */
  private regulated = 1;
  private levels: number[] = [];
  private warmLevels: number[] = [];
  private range: [number, number] | null = null;
  private light: 'plain' | 'rgb' | null = null;
  private dimmable = false;
  private minBrightness = 1;
  private lastBrightness: number | null = null;
  /** Slider position last chosen. Several positions share one device brightness. */
  private chosenBrightness: number | null = null;
  private lastWarm: number | null = null;
  private tint = new TintMemory();
  /**
   * Set while a command may have changed whether the unit is paused and no status read has confirmed it.
   * `origin` is null when the unit started over in that time.
   */
  private estimate: { origin: PauseOrigin | null } | null = null;
  /** A power-off may have started a drying cycle that no status read has shown yet. */
  private dryExpected = false;
  private readonly kept = new Map<string, Kept>();
  /** What the last status read showed for the controls with more than two values. */
  private seen: Record<string, unknown> = {};

  protected setup(): void {
    const d = this.device;
    const s = d.state;
    const C = this.C;
    const { HUMIDIFIER_OR_DEHUMIDIFIER, HUMIDIFIER } = C.TargetHumidifierDehumidifierState;
    this.regulated = this.config.legacyHumidifierModes ? HUMIDIFIER_OR_DEHUMIDIFIER : HUMIDIFIER;
    const other = this.regulated === HUMIDIFIER ? HUMIDIFIER_OR_DEHUMIDIFIER : HUMIDIFIER;

    this.plan = planModes(Object.keys(d.mistModes), d.targetModes);
    this.levels = [...d.mistLevels].sort((a, b) => a - b);
    const [min, max] = d.targetMinmax;
    if (isNum(min) && isNum(max) && min < max) this.range = [min, max];

    const svc = this.service(this.S.HumidifierDehumidifier);
    this.bind(svc, C.Active, { get: () => Number(this.on), write: (v) => ({ active: toBool(v) }) });
    this.bind(svc, C.CurrentHumidifierDehumidifierState, { get: () => this.currentState() });
    this.bind(svc, C.TargetHumidifierDehumidifierState, {
      get: () => {
        const mode = this.mode;
        return mode === null ? null : this.takesTarget(mode) ? this.regulated : other;
      },
      write: (v) => ({ targetState: Number(v) }),
      props: { validValues: [HUMIDIFIER_OR_DEHUMIDIFIER, HUMIDIFIER] },
    });
    this.bind(svc, C.CurrentRelativeHumidity, { get: () => bounded(s.humidity, 0, 100) });
    if (this.range) {
      // The Home app rescales a narrower range to 0-100%, so limits are enforced on write.
      this.bind(svc, C.RelativeHumidityHumidifierThreshold, {
        get: () => bounded(this.target, min, max),
        write: (v) => ({ target: whole(v, min, max) }),
        props: { minValue: 0, maxValue: 100, minStep: 1 },
      });
    }
    if (this.levels.length) {
      this.bind(svc, C.RotationSpeed, {
        get: () => (this.on ? levelToPercent(this.mistLevel, this.levels) : 0),
        write: (v) => ({ mist: clamp(Number(v), 0, 100) }),
        props: { minValue: 0, maxValue: 100, minStep: sliderStep(this.levels.length) },
      });
    }
    this.bind(svc, C.WaterLevel, { get: () => (this.noWater ? 0 : 100) });
    this.addChildLock(svc, () => this.shown('childLock', s.childLock), async (on) => {
      const ok = await d.toggleChildLock(on);
      if (ok) this.keep('childLock', on, () => s.childLock);
      return ok;
    });

    if (this.supports('filterLife')) this.addFilter(() => s.filterLife);
    if (this.supports('temperature') && this.extra('sensors', true)) this.addTemperature(() => s.temperatureCelsius);
    if (this.extra('nightlight', true)) this.addNightlight();

    for (const mode of this.plan.extra) {
      // A second automatic mode was reachable through the target state in 1.x.
      if (!this.extra('modes', selfRegulates(this.plan, mode))) continue;
      this.addSwitch(`${titleCase(mode)} Mode`, `${slug(mode)}-mode`, () => {
        if (!this.on || this.drying) return false;
        const now = this.mode;
        return now === null ? null : now === mode;
      }, { write: (on) => ({ [modeKey(mode)]: on }) });
    }
    if (this.supports('warmMist') && this.extra('warmMist')) this.addWarmMist();
    this.addDisplay(() => (this.shown('display', this.reportedDisplay()) ? 'on' : 'off'), (on) => this.setDisplay(on));
    // The driver's power state may predate a recent command.
    this.addTimer(false, () => (this.on ? 'off' : 'on'));
    if (this.extra('settings')) {
      if (this.supports('autoStop')) {
        this.addSwitch('Auto Stop', 'auto-stop', () => this.autoStop, {
          set: async (on) => {
            await this.cmd('set auto stop', d.toggleAutomaticStop(on));
            this.keep('autoStop', on, () => s.automaticStopConfig);
            if (this.on && this.takesTarget(this.mode)) this.refreshPause();
          },
        });
      }
      if (this.supports('dryingMode')) {
        this.addSwitch('Auto Dry', 'drying-mode', () => this.autoDry, {
          set: async (on) => {
            await this.cmd('set auto dry', d.toggleDryingMode(on));
            this.keep<boolean | null>('autoDry', on, () => flag(s.dryingModeAutoSwitch));
          },
        });
      }
    }

    this.observe();
    this.settle();
    this.onPoll(async () => {
      this.settle();
      if (this.dryExpected) {
        // A cycle that started confirms the power-off, although the unit reports itself on.
        if (s.dryingModeRunning) this.forget('power');
        if (!this.holding('power')) this.dryExpected = false;
      }
      if (!PAUSE_INPUTS.some((k) => this.holding(k))) this.estimate = null;
      this.observe();
    });
  }

  // ---- state ----

  private get on(): boolean { return this.shown('power', this.device.isOn); }

  private reportedMode(): string | null {
    const mode = this.device.state.mode;
    return mode && mode !== HumidifierModes.UNKNOWN ? mode : null;
  }
  private get mode(): string | null { return this.shown('mode', this.reportedMode()); }

  /** Some drivers report 0 when no target is known. */
  private reportedTarget(): number | null { return positive(this.device.state.targetHumidity); }
  private get target(): number | null { return this.shown('target', this.reportedTarget()); }

  /** `mistLevel` is a coarse band on most models; the virtual level uses the scale of `mistLevels`. */
  private reportedMist(): number | null {
    const level = this.device.state.mistVirtualLevel;
    return isNum(level) ? level : null;
  }
  private get mistLevel(): number | null { return this.shown('mist', this.reportedMist()); }

  /** Evaporative models dry their filters with the fan running and report themselves on meanwhile. */
  private get drying(): boolean { return this.shown('drying', this.device.state.dryingModeRunning); }

  private get autoStop(): boolean { return this.shown('autoStop', this.device.state.automaticStopConfig); }

  private get autoDry(): boolean | null { return this.shown('autoDry', flag(this.device.state.dryingModeAutoSwitch)); }

  /** The configured setting. The momentary state drops while the unit is off or asleep. */
  private reportedDisplay(): boolean {
    const { displaySetStatus, displayStatus } = this.device.state;
    return (flag(displaySetStatus) === null ? displayStatus : displaySetStatus) === 'on';
  }

  private get noWater(): boolean { return Boolean(this.device.state.waterLacks || this.device.state.waterTankLifted); }

  private takesTarget(mode: string | null): boolean { return mode !== null && this.plan.targets.includes(mode); }

  private get paused(): boolean {
    const s = this.device.state;
    const mode = this.mode;
    // Units mist continuously in manual, whatever the flag says.
    if (mode !== null && mode === this.plan.manual) return false;
    if (!this.estimate) return Boolean(s.autoStopTargetReached);
    if (!this.takesTarget(mode) || (this.supports('autoStop') && !this.autoStop)) return false;
    const target = this.target;
    return isNum(s.humidity) && target !== null && estimatePause(this.device.autoStopBand, s.humidity, target, this.estimate.origin);
  }

  private currentState(): number {
    const state = this.C.CurrentHumidifierDehumidifierState;
    if (!this.on) return state.INACTIVE;
    return this.noWater || this.drying || this.paused ? state.IDLE : state.HUMIDIFYING;
  }

  private observe(): void {
    const level = positive(this.brightness);
    if (level !== null) this.lastBrightness = whole(level, 1);
    const warm = positive(this.warmLevel);
    if (warm !== null && this.warmLevels.includes(warm)) this.lastWarm = warm;
  }

  // ---- writes ----

  protected override async apply(b: Batch): Promise<void> {
    // The night light is independent of the humidifier, so either may fail alone.
    let failure: { error: unknown } | null = null;
    for (const run of [() => this.applyHumidifier(b), () => this.applyLight(b)]) {
      try { await run(); } catch (error) { failure ??= { error }; }
    }
    this.observe();
    if (failure) throw failure.error;
  }

  /**
   * Show `value` until a status read confirms it or shows a value that was never commanded here.
   * When the time is up and the last read still disagreed, the value stays until another read.
   */
  private keep<T>(key: string, value: T, read: () => T): void {
    const ms = Math.max(HOLD_MS, this.device.statusLagSeconds * 1000);
    const prev = this.kept.get(key);
    // On/off controls have no third value. After a mode change the unit may have passed through any level.
    let earlier: Set<unknown> | null = null;
    if (prev) earlier = prev.earlier?.add(prev.value) ?? null;
    else if (key in this.seen && !(LEVELS.includes(key) && this.holding('mode'))) earlier = new Set([this.seen[key]]);
    const kept: Kept = { value, read, earlier, until: Date.now() + ms };
    this.kept.set(key, kept);
    this.later(`recheck:${key}`, ms, () => {
      if (read() === value) return this.forget(key);
      kept.until = -Infinity;
      this.pollSoon(0);
    });
  }

  private shown<T>(key: string, reported: T): T {
    const kept = this.kept.get(key);
    return kept ? kept.value as T : reported;
  }

  private holding(key: string): boolean { return this.kept.has(key); }

  private forget(key: string): void {
    this.kept.delete(key);
    this.cancel(`recheck:${key}`);
  }

  /** After a status read, drop the held values it confirmed or contradicted and those whose time is up. */
  private settle(): void {
    const now = Date.now();
    for (const [key, { value, read, earlier, until }] of this.kept) {
      const v = read();
      if (v === value || now >= until || (earlier !== null && v !== null && !earlier.has(v))) this.forget(key);
    }
    this.seen = { mode: this.reportedMode(), target: this.reportedTarget(), mist: this.reportedMist(), warm: this.reportedWarm(),
      brightness: this.reportedBrightness() };
  }

  /** Run a command. Resolves null on success. */
  private async attempt(what: string, command: () => Promise<boolean>): Promise<Failure | null> {
    const earlier = this.device.lastResponse;
    try {
      await this.cmd(what, command());
      return null;
    } catch (error) {
      const r = this.device.lastResponse;
      return { error, code: r === earlier ? null : refusalCode(r) };
    }
  }

  /** Like `attempt`, but powers on and retries once if the unit turned out to be off. */
  private async send(run: Run, what: string, command: () => Promise<boolean>): Promise<Failure | null> {
    const failed = await this.attempt(what, command);
    if (failed?.code !== DEVICE_OFF_CODE || !run.mayWake) return failed;
    this.log.debug(`Could not ${what} while off; turning on and retrying`);
    run.mayWake = false;
    await this.setPower(true);
    run.changed = run.started = true;
    return this.attempt(what, command);
  }

  private async setPower(on: boolean): Promise<void> {
    // A held "off" can hide a stale "on" in the driver, so the command is always sent.
    await this.power(on);
    this.keep('power', on, () => this.device.isOn);
  }

  private async turnOff(): Promise<void> {
    const drying = this.drying;
    // With auto dry on, the first power-off starts a drying cycle and a second one ends it.
    const starts = this.on && !drying && this.autoDry === true;
    await this.setPower(false);
    if (drying) this.endDrying();
    this.dryExpected = starts;
    if (starts) this.pollSoon();
  }

  private endDrying(): void {
    this.dryExpected = false;
    this.keep('drying', false, () => this.device.state.dryingModeRunning);
  }

  private async setMode(run: Run, mode: string): Promise<void> {
    const failed = await this.send(run, `set ${mode} mode`, () => this.device.setMode(mode));
    if (failed) throw failed.error;
    const chosen = (m: string | null) => m !== null && (m === this.plan.manual || this.takesTarget(m));
    // Where the user picks the level in the target mode too, moving to or from manual leaves the levels alone.
    const keepsLevels = this.device.mistAdjustableInTargetMode && chosen(this.mode) && chosen(mode);
    run.modeSent = run.changed = run.switched = true;
    this.keep<string | null>('mode', mode, () => this.reportedMode());
    // The unit may pick another mist level and reset warm mist in the new mode.
    if (!keepsLevels) for (const key of LEVELS) this.forget(key);
    // A mode command ends a drying cycle and leaves the unit on.
    if (this.drying || this.dryExpected) this.endDrying();
  }

  /**
   * `retryIn` is the mode to select after a refusal in the current one, which also covers a cached
   * mode that is out of date. With `advisory`, the target only accompanies the move to another mode
   * and may be dropped.
   */
  private async setTarget(run: Run, target: number, retryIn: string | null, advisory: boolean): Promise<void> {
    const d = this.device;
    const mode = this.mode;
    const outside = advisory && !this.takesTarget(mode);
    const same = target === this.target;
    if (outside && same) return;
    const send = () => this.send(run, 'set target humidity', () => d.setHumidity(target));
    let failed = await send();
    if (failed) {
      const { code } = failed;
      if (advisory && code !== null && (outside || wrongMode(code))) {
        this.log.debug(`Target humidity ignored in ${mode} mode [${code}]`);
        return;
      }
      if (retryIn === null || !wrongMode(code)) throw failed.error;
      this.log.debug(`Target humidity refused in ${mode} mode; switching to ${retryIn}`);
      await this.setMode(run, retryIn);
      failed = await send();
      if (failed) throw failed.error;
    }
    // Scenes replay the current target, which gives the unit no reason to start or stop.
    if (!same) run.changed = true;
    this.keep<number | null>('target', target, () => this.reportedTarget());
  }

  private async setMist(run: Run, level: number, retryIn: string | null): Promise<void> {
    const send = () => this.send(run, 'set mist level', () => this.device.setMistLevel(level));
    let failed = await send();
    if (failed && retryIn !== null && wrongMode(failed.code)) {
      this.log.debug(`Mist level refused in ${this.mode} mode; switching to ${retryIn}`);
      await this.setMode(run, retryIn);
      failed = await send();
    }
    if (failed) throw failed.error;
    this.keep<number | null>('mist', level, () => this.reportedMist());
  }

  private async setWarm(run: Run, level: number): Promise<void> {
    const failed = await this.send(run, 'set warm mist', () => this.device.setWarmLevel(level));
    if (failed) {
      // Warm mist is already off on a unit that turned out to be off.
      if (level !== 0 || failed.code !== DEVICE_OFF_CODE) throw failed.error;
      this.pollSoon();
      return;
    }
    this.keep<number | null>('warm', level, () => this.reportedWarm());
  }

  /** Some models refuse display commands while off or asleep, where the display is dark anyway. */
  private async setDisplay(on: boolean): Promise<boolean> {
    const earlier = this.device.lastResponse;
    if (await this.device.toggleDisplay(on)) {
      this.keep('display', on, () => this.reportedDisplay());
      return true;
    }
    const r = this.device.lastResponse;
    const code = r === earlier ? null : refusalCode(r);
    if (code === null || (code !== DEVICE_OFF_CODE && this.on && this.mode !== HumidifierModes.SLEEP)) return false;
    this.log.debug(`Display change ignored [${code}]`);
    return true;
  }

  private refreshPause(origin: PauseOrigin | null = null): void {
    this.estimate = { origin };
    this.pollSoon();
  }

  /**
   * Resolve a batch into one intent. Off wins. A 0% slider means off only when nothing else
   * asks the unit to run. A mode switch turned on is the most specific request, then an explicit
   * target mode, then the mist slider, then the other explicit state. A target on its own selects
   * the mode that acts on it.
   */
  private async applyHumidifier(b: Batch): Promise<void> {
    const { targets, manual, extra } = this.plan;
    const auto = targets[0] ?? null;
    const { active, targetState, target } = b;
    const chosen = [...extra].reverse().find((m) => b[modeKey(m)] === true);
    const warm = this.warmIntent(b);

    if (active === false) return this.turnOff();
    const runs = active === true || targetState !== undefined || chosen !== undefined || target !== undefined || (warm ?? 0) > 0;
    let mist = b.mist;
    if (mist === 0) {
      if (!runs) return this.turnOff();
      mist = undefined;
    }
    const wanted = runs || mist !== undefined;

    const wasOn = this.on;
    const before = this.mode;
    const wasPaused = wasOn && this.paused;
    const wasTarget = this.target;
    const resume = wanted && (this.drying || this.dryExpected);
    // Where the user picks the mist level inside the target mode, the slider does not leave it.
    const mistWithTarget = this.device.mistAdjustableInTargetMode && auto !== null;

    let mode: string | null = null;
    let free = false;
    if (chosen !== undefined) {
      mode = chosen;
      mist = undefined;
    } else if (targetState === this.regulated && auto) {
      mode = this.takesTarget(before) ? before : auto;
      // Elsewhere the humidifier picks its own mist level in these modes.
      if (!mistWithTarget) mist = undefined;
    } else if (mist !== undefined && !(mistWithTarget && targetState === undefined && (target !== undefined || this.takesTarget(before)))) {
      mode = manual;
    } else if (targetState !== undefined) {
      // Replaying the displayed state leaves a self-regulating mode alone.
      mode = selfRegulates(this.plan, before) ? before : manual;
    } else {
      if ((active || (wasOn && !this.drying)) && before !== null && extra.includes(before) && b[modeKey(before)] === false) mode = auto ?? manual;
      if (target !== undefined) {
        free = true;
        const next = mode ?? before;
        if (next !== null && !this.takesTarget(next)) mode = auto;
      }
    }

    const run: Run = { mayWake: wanted, modeSent: false, changed: !wasOn, started: !wasOn, switched: false };
    try {
      if (active === true || (wanted && !wasOn)) {
        await this.setPower(true);
        run.mayWake = false;
      }
      if (!this.on) return;

      let pending = target;
      // Send the target while the unit is still in a mode that takes it.
      if (pending !== undefined && !resume && mode !== null && mode !== before && this.takesTarget(before) && !this.takesTarget(mode)) {
        await this.setTarget(run, pending, null, true);
        pending = undefined;
      }
      const next = mode ?? (resume ? before ?? auto ?? manual : null);
      if (next !== null && (next !== before || resume)) await this.setMode(run, next);

      if (pending !== undefined) {
        // An explicit target mode that was assumed from the cache is confirmed the same way.
        const retryIn = run.modeSent ? null : free ? auto : this.takesTarget(mode) ? mode : null;
        await this.setTarget(run, pending, retryIn, !free && auto !== null && !this.takesTarget(this.mode));
      }
      if (mist !== undefined) {
        await this.setMist(run, percentToLevel(mist, this.levels), !run.modeSent && mode === manual ? manual : null);
      }
      if (warm !== undefined) await this.setWarm(run, warm);
    } catch (e) {
      // The commands may have been planned from outdated state.
      this.pollSoon();
      throw e;
    } finally {
      if (run.changed && this.on) this.afterChange(run, wasPaused, wasTarget);
    }
  }

  private afterChange({ started, switched }: Run, wasPaused: boolean, wasTarget: number | null): void {
    const mode = this.mode;
    const unknown = mode === null || (this.levels.length > 0 && positive(this.mistLevel) === null);
    // Target changes made before the status catches up are all judged from the same point, so that
    // commands sent one after another end where the same commands sent together would.
    let origin: PauseOrigin | null = null;
    if (!started && !switched) {
      if (this.estimate) origin = this.estimate.origin;
      else if (wasTarget !== null) origin = { paused: wasPaused, target: wasTarget };
    }
    if (this.estimate) this.estimate.origin = origin;
    if (wasPaused || this.device.state.autoStopTargetReached || this.takesTarget(mode)) this.refreshPause(origin);
    else if (switched || unknown || selfRegulates(this.plan, mode)) this.pollSoon();
  }

  // ---- warm mist ----

  private reportedWarm(): number | null {
    const { warmMistEnabled, warmMistLevel } = this.device.state;
    if (warmMistEnabled === false) return 0;
    return isNum(warmMistLevel) ? warmMistLevel : null;
  }
  private get warmLevel(): number | null { return this.shown('warm', this.reportedWarm()); }

  private addWarmMist(): void {
    this.warmLevels = this.device.warmMistLevels.filter((l) => l > 0).sort((a, b) => a - b);
    if (!this.warmLevels.length) return;
    const svc = this.service(this.S.Fanv2, 'Warm Mist', 'warm-mist');
    const level = () => (this.on ? this.warmLevel : 0);
    this.bind(svc, this.C.Active, {
      get: () => { const l = level(); return l === null ? null : Number(l > 0); },
      write: (v) => ({ warmOn: toBool(v) }),
    });
    this.bind(svc, this.C.RotationSpeed, {
      // The level stays in place while off, because the Home app answers a 0% reading by turning a fan on at full speed.
      get: () => { const l = level(); return levelToPercent(l === 0 ? this.resumeWarm() : l, this.warmLevels); },
      write: (v) => ({ warm: clamp(Number(v), 0, 100) }),
      props: { minValue: 0, maxValue: 100, minStep: sliderStep(this.warmLevels.length) },
    });
  }

  /** Warm mist level a batch asks for; 0 is off. */
  private warmIntent({ warmOn, warm }: Batch): number | undefined {
    if (warmOn === undefined && warm === undefined) return undefined;
    if (warmOn === false || (warmOn === undefined && !warm)) return 0;
    if (warm) return percentToLevel(warm, this.warmLevels);
    return this.resumeWarm();
  }

  /** Warm mist level for a plain power-on. */
  private resumeWarm(): number {
    return positive(this.warmLevel) ?? this.lastWarm ?? this.warmLevels[Math.floor((this.warmLevels.length - 1) / 2)];
  }

  // ---- night light ----

  private reportedLight(): boolean | null {
    const s = this.device.state;
    return flag(this.light === 'rgb' ? s.rgbNightlightStatus : s.nightlightStatus);
  }
  private get lightOn(): boolean | null { return this.shown('light', this.reportedLight()); }

  private reportedBrightness(): number | null {
    const s = this.device.state;
    return bounded(this.light === 'rgb' ? s.rgbNightlightBrightness : s.nightlightBrightness, 0, FULL);
  }
  private get brightness(): number | null { return this.shown('brightness', this.reportedBrightness()); }

  private get rgb(): Rgb | null {
    const { rgbNightlightRed: r, rgbNightlightGreen: g, rgbNightlightBlue: b } = this.device.state;
    return isNum(r) && isNum(g) && isNum(b) ? [r, g, b] : null;
  }

  private addNightlight(): void {
    if (this.supports('rgbNightlight')) this.light = 'rgb';
    else if (this.supports('nightlight')) this.light = 'plain';
    else return;
    this.dimmable = this.light === 'rgb' || this.supports('nightlightBrightness');
    if (this.light === 'rgb') this.minBrightness = this.device.rgbNightlightMinBrightness ?? 1;

    const svc = this.service(this.S.Lightbulb, 'Night Light', 'night-light');
    this.bind(svc, this.C.On, { get: () => this.lightOn, write: (v) => ({ lightOn: toBool(v) }) });
    if (this.dimmable) {
      this.bind(svc, this.C.Brightness, {
        // Some lights report 0 while off; show the level they come back at.
        get: () => {
          const l = this.brightness;
          const shown = l === 0 ? this.lastBrightness ?? 0 : l;
          if (!shown) return shown;
          const chosen = this.chosenBrightness;
          return chosen !== null && fromSlider(chosen, this.minBrightness) === shown ? chosen : toSlider(shown, this.minBrightness);
        },
        write: (v) => ({ brightness: whole(v) }),
      });
    }
    if (this.light === 'rgb') {
      this.tint = new TintMemory(this.load('nightlightColor'));
      this.bind(svc, this.C.Hue, { get: () => this.tint.resolve(this.rgb)?.hue, write: (v) => ({ hue: whole(v, 0, 360) }) });
      this.bind(svc, this.C.Saturation, { get: () => this.tint.resolve(this.rgb)?.saturation, write: (v) => ({ saturation: whole(v) }) });
    }
  }

  /** Off wins, a lone 0% means off, and any other write turns the light on. */
  private async applyLight({ lightOn, brightness, hue, saturation }: Batch): Promise<void> {
    const colored = hue !== undefined || saturation !== undefined;
    if (!this.light || (lightOn === undefined && brightness === undefined && !colored)) return;
    const d = this.device;
    const position = positive(brightness);
    const level = position === null ? undefined : fromSlider(position, this.minBrightness);
    const on = lightOn !== false && (lightOn === true || level !== undefined || colored);

    if (this.light === 'rgb') {
      if (!on) return this.cmd('turn off night light', d.setRgbNightlight(false));
      const base = this.tint.resolve(this.rgb);
      // Rounded as HomeKit shows them; an unknown color shows as 0 and 0.
      const shownHue = Math.round(base?.hue ?? 0);
      const shownSaturation = Math.round(base?.saturation ?? 0);
      // Scenes replay the displayed color, which must not end a cycling effect.
      const same = (hue ?? shownHue) === shownHue && (saturation ?? shownSaturation) === shownSaturation;
      if (same) await this.cmd('set night light', d.setRgbNightlight(true, level));
      else {
        const tint = completeTint(base, hue, saturation);
        await this.cmd('set night light color', d.setRgbNightlight(true, level, ...tintToRgb(tint)));
        this.tint.remember(tint);
        this.save('nightlightColor', tint);
      }
      if (position !== null) this.chosenBrightness = position;
      return;
    }

    const held = this.brightness;
    // The Sprout driver resends the brightness in its own state, which a stale read may have replaced.
    if (this.holding('brightness')) d.state.nightlightBrightness = held;
    if (!on) await this.cmd('turn off night light', d.toggleNightlight(false));
    else if (level !== undefined) await this.cmd('set night light brightness', d.setNightlightBrightness(level));
    // Drivers that keep no brightness while off would otherwise come back at full or at 0.
    else if (this.dimmable && positive(held) === null) await this.cmd('turn on night light', d.setNightlightBrightness(this.lastBrightness ?? FULL));
    else await this.cmd('turn on night light', d.toggleNightlight(true));
    // The driver itself shields an RGB light from stale reads.
    this.keep<boolean | null>('light', on, () => this.reportedLight());
    const now = this.reportedBrightness();
    if (now !== null) this.keep<number | null>('brightness', now, () => this.reportedBrightness());
  }
}
