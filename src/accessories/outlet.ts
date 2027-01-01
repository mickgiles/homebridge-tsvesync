import type { Service } from 'homebridge';
import { DeviceStatus, NightlightModes, type VeSyncOutlet, isNightlightOn, isOnStatus } from 'tsvesync';
import { isNum, toBool } from '../util/values';
import { BaseAccessory, type CustomChar } from './base';

interface Writes { on: boolean }

/** Watts above which a switched-on outlet counts as in use. */
const IN_USE_WATTS = 0.5;

type Reading = 'power' | 'energy' | 'voltage' | 'current';

const eve = (key: Reading, id: string, name: string, unit: string, maxValue: number, decimals: number) => {
  const def: CustomChar = { name, uuid: `E863F${id}-079E-48FF-8F27-9C2605A29F52`, format: 'float', unit, minValue: 0, maxValue };
  return { key, def, decimals };
};

/** Eve Energy characteristics, understood by the Eve app and others. Rounded here because HAP's minStep adds float noise. */
const READINGS = [
  eve('power', '10D', 'Consumption', 'W', 10000, 1),
  eve('energy', '10C', 'Total Consumption', 'kWh', 1000000, 3),
  eve('voltage', '10A', 'Voltage', 'V', 500, 1),
  eve('current', '126', 'Electric Current', 'A', 100, 2),
];

/** A drop below this share of the last reading means the outlet's counter started over. Smaller dips are noise. */
const RESET_RATIO = 0.9;
/** Drops floating point noise from repeated additions. */
const kwh = (v: number): number => Number(v.toFixed(6));

/** Accumulated energy and the last counter reading it includes, in kWh. */
interface EnergyTotal { total: number; last: number }

const isEnergy = (v: unknown): v is number => isNum(v) && v >= 0;

function loadTotal(saved: unknown): EnergyTotal | null {
  const s = saved as Partial<EnergyTotal> | null | undefined;
  return s && isEnergy(s.total) && isEnergy(s.last) ? { total: s.total, last: s.last } : null;
}

/**
 * Outlets report energy since they were switched on or since midnight. Add up what that counter
 * gains, so the total never goes down. After a reset the whole new reading counts.
 */
function accumulate(prev: EnergyTotal | null, reading: number): EnergyTotal {
  if (!prev) return { total: kwh(reading), last: reading };
  if (reading >= prev.last) return { total: kwh(prev.total + (reading - prev.last)), last: reading };
  if (reading < prev.last * RESET_RATIO) return { total: kwh(prev.total + reading), last: reading };
  return prev;
}

/** Smart outlets and plugs. Each socket of a multi-socket plug is its own accessory. */
export class OutletAccessory extends BaseAccessory<VeSyncOutlet, Writes> {
  /** Whether this accessory exposes energy readings. */
  private metered = false;
  private sensesLoad = false;
  private energy: EnergyTotal | null = null;
  /** True between a power change and the next status read, while the cached draw is out of date. */
  private stale = false;

  private get on(): boolean | null {
    const s = this.device.state.deviceStatus;
    return isOnStatus(s) ? true : s === DeviceStatus.OFF ? false : null;
  }

  private reading(key: Reading): number | null {
    const v = this.device.state[key];
    return isNum(v) ? v : null;
  }

  private get inUse(): boolean | null {
    const on = this.on;
    if (!on) return on;
    const watts = this.sensesLoad && !this.stale ? this.reading('power') : null;
    return watts === null ? true : watts > IN_USE_WATTS;
  }

  protected setup(): void {
    // Sockets of a multi-socket plug are numbered from 1 and share one meter, shown on the first.
    const socket = this.device.subDeviceNo ?? 0;
    this.metered = this.supports('energy') && this.extra('energy') && socket <= 1;
    this.sensesLoad = this.metered && socket <= 0;
    const svc = this.service(this.S.Outlet);
    this.bind(svc, this.C.On, { get: () => this.on, write: (v) => ({ on: toBool(v) }) });
    this.bind(svc, this.C.OutletInUse, { get: () => this.inUse });
    if (this.metered) {
      this.energy = loadTotal(this.load('energy'));
      // Saving waits for the first poll, when the accessory is registered.
      this.countEnergy();
      this.onPoll(async () => {
        this.stale = false;
        this.countEnergy();
        if (this.energy) this.save('energy', this.energy);
      });
      this.addReadings(svc);
    }
    if (this.supports('nightlight') && this.extra('nightlight')) this.addNightlight();
    this.addTimer();
  }

  private countEnergy(): void {
    const v = this.device.state.energy;
    if (isEnergy(v) && this.device.isOnline) this.energy = accumulate(this.energy, v);
  }

  /** The value to show: the accumulated total for energy, the current reading otherwise. */
  private shown(key: Reading): number | null {
    return key === 'energy' ? this.energy?.total ?? null : this.reading(key);
  }

  /**
   * Expose each reading once the outlet reports it. Handlers may be built before the first
   * successful status read, so later polls can add more. Readings exposed before are kept.
   */
  private addReadings(svc: Service): void {
    const cached = new Set(svc.characteristics.map((c) => c.UUID.toUpperCase()));
    let pending = READINGS;
    const add = (): boolean => {
      const before = pending.length;
      pending = pending.filter(({ key, def, decimals }) => {
        if (this.shown(key) === null && !cached.has(def.uuid)) return true;
        this.bind(svc, def, { get: () => { const v = this.shown(key); return v === null ? null : Number(v.toFixed(decimals)); } });
        return false;
      });
      return pending.length < before;
    };
    add();
    if (pending.length) this.onPoll(async () => { if (add()) this.host.persist(this.accessory); });
  }

  private addNightlight(): void {
    const d = this.device;
    const modes = d.nightlightModes;
    const onMode = modes.includes(NightlightModes.ON) ? NightlightModes.ON : modes.find((m) => isNightlightOn(m));
    if (onMode === undefined || !modes.includes(NightlightModes.OFF)) return;
    const svc = this.service(this.S.Lightbulb, 'Night Light', 'night-light');
    this.bind(svc, this.C.On, {
      get: () => {
        const s = d.state.nightlightStatus;
        return isNightlightOn(s) ? true : s === NightlightModes.OFF ? false : null;
      },
      set: (v) => this.cmd('set night light', d.setNightlightState(toBool(v) ? onMode : NightlightModes.OFF)),
    });
  }

  protected override async apply({ on }: Partial<Writes>): Promise<void> {
    if (on === undefined) return;
    const before = this.on;
    await this.power(on);
    if (this.metered && before !== on) {
      this.stale = true;
      this.pollSoon();
    }
  }
}
