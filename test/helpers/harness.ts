import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach } from 'node:test';
import { format } from 'node:util';
import type { API, Characteristic, HAP, PlatformAccessory, Service } from 'homebridge';
import type { VeSyncBaseDevice } from 'tsvesync';
import { type AccessoryHost, type BaseAccessory, accessoriesFor } from '../../src/accessories';
import { type Config, parseConfig } from '../../src/config';
import { DeviceLink } from '../../src/link';
import type { Log } from '../../src/util/log';
import { type CloudDevice, FakeCloud, type Json, ROOT } from './cloud';

export * from './cloud';

// Load Homebridge internals by path so the same tests run on Homebridge 1.x and 2.x.
const hbRoot = process.env.HOMEBRIDGE_ROOT ?? join(ROOT, 'node_modules/homebridge');
const hbDir = existsSync(join(hbRoot, 'dist/api.js')) ? join(hbRoot, 'dist') : join(hbRoot, 'lib');
const req = createRequire(join(hbDir, 'index.js'));
const { HomebridgeAPI } = req(join(hbDir, 'api.js'));
const PA = req(join(hbDir, 'platformAccessory.js')).PlatformAccessory;

export const NO_RESPONSE = -70402;

export interface FakeApi {
  api: API & { signalFinished(): void; signalShutdown(): void };
  registered: PlatformAccessory[];
  unregistered: PlatformAccessory[];
  updates: PlatformAccessory[][];
}

export function fakeApi(storagePath = '/nonexistent'): FakeApi {
  const api = new HomebridgeAPI();
  Object.defineProperty(api, 'user', { value: { storagePath: () => storagePath, persistPath: () => join(storagePath, 'persist'), configPath: () => join(storagePath, 'config.json') } });
  const f: FakeApi = { api, registered: [], unregistered: [], updates: [] };
  api.on('registerPlatformAccessories', (a: PlatformAccessory[]) => f.registered.push(...a));
  api.on('unregisterPlatformAccessories', (a: PlatformAccessory[]) => f.unregistered.push(...a));
  api.on('updatePlatformAccessories', (a: PlatformAccessory[]) => f.updates.push(a));
  return f;
}

export const hap: HAP = new HomebridgeAPI().hap;
export const C: any = hap.Characteristic;
export const S: any = hap.Service;

export const newAccessory = (name: string, uuid: string, category?: number): PlatformAccessory => new PA(name, uuid, category);
export const serialize = (a: PlatformAccessory): Json => {
  const x = a as any;
  x._associatedPlugin ??= 'homebridge-tsvesync';
  x._associatedPlatform ??= 'TSVESyncPlatform';
  return JSON.parse(JSON.stringify(PA.serialize(a)));
};
export const deserialize = (j: Json): PlatformAccessory => PA.deserialize(JSON.parse(JSON.stringify(j)));

export interface TestLog extends Log { lines: { level: string; msg: string }[]; text(level?: string): string; (m: string, ...a: unknown[]): void; success(m: string, ...a: unknown[]): void; prefix: string }
export function testLog(): TestLog {
  const lines: TestLog['lines'] = [];
  const at = (level: string) => (m: string, ...a: unknown[]) => {
    const msg = format(m, ...a);
    lines.push({ level, msg });
    if (process.env.TEST_LOG) console.log(`[${level}] ${msg}`);
  };
  return Object.assign(at('info'), {
    info: at('info'), debug: at('debug'), warn: at('warn'), error: at('error'), success: at('info'), prefix: 'test', lines,
    text: (level?: string) => lines.filter((l) => !level || l.level === level).map((l) => l.msg).join('\n'),
  });
}

export const testConfig = (raw: Json = {}): Config => parseConfig({ username: 'u@example.com', password: 'pw', ...raw }, testLog());

export const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));

/** Assert that a HAP request fails with a status (No Response by default). */
export async function rejectsHap(p: Promise<unknown>, status = NO_RESPONSE): Promise<void> {
  try { await p; } catch (e: any) {
    assert.equal(e?.hapStatus ?? e, status);
    return;
  }
  assert.fail('expected the HAP request to fail');
}

/** Collect HAP warnings raised on an accessory. */
export function watchWarnings(a: PlatformAccessory): string[] {
  const out: string[] = [];
  (a as any)._associatedHAPAccessory.on('characteristic-warning', (w: any) => {
    if (w.type !== 'debug-message') out.push(`${w.characteristic?.displayName}: ${w.message}`);
  });
  return out;
}

/** Stands in for a HAP connection so HAP validates writes like those of a real controller. */
const CONNECTION = { remoteAddress: '127.0.0.1' };
export const writeAs = (c: Characteristic, value: unknown): Promise<unknown> => (c as any).handleSetRequest(value, CONNECTION);

type SvcRef = string | { UUID: string } | Service | undefined;

/** Read and write characteristics the way a HomeKit controller does. */
export class Controller {
  constructor(readonly accessory: PlatformAccessory) {}

  /** Services other than AccessoryInformation. */
  get services(): Service[] { return this.accessory.services.filter((s) => s.UUID !== S.AccessoryInformation.UUID); }
  get primary(): Service { return this.services.find((s) => s.isPrimaryService) ?? this.services[0]; }

  /** Find by subtype, service type name ('Fanv2'), constructor, or display name. */
  find(ref: SvcRef): Service | undefined {
    if (ref === undefined) return this.primary;
    if (typeof ref === 'object') return 'characteristics' in ref ? (ref as Service) : this.accessory.services.find((s) => s.UUID === ref.UUID);
    const all = this.accessory.services;
    return all.find((s) => s.subtype === ref) ?? (S[ref] ? all.find((s) => s.UUID === S[ref].UUID) : undefined) ?? all.find((s) => s.displayName === ref);
  }
  svc(ref?: SvcRef): Service {
    const s = this.find(ref);
    assert.ok(s, `no service ${String(ref)}; have ${this.describe()}`);
    return s;
  }
  describe(): string { return this.services.map((s) => `${s.constructor.name}${s.subtype ? `:${s.subtype}` : ''}`).join(', '); }

  private lookup(name: string, ref?: SvcRef): Characteristic | undefined {
    const s = this.find(ref);
    return s?.characteristics.find((c) => c.UUID === (C[name]?.UUID ?? name) || c.displayName === name);
  }
  has(name: string, ref?: SvcRef): boolean { return this.lookup(name, ref) !== undefined; }
  char(name: string, ref?: SvcRef): Characteristic {
    this.svc(ref);
    const c = this.lookup(name, ref);
    assert.ok(c, `no characteristic ${name} on ${String(ref ?? 'primary')}`);
    return c;
  }
  get(name: string, ref?: SvcRef): Promise<any> { return this.char(name, ref).handleGetRequest(); }
  /** Value last pushed to HomeKit. */
  cached(name: string, ref?: SvcRef): any { return this.char(name, ref).value; }
  async set(name: string, value: any, ref?: SvcRef): Promise<void> {
    await writeAs(this.char(name, ref), value);
    await tick();
  }
  /** Several writes at once, like a scene. */
  async scene(...writes: [string, any, SvcRef?][]): Promise<void> {
    await Promise.all(writes.map(([n, v, r]) => writeAs(this.char(n, r), v)));
    await tick();
  }
}

export interface MountOptions {
  /** Raw plugin config. */
  config?: Json;
  /** Overrides for the device-list entry. */
  raw?: Json;
  /** Merged into the innermost status object before the first poll. */
  status?: Json;
  /** Hook to adjust the simulated device before the first poll. */
  prepare?: (cloud: CloudDevice) => void;
  /** Serialized accessory to restore instead of creating one. */
  cached?: Json;
  /** Which accessory of the device: '' (default) or '-AQ'. */
  suffix?: string;
  /** Instantiate this class instead of going through the factory. */
  using?: new (host: AccessoryHost, accessory: PlatformAccessory, link: DeviceLink<any>) => BaseAccessory<any, any>;
  windowMs?: number;
  /** Allow HAP warnings (they fail the test otherwise). */
  allowWarnings?: boolean;
}

export class Mounted<D = any> extends Controller {
  constructor(
    accessory: PlatformAccessory,
    readonly handler: BaseAccessory<any, any>,
    readonly link: DeviceLink<any>,
    readonly device: D & VeSyncBaseDevice,
    readonly cloud: CloudDevice,
    readonly fake: FakeCloud,
    readonly log: TestLog,
    readonly warnings: string[],
    readonly persisted: PlatformAccessory[],
    readonly opts: MountOptions,
  ) { super(accessory); }

  get state(): any { return this.device.state; }
  /** Change cached driver state and push it. */
  patch(state: Json): void { Object.assign(this.device.state, state); this.link.refresh(); }
  /** Change what the cloud reports and poll. */
  async report(status: Json = {}): Promise<boolean> { Object.assign(this.cloud.status, status); return this.link.poll(true); }
  /** Simulate a Homebridge restart. */
  async remount(opts: MountOptions = {}): Promise<Mounted<D>> {
    const cached = serialize(this.accessory);
    this.close();
    return mount<D>(this.cloud.model, { ...this.opts, ...opts, cached });
  }
  close(): void { this.handler.dispose(); this.link.close(); }
}

const open: Mounted[] = [];
afterEach(() => {
  const problems: string[] = [];
  for (const m of open.splice(0)) {
    m.close();
    if (!m.opts.allowWarnings) problems.push(...m.warnings.map((w) => `${m.cloud.model}: ${w}`));
  }
  assert.deepEqual(problems, [], 'HAP warnings');
});

/** Mount an accessory on a real driver and real HAP, backed by a fake cloud. */
export async function mount<D = any>(model: string, opts: MountOptions = {}): Promise<Mounted<D>> {
  const fake = new FakeCloud();
  const { device, cloud } = fake.device(model, opts.raw);
  if (opts.status) Object.assign(cloud.status, opts.status);
  opts.prepare?.(cloud);
  const log = testLog();
  const config = testConfig(opts.config);
  const persisted: PlatformAccessory[] = [];
  const host: AccessoryHost = { hap, config, persist: (a) => persisted.push(a), writeWindowMs: opts.windowMs ?? 2 };
  const link = new DeviceLink(device, log);
  await link.poll(true);

  let accessory: PlatformAccessory;
  let warnings: string[];
  let handler: BaseAccessory<any, any>;
  if (opts.using) {
    accessory = opts.cached ? deserialize(opts.cached) : newAccessory('Test', hap.uuid.generate('test'));
    warnings = watchWarnings(accessory);
    handler = new opts.using(host, accessory, link).init();
  } else {
    const spec = accessoriesFor(device, hap, config).find((s) => s.suffix === (opts.suffix ?? ''));
    assert.ok(spec, `no accessory for ${model}`);
    accessory = opts.cached ? deserialize(opts.cached) : newAccessory(spec.name, spec.uuid, spec.category);
    warnings = watchWarnings(accessory);
    handler = spec.create(host, accessory, link);
  }
  const m = new Mounted<D>(accessory, handler, link, device, cloud, fake, log, warnings, persisted, opts);
  open.push(m);
  await handler.afterPoll();
  link.refresh();
  cloud.clear();
  return m;
}
