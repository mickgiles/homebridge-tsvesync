import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DeviceManager, type HttpRequest, type HttpResponse, type Transport, type VeSyncBaseDevice, VeSyncServerError, VeSyncTokenError, createDevice, parseErrorCode, raiseApiErrors, silentLogger } from 'tsvesync';

export type Json = Record<string, any>;
export const ROOT = process.env.PLUGIN_ROOT ?? process.cwd();
export const fixture = <T = any>(name: string): T => JSON.parse(readFileSync(join(ROOT, 'test/fixtures', name), 'utf8'));

export interface DeviceFixture {
  family: string;
  className: string;
  device: Json;
  details: Json | null;
  success: Json | null;
  status: string[];
  replies: Record<string, Json | null>;
}

export const FIXTURES: Record<string, DeviceFixture> = fixture('devices.json');
export const models = (family?: string): string[] => Object.keys(FIXTURES).filter((k) => !family || FIXTURES[k].family === family);

export const CODES = { rejected: 11000000, offline: -11300000, timeout: -11302030, rateLimit: -16906000, server: -11102000, auth: -11201000, token: -11001000 };

export interface Call {
  path: string;
  method: string;
  body: Json | null;
  headers: Record<string, string> | null;
  /** bypassV2 method, bypassV1 jsonCmd key, or the request path. */
  op: string;
  /** The meaningful part of the request. */
  data: any;
  cid: string;
  isStatus: boolean;
}

const isDict = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const v2 = (result: Json) => ({ traceId: '1', code: 0, msg: null, result: { traceId: '1', code: 0, result } });

function signature(method: string, path: string, body: Json | null, cid: string): string {
  const b = body ?? {};
  const op = b.payload?.method ?? (isDict(b.jsonCmd) ? Object.keys(b.jsonCmd)[0] : '');
  return `${method} ${path.replaceAll(cid, '{cid}').replace('//', '/')}${op ? ` ${op}` : ''}`;
}

const ENVELOPE = new Set(['acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule', 'debugMode', 'method', 'phoneBrand', 'phoneOS',
  'traceId', 'timeZone', 'token', 'userCountryCode', 'deviceId', 'configModel', 'uuid']);

/** One simulated device in the fake cloud. */
export class CloudDevice {
  readonly raw: Json;
  /** Full status response. */
  details: Json | null;
  readonly calls: Call[] = [];
  /** Fail commands with this code (or 'network'). */
  failCommands: number | 'network' | null = null;
  /** Fail status reads with this code (or 'network'). */
  failStatus: number | 'network' | null = null;
  /** Custom responder; return undefined to fall through. */
  handler: ((call: Call) => Json | null | undefined) | null = null;
  /** Delay before answering, in ms. */
  delayMs = 0;
  timer: { id: number; total: number; action: string } | null = null;

  constructor(readonly model: string, readonly fx: DeviceFixture, raw: Json = {}) {
    this.raw = { ...structuredClone(fx.device), ...raw };
    this.details = structuredClone(fx.details);
  }

  get cid(): string { return this.raw.cid; }

  /** Innermost status object, mutable. */
  get status(): Json {
    const d = this.details ?? {};
    if (isDict(d.result?.result)) return d.result.result;
    return isDict(d.result) ? d.result : d;
  }

  /** Commands received, excluding status reads. */
  get commands(): Call[] { return this.calls.filter((c) => !c.isStatus); }
  get ops(): string[] { return this.commands.map((c) => c.op); }
  get last(): Call { return this.commands[this.commands.length - 1]; }
  clear(): void { this.calls.length = 0; }

  private error(code: number | 'network'): Json {
    if (code === 'network') throw new VeSyncServerError('Network unreachable');
    return this.raw.deviceType === 'wifi-switch-1.3' ? { error: code } : { code, msg: 'simulated failure', result: null };
  }

  async answer(call: Call, sig: string): Promise<Json | null> {
    this.calls.push(call);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const custom = this.handler?.(call);
    if (custom !== undefined) return structuredClone(custom);
    const fail = call.isStatus ? this.failStatus : this.failCommands;
    if (fail !== null) return this.error(fail);
    if (call.isStatus) return structuredClone(sig === this.fx.status[0] ? this.details : this.fx.replies[sig]);
    const t = this.timerReply(call, sig);
    if (t) return t;
    if (call.op === 'setLightStatusV2') {
      // The bulb takes its level from `brightness` alone and reports it in `value` too.
      for (const [k, v] of Object.entries(call.data)) if (v !== '' && k !== 'force' && k !== 'value') this.status[k] = v;
      if (call.data.brightness !== '') this.status.value = this.status.brightness;
      return v2(structuredClone(this.status));
    }
    return structuredClone(sig in this.fx.replies ? this.fx.replies[sig] : this.fx.success);
  }

  private setTimer(t: CloudDevice['timer']): void {
    this.timer = t;
    const left = t?.total ?? 0;
    if ('timerRemain' in this.status) this.status.timerRemain = left;
    if (isDict(this.status.extension) && 'timer_remain' in this.status.extension) this.status.extension.timer_remain = left;
  }

  private timerReply(call: Call, sig: string): Json | undefined {
    const op = call.op;
    const d = call.data ?? {};
    if (/^(add|set)Timer(V2)?$/.test(op) && call.body?.payload) {
      const act = d.startAct?.[0]?.act;
      this.setTimer({ id: 1, total: d.total ?? d.tmgEvt?.clkSec ?? 600, action: d.action ?? (act === 1 ? 'on' : 'off') });
      return v2({ id: 1 });
    }
    if (/^getTimer(V2)?$/.test(op) && call.body?.payload) {
      const t = this.timer;
      return v2({ timers: t ? [{ id: t.id, remain: t.total, total: t.total, action: t.action, startAct: [{ type: 'powerSwitch', num: 0, act: t.action === 'on' ? 1 : 0 }] }] : [] });
    }
    if (/^(del|clear)Timer(V2)?$/.test(op) && call.body?.payload) { this.setTimer(null); return v2({}); }
    if (call.path.endsWith('/timer/addTimer')) {
      this.setTimer({ id: 1, total: Number(d.counterTime ?? d.counterTimer ?? 600), action: d.action ?? 'off' });
      return { code: 0, msg: null, result: { timerID: '1' } };
    }
    if (call.path.endsWith('/timer/getTimers')) {
      const t = this.timer;
      if (this.fx.className === 'VeSyncBulbESL100') {
        // The shape a real ESL100 answers with: one object, or null when idle.
        const id = String(t?.id);
        const timers = t ? { timerId: id, timerID: id, counterTimer: String(t.total), action: t.action, status: '1', uuid: this.raw.uuid, resetTime: String(t.total) } : null;
        return { code: 0, msg: 'request success', result: { timers } };
      }
      const shape = { ...(this.fx.replies[sig]?.result?.timers?.[0] ?? { timerID: '1', counterTimer: '0', action: 'off', status: 'on', resetTime: '0' }) };
      if (t) {
        for (const k of ['counterTimer', 'counterTime', 'resetTime']) if (k in shape) shape[k] = String(t.total);
        shape.action = t.action;
      }
      return { code: 0, msg: null, result: { timers: t ? [shape] : [] } };
    }
    if (call.path.endsWith('/timer/deleteTimer')) { this.setTimer(null); return { code: 0, msg: null, result: {} }; }
    return undefined;
  }
}

/** In-memory VeSync cloud. Usable as a DeviceManager or as an HTTP transport for a real client. */
export class FakeCloud implements DeviceManager {
  token = 'sample_tk';
  accountId = 'sample_id';
  countryCode = 'US';
  currentRegion = 'US';
  timeZone = 'America/New_York';
  terminalId = '2terminal';
  phoneBrand = 'tsvesync';
  logger = silentLogger;
  readonly devices: CloudDevice[] = [];
  readonly calls: Call[] = [];
  /** Extra HTTP routes by path, for auth and anything else. */
  readonly routes = new Map<string, (req: HttpRequest) => Json | HttpResponse | Promise<Json | HttpResponse>>();
  /** Fail the device list with this code (or 'network'). */
  failList: number | 'network' | null = null;

  add(model: string, raw: Json = {}): CloudDevice {
    const fx = FIXTURES[model];
    if (!fx) throw new Error(`No fixture for ${model}`);
    const d = new CloudDevice(model, fx, raw);
    this.devices.push(d);
    return d;
  }

  remove(d: CloudDevice): void { this.devices.splice(this.devices.indexOf(d), 1); }

  /** Add a simulated device and build the real driver for it. */
  device<T extends VeSyncBaseDevice = any>(model: string, raw: Json = {}): { device: T; cloud: CloudDevice } {
    const cloud = this.add(model, raw);
    const device = createDevice(structuredClone(cloud.raw), this);
    if (!device) throw new Error(`No driver for ${model}`);
    return { device: device as T, cloud };
  }

  private async route(path: string, method: string, body: Json | null, headers: Record<string, string> | null): Promise<Json | null> {
    const b = body ?? {};
    const candidates = this.devices.filter((d) => d.cid === (b.cid ?? b.deviceId) || (d.raw.uuid && d.raw.uuid === b.uuid) || path.includes(`/${d.cid}/`));
    const sub = b.subDeviceNo ?? b.switchNo ?? b.payload?.subDeviceNo;
    const dev = candidates.find((d) => sub !== undefined && d.raw.subDeviceNo === Number(sub)) ?? candidates[0];
    if (!dev) throw new Error(`FakeCloud: no device for ${method} ${path}`);
    const sig = signature(method, path, body, dev.cid);
    const cmdKey = isDict(b.jsonCmd) ? Object.keys(b.jsonCmd)[0] : undefined;
    const call: Call = {
      path, method, body, headers, cid: dev.cid,
      op: b.payload?.method ?? cmdKey ?? path,
      data: b.payload ? b.payload.data : cmdKey ? b.jsonCmd[cmdKey] : Object.fromEntries(Object.entries(b).filter(([k]) => !ENVELOPE.has(k))),
      isStatus: dev.fx.status.includes(sig),
    };
    this.calls.push(call);
    return dev.answer(call, sig);
  }

  async callApi(path: string, method: string, body?: Json | null, headers?: Record<string, string> | null): Promise<[Json | null, number]> {
    const resp = await this.route(path, method.toLowerCase(), body ? JSON.parse(JSON.stringify(body)) : null, headers ?? null);
    if (isDict(resp)) {
      const info = parseErrorCode(resp);
      if (info.errorType === 'token_error') throw new VeSyncTokenError(info.message);
      raiseApiErrors(info);
    }
    return [isDict(resp) ? resp : null, 200];
  }

  /** HTTP transport for `new VeSync({ transport })`. */
  readonly transport: Transport = async (req) => {
    const path = new URL(req.url).pathname;
    const extra = this.routes.get(path);
    if (extra) {
      const r = await extra(req);
      return 'status' in r && 'body' in r ? (r as HttpResponse) : { status: 200, body: r };
    }
    if (path === '/cloud/v1/deviceManaged/devices') {
      this.calls.push({ path, method: 'post', body: req.body, headers: req.headers, op: 'devices', data: null, cid: '', isStatus: true });
      if (this.failList === 'network') throw new Error('Network unreachable');
      if (this.failList !== null) return { status: 200, body: { code: this.failList, msg: 'simulated failure', result: null } };
      const list = this.devices.map((d) => structuredClone(d.raw));
      return { status: 200, body: { traceId: '1', code: 0, msg: 'request success', result: { total: list.length, pageSize: 100, pageNo: 1, list } } };
    }
    try {
      return { status: 200, body: await this.route(path, req.method.toLowerCase(), req.body ? JSON.parse(JSON.stringify(req.body)) : null, req.headers) };
    } catch (e) {
      if (e instanceof VeSyncServerError) throw new Error(e.message);
      throw e;
    }
  };
}
