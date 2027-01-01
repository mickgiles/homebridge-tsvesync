import {
  TemperatureUnits, ThermostatEcoTypes as Eco, ThermostatFanModes as Fan, ThermostatWorkModes as Mode,
  ThermostatWorkStatusCodes as Status, type VeSyncThermostat, parseTemperatureUnit, toCelsius, toFahrenheit,
} from 'tsvesync';
import { clamp, isNum } from '../util/values';
import { BaseAccessory, CommandError } from './base';

interface Writes {
  /** HomeKit TargetHeatingCoolingState. */
  mode: number;
  smart: boolean;
  target: number;
  heat: number;
  cool: number;
  fanOn: boolean;
  fanCirculate: boolean;
}

// HomeKit TargetHeatingCoolingState values.
const OFF = 0, HEAT = 1, COOL = 2, AUTO = 3;

/**
 * Device modes behind each HomeKit mode, preferred first. Emergency heat and Smart mode are shown
 * as Heat and Auto and survive a repeated request for the same HomeKit mode.
 */
const MODES: Record<number, readonly number[]> = {
  [OFF]: [Mode.OFF],
  [HEAT]: [Mode.HEAT, Mode.EM_HEAT],
  [COOL]: [Mode.COOL],
  [AUTO]: [Mode.AUTO, Mode.SMART_AUTO],
};

const homeKitMode = (mode: number | null): number | null => {
  for (const [hk, modes] of Object.entries(MODES)) if (mode !== null && modes.includes(mode)) return Number(hk);
  return null;
};

/**
 * Modes HomeKit may write. Siri asks for Auto to turn a thermostat on, even one without that mode,
 * so Auto is accepted whenever there is a mode to stand in for it.
 */
const writable = (modes: number[]): number[] =>
  (!modes.includes(AUTO) && modes.some((m) => m === HEAT || m === COOL) ? [...modes, AUTO] : modes);

const ECO_ON: readonly number[] = [Eco.ECO_FIRST, Eco.ECO_SECOND];
const KNOWN_ECO: readonly number[] = Object.values(Eco);
const KNOWN_FAN: readonly number[] = Object.values(Fan);

/** Setpoint arithmetic in the device's own unit and increment. */
class Scale {
  readonly min: number;
  readonly max: number;

  constructor(readonly unit: TemperatureUnits, range: { min: number; max: number }, readonly step: number) {
    this.min = this.snap(this.raw(range.min));
    this.max = this.snap(this.raw(range.max));
  }

  raw(celsius: number): number {
    return this.unit === TemperatureUnits.FAHRENHEIT ? toFahrenheit(celsius, TemperatureUnits.CELSIUS) : celsius;
  }
  snap(v: number): number { return Math.round(Number((v / this.step).toFixed(6))) * this.step || 0; }
  fit(v: number): number { return clamp(this.snap(v), this.min, this.max); }
  from(celsius: number): number { return this.fit(this.raw(celsius)); }
  celsius(v: number): number { return toCelsius(v, this.unit); }
}

interface Pair { heat: number; cool: number }

/** Keep a pair of the given width inside the limits. */
function place(heat: number, width: number, s: Scale): Pair {
  const w = Math.min(width, s.max - s.min);
  const low = clamp(s.snap(heat), s.min, s.max - w);
  return { heat: low, cool: low + w };
}

/** Levoit Aura thermostats. */
export class ThermostatAccessory extends BaseAccessory<VeSyncThermostat, Writes> {
  private offered: number[] = [];
  private changed = false;
  /** Whether an active mode has supplied a target yet. */
  private targeted = false;

  private get scale(): Scale | null {
    const unit = parseTemperatureUnit(this.device.state.temperatureUnit);
    return unit === null ? null : new Scale(unit, this.device.temperatureRangeCelsius, this.device.temperatureStep);
  }

  /** Modes the device reported, remembered for starts before the first status read. */
  private get supported(): readonly number[] {
    if (this.device.lastSuccessTs !== null) return this.device.supportedWorkModes;
    const saved = this.load<number[]>('thermostatModes');
    return Array.isArray(saved) && saved.length ? saved : this.device.supportedWorkModes;
  }

  private has(mode: number): boolean { return this.supported.includes(mode); }

  private get available(): number[] {
    return [OFF, HEAT, COOL, AUTO].filter((hk) => MODES[hk].some((m) => this.has(m)));
  }

  private get mode(): number | null { return homeKitMode(this.device.state.workMode); }

  /** The mode that answers a request for Auto on a system that has none. */
  private standIn(target?: number): number | undefined {
    const available = this.available;
    const current = this.device.state.temperatureCelsius;
    const now = this.mode;
    let first = now === COOL ? COOL : HEAT;
    if (target !== undefined && current !== null && target !== current) first = target < current ? COOL : HEAT;
    return [first, first === HEAT ? COOL : HEAT].find((m) => available.includes(m));
  }

  private targetIn(mode: number | null | undefined): number | null {
    const { heatToTempCelsius: heat, coolToTempCelsius: cool } = this.device.state;
    switch (mode) {
      case HEAT: return heat;
      case COOL: return cool;
      case AUTO: return heat === null || cool === null ? null : (heat + cool) / 2;
      default: return null;
    }
  }

  private get target(): number | null {
    const mode = this.mode;
    // Off keeps the last target. Before there is one, show that of the mode a request to turn on selects.
    if (mode === OFF && !this.targeted) return this.targetIn(this.available.includes(AUTO) ? AUTO : this.standIn());
    return this.targetIn(mode);
  }

  private observe(): void {
    if (this.targetIn(this.mode) !== null) this.targeted = true;
  }

  protected setup(): void {
    const s = this.device.state;
    const C = this.C;
    const svc = this.service(this.S.Thermostat);

    const now = C.CurrentHeatingCoolingState;
    this.bind(svc, now, {
      get: () => {
        switch (s.workStatus) {
          case Status.OFF: return now.OFF;
          case Status.HEATING: case Status.EM_HEATING: return now.HEAT;
          case Status.COOLING: return now.COOL;
          default: return null;
        }
      },
    });

    this.offered = this.available;
    const modeChar = this.bind(svc, C.TargetHeatingCoolingState, {
      get: () => this.mode,
      write: (v) => ({ mode: Number(v) }),
      props: this.offered.length ? { validValues: writable(this.offered) } : undefined,
    });

    this.bind(svc, C.CurrentTemperature, {
      get: () => (isNum(s.temperatureCelsius) && s.temperatureCelsius >= -50 && s.temperatureCelsius <= 100 ? s.temperatureCelsius : null),
      props: { minValue: -50, maxValue: 100, minStep: 0.1 },
    });

    // Tenths of a degree Celsius are fine enough to hit every whole degree Fahrenheit.
    const { min, max } = this.device.temperatureRangeCelsius;
    const props = { minValue: Math.ceil(min * 10 - 1e-6) / 10 + 0, maxValue: Math.floor(max * 10 + 1e-6) / 10 + 0, minStep: 0.1 };
    this.bind(svc, C.TargetTemperature, { get: () => this.target, write: (v) => ({ target: Number(v) }), props });
    if (this.offered.includes(AUTO)) {
      this.bind(svc, C.HeatingThresholdTemperature, { get: () => s.heatToTempCelsius, write: (v) => ({ heat: Number(v) }), props });
      this.bind(svc, C.CoolingThresholdTemperature, { get: () => s.coolToTempCelsius, write: (v) => ({ cool: Number(v) }), props });
    }

    this.bind(svc, C.CurrentRelativeHumidity, { get: () => (isNum(s.humidity) && s.humidity >= 0 && s.humidity <= 100 ? s.humidity : null) });

    const units = C.TemperatureDisplayUnits;
    this.bind(svc, units, {
      get: () => {
        const unit = parseTemperatureUnit(s.temperatureUnit);
        return unit === null ? null : unit === TemperatureUnits.FAHRENHEIT ? units.FAHRENHEIT : units.CELSIUS;
      },
      // HomeKit requires this to be writable, but the unit can only be changed on the thermostat.
      set: async () => { this.log.debug('The display unit can only be changed on the thermostat'); },
    });

    this.addExtras();

    this.onPoll(async () => {
      this.observe();
      if (this.device.lastSuccessTs === null) return;
      this.save('thermostatModes', [...this.device.supportedWorkModes]);
      const offered = this.available;
      if (offered.length && offered.join() !== this.offered.join()) {
        this.offered = offered;
        modeChar.setProps({ validValues: writable(offered) });
      }
    });
  }

  private addExtras(): void {
    const d = this.device;
    const s = d.state;

    if (this.extra('modes')) {
      if (this.has(Mode.SMART_AUTO) && this.has(Mode.AUTO)) {
        this.addSwitch('Smart Mode', 'smart-mode', () => (this.mode === null ? null : s.workMode === Mode.SMART_AUTO),
          { write: (on) => ({ smart: on }) });
      }
      const eco = ECO_ON.find((e) => d.ecoTypes.includes(e));
      const rest: number[] = [Eco.BALANCE, Eco.COMFORT_FIRST, Eco.COMFORT_SECOND].filter((e) => d.ecoTypes.includes(e));
      if (this.supports('eco') && eco !== undefined && rest.length) {
        this.addSwitch('Eco Mode', 'eco-mode', () => (s.ecoType !== null && KNOWN_ECO.includes(s.ecoType) ? ECO_ON.includes(s.ecoType) : null), {
          set: async (on) => {
            const current = s.ecoType;
            if (current !== null && KNOWN_ECO.includes(current) && ECO_ON.includes(current) === on) return;
            if (on) {
              await this.cmd('set eco mode', d.setEcoType(eco));
              if (current !== null && rest.includes(current)) this.save('ecoBefore', current);
            } else {
              const before = this.load<number>('ecoBefore');
              await this.cmd('set eco mode', d.setEcoType(rest.find((e) => e === before) ?? rest[0]));
            }
          },
        });
      }
    }

    if (this.extra('settings') && this.supports('fanMode') && d.fanModes.includes(Fan.AUTO)) {
      const is = (mode: number) => () => (s.fanMode !== null && KNOWN_FAN.includes(s.fanMode) ? s.fanMode === mode : null);
      if (d.fanModes.includes(Fan.ON)) this.addSwitch('Fan Always On', 'fan-on', is(Fan.ON), { write: (on) => ({ fanOn: on }) });
      if (d.fanModes.includes(Fan.CIRCULATE)) this.addSwitch('Fan Circulate', 'fan-circulate', is(Fan.CIRCULATE), { write: (on) => ({ fanCirculate: on }) });
    }
  }

  protected override async apply(b: Partial<Writes>): Promise<void> {
    this.changed = false;
    try {
      await this.applyMode(b);
      await this.applyTemperature(b);
      await this.applyFan(b);
    } finally {
      this.observe();
      // Heating activity and hold status only show up in the next status read.
      if (this.changed) this.pollSoon();
    }
  }

  private async send(what: string, command: Promise<boolean>): Promise<void> {
    await this.cmd(what, command);
    this.changed = true;
  }

  private setMode(mode: number): Promise<void> {
    return this.send('set thermostat mode', this.device.setMode(mode));
  }

  private async applyMode(b: Partial<Writes>): Promise<void> {
    const { smart } = b;
    let { mode } = b;
    const current = this.device.state.workMode;
    if (smart === true && (mode === undefined || mode === AUTO)) {
      // A new setpoint in the same batch would end Smart mode right away.
      const next = this.rangeChange(b) ? Mode.AUTO : Mode.SMART_AUTO;
      if (current !== next) await this.setMode(next);
      return;
    }
    if (mode === AUTO && this.mode !== AUTO && !this.available.includes(AUTO)) mode = this.standIn(b.target) ?? AUTO;
    if (mode !== undefined && mode !== this.mode) {
      const next = MODES[mode]?.find((m) => this.has(m));
      if (next === undefined) throw new CommandError(`Thermostat mode ${mode} is not supported`);
      await this.setMode(next);
    } else if (smart === false && current === Mode.SMART_AUTO) {
      await this.setMode(Mode.AUTO);
    }
  }

  private async applyTemperature(b: Partial<Writes>): Promise<void> {
    const { target, heat, cool } = b;
    if (target === undefined && heat === undefined && cool === undefined) return;
    const d = this.device;
    const mode = this.mode;
    if (mode === OFF) {
      // Every setpoint command starts a hold, and there is no active setpoint to change.
      this.log.debug('Ignoring temperature change while the thermostat is off');
      return;
    }
    const s = this.scale;
    if (mode === null || s === null) throw new CommandError('Thermostat mode or temperature unit is unknown');

    if (mode === HEAT || mode === COOL) {
      const current = mode === HEAT ? d.state.heatToTempCelsius : d.state.coolToTempCelsius;
      const was = current === null ? null : s.snap(s.raw(current));
      // Some controllers repeat the unchanged value of one control next to a change of the other.
      const value = [target, mode === HEAT ? heat : cool].filter(isNum).map((v) => s.from(v)).find((v) => v !== was);
      if (value === undefined) return;
      await (mode === HEAT ? this.setHeat(s, value) : this.setCool(s, value));
      return;
    }

    if (d.state.heatToTempCelsius === null || d.state.coolToTempCelsius === null) throw new CommandError('Thermostat setpoints are unknown');
    const change = this.rangeChange(b);
    if (change === null) return;
    const { now, next } = change;

    if (d.state.workMode === Mode.SMART_AUTO) {
      // No command is known to set the single target of Smart mode, so the change goes to Auto.
      if (!this.has(Mode.AUTO)) throw new CommandError('The temperature cannot be changed in Smart mode');
      await this.setMode(Mode.AUTO);
    }

    // Move the leading end first so the pair never crosses on the way.
    const setHeat = async () => { if (next.heat !== now.heat) await this.setHeat(s, next.heat); };
    const setCool = async () => { if (next.cool !== now.cool) await this.setCool(s, next.cool); };
    if (next.heat > now.heat) { await setCool(); await setHeat(); } else { await setHeat(); await setCool(); }
  }

  /** The Auto range a batch asks for, or null when it changes nothing. */
  private rangeChange({ target, heat, cool }: Partial<Writes>): { now: Pair; next: Pair } | null {
    const s = this.scale;
    const { heatToTempCelsius: h, coolToTempCelsius: c } = this.device.state;
    if (s === null || h === null || c === null) return null;
    const now: Pair = { heat: s.snap(s.raw(h)), cool: s.snap(s.raw(c)) };
    const low = heat === undefined ? now.heat : s.from(heat);
    const high = cool === undefined ? now.cool : s.from(cool);
    const lowMoved = low !== now.heat;
    const highMoved = high !== now.cool;
    // Changed thresholds win over a target in the same batch.
    const wanted = lowMoved || highMoved || target === undefined ? null : s.raw(target);
    if (wanted === null && !lowMoved && !highMoved) return null;

    const gap = this.gap(s, now);
    let next: Pair;
    if (wanted === null) {
      if (high - low >= gap) next = { heat: low, cool: high };
      else if (!highMoved) next = place(low, gap, s);
      else if (!lowMoved) next = place(high - gap, gap, s);
      else next = place((low + high - gap) / 2, gap, s);
    } else {
      if (Math.abs(wanted - (now.heat + now.cool) / 2) < s.step / 2) return null;
      const width = Math.max(now.cool - now.heat, gap);
      next = place(wanted - width / 2, width, s);
    }
    return next.heat === now.heat && next.cool === now.cool ? null : { now, next };
  }

  /** Smallest distance between the heat and cool setpoints in Auto. */
  private gap(s: Scale, now: Pair): number {
    const deadband = this.device.state.deadband;
    // A reported pair closer than the deadband means the value is not a minimum distance here.
    if (!isNum(deadband) || deadband <= 0 || now.cool - now.heat < deadband) return 0;
    return deadband;
  }

  private setHeat(s: Scale, v: number): Promise<void> {
    return this.send('set heating temperature', this.device.setHeatToTempCelsius(s.celsius(v)));
  }

  private setCool(s: Scale, v: number): Promise<void> {
    return this.send('set cooling temperature', this.device.setCoolToTempCelsius(s.celsius(v)));
  }

  private async applyFan(b: Partial<Writes>): Promise<void> {
    const asked: [number, boolean][] = [];
    for (const [k, v] of Object.entries(b)) {
      if (k === 'fanOn') asked.push([Fan.ON, v === true]);
      if (k === 'fanCirculate') asked.push([Fan.CIRCULATE, v === true]);
    }
    const current = this.device.state.fanMode;
    const enabled = asked.reverse().find(([, on]) => on)?.[0];
    const next = enabled ?? (asked.some(([m, on]) => !on && m === current) ? Fan.AUTO : undefined);
    if (next !== undefined && next !== current) await this.send('set fan mode', this.device.setFanMode(next));
  }
}
