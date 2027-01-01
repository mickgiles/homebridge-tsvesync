// Helpers shared by the end-to-end tests in this directory.
import assert from 'node:assert/strict';
import { join, sep } from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { format } from 'node:util';
import type { Characteristic, PlatformAccessory, Service } from 'homebridge';
import { DEVICE_TYPES, EXTRAS, deviceKey } from '../../src/config';
import type { DeviceLink } from '../../src/link';
import {
  AuthCloud, C, type Call, type CloudDevice, Controller, FIXTURES, Harness, type HarnessOptions, type Json, NO_RESPONSE,
  ROOT, S, deferred, hap, models, reply,
} from '../helpers/platform';

export * from '../helpers/platform';

/** Every fixture model the plugin exposes to HomeKit. */
export const SUPPORTED = models().filter((m) => (DEVICE_TYPES as readonly string[]).includes(FIXTURES[m].family));
export const UNSUPPORTED = models().filter((m) => !SUPPORTED.includes(m));

/** Every optional control, including the filter reset that `extras: true` leaves out. */
export const ALL_EXTRAS: Json = Object.fromEntries(Object.keys(EXTRAS).map((k) => [k, true]));

export const LAYOUTS: [string, Json][] = [
  ['default', {}],
  ['all extras', { extras: ALL_EXTRAS }],
  ['embedded air quality', { separateAirQuality: false }],
  ['embedded air quality with all extras', { separateAirQuality: false, extras: ALL_EXTRAS }],
];

/** One model per driver class. */
export const PER_DRIVER = SUPPORTED.filter((m, i) => SUPPORTED.findIndex((o) => FIXTURES[o].className === FIXTURES[m].className) === i);

export const FIRMWARE_PATH = '/cloud/v2/deviceManaged/getFirmwareUpdateInfoList';

/** A fake account that also answers firmware queries, which belong to no single device. */
export function emptyAccount(): AuthCloud {
  const cloud = new AuthCloud();
  cloud.routes.set(FIRMWARE_PATH, () => reply(0, 'request success', {
    cidFwInfoList: [...new Set(cloud.devices.map((d) => d.cid))].map((deviceCid) => ({
      deviceCid, deviceName: deviceCid, code: 0, msg: null, firmUpdateInfos: [{ currentVersion: '1.2.3', latestVersion: '1.2.3', isMainFw: true }],
    })),
  }));
  return cloud;
}

export function account(list: readonly string[] = SUPPORTED): AuthCloud {
  const cloud = emptyAccount();
  for (const m of list) cloud.add(m);
  return cloud;
}

// ---- guards ----

// Unhandled rejections fail the running test through node:test itself.
const started: Harness[] = [];
const printed: string[] = [];
const saved = { warn: console.warn, error: console.error, log: console.log };

beforeEach(() => {
  printed.length = 0;
  // HAP prints some warnings, such as invalid names, instead of emitting them.
  for (const k of ['warn', 'error', 'log'] as const) {
    console[k] = (...args: unknown[]) => {
      const line = format(...args);
      if (!line.startsWith('[debug]') && !line.startsWith('[info]') && /HAP-NodeJS|characteristic|Characteristic/.test(line)) printed.push(line);
      else saved[k](...args);
    };
  }
});

afterEach(async () => {
  Object.assign(console, saved);
  await turn();
  const warnings = [...started.splice(0).flatMap((h) => h.warnings), ...printed.splice(0)];
  assert.deepEqual(warnings, [], 'HAP warnings');
});

/** Build a platform whose HAP warnings fail the test. */
export function platform(opts: HarnessOptions = {}): Harness {
  const h = new Harness(opts);
  started.push(h);
  return h;
}
export const boot = (opts: HarnessOptions = {}): Promise<Harness> => platform(opts).start();

/** Stop and start again from the serialized accessories. */
export async function reboot(h: Harness, opts: HarnessOptions = {}): Promise<Harness> {
  const r = await h.restart(opts);
  started.push(r);
  return r;
}

/** HAP warnings seen so far, for tests that report them in context. */
export function takeWarnings(h: Harness): string[] {
  return [...h.warnings.splice(0), ...printed.splice(0)];
}

export const errors = (h: Harness): string[] => h.log.lines.filter((l) => l.level === 'error').map((l) => l.msg);

export function assertClean(h: Harness): void {
  assert.deepEqual(h.problems, [], 'warnings or errors in the log');
  assert.deepEqual(h.warnings, [], 'HAP warnings');
}

// ---- inspecting accessories ----

export interface Point { a: PlatformAccessory; s: Service; c: Characteristic }

const perms = (c: Characteristic): string[] => c.props.perms as string[];
export const readable = (c: Characteristic): boolean => perms(c).includes('pr');
export const writable = (c: Characteristic): boolean => perms(c).includes('pw');

export const points = (a: PlatformAccessory): Point[] => a.services.flatMap((s) => s.characteristics.map((c) => ({ a, s, c })));
/** Characteristics backed by device state. */
export const controls = (a: PlatformAccessory): Point[] =>
  points(a).filter(({ s, c }) => s.UUID !== S.AccessoryInformation.UUID && c.UUID !== C.Name.UUID && c.UUID !== C.ConfiguredName.UUID);

export const keyOf = (a: PlatformAccessory): string => deviceKey(a.context.device);
export const label = (a: PlatformAccessory): string => (a.context.device ? keyOf(a) : a.displayName) + (a.context.isAQSensor ? '-AQ' : '');
export const where = ({ a, s, c }: Point): string => `${label(a)} ${s.subtype || s.constructor.name}.${c.displayName}`;

export const ctl = (h: Harness, d: CloudDevice | string, suffix = ''): Controller => new Controller(h.get(d, suffix));
export function linkOf(h: Harness, d: CloudDevice | string): DeviceLink<any> {
  const l = h.link(d);
  assert.ok(l, `no link for ${typeof d === 'string' ? d : d.cid}`);
  return l;
}
/** Accessories of one device. */
export const accessoriesOf = (h: Harness, d: CloudDevice): PlatformAccessory[] => h.live.filter((a) => keyOf(a) === deviceKey(d.raw as any));

export const status = (e: any): number => e?.hapStatus ?? e;

export const FAILED = { failed: NO_RESPONSE };

/** Read a characteristic, resolving failures as `{ failed: status }`. */
export async function read(c: Characteristic): Promise<any> {
  try { return await c.handleGetRequest(); } catch (e) { return { failed: status(e) }; }
}

/** Read every readable characteristic and return the ones that failed. */
export async function failedReads(list: PlatformAccessory[]): Promise<string[]> {
  const out: string[] = [];
  for (const a of list) {
    for (const p of points(a)) {
      if (!readable(p.c)) continue;
      const v = await read(p.c);
      if (v === null || v === undefined) out.push(`${where(p)}: ${v}`);
      else if (typeof v === 'object') out.push(`${where(p)}: ${v.failed}`);
    }
  }
  return out;
}

/**
 * Characteristics whose cached value, the one pushed to subscribers, differs from what a read returns.
 * Reads that fail are skipped: HAP always asks the getter, so no stale value is served for them.
 * Countdowns are pushed on events only and may lag by `slack` seconds.
 */
export async function drift(list: PlatformAccessory[], slack = 0): Promise<string[]> {
  const out: string[] = [];
  for (const a of list) {
    for (const p of controls(a)) {
      if (!readable(p.c)) continue;
      const cached = p.c.value;
      const got = await read(p.c);
      if ((typeof got === 'object' && got !== null) || got === cached) continue;
      if (p.c.UUID === C.RemainingDuration.UUID && typeof cached === 'number' && cached >= got && cached - got <= slack) continue;
      out.push(`${where(p)}: cached ${JSON.stringify(cached)} but read ${JSON.stringify(got)}`);
    }
  }
  return out;
}

/** Shape of an accessory as HomeKit sees it. */
export function layout(a: PlatformAccessory) {
  return {
    uuid: a.UUID, name: a.displayName, category: a.category,
    services: a.services.map((s) => ({
      uuid: s.UUID, subtype: s.subtype ?? '', primary: Boolean(s.isPrimaryService), hidden: Boolean(s.isHiddenService),
      linked: s.linkedServices.map((l) => `${l.UUID}/${l.subtype ?? ''}`),
      chars: s.characteristics.map((c) => {
        const p = c.props;
        return `${c.UUID} ${JSON.stringify([p.format, p.perms, p.unit ?? null, p.minValue ?? null, p.maxValue ?? null, p.minStep ?? null, p.validValues ?? null])}`;
      }).sort(),
    })),
  };
}

export type Layouts = Record<string, ReturnType<typeof layout>>;
export const layouts = (h: Harness): Layouts => Object.fromEntries(h.live.map((a) => [label(a), layout(a)]));

/** Differences between two sets of layouts, one line per accessory. `anyOrder` ignores the order of services. */
export function layoutDiff(got: Layouts, want: Layouts, anyOrder = false): string[] {
  const norm = (l: Layouts[string] | undefined) =>
    JSON.stringify(l && anyOrder ? { ...l, services: [...l.services].sort((x, y) => `${x.uuid}${x.subtype}`.localeCompare(`${y.uuid}${y.subtype}`)) } : l);
  const out: string[] = [];
  for (const k of new Set([...Object.keys(got), ...Object.keys(want)])) {
    const [g, w] = [norm(got[k]), norm(want[k])];
    if (g === w) continue;
    if (!got[k] || !want[k]) { out.push(`${k}: ${got[k] ? 'unexpected' : 'missing'}`); continue; }
    const parts = (l: Layouts[string]) => [`${l.uuid} ${l.name} ${l.category}`, ...l.services.flatMap((s, i) => {
      const id = `${anyOrder ? '' : `${i}:`}${s.uuid.slice(4, 8)}/${s.subtype}`;
      return [`${id} primary=${s.primary} hidden=${s.hidden} linked=${s.linked}`, ...s.chars.map((c) => `${id} ${c}`)];
    })];
    const [a, b] = [parts(got[k]), parts(want[k])];
    out.push(`${k}: ${[...a.filter((x) => !b.includes(x)).map((x) => `+${x}`), ...b.filter((x) => !a.includes(x)).map((x) => `-${x}`)].join(' | ')}`);
  }
  return out;
}

export const assertSameLayout = (got: Layouts, want: Layouts, anyOrder = false): void => assert.deepEqual(layoutDiff(got, want, anyOrder), []);

/** Every value read from the given accessories. */
export async function snapshot(list: PlatformAccessory[]): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  for (const a of list) for (const p of controls(a)) if (readable(p.c)) out[where(p)] = await read(p.c);
  return out;
}

export const uuids = (list: PlatformAccessory[]): string[] => list.map((a) => a.UUID).sort();
export const uuidFor = (key: string, suffix = ''): string => hap.uuid.generate(key + suffix);

// ---- writing ----

/** Stands in for a HAP connection, so HAP validates writes as it does for a real controller. */
const CONNECTION = { remoteAddress: '127.0.0.1' };
export const write = (c: Characteristic, value: unknown): Promise<unknown> => (c as any).handleSetRequest(value, CONNECTION);

/** Run several writes at once. Resolves with 0 or the failing status of each. */
export const together = (writes: [Characteristic, unknown][]): Promise<number[]> =>
  Promise.all(writes.map(([c, v]) => write(c, v).then(() => 0, status)));

export const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
const realTimeout = globalThis.setTimeout;
const realNow = Date.now.bind(Date);
const nap = (ms: number): Promise<void> => new Promise((r) => realTimeout(r, ms));

/** A gate that opens by itself after a while, so a failed assertion cannot hang cleanup. */
export function gate(ms = 5000) {
  const g = deferred();
  const t = realTimeout(() => g.resolve(), ms);
  t.unref();
  return { promise: g.promise, resolve: () => { clearTimeout(t); g.resolve(); } };
}

function links(h: Harness): DeviceLink[] {
  const out = new Set<DeviceLink>();
  for (const a of h.live) {
    const l = a.context.device && h.link(keyOf(a));
    if (l) out.add(l);
  }
  return [...out];
}

/** Wait until writes, polls and the corrections that follow them have finished. */
export async function settle(h: Harness): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await h.platform.settled();
    const all = links(h);
    await Promise.all(all.map((l) => l.queue.idle()));
    // Corrections run on a zero-delay timer scheduled after HAP stores the written value.
    if (virtual) {
      await turn();
      virtual.runDue();
      await turn();
    } else {
      await nap(2);
      await nap(1);
    }
    if (!all.some((l) => l.writing || l.queue.busy) && h.cloud.inFlight === 0 && !virtual?.due()) return;
    if (!virtual) await nap(2);
  }
  assert.fail('the plugin did not settle');
}

// ---- device state on the wire ----

/** Set the power state in a fixture's status, whatever its format. Returns false when unknown. */
export function reportPower(d: CloudDevice, on: boolean): boolean {
  const s = d.status;
  const word = on ? 'on' : 'off';
  d.raw.deviceStatus = word;
  if (Array.isArray(s.subDevices)) {
    for (const sub of s.subDevices) if (sub.subDeviceNo === d.raw.subDeviceNo) sub.subDeviceStatus = word;
  } else if ('powerSwitch' in s) s.powerSwitch = Number(on);
  else if ('powerSwitch_1' in s) s.powerSwitch_1 = Number(on);
  else if (typeof s.enabled === 'boolean') s.enabled = on;
  else if (typeof s.enabled === 'string') s.enabled = word;
  else if ('deviceStatus' in s) s.deviceStatus = word;
  else if ('action' in s) s.action = word;
  else if (s.light && 'action' in s.light) s.light.action = word;
  else return false;
  return true;
}

/** The power state a command asks for, if it is a power command. */
function commandedPower(call: Call): boolean | null {
  if (call.isStatus) return null;
  const d = call.data ?? {};
  const legacy = /\/status\/(on|off)$/.exec(call.path);
  if (legacy) return legacy[1] === 'on';
  if (call.op === 'setSwitch' || call.op === 'setProperty') {
    const v = d.enabled ?? d.powerSwitch ?? d.powerSwitch_1;
    return v === undefined ? null : Boolean(v);
  }
  const word = call.op === 'light' ? d.action : /(PowerSwitchCtl|deviceStatus)$/.test(call.path) ? d.status : undefined;
  return word === 'on' ? true : word === 'off' ? false : null;
}

/** Make simulated devices remember accepted power commands in later status reads. */
export function rememberPower(...devices: CloudDevice[]): void {
  for (const d of devices) {
    d.handler = (call) => {
      const on = d.failCommands === null ? commandedPower(call) : null;
      if (on !== null) reportPower(d, on);
      return undefined;
    };
  }
}

/**
 * Make the simulated countdown of a device run down with the clock. The fake cloud otherwise keeps
 * reporting the full duration. Call before each request; returns a function to call after it.
 */
export function countdown(d: CloudDevice): () => () => void {
  let armed: CloudDevice['timer'] = null;
  let ends = 0;
  const show = (left: number) => {
    if ('timerRemain' in d.status) d.status.timerRemain = left;
    if (d.status.extension && 'timer_remain' in d.status.extension) d.status.extension.timer_remain = left;
  };
  return () => {
    if (d.timer && d.timer === armed) {
      const left = Math.ceil((ends - Date.now()) / 1000);
      if (left <= 0) d.timer = null;
      else d.timer.total = left;
      show(Math.max(0, left));
    }
    return () => {
      if (d.timer && d.timer !== armed) ends = Date.now() + d.timer.total * 1000;
      armed = d.timer;
    };
  };
}

// ---- virtual time ----

interface VTimer { fn: () => void; at: number; delay: number; seq: number; unref(): VTimer; ref(): VTimer; hasRef(): boolean; refresh(): VTimer }

const SRC = join(__dirname, '..', '..', 'src') + sep;
const SOURCES = join(ROOT, 'src') + sep;
let virtual: VirtualTime | null = null;

/** Take over time until the current test ends. */
export function virtualTime(): VirtualTime {
  assert.ok(!virtual, 'virtual time is already installed');
  virtual = new VirtualTime();
  return virtual;
}

/**
 * Takes over Date.now and every timer the plugin creates, so follow-up polls, holds and
 * countdowns advance only when the test says so. Timers of HAP and of the test runner stay real.
 */
export class VirtualTime {
  now: number;
  private seq = 0;
  private readonly timers = new Set<VTimer>();
  private readonly restore: () => void;

  constructor(start = Date.UTC(2026, 5, 15, 12)) {
    this.now = start;
    const g = globalThis as any;
    const { setTimeout: st, clearTimeout: ct } = g;
    const previous = Date.now;
    const mine = (): boolean => {
      const limit = Error.stackTraceLimit;
      const prepare = Error.prepareStackTrace;
      Error.stackTraceLimit = 3;
      Error.prepareStackTrace = (_, sites) => sites;
      const holder: { stack?: NodeJS.CallSite[] } = {};
      Error.captureStackTrace(holder, g.setTimeout);
      const sites = holder.stack ?? [];
      Error.stackTraceLimit = limit;
      Error.prepareStackTrace = prepare;
      return sites.some((s) => { const f = s.getFileName() ?? ''; return f.includes(SRC) || f.includes(SOURCES); });
    };
    Date.now = () => this.now;
    g.setTimeout = (fn: (...a: any[]) => void, ms?: number, ...args: any[]) => {
      if (!mine()) return st(fn, ms, ...args);
      const delay = Math.max(0, Number(ms) || 0);
      const t: VTimer = {
        fn: () => fn(...args), at: this.now + delay, delay, seq: this.seq++,
        unref: () => t, ref: () => t, hasRef: () => false,
        refresh: () => { t.at = this.now + delay; this.timers.add(t); return t; },
      };
      this.timers.add(t);
      return t;
    };
    g.clearTimeout = (t: any) => { if (!this.timers.delete(t)) ct(t); };
    this.restore = () => {
      Date.now = previous;
      g.setTimeout = st;
      g.clearTimeout = ct;
    };
  }

  private next(): VTimer | undefined {
    let best: VTimer | undefined;
    for (const t of this.timers) if (!best || t.at < best.at || (t.at === best.at && t.seq < best.seq)) best = t;
    return best;
  }

  private imminent(): VTimer | undefined {
    const t = this.next();
    return t && (t.at <= this.now || t.delay <= 5) ? t : undefined;
  }

  due(): boolean { return this.imminent() !== undefined; }

  /** Fire timers that are due, and near-instant ones such as write windows, without moving the clock. */
  runDue(): void {
    for (let n = 0; n < 1000; n++) {
      const t = this.imminent();
      if (!t) return;
      this.timers.delete(t);
      t.fn();
    }
  }

  private fire(t: VTimer): void {
    this.timers.delete(t);
    this.now = Math.max(this.now, t.at);
    t.fn();
  }

  /** Wait for a promise that depends on plugin timers. */
  async drive<T>(p: Promise<T>): Promise<T> {
    let done = false;
    const watched = p.finally(() => { done = true; });
    watched.catch(() => undefined);
    const end = realNow() + 10000;
    for (let i = 0; !done; i++) {
      await turn();
      this.runDue();
      if (i > 50) {
        if (realNow() > end) assert.fail('an operation never finished');
        await nap(1);
      }
    }
    return watched;
  }

  /** Move time forward, running each timer in order and letting its work finish. */
  async advance(ms: number, h?: Harness): Promise<void> {
    const end = this.now + ms;
    for (let n = 0; ; n++) {
      const t = this.next();
      if (!t || t.at > end) break;
      if (n > 5000) assert.fail('timers keep rescheduling themselves');
      this.fire(t);
      if (h) await settle(h);
      else await turn();
    }
    this.now = Math.max(this.now, end);
    if (h) {
      h.clock.time = this.now;
      await settle(h);
    }
  }

  stop(): void {
    this.timers.clear();
    this.restore();
  }
}

afterEach(() => {
  virtual?.stop();
  virtual = null;
});

/** Run the next scheduled poll, keeping both clocks in step. */
export async function poll(h: Harness): Promise<void> {
  if (virtual) {
    h.clock.time = virtual.now;
    h.clock.fire(false);
    await virtual.drive(h.platform.settled());
  } else await h.next();
}
