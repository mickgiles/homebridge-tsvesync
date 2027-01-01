import type { API, HAP, PlatformAccessory } from 'homebridge';
import type { UnsupportedDevice, VeSyncBaseDevice } from 'tsvesync';
import { type AccessoryHost, type AccessorySpec, type BaseAccessory, guardAccessory } from './accessories';
import { type Config, type DeviceIdentity, deviceKey, exclusionReason } from './config';
import { DeviceLink } from './link';
import { isLoginError, isTokenError, rateLimitOf } from './platform-client';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { type Log, errorMessage, prefixedLog } from './util/log';
import { sanitizeName } from './util/name';

export type AccessoryFactory = (device: VeSyncBaseDevice, hap: HAP, config: Config) => AccessorySpec[];

const AQ = '-AQ';
const DAY_MS = 86_400_000;

/** A discovered device and the accessories built on it. */
export interface Tracked {
  key: string;
  link: DeviceLink;
  /** Live handlers by accessory UUID. */
  handlers: Map<string, BaseAccessory>;
  missing: boolean;
}

type Context = Record<string, unknown>;
const isDict = (v: unknown): v is Context => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function identityOf(d: VeSyncBaseDevice): Required<DeviceIdentity> {
  return {
    cid: d.cid, uuid: d.uuid ?? null, subDeviceNo: d.subDeviceNo ?? null, deviceName: d.deviceName,
    deviceType: d.deviceType, configModule: d.configModule, productType: d.productType,
  };
}

function sameIdentity(a: unknown, b: Required<DeviceIdentity>): boolean {
  if (!isDict(a)) return false;
  const keys = Object.keys(b) as (keyof DeviceIdentity)[];
  return Object.keys(a).length === keys.length && keys.every((k) => a[k] === b[k]);
}

/** Shape of an accessory's services, to notice when setup changed a restored one. */
const layout = (a: PlatformAccessory): string =>
  a.services.map((s) => `${s.UUID}/${s.subtype ?? ''}:${s.characteristics.map((c) => c.UUID).join(',')}`).join('|');

/** Keeps Homebridge accessories in step with the devices on the account. */
export class AccessoryRegistry {
  private readonly known = new Map<string, PlatformAccessory>();
  private readonly tracked = new Map<string, Tracked>();
  private readonly warnedMissing = new Set<string>();
  private readonly reported = new Set<string>();

  private added: PlatformAccessory[] = [];
  private removed: PlatformAccessory[] = [];
  private readonly dirty = new Set<PlatformAccessory>();
  private batching = false;
  private flushQueued = false;
  private closed = false;

  private readonly hap: HAP;
  private readonly host: AccessoryHost;

  constructor(
    private readonly api: API,
    private readonly config: Config,
    private readonly log: Log,
    private readonly factory: AccessoryFactory,
    private readonly now: () => number,
    writeWindowMs?: number,
  ) {
    this.hap = api.hap;
    this.host = { hap: this.hap, config, persist: (a) => this.persist(a), ...(writeWindowMs === undefined ? {} : { writeWindowMs }) };
  }

  /** Devices currently on the account and exposed. */
  get active(): Tracked[] {
    return [...this.tracked.values()].filter((t) => !t.missing);
  }

  find(key: string): Tracked | undefined { return this.tracked.get(key); }

  private uuid(key: string, suffix = ''): string { return this.hap.uuid.generate(key + suffix); }

  private once(id: string, level: 'info' | 'warn' | 'error', message: string): void {
    if (this.reported.has(id)) { this.log.debug(message); return; }
    this.reported.add(id);
    this.log[level](message);
  }

  private attempt(what: string, fn: () => void): void {
    try { fn(); } catch (e) { this.log.error(`${what}: ${errorMessage(e)}`); }
  }

  // ---- cache ----

  /** Take over an accessory restored by Homebridge. It reports No Response until its device is found. */
  restore(a: PlatformAccessory): void {
    this.known.set(a.UUID, a);
    this.attempt(`Failed to restore accessory ${a.displayName}`, () => {
      if (!isDict(a.context)) a.context = {};
      guardAccessory(a, this.hap);
      this.log.info(`Loading accessory from cache: ${a.displayName}`);
      const name = sanitizeName(a.displayName);
      if (name !== a.displayName) {
        this.log.info(`Sanitizing cached accessory name "${a.displayName}" -> "${name}"`);
        a.displayName = name;
        a.getService(this.hap.Service.AccessoryInformation)?.getCharacteristic(this.hap.Characteristic.Name).updateValue(name);
        this.dirty.add(a);
      }
    });
  }

  /** Remove cached accessories excluded by id. Works before, and without, a login. */
  removeExcluded(): void {
    if (!this.config.exclude.id.length) return;
    const byId = { type: [], model: [], name: [], namePattern: [], id: this.config.exclude.id };
    for (const a of [...this.known.values()]) {
      const id = this.stored(a);
      if (id && exclusionReason(byId, id)) this.remove(a, 'excluded by id');
    }
  }

  /** Identity saved with an accessory, in 1.x or 2.x form. */
  private stored(a: PlatformAccessory): DeviceIdentity | null {
    const d: unknown = a.context.device;
    if (!isDict(d) || typeof d.cid !== 'string' || !d.cid) return null;
    let sub = typeof d.subDeviceNo === 'number' ? d.subDeviceNo : null;
    if (sub === null && !('subDeviceNo' in d)) {
      // 1.x did not save the socket number of multi-socket plugs.
      for (let n = 1; n <= 8 && sub === null; n++) if (this.uuid(`${d.cid}_${n}`) === a.UUID) sub = n;
    }
    return {
      cid: d.cid, uuid: str(d.uuid) ?? null, subDeviceNo: sub, deviceName: str(d.deviceName) ?? a.displayName,
      deviceType: str(d.deviceType), configModule: str(d.configModule) ?? null, productType: str(d.productType),
    };
  }

  /** Key of the device an accessory belongs to. */
  private ownerOf(a: PlatformAccessory): string {
    const id = this.stored(a);
    return id ? deviceKey(id) : a.UUID;
  }

  /** Known accessories that belong to a device. */
  private ownedBy(key: string): PlatformAccessory[] {
    const main = this.uuid(key);
    const aq = this.uuid(key, AQ);
    return [...this.known.values()].filter((a) =>
      a.UUID === main || a.UUID === aq || a.context.parentUUID === main || this.ownerOf(a) === key);
  }

  // ---- persistence ----

  private persist(a: PlatformAccessory): void {
    if (this.closed || this.known.get(a.UUID) !== a || this.added.includes(a)) return;
    this.dirty.add(a);
    if (this.batching || this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      if (!this.batching) this.flush();
    });
  }

  /** Hold cache writes until `flush()`. */
  begin(): void { this.batching = true; }

  flush(): void {
    this.batching = false;
    const added = this.added;
    const removed = this.removed;
    const dirty = [...this.dirty].filter((a) => this.known.get(a.UUID) === a && !added.includes(a));
    this.added = [];
    this.removed = [];
    this.dirty.clear();
    if (this.closed) return;
    if (removed.length) this.attempt('Failed to remove accessories', () => this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, removed));
    if (added.length) this.attempt('Failed to register accessories', () => this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added));
    if (dirty.length) this.attempt('Failed to save accessories', () => this.api.updatePlatformAccessories(dirty));
  }

  private remove(a: PlatformAccessory, reason: string): void {
    this.log.info(`Removing accessory ${a.displayName} (${reason})`);
    this.known.delete(a.UUID);
    this.dirty.delete(a);
    this.warnedMissing.delete(a.UUID);
    for (const t of this.tracked.values()) {
      const h = t.handlers.get(a.UUID);
      if (h) {
        t.handlers.delete(a.UUID);
        this.attempt(`Failed to stop accessory ${a.displayName}`, () => h.dispose());
      }
    }
    this.removed.push(a);
  }

  // ---- reconcile ----

  /** Match a fresh device list against known accessories. Returns the devices to poll. */
  reconcile(devices: Iterable<VeSyncBaseDevice>, unsupported: readonly UnsupportedDevice[] = []): Tracked[] {
    const present = new Set<string>();
    const active: Tracked[] = [];
    for (const d of devices) {
      const key = deviceKey(d);
      try {
        const t = this.match(key, d);
        if (t === undefined) continue;
        present.add(key);
        if (t) active.push(t);
      } catch (e) {
        present.add(key);
        this.once(`match:${key}`, 'error', `Failed to set up device ${d.deviceName}: ${errorMessage(e)}`);
      }
    }
    for (const u of unsupported) {
      if (exclusionReason(this.config.exclude, { cid: '', deviceName: u.deviceName, deviceType: u.deviceType, configModule: u.configModule })) continue;
      this.once(`unsupported:${u.deviceType}|${u.deviceName}`, 'info', `Skipping unsupported VeSync device "${u.deviceName}" (${u.deviceType})`);
    }
    this.handleMissing(present);
    return active;
  }

  /** A tracked device, null when excluded, undefined when it cannot be exposed. */
  private match(key: string, d: VeSyncBaseDevice): Tracked | null | undefined {
    const identity = identityOf(d);
    const reason = exclusionReason(this.config.exclude, identity);
    if (reason) {
      this.once(`excluded:${key}`, 'info', `Excluding ${d.deviceName} (${reason})`);
      for (const a of this.ownedBy(key)) this.remove(a, `excluded by ${reason}`);
      this.drop(key);
      return null;
    }
    let t = this.tracked.get(key);
    if (!t && !this.factory(d, this.hap, this.config).length) {
      this.once(`unsupported:${key}`, 'info', `Skipping "${d.deviceName}" (${d.deviceType}): ${d.productType} devices are not supported in HomeKit`);
      return undefined;
    }
    if (t && t.link.device !== d) {
      this.log.debug(`${d.deviceName} came back as a new device instance; rebuilding its handlers`);
      this.drop(key);
      t = undefined;
    }
    if (!t) {
      t = { key, link: new DeviceLink(d, prefixedLog(this.log, () => d.deviceName || key)), handlers: new Map(), missing: false };
      this.tracked.set(key, t);
    }
    t.missing = false;
    t.link.setReachable(true);

    let back = false;
    for (const a of this.ownedBy(key)) {
      if (this.warnedMissing.delete(a.UUID)) back = true;
      if ('missingSince' in a.context) {
        delete a.context.missingSince;
        this.dirty.add(a);
        back = true;
      }
    }
    if (back) this.log.info(`${d.deviceName} is back in the VeSync device list`);
    return t;
  }

  private handleMissing(present: Set<string>): void {
    for (const t of this.tracked.values()) {
      if (present.has(t.key) || t.missing) continue;
      t.missing = true;
      this.attempt(`Failed to update ${t.link.device.deviceName}`, () => t.link.setReachable(false));
    }
    const owned = new Set<string>();
    for (const key of present) for (const a of this.ownedBy(key)) owned.add(a.UUID);

    const groups = new Map<string, PlatformAccessory[]>();
    for (const a of this.known.values()) {
      if (owned.has(a.UUID)) continue;
      const key = this.ownerOf(a);
      groups.set(key, [...(groups.get(key) ?? []), a]);
    }
    for (const [key, group] of groups) {
      this.attempt(`Failed to handle missing accessory ${group[0].displayName}`, () => this.handleMissingGroup(key, group));
    }
  }

  private handleMissingGroup(key: string, group: PlatformAccessory[]): void {
    const main = group.find((a) => !a.context.isAQSensor) ?? group[0];
    const id = this.stored(main);
    const reason = id ? exclusionReason(this.config.exclude, id) : null;
    if (reason) {
      for (const a of group) this.remove(a, `excluded by ${reason}`);
      this.drop(key);
      return;
    }

    const days = this.config.removeMissingAfterDays;
    const now = this.now();
    let since = now;
    for (const a of group) {
      const saved = a.context.missingSince;
      if (days > 0) {
        if (typeof saved === 'number' && Number.isFinite(saved) && saved <= now) since = Math.min(since, saved);
        else {
          a.context.missingSince = now;
          this.dirty.add(a);
        }
      } else if (saved !== undefined) {
        delete a.context.missingSince;
        this.dirty.add(a);
      }
    }
    if (days > 0 && now - since >= days * DAY_MS) {
      for (const a of group) this.remove(a, `missing from the VeSync account for more than ${days} day${days === 1 ? '' : 's'}`);
      this.drop(key);
      return;
    }

    if (group.every((a) => this.warnedMissing.has(a.UUID))) return;
    for (const a of group) this.warnedMissing.add(a.UUID);
    const who = id ? `"${main.displayName}" (cid ${id.cid})` : `"${main.displayName}"`;
    const keep = days > 0
      ? `It will be removed after ${days} day${days === 1 ? '' : 's'} (removeMissingAfterDays).`
      : 'Keeping it to preserve HomeKit automations; it will recover when the device comes back.';
    const how = id
      ? ` To remove it now, add "${key}" to exclude.id in the plugin configuration and restart Homebridge.`
      : ' To remove it, clear it from the Homebridge accessory cache.';
    this.log.warn(`Accessory ${who} is missing from the VeSync device list. ${keep}${how}`);
  }

  // ---- building ----

  /**
   * Create, restore or refresh the handlers of a device that was just polled.
   * Resolves with a rate limit, login or token error that concerns the whole cycle, if one occurred.
   */
  async build(t: Tracked, polled: boolean): Promise<unknown> {
    const d = t.link.device;
    let specs: AccessorySpec[];
    try {
      specs = this.factory(d, this.hap, this.config);
    } catch (e) {
      this.once(`factory:${t.key}`, 'error', `Failed to set up device ${d.deviceName}: ${errorMessage(e)}`);
      return null;
    }
    const identity = identityOf(d);
    const parent = this.uuid(t.key);
    const fresh: BaseAccessory[] = [];

    for (const spec of specs) {
      const existing = this.known.get(spec.uuid);
      try {
        if (existing && t.handlers.has(spec.uuid)) {
          this.store(existing, identity, spec, parent);
          continue;
        }
        const a = existing ?? new this.api.platformAccessory(spec.name, spec.uuid, spec.category);
        const before = existing ? layout(a) : '';
        // A new accessory gets its identity up front; a restored one keeps its old context
        // during setup so handlers can migrate 1.x values.
        if (!existing) this.store(a, identity, spec, parent);
        const handler = spec.create(this.host, a, t.link);
        t.handlers.set(spec.uuid, handler);
        fresh.push(handler);
        if (existing) {
          this.log.debug(`Restoring existing accessory from cache: ${spec.name}`);
          this.store(a, identity, spec, parent);
          if (layout(a) !== before) this.dirty.add(a);
        } else {
          this.log.info(`Adding new accessory: ${spec.name} (${d.deviceType}, cid ${d.cid})`);
          this.known.set(a.UUID, a);
          this.added.push(a);
        }
      } catch (e) {
        this.once(`build:${spec.uuid}`, 'error', `Failed to create accessory ${spec.name}: ${errorMessage(e)}`);
        if (existing) this.attempt(`Failed to guard accessory ${spec.name}`, () => guardAccessory(existing, this.hap));
      }
    }

    // Without data, a decision that depends on device state may be premature.
    if (polled || d.lastSuccessTs !== null || !this.config.separateAirQuality) {
      const wanted = new Set(specs.map((s) => s.uuid));
      for (const a of this.ownedBy(t.key)) {
        if (wanted.has(a.UUID) || a.UUID === parent) continue;
        this.attempt(`Failed to remove accessory ${a.displayName}`, () => this.remove(a, 'separate air quality sensor is no longer used'));
      }
    }

    if (!polled || !fresh.length) return null;
    try {
      await t.link.queue.run(async () => {
        for (const h of fresh) {
          if (this.closed) return;
          try { await h.afterPoll(); } catch (e) {
            if (rateLimitOf(e) || isLoginError(e) || isTokenError(e)) throw e;
            t.link.log.debug(`Extra status read failed: ${errorMessage(e)}`);
          }
        }
      });
    } catch (e) {
      return e;
    } finally {
      if (!this.closed) this.attempt(`Failed to refresh ${d.deviceName}`, () => t.link.refresh());
    }
    return null;
  }

  private store(a: PlatformAccessory, identity: Required<DeviceIdentity>, spec: AccessorySpec, parent: string): void {
    const c = a.context as Context;
    let changed = false;
    if (!sameIdentity(c.device, identity)) {
      const old = isDict(c.device) ? str(c.device.deviceName) : undefined;
      if (old !== undefined && old.trim() !== identity.deviceName.trim()) a.displayName = spec.name;
      c.device = { ...identity };
      changed = true;
    }
    if (spec.suffix === AQ && (c.isAQSensor !== true || c.parentUUID !== parent)) {
      c.isAQSensor = true;
      c.parentUUID = parent;
      changed = true;
    }
    if (changed && this.known.get(a.UUID) === a) this.dirty.add(a);
  }

  /** Publish firmware versions learned after the accessories were built. */
  updateFirmware(): void {
    this.begin();
    try {
      for (const t of this.active) {
        for (const h of t.handlers.values()) {
          this.attempt(`Failed to update ${t.link.device.deviceName}`, () => { if (h.updateFirmware()) this.persist(h.accessory); });
        }
      }
    } finally {
      this.flush();
    }
  }

  // ---- availability ----

  /** Show every device as unreachable until the next successful discovery. */
  markUnreachable(): void {
    for (const t of this.active) this.attempt(`Failed to update ${t.link.device.deviceName}`, () => t.link.setReachable(false));
  }

  recordFailure(): void {
    for (const t of this.active) this.attempt(`Failed to update ${t.link.device.deviceName}`, () => t.link.recordFailure());
  }

  private teardown(t: Tracked): void {
    for (const h of t.handlers.values()) this.attempt(`Failed to stop accessory ${t.link.device.deviceName}`, () => h.dispose());
    t.handlers.clear();
    t.link.close();
  }

  private drop(key: string): void {
    const t = this.tracked.get(key);
    if (!t) return;
    this.tracked.delete(key);
    this.teardown(t);
  }

  close(): void {
    this.closed = true;
    for (const key of [...this.tracked.keys()]) this.drop(key);
    this.added = [];
    this.removed = [];
    this.dirty.clear();
  }
}
