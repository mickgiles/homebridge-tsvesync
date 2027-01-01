import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'node:test';
import type { Characteristic, HAP, PlatformAccessory } from 'homebridge';
import { type HttpRequest, type HttpResponse, type Transport, VeSync, type VeSyncBaseDevice, type VeSyncOptions } from 'tsvesync';
import { type AccessoryHost, type AccessorySpec, BaseAccessory } from '../../src/accessories';
import { type Config, deviceKey } from '../../src/config';
import type { DeviceLink } from '../../src/link';
import { type PlatformOptions, TSVESyncPlatform } from '../../src/platform';
import type { Scheduler } from '../../src/platform-client';
import { type CloudDevice, type FakeApi, FakeCloud, type Json, NO_RESPONSE, S, C, type TestLog, deserialize, fakeApi, hap, newAccessory, serialize, testLog } from './harness';

export * from './harness';

export const DEHUMIDIFIER = 'LDH-H251S';
export const OUTLET = 'ESW10-USA';
export const SWITCH = 'ESWL01';
export const DUAL_OUTLET = 'ESO15-TB';
export const FRYER = 'CS358-AF';

export const USER = 'someone@example.com';
export const PASSWORD = 'hunter2-secret';
export const PASSWORD_HASH = createHash('md5').update(PASSWORD).digest('hex');
export const ACCOUNT = 'account-4711';
export const CHALLENGE_TOKEN = 'CHALLENGE-TOKEN-XYZ';
export const AUTH_CODE = 'AUTHORIZATION-CODE-XYZ';
export const GOOD_CODE = '123456';

export const PATHS = {
  auth: '/globalPlatform/api/accountAuth/v1/authByPWDOrOTM',
  email: '/globalPlatform/api/accountAuth/v1/sendVerifyEmailCodeNoAuth',
  verify: '/globalPlatform/api/accountAuth/v1/authBy2fa',
  login: '/user/api/accountManage/v1/loginByAuthorizeCode4Vesync',
  trust: '/globalPlatform/api/accountDataManage/v1/trustOrRevokeDevice',
  devices: '/cloud/v1/deviceManaged/devices',
  firmware: '/cloud/v2/deviceManaged/getFirmwareUpdateInfoList',
};

export const TFA = { invalid: -11231000, expired: -11217000, sendLimit: -11214000, tooMany: -11213000, challengeExpired: -11252000 };

export const reply = (code = 0, msg: string | null = 'Success', result: unknown = null): Json => ({ traceId: 'TRACE', code, msg, result });

export interface Sent { host: string; path: string; body: Json; url: string }
type Override = Json | HttpResponse | Error | ((req: HttpRequest) => Json | HttpResponse | Promise<Json | HttpResponse>);

/** FakeCloud plus the VeSync account endpoints. */
export class AuthCloud extends FakeCloud {
  readonly sent: Sent[] = [];
  /** Two-factor methods demanded at login, or null for none. */
  twoFactor: string[] | null = null;
  trusted = false;
  newBackupCode: string | null = null;
  /** Tokens rejected as expired. '*' rejects all. */
  readonly expired = new Set<string>();
  issued = 0;
  /** Firmware version reported for every device. */
  firmware: string | null = null;
  /** Queued answers per path, used before the normal behavior. */
  private readonly queued = new Map<string, Override[]>();
  /** Standing answer per path. */
  readonly always = new Map<string, Override>();
  /** Awaited before answering any request. */
  gate: ((req: Sent) => Promise<void> | void) | null = null;
  inFlight = 0;
  peak = 0;

  constructor() {
    super();
    this.route2(PATHS.auth, (b) => {
      if (b.email !== USER || b.password !== PASSWORD_HASH) return reply(-11201000, 'Invalid credentials');
      if (this.twoFactor && !this.trusted) {
        return reply(-11257129, 'user login requires 2fa authentication', { accountID: null, authorizeCode: null, bizToken: CHALLENGE_TOKEN, mfaMethodList: this.twoFactor });
      }
      return reply(0, null, { accountID: ACCOUNT, verifyEmail: USER, bizToken: null, mfaMethodList: null, authorizeCode: AUTH_CODE });
    });
    this.route2(PATHS.email, () => reply(0, 'request success', { verifiedEmail: 's***@example.com', accountLockTimeInSec: null }));
    this.route2(PATHS.verify, (b) => {
      const code = b.emailCode ?? b.otpCode ?? b.backupCode;
      if (b.bizToken !== CHALLENGE_TOKEN) return reply(TFA.challengeExpired, 'expired');
      if (code !== GOOD_CODE) return reply(TFA.invalid, 'wrong code');
      return reply(0, 'request success', { accountID: ACCOUNT, authorizeCode: AUTH_CODE, newBackupCode: b.mfaMethod === 'backupCode' ? this.newBackupCode : null });
    });
    this.route2(PATHS.login, (b) => reply(0, 'request success', {
      acceptLanguage: 'en', currentRegion: 'US', token: this.tokenFor(++this.issued), countryCode: b.userCountryCode ?? 'US', accountID: ACCOUNT, bizToken: null,
    }));
    this.route2(PATHS.trust, (b) => {
      this.trusted = b.trustStatus === 1;
      return reply(0, 'request success');
    });
    this.route2(PATHS.firmware, (b) => reply(0, 'request success', {
      cidFwInfoList: (b.cidList as string[]).map((deviceCid) => ({
        deviceCid, deviceName: deviceCid, code: 0, msg: null,
        firmUpdateInfos: this.firmware === null ? [] : [{ currentVersion: this.firmware, latestVersion: this.firmware, isMainFw: true }],
      })),
    }));
  }

  tokenFor(n: number): string { return `issued-token-${n}-secret`; }
  get lastToken(): string { return this.tokenFor(this.issued); }

  private route2(path: string, fn: (body: Json) => Json): void {
    this.routes.set(path, (req) => fn(req.body ?? {}));
  }

  queue(path: string, ...answers: Override[]): this {
    this.queued.set(path, [...(this.queued.get(path) ?? []), ...answers]);
    return this;
  }

  count(path: string): number { return this.sent.filter((s) => s.path === path).length; }
  to(path: string): Sent[] { return this.sent.filter((s) => s.path === path); }

  readonly http: Transport = async (req) => {
    const url = new URL(req.url);
    const s: Sent = { host: url.host, path: url.pathname, body: structuredClone(req.body ?? {}), url: req.url };
    this.sent.push(s);
    this.peak = Math.max(this.peak, ++this.inFlight);
    try {
      if (this.gate) await this.gate(s);
      const o = this.queued.get(s.path)?.shift() ?? this.always.get(s.path);
      if (o !== undefined) {
        if (o instanceof Error) throw o;
        const r = typeof o === 'function' ? await o(req) : structuredClone(o);
        return 'status' in r && 'body' in r ? (r as HttpResponse) : { status: 200, body: r };
      }
      const token = s.body.token || req.headers?.tk;
      if (token && (this.expired.has(token) || this.expired.has('*'))) return { status: 200, body: reply(-11001000, 'Token expired') };
      return await this.transport(req);
    } finally {
      this.inFlight--;
    }
  };
}

/** A second, distinct copy of a fixture device. */
export function addDevice(cloud: FakeCloud, model = DEHUMIDIFIER, n?: number, raw: Json = {}): CloudDevice {
  return cloud.add(model, n === undefined ? raw : { cid: `cid-${n}`, uuid: `uuid-${n}`, deviceName: `Device ${n}`, ...raw });
}

/** Number of primary status reads a device received. */
export function polls(d: CloudDevice): number {
  const op = d.fx.status[0].split(' ')[2];
  return d.calls.filter((c) => c.isStatus && (!op || c.op === op)).length;
}

/** Scheduler driven by the test. */
export class ManualClock implements Scheduler {
  time: number;
  timers: { fn: () => void; ms: number; at: number }[] = [];
  readonly delays: number[] = [];

  constructor(start = Date.now()) { this.time = start; }
  now(): number { return this.time; }
  schedule(fn: () => void, ms: number): () => void {
    const t = { fn, ms, at: this.time + ms };
    this.timers.push(t);
    this.delays.push(ms);
    return () => { this.timers = this.timers.filter((x) => x !== t); };
  }
  /** Delay of the pending timer. */
  get pending(): number | undefined { return this.timers[0]?.ms; }
  fire(advance = true): void {
    const t = this.timers.shift();
    assert.ok(t, 'nothing is scheduled');
    if (advance) this.time = Math.max(this.time, t.at);
    t.fn();
  }
}

export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export async function until(cond: () => boolean, what = 'condition', ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

const dirs: string[] = [];
const running: Harness[] = [];
afterEach(async () => {
  for (const h of running.splice(0)) {
    h.stop();
    await h.platform.settled();
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  libClock.now = realNow;
});

/** The clock inside tsvesync, which paces its automatic re-logins. */
const libClock: { now(): number } = createRequire(__filename)(join(dirname(require.resolve('tsvesync')), 'core', 'util.js')).clock;
const realNow = libClock.now;

export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'hb-platform-'));
  dirs.push(d);
  return d;
}

export const sessionFile = (dir: string): string => join(dir, 'tsvesync', 'session.json');
export function writeSession(dir: string, s: Json | string): void {
  mkdirSync(dirname(sessionFile(dir)), { recursive: true });
  writeFileSync(sessionFile(dir), typeof s === 'string' ? s : JSON.stringify(s));
}
export const readSession = (dir: string): Json | null => (existsSync(sessionFile(dir)) ? JSON.parse(readFileSync(sessionFile(dir), 'utf8')) : null);
export const storedSession = (extra: Json = {}): Json => ({
  token: 'stored-token-secret', accountId: ACCOUNT, countryCode: 'US', region: 'US', terminalId: '2storedterminalid0000000000000000', username: USER, ...extra,
});

function quiet(a: any, into: string[]): void {
  a._associatedHAPAccessory?.on('characteristic-warning', (w: any) => {
    if (w.type !== 'debug-message') into.push(`${w.characteristic?.displayName}: ${w.message}`);
  });
}

export interface HarnessOptions {
  config?: Json;
  cloud?: AuthCloud;
  dir?: string;
  cached?: (Json | PlatformAccessory)[];
  options?: PlatformOptions;
  /** Adjust the real client after it is created. */
  client?: (c: VeSync, o: VeSyncOptions) => void;
  /** Use real timers. */
  realTimers?: boolean;
  /** Keep the default rate limiting. */
  defaultLimits?: boolean;
  /** Do not wrap client creation. */
  bare?: boolean;
}

export class Harness {
  readonly cloud: AuthCloud;
  readonly dir: string;
  readonly clock = new ManualClock();
  readonly log: TestLog = testLog();
  readonly hb: FakeApi;
  readonly platform: TSVESyncPlatform;
  readonly cached: PlatformAccessory[];
  client!: VeSync;
  clientOptions!: VeSyncOptions;
  closed = 0;
  readonly warnings: string[] = [];

  constructor(readonly opts: HarnessOptions = {}) {
    this.cloud = opts.cloud ?? new AuthCloud();
    this.dir = opts.dir ?? tempDir();
    this.hb = fakeApi(this.dir);
    // Homebridge listens for HAP warnings; without a listener HAP prints them.
    const Ctor = this.hb.api.platformAccessory;
    const warnings = this.warnings;
    Object.defineProperty(this.hb.api, 'platformAccessory', {
      configurable: true, writable: true,
      value: class extends (Ctor as any) {
        constructor(...args: any[]) { super(...args); quiet(this, warnings); }
      },
    });
    const options: PlatformOptions = {
      transport: this.cloud.http,
      ...(opts.realTimers ? {} : { scheduler: this.clock }),
      ...(opts.bare ? {} : {
        createClient: (o: VeSyncOptions) => {
          this.clientOptions = o;
          const c = new VeSync(o);
          const close = c.close.bind(c);
          c.close = () => { this.closed++; close(); };
          opts.client?.(c, o);
          this.client = c;
          return c;
        },
      }),
      ...opts.options,
      ...(opts.defaultLimits ? {} : { rateLimit: { minIntervalMs: 0, ...opts.options?.rateLimit } }),
      timing: { writeWindowMs: 1, ...opts.options?.timing },
    };
    const config = { platform: 'TSVESyncPlatform', username: USER, password: PASSWORD, ...opts.config };
    this.platform = new TSVESyncPlatform(this.log as any, config, this.hb.api, options);
    this.cached = (opts.cached ?? []).map((c) => ('services' in c && 'getService' in c ? (c as PlatformAccessory) : deserialize(c)));
    for (const a of this.cached) {
      quiet(a, this.warnings);
      this.platform.configureAccessory(a);
    }
    running.push(this);
  }

  async start(): Promise<this> {
    this.hb.api.signalFinished();
    await this.platform.settled();
    return this;
  }

  /** Let the client's own clock follow this one until the test ends. */
  followClock(): this {
    libClock.now = () => this.clock.now() / 1000;
    return this;
  }

  /** Fire the pending timer and wait for the work it starts. */
  async next(times = 1): Promise<void> {
    for (let i = 0; i < times; i++) {
      this.clock.fire();
      await this.platform.settled();
    }
  }

  stop(): void { this.hb.api.signalShutdown(); }

  get state() { return this.platform.state; }

  /** Accessories currently on the bridge. */
  get live(): PlatformAccessory[] {
    return [...this.cached, ...this.hb.registered].filter((a) => !this.hb.unregistered.includes(a));
  }

  find(d: CloudDevice | string, suffix = ''): PlatformAccessory | undefined {
    const key = typeof d === 'string' ? d : deviceKey(d.raw as any);
    const uuid = hap.uuid.generate(key + suffix);
    return this.live.find((a) => a.UUID === uuid);
  }

  get(d: CloudDevice | string, suffix = ''): PlatformAccessory {
    const a = this.find(d, suffix);
    assert.ok(a, `no accessory for ${typeof d === 'string' ? d : d.cid}${suffix}`);
    return a;
  }

  link(d: CloudDevice | string): DeviceLink | undefined {
    return this.platform.link(typeof d === 'string' ? d : deviceKey(d.raw as any));
  }

  lines(re: RegExp, level?: string): string[] {
    return this.log.lines.filter((l) => (!level || l.level === level) && re.test(l.msg)).map((l) => l.msg);
  }
  /** Warnings and errors. */
  get problems(): string[] { return this.log.lines.filter((l) => l.level === 'warn' || l.level === 'error').map((l) => l.msg); }

  /** Stop and start again with the same storage, cloud and accessories. */
  async restart(opts: HarnessOptions = {}): Promise<Harness> {
    const cached = this.live.map(serialize);
    this.stop();
    return new Harness({ ...this.opts, ...opts, cloud: this.cloud, dir: this.dir, cached }).start();
  }
}

export const launch = (opts: HarnessOptions = {}): Promise<Harness> => new Harness(opts).start();

/** The power control of any accessory, whatever service it uses. */
export function powerChar(a: PlatformAccessory): Characteristic {
  const services = a.services.filter((s) => s.UUID !== S.AccessoryInformation.UUID);
  const ordered = [...services.filter((s) => s.isPrimaryService), ...services];
  for (const s of ordered) {
    const c = s.characteristics.find((x) => x.UUID === C.Active.UUID || x.UUID === C.On.UUID);
    if (c) return c;
  }
  const any = ordered.flatMap((s) => s.characteristics).find((c) => c.UUID !== C.Name.UUID && (c.props.perms as string[]).includes('pr'));
  assert.ok(any, `no readable characteristic on ${a.displayName}`);
  return any;
}

/** Whether HomeKit gets an answer from the accessory. */
export async function responds(a: PlatformAccessory): Promise<boolean> {
  try {
    await powerChar(a).handleGetRequest();
    return true;
  } catch (e: any) {
    assert.equal(e?.hapStatus ?? e, NO_RESPONSE);
    return false;
  }
}

export const isOn = async (a: PlatformAccessory): Promise<boolean> => Boolean(await powerChar(a).handleGetRequest());

/** A cached accessory as 1.x stored it. */
export function legacyAccessory(raw: Json, opts: { suffix?: string; name?: string; context?: Json; device?: Json } = {}): Json {
  const seed = raw.subDeviceNo ? `${raw.cid}_${raw.subDeviceNo}` : raw.cid;
  const suffix = opts.suffix ?? '';
  const a = newAccessory(opts.name ?? 'Legacy Device', hap.uuid.generate(seed + suffix));
  a.addService(new S.Switch());
  a.context = {
    device: {
      cid: raw.cid, deviceName: raw.deviceName, deviceStatus: 'on', deviceType: raw.deviceType, deviceRegion: 'US', uuid: raw.uuid,
      configModule: raw.configModule, macId: '', deviceCategory: 'fan', connectionStatus: 'online', details: { brightness: 40 }, config: {},
      ...opts.device,
    },
    ...(suffix === '-AQ' ? { isAQSensor: true, parentUUID: hap.uuid.generate(seed) } : {}),
    ...opts.context,
  };
  return serialize(a);
}

// ---- probe accessories for paths the real ones cannot easily reach ----

export interface ProbeHooks {
  /** Add a separate '-AQ' accessory. */
  aq?: boolean | ((d: VeSyncBaseDevice) => boolean);
  factory?: (d: VeSyncBaseDevice) => void;
  setup?: (p: Probe) => void;
  afterPoll?: (p: Probe) => Promise<void>;
  refresh?: (p: Probe) => void;
  dispose?: (p: Probe) => void;
}

export class Probe extends BaseAccessory<any, { on: boolean }> {
  gone = false;
  afterPolls = 0;
  /** Whether the device had data when the handler was built. */
  readonly hadData: boolean;
  readonly contextAtSetup: Json;

  constructor(host: AccessoryHost, a: PlatformAccessory, link: DeviceLink<any>, readonly hooks: ProbeHooks, readonly suffix: string) {
    super(host, a, link);
    this.hadData = link.device.lastSuccessTs !== null;
    this.contextAtSetup = structuredClone(a.context);
  }
  get theHost(): AccessoryHost { return this.host; }
  get theLink(): DeviceLink<any> { return this.link; }
  keep(k: string, v: unknown): void { this.save(k, v); }
  later2(ms: number, fn: () => void): void { this.later('probe', ms, fn); }

  protected setup(): void {
    this.hooks.setup?.(this);
    const svc = this.service(this.S.Switch);
    this.bind(svc, this.C.On, { get: () => this.device.isOn, write: (v) => ({ on: Boolean(v) }) });
  }
  protected override async apply(b: { on?: boolean }): Promise<void> {
    if (b.on !== undefined) await this.power(b.on);
  }
  override async afterPoll(): Promise<void> {
    this.afterPolls++;
    await this.hooks.afterPoll?.(this);
  }
  override refresh(): void {
    this.hooks.refresh?.(this);
    super.refresh();
  }
  override dispose(): void {
    this.gone = true;
    super.dispose();
    this.hooks.dispose?.(this);
  }
}

export function probes(hooks: ProbeHooks = {}) {
  const made: Probe[] = [];
  const factory = (d: VeSyncBaseDevice, h: HAP, config: Config): AccessorySpec[] => {
    hooks.factory?.(d);
    if (d.productType === 'air fryer') return [];
    const spec = (suffix: string): AccessorySpec => ({
      uuid: h.uuid.generate(deviceKey(d) + suffix), name: d.deviceName + (suffix ? ' Air Quality' : ''), category: 8, suffix,
      create: (host, a, link) => {
        const p = new Probe(host, a, link, hooks, suffix).init();
        made.push(p);
        return p as unknown as BaseAccessory;
      },
    });
    const aq = typeof hooks.aq === 'function' ? hooks.aq(d) : hooks.aq;
    return aq && config.separateAirQuality ? [spec(''), spec('-AQ')] : [spec('')];
  };
  return { made, hooks, options: { accessoriesFor: factory } as PlatformOptions };
}

export function assertNoSecrets(text: string, ...extra: string[]): void {
  for (const s of [USER, PASSWORD, PASSWORD_HASH, CHALLENGE_TOKEN, AUTH_CODE, 'stored-token-secret', ...extra]) {
    assert.ok(!text.includes(s), `leaked ${s}`);
  }
  assert.ok(!/issued-token-\d+-secret/.test(text), 'leaked an issued token');
}
