import type { Characteristic, CharacteristicProps, CharacteristicValue, HAP, PlatformAccessory, Service, WithUUID } from 'homebridge';
import type { ResponseInfo, VeSyncBaseDevice } from 'tsvesync';
import type { Config, Extra } from '../config';
import type { DeviceLink, LinkMember } from '../link';
import { type Log, errorMessage } from '../util/log';
import { firmwareVersion, identifier, sanitizeName } from '../util/name';
import { type Batch, WriteBatcher } from '../util/queue';
import { bounded, clamp, isNum, toBool } from '../util/values';

export type ServiceType = WithUUID<new (displayName?: string, subtype?: string) => Service>;
export type CharType = WithUUID<new () => Characteristic>;
export type Value = number | boolean | string;

export interface AccessoryHost {
  hap: HAP;
  config: Config;
  /** Ask Homebridge to save the accessory's context. */
  persist(accessory: PlatformAccessory): void;
  /** Coalescing window for writes, in ms. */
  writeWindowMs?: number;
  /** How long a write may take before HomeKit is answered anyway, in ms. */
  writeTimeoutMs?: number;
}

export interface CustomChar {
  name: string;
  uuid: string;
  format: 'float' | 'int' | 'uint8' | 'uint16' | 'uint32' | 'bool' | 'string';
  unit?: string;
  writable?: boolean;
  minValue?: number;
  maxValue?: number;
  minStep?: number;
}

export interface Binding<W> {
  /** Current value from cached device state. null or undefined means unknown. Never does I/O. */
  get?: () => Value | null | undefined;
  /** Contribute to the coalesced batch handled by `apply`. */
  write?: (value: CharacteristicValue) => Partial<W>;
  /** Independent command, run after `apply` in the same batch. */
  set?: (value: CharacteristicValue) => Promise<void>;
  /** Run this `set` before the other independent commands in its batch. */
  first?: boolean;
  props?: Partial<Pick<CharacteristicProps, 'minValue' | 'maxValue' | 'minStep' | 'validValues'>>;
  /**
   * What to report when `get` returns nothing. 'keep' (default) reuses the last known value,
   * 'unavailable' reports No Response for this characteristic, anything else is a fixed fallback.
   */
  unknown?: 'keep' | 'unavailable' | number | boolean;
}

interface Bound {
  char: Characteristic;
  get: () => Value | null | undefined;
  unknown: 'keep' | 'unavailable' | number | boolean;
  last: CharacteristicValue | null;
}

export class CommandError extends Error {}

/** The code with which the device itself refused a command, or null for any other outcome. */
export function refusalCode(r: ResponseInfo | null): number | null {
  if (!r || !r.deviceOnline || !isNum(r.code) || r.code === 0) return null;
  const body = r.responseData as { code?: unknown; result?: { code?: unknown } | null } | undefined;
  const inner = body?.result?.code;
  return Number(body?.code ?? 0) === 0 && isNum(inner) && inner !== 0 ? inner : null;
}

/** HAP gives up on a write after 9 seconds. VeSync reports a device timeout after about 7.5. */
export const WRITE_TIMEOUT_MS = 8500;

const TIMER_MIN = 60;
const TIMER_MAX = 43200;
const TIMER_DEFAULT = 3600;

/**
 * Base for all accessories. Subclasses declare services in `setup()` with `service()` and `bind()`.
 * Anything left over from the cache that `setup()` did not claim is removed.
 */
export abstract class BaseAccessory<D extends VeSyncBaseDevice = VeSyncBaseDevice, W extends object = Record<string, never>> implements LinkMember {
  readonly device: D;
  protected readonly hap: HAP;
  protected readonly C: HAP['Characteristic'];
  protected readonly S: HAP['Service'];
  protected readonly log: Log;
  protected readonly config: Config;
  protected primary: Service | null = null;

  private readonly batcher: WriteBatcher;
  private readonly claimed = new Map<Service, Set<string>>();
  private readonly bound: Bound[] = [];
  private readonly pollers: (() => Promise<void>)[] = [];
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly deadlines = new Set<NodeJS.Timeout>();
  private readonly holds = new Map<string, { value: unknown; until: number; read: () => unknown }>();
  private disposed = false;
  private ready = false;

  constructor(protected readonly host: AccessoryHost, readonly accessory: PlatformAccessory, protected readonly link: DeviceLink<D>) {
    this.device = link.device;
    this.hap = host.hap;
    this.C = host.hap.Characteristic;
    this.S = host.hap.Service;
    this.log = link.log;
    this.config = host.config;
    this.batcher = new WriteBatcher(link.queue, (b) => this.runBatch(b), host.writeWindowMs ?? 50);
  }

  /** Declare services and bindings. Runs once, after construction. */
  protected abstract setup(): void;

  /** Apply one coalesced batch of `write` values. Throw (via `cmd`) on failure. */
  protected async apply(_batch: Partial<W>): Promise<void> {}

  /** Suffix appended to the accessory name. */
  protected get nameSuffix(): string { return ''; }

  get name(): string { return sanitizeName(this.device.deviceName, this.nameSuffix); }
  get writing(): boolean { return this.batcher.busy; }

  /** Build services and start serving. */
  init(): this {
    this.setupInfo();
    this.setup();
    this.prune();
    this.ready = true;
    this.link.attach(this);
    this.refresh();
    return this;
  }

  dispose(): void {
    this.disposed = true;
    this.link.detach(this);
    this.batcher.close();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.deadlines) clearTimeout(t);
    this.deadlines.clear();
    guardAccessory(this.accessory, this.hap);
  }

  /** Push cached state to HomeKit. */
  refresh(): void {
    if (!this.ready || this.disposed) return;
    const up = this.link.available;
    for (const b of this.bound) {
      const v = up ? this.read(b) : null;
      if (v === null) b.char.updateValue(this.failure());
      else b.char.updateValue(v);
    }
  }

  async afterPoll(): Promise<void> {
    for (const [k, h] of this.holds) if (h.read() === h.value || Date.now() > h.until) this.holds.delete(k);
    let error: unknown = null;
    for (const p of this.pollers) {
      try { await p(); } catch (e) { error ??= e; }
    }
    if (error) throw error;
  }

  // ---- building services ----

  /** Whether an optional control is enabled. */
  protected extra(name: Extra, fallback = false): boolean {
    return this.config.extras[name] ?? fallback;
  }

  protected supports(capability: string): boolean {
    return this.device.supports(capability);
  }

  /**
   * Reuse or create a service. The first service claimed becomes the primary one.
   * Secondary services need a stable `subtype`; a cached service of the same type without
   * a subtype is adopted so existing automations survive.
   */
  protected service(type: ServiceType, name?: string, subtype?: string, opts: { link?: boolean } = {}): Service {
    const free = this.accessory.services.filter((s) => s.UUID === type.UUID && !this.claimed.has(s));
    const isPrimary = this.primary === null;
    const label = name ? sanitizeName(name) : this.name;
    let svc = free.find((s) => (s.subtype || undefined) === subtype)
      ?? free.find((s) => !s.subtype)
      ?? (name ? free.find((s) => s.displayName === name) : undefined)
      ?? (isPrimary && !subtype ? free[0] : undefined);
    if (!svc) svc = isPrimary && !name && !subtype ? this.accessory.addService(new type()) : this.accessory.addService(new type(label, subtype));
    this.claimed.set(svc, new Set());
    if (isPrimary) {
      this.primary = svc;
      svc.setPrimaryService(true);
    } else {
      if (svc.isPrimaryService) svc.setPrimaryService(false);
      if (opts.link) this.primary!.addLinkedService(svc);
    }
    if (name) svc.displayName = label;
    svc.getCharacteristic(this.C.Name).updateValue(label);
    return svc;
  }

  /** Attach handlers to a standard or custom characteristic. */
  protected bind(svc: Service, type: CharType | CustomChar, b: Binding<W>): Characteristic {
    const char = typeof type === 'function' ? this.standardChar(svc, type, b.props) : this.customChar(svc, type);
    this.claimed.get(svc)?.add(char.UUID);
    char.removeOnGet();
    char.removeOnSet();

    if (b.get) {
      const entry: Bound = { char, get: b.get, unknown: b.unknown ?? 'keep', last: char.value };
      this.bound.push(entry);
      char.onGet(() => {
        const v = this.link.available ? this.read(entry) : null;
        if (v === null) throw this.failure();
        return v;
      });
    } else revive(char);

    const { write, set } = b;
    if (write || set) {
      const key = `${svc.UUID}/${svc.subtype ?? ''}/${char.UUID}`;
      char.onSet(async (value) => {
        if (this.disposed || !this.link.available) throw this.failure();
        this.log.debug(`${svc.displayName || 'device'} ${char.displayName} -> ${String(value)}`);
        try {
          if (write) {
            const waits = Object.entries(write(value)).map(([k, v]) => this.batcher.set(k, v));
            await this.answer(Promise.all(waits));
          } else if (set) {
            await this.answer(this.batcher.command(key, () => set(value), b.first));
          }
        } catch (e) {
          throw e instanceof this.hap.HapStatusError ? e : this.failure();
        } finally {
          this.resync();
        }
      });
    }
    return char;
  }

  private standardChar(svc: Service, type: CharType, props: Binding<W>['props']): Characteristic {
    if (!svc.characteristics.some((c) => c.UUID === type.UUID) && !svc.optionalCharacteristics.some((c) => c.UUID === type.UUID)) {
      svc.addOptionalCharacteristic(new type());
    }
    const char = svc.getCharacteristic(type);
    // Cached characteristics carry the props of whichever plugin version created them.
    const def = new type().props;
    if (!['bool', 'string', 'data', 'tlv8'].includes(def.format)) {
      const want = {
        minValue: props?.minValue ?? def.minValue ?? null,
        maxValue: props?.maxValue ?? def.maxValue ?? null,
        minStep: props?.minStep ?? def.minStep ?? null,
        validValues: props?.validValues ?? def.validValues ?? null,
      };
      const cur = char.props;
      const same = (Object.keys(want) as (keyof typeof want)[]).every((k) => JSON.stringify(cur[k] ?? null) === JSON.stringify(want[k]));
      if (!same) {
        // Move the value into the new range first; HAP-NodeJS 0.x prints a notice otherwise.
        if (typeof char.value === 'number') char.value = normalize({ props: { ...cur, ...want } } as unknown as Characteristic, char.value);
        char.setProps(want);
      }
    }
    return char;
  }

  private customChar(svc: Service, def: CustomChar): Characteristic {
    const { Perms } = this.hap;
    const props: CharacteristicProps = {
      format: def.format as CharacteristicProps['format'],
      perms: def.writable ? [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] : [Perms.PAIRED_READ, Perms.NOTIFY],
    };
    if (def.unit) props.unit = def.unit as CharacteristicProps['unit'];
    if (def.minValue !== undefined) props.minValue = def.minValue;
    if (def.maxValue !== undefined) props.maxValue = def.maxValue;
    if (def.minStep !== undefined) props.minStep = def.minStep;
    const uuid = def.uuid.toUpperCase();
    const existing = svc.characteristics.find((c) => c.UUID.toUpperCase() === uuid);
    if (existing) {
      existing.setProps({ unit: null, minValue: null, maxValue: null, minStep: null, ...props });
      return existing;
    }
    return svc.addCharacteristic(new this.hap.Characteristic(def.name, uuid, props));
  }

  private setupInfo(): void {
    const info = this.accessory.getService(this.S.AccessoryInformation);
    if (!info) return;
    const d = this.device;
    info.getCharacteristic(this.C.Name).updateValue(this.name);
    info.getCharacteristic(this.C.Manufacturer).updateValue('VeSync');
    info.getCharacteristic(this.C.Model).updateValue(identifier(d.deviceType, d.config.modelName));
    info.getCharacteristic(this.C.SerialNumber).updateValue(identifier(d.uuid, d.cid, d.macId));
    this.updateFirmware();
  }

  /** Publish the device's firmware version. Returns whether the accessory changed. */
  updateFirmware(): boolean {
    const fw = this.disposed ? null : firmwareVersion(this.device.currentFirmVersion);
    const info = fw ? this.accessory.getService(this.S.AccessoryInformation) : undefined;
    if (!fw || !info) return false;
    const c = info.getCharacteristic(this.C.FirmwareRevision);
    if (c.value === fw) return false;
    c.updateValue(fw);
    return true;
  }

  private prune(): void {
    for (const svc of [...this.accessory.services]) {
      if (svc.UUID === this.S.AccessoryInformation.UUID) continue;
      const keep = this.claimed.get(svc);
      if (!keep) {
        this.log.debug(`Removing stale service ${svc.displayName || svc.constructor.name}${svc.subtype ? ` (${svc.subtype})` : ''}`);
        this.accessory.removeService(svc);
        continue;
      }
      const Ctor = svc.constructor as new () => Service;
      const required = new Set(Ctor === (this.hap.Service as unknown) ? [] : new Ctor().characteristics.map((c) => c.UUID));
      for (const c of [...svc.characteristics]) {
        if (keep.has(c.UUID) || c.UUID === this.C.Name.UUID) continue;
        if (required.has(c.UUID)) {
          c.removeOnGet();
          c.removeOnSet();
          revive(c);
        } else {
          svc.removeCharacteristic(c);
        }
      }
    }
  }

  // ---- reading ----

  private read(b: Bound): CharacteristicValue | null {
    let v: Value | null | undefined;
    try { v = b.get(); } catch (e) {
      this.log.error(`Failed to read ${b.char.displayName}: ${errorMessage(e)}`);
      v = null;
    }
    if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) {
      if (b.unknown === 'unavailable') return null;
      if (b.unknown !== 'keep') return normalize(b.char, b.unknown);
      return b.last === null ? null : normalize(b.char, b.last);
    }
    b.last = normalize(b.char, v);
    return b.last;
  }

  protected failure(): Error {
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  // ---- writing ----

  /** HAP stores the written value after the handler returns; correct it afterwards. */
  private resync(): void {
    this.later('resync', 0, () => { if (!this.link.writing) this.link.refresh(); });
  }

  /**
   * Wait for a batch, but not so long that HAP reports a timeout. A slow batch is acknowledged
   * and carries on; its outcome is pushed to HomeKit when it ends.
   */
  private async answer(done: Promise<unknown>): Promise<void> {
    let timer!: NodeJS.Timeout;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), this.host.writeTimeoutMs ?? WRITE_TIMEOUT_MS);
      timer.unref();
      this.deadlines.add(timer);
    });
    try {
      if (await Promise.race([done.then(() => false), late])) {
        this.log.debug('Command is taking long; answering HomeKit before it finishes');
        const ended = () => this.resync();
        done.then(ended, ended);
      }
    } finally {
      clearTimeout(timer);
      this.deadlines.delete(timer);
    }
  }

  private async runBatch(batch: Batch): Promise<void> {
    let error: unknown = null;
    try {
      if (batch.values.size) {
        await this.link.track(() => this.apply(Object.fromEntries(batch.values) as Partial<W>));
        this.link.lastWriteAt = Date.now();
      }
    } catch (e) {
      error = e;
      this.log.warn(errorMessage(e));
    }
    // Independent settings still apply after a power-off or a failed primary command.
    for (const fn of batch.commands.values()) {
      try {
        await this.link.track(fn);
        this.link.lastWriteAt = Date.now();
      } catch (e) {
        error ??= e;
        this.log.warn(errorMessage(e));
      }
    }
    this.link.refresh();
    if (error) throw error;
  }

  /** Await a device command and throw if it was rejected. */
  protected async cmd(what: string, command: Promise<boolean>): Promise<void> {
    let ok: boolean;
    try {
      ok = await command;
    } catch (e) {
      throw new CommandError(`Failed to ${what}: ${errorMessage(e)}`);
    }
    if (!ok) {
      const r = this.device.lastResponse;
      const why = r && r.code !== 0 ? `: ${r.message}${r.code !== null ? ` [${r.code}]` : ''}` : '';
      throw new CommandError(`Failed to ${what}${why}`);
    }
  }

  /** Send an explicit power command, even if cached state already matches. */
  protected async power(on: boolean): Promise<void> {
    const d = this.device as VeSyncBaseDevice & { toggleSwitch?: (on: boolean) => Promise<boolean> };
    if (!d.toggleSwitch) throw new CommandError('Device has no power control');
    await this.cmd(on ? 'turn on' : 'turn off', d.toggleSwitch(on));
  }

  /** Power on only if needed, before a command that implies it. */
  protected async ensureOn(): Promise<void> {
    if (!this.device.isOn) await this.power(true);
  }

  // ---- helpers ----

  /** Register an extra read that runs after each successful poll. */
  protected onPoll(fn: () => Promise<void>): void { this.pollers.push(fn); }

  /**
   * Keep values changed by commands for up to `ms` while status reads still return the old ones.
   * Call in `setup()` for devices whose status lags.
   */
  protected settleFor(ms: number): void { this.link.settleMs = Math.max(this.link.settleMs, ms); }

  /** Re-read device status shortly, e.g. when a command leaves part of the state unknown. */
  protected pollSoon(ms = 3000): void { this.link.pollLater(ms); }

  /** Run `fn` once after `ms`, replacing any earlier call with the same key. Cleared on dispose. */
  protected later(key: string, ms: number, fn: () => void): void {
    this.cancel(key);
    if (this.disposed) return;
    const t = setTimeout(() => {
      this.timers.delete(key);
      try { fn(); } catch (e) { this.log.error(errorMessage(e)); }
    }, Math.min(ms, 0x7fffffff));
    t.unref();
    this.timers.set(key, t);
  }

  protected cancel(key: string): void {
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.delete(key);
  }

  /**
   * For devices whose status lags: report `value` for up to `ms`, until a poll shows `read()`
   * matching it. Use `held(key, read())` in getters.
   */
  protected hold<T>(key: string, value: T, ms: number, read: () => T): void {
    if (ms <= 0) return this.release(key);
    this.holds.set(key, { value, until: Date.now() + ms, read });
    this.later(`hold:${key}`, ms + 10, () => this.refresh());
  }

  protected held<T>(key: string, reported: T): T {
    const h = this.holds.get(key);
    if (!h) return reported;
    if (Date.now() > h.until) {
      this.holds.delete(key);
      return reported;
    }
    return h.value as T;
  }

  protected release(key: string): void {
    this.holds.delete(key);
    this.cancel(`hold:${key}`);
  }

  /** Small values kept across restarts. */
  protected load<T>(key: string): T | undefined {
    return (this.accessory.context.saved as Record<string, T> | undefined)?.[key];
  }

  protected save(key: string, value: unknown): void {
    const saved = (this.accessory.context.saved ?? {}) as Record<string, unknown>;
    if (JSON.stringify(saved[key]) === JSON.stringify(value)) return;
    this.accessory.context.saved = { ...saved, [key]: value };
    this.host.persist(this.accessory);
  }

  // ---- common controls ----

  /** A secondary on/off switch. Pass `write` to join the batch or `set` for an independent command. */
  protected addSwitch(name: string, subtype: string, get: () => boolean | null | undefined,
    handler: { write: (on: boolean) => Partial<W> } | { set: (on: boolean) => Promise<void> }): Service {
    const svc = this.service(this.S.Switch, name, subtype);
    this.bind(svc, this.C.On, {
      get,
      ...('write' in handler ? { write: (v: CharacteristicValue) => handler.write(toBool(v)) } : { set: (v: CharacteristicValue) => handler.set(toBool(v)) }),
    });
    return svc;
  }

  protected addChildLock(svc: Service, get: () => boolean | null | undefined, set: (on: boolean) => Promise<boolean>): void {
    if (!this.supports('childLock')) return;
    this.bind(svc, this.C.LockPhysicalControls, {
      get: () => { const v = get(); return v === null || v === undefined ? null : Number(v); },
      set: (v) => this.cmd('set child lock', set(toBool(v))),
    });
  }

  /** Display switch. `status` is 'on' | 'off' | other. */
  protected addDisplay(status: () => string | null | undefined, set: (on: boolean) => Promise<boolean>, byDefault = false): void {
    if (!this.supports('display') || !this.extra('display', byDefault)) return;
    this.addSwitch('Display', 'display', () => status() === 'on', { set: (on) => this.cmd('set display', set(on)) });
  }

  /** Linked FilterMaintenance service. */
  protected addFilter(life: () => number | null | undefined, opts: { name?: string; subtype?: string; threshold?: number; reset?: () => Promise<boolean> } = {}): Service {
    const svc = this.service(this.S.FilterMaintenance, opts.name ?? 'Filter', opts.subtype ?? 'filter', { link: true });
    const threshold = opts.threshold ?? 10;
    const value = () => bounded(life(), 0, 100);
    this.bind(svc, this.C.FilterChangeIndication, { get: () => { const v = value(); return v === null ? null : v < threshold ? 1 : 0; } });
    this.bind(svc, this.C.FilterLifeLevel, { get: value });
    const reset = opts.reset;
    if (reset && this.supports('resetFilter') && this.extra('resetFilter')) {
      this.bind(svc, this.C.ResetFilterIndication, { set: async () => { await this.cmd('reset filter', reset()); this.pollSoon(); } });
    }
    return svc;
  }

  protected addTemperature(celsius: () => number | null | undefined): Service {
    const svc = this.service(this.S.TemperatureSensor, 'Temperature', 'temperature');
    this.bind(svc, this.C.CurrentTemperature, {
      get: () => { const v = celsius(); return isNum(v) && v >= -50 && v <= 100 ? Math.round(v * 10) / 10 : null; },
      props: { minValue: -50, maxValue: 100, minStep: 0.1 },
      unknown: 'unavailable',
    });
    return svc;
  }

  protected addHumidity(percent: () => number | null | undefined): Service {
    const svc = this.service(this.S.HumiditySensor, 'Humidity', 'humidity');
    this.bind(svc, this.C.CurrentRelativeHumidity, { get: () => bounded(percent(), 0, 100), unknown: 'unavailable' });
    return svc;
  }

  /**
   * Countdown timer as a switch. Controllers such as Eve can also set the duration.
   * Runs after the primary command so a scene that powers on and arms a timer works.
   * `action` overrides what the timer does when it ends, which by default flips the driver's power state.
   */
  protected addTimer(byDefault = false, action?: () => string): void {
    if (!this.supports('timer') || !this.extra('timer', byDefault)) return;
    const d = this.device;
    const remaining = () => (d.state.timer?.running ? d.state.timer.timeRemaining : 0);
    const duration = () => {
      const v = this.load<number>('timerDuration') ?? (this.accessory.context.fanTimerDuration as number | undefined);
      return isNum(v) && v >= TIMER_MIN && v <= TIMER_MAX ? Math.round(v) : TIMER_DEFAULT;
    };
    const arm = async (seconds: number) => {
      if (remaining() > 0) await this.cmd('clear timer', d.clearTimer());
      await this.cmd('set timer', action ? d.setTimer(seconds, action()) : d.setTimer(seconds));
    };
    const svc = this.addSwitch('Timer', 'timer', () => {
      const left = remaining();
      if (left > 0) this.later('timer-expiry', (left + 1) * 1000, () => { this.link.refresh(); this.pollSoon(2000); });
      else this.cancel('timer-expiry');
      return left > 0;
    }, {
      set: async (on) => {
        if (on) { if (remaining() <= 0) await arm(duration()); }
        else if (remaining() > 0) await this.cmd('clear timer', d.clearTimer());
      },
    });
    this.bind(svc, this.C.SetDuration, {
      get: duration,
      first: true,
      props: { minValue: TIMER_MIN, maxValue: TIMER_MAX, minStep: 1 },
      set: async (v) => {
        const seconds = clamp(Math.round(Number(v)), TIMER_MIN, TIMER_MAX);
        if (remaining() > 0 && d.state.timer?.timerDuration !== seconds && duration() !== seconds) await arm(seconds);
        this.save('timerDuration', seconds);
      },
    });
    this.bind(svc, this.C.RemainingDuration, { get: () => Math.min(remaining(), TIMER_MAX), props: { minValue: 0, maxValue: TIMER_MAX, minStep: 1 } });
    this.onPoll(async () => { await d.refreshTimer(); });
  }
}

/** Drop a No Response status left behind by an earlier guard. */
function revive(c: Characteristic): void {
  if (c.value !== null && (c.props.perms as string[]).includes('pr')) c.updateValue(c.value);
}

const LIMITS: Record<string, [number, number]> = {
  int: [-(2 ** 31), 2 ** 31 - 1], uint8: [0, 255], uint16: [0, 65535], uint32: [0, 2 ** 32 - 1],
};

/** Fit a value to the characteristic's constraints so HAP never has to warn. */
export function normalize(char: Characteristic, v: CharacteristicValue): CharacteristicValue {
  const p = char.props;
  if (p.format === 'bool') return toBool(v);
  if (typeof v === 'string') return p.format === 'string' ? v.slice(0, p.maxLen ?? 64) : v;
  let n = Number(v);
  if (p.validValues?.length && !p.validValues.includes(n)) return p.validValues[0];
  const [lo, hi] = LIMITS[p.format] ?? [-Infinity, Infinity];
  const min = p.minValue ?? lo;
  const max = p.maxValue ?? hi;
  n = clamp(n, min, max);
  const step = p.minStep ?? (p.format === 'float' ? 0 : 1);
  if (step > 0) {
    const base = p.minValue ?? 0;
    let k = Math.round((n - base) / step);
    if (base + k * step > max + 1e-9) k--;
    n = Number((base + k * step).toFixed(6));
  }
  return n;
}

/** Make every control on an accessory without a live handler report No Response. */
export function guardAccessory(accessory: PlatformAccessory, hap: HAP): void {
  const fail = () => { throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE); };
  for (const svc of accessory.services) {
    if (svc.UUID === hap.Service.AccessoryInformation.UUID) continue;
    for (const c of svc.characteristics) {
      if (c.UUID === hap.Characteristic.Name.UUID || c.UUID === hap.Characteristic.ConfiguredName.UUID) continue;
      const perms = c.props.perms as string[];
      if (perms.includes('pr')) c.onGet(fail);
      if (perms.includes('pw')) c.onSet(fail);
    }
  }
}
