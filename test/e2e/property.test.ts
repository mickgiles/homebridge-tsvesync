// Seeded random sequences of writes, polls, external changes and failures.
// After each step the plugin must have settled with no HAP warnings, no unhandled rejections and no
// cached value that disagrees with its getter. Vary or extend the runs with E2E_SEED=<offset> and E2E_STEPS=<n>.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory } from 'homebridge';
import { getDeviceConfig } from 'tsvesync';
import { OFFLINE_PROBE_EVERY } from '../../src/link';
import {
  ALL_EXTRAS, C, type Call, type CloudDevice, CODES, FIXTURES, type Harness, type Json, NO_RESPONSE, PER_DRIVER, type Point,
  SUPPORTED, account, boot, controls, countdown, drift, errors, failedReads, keyOf, label, poll, read, readable, reboot,
  rememberPower, reportPower, serialize, settle, takeWarnings, together, turn, virtualTime, where, writable,
} from './shared';

// ---- randomness ----

class Rng {
  constructor(private s: number) {}
  /** mulberry32 */
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number { return lo + Math.floor(this.next() * (hi - lo + 1)); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(list: readonly T[]): T { return list[Math.floor(this.next() * list.length)]; }
  some<T>(list: readonly T[], n: number): T[] {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, n);
  }
  weighted<T>(table: [number, T][]): T {
    let r = this.next() * table.reduce((n, [w]) => n + w, 0);
    for (const [w, v] of table) if ((r -= w) < 0) return v;
    return table[table.length - 1][1];
  }
}

// ---- generating writes ----

function valueFor(rng: Rng, c: Characteristic): unknown {
  const p = c.props;
  if (p.format === 'bool') {
    const v = rng.chance(0.8) ? !c.value : Boolean(c.value);
    return rng.chance(0.3) ? Number(v) : v;
  }
  if (p.validValues?.length) return rng.pick(p.validValues);
  const min = p.minValue ?? 0;
  const max = p.maxValue ?? 100;
  if (c.UUID === C.SetDuration.UUID && rng.chance(0.7)) return rng.int(60, 200);
  const r = rng.next();
  if (r < 0.15) return min;
  if (r < 0.3) return max;
  const v = min + rng.next() * (max - min);
  // Controllers send fractions and values off the step grid too.
  const sent = p.format === 'float' && rng.chance(0.4) ? Math.round(v * 100) / 100 : Math.round(v);
  return Math.min(max, Math.max(min, sent));
}

// ---- generating external changes ----

const isDict = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const NESTED = /^(configuration|autoPreference|auto_preference|filterLife|light|nightLight|rgbNightLight|rgbValue|dryingMode|autoCleanPreference|quietPeriod)$/;
const WORDS = /^(display|child_lock|screenStatus|rgbStatus|indicatorlightStatus)$/;

/** Change what a device reports, as if someone used its buttons or the room changed. */
function disturb(rng: Rng, d: CloudDevice, wild: boolean): string {
  const cfg: any = getDeviceConfig(d.raw.deviceType, d.raw.configModule);
  const s = d.status;
  const changed: string[] = [];
  const set = (o: Json, k: string, v: unknown) => { o[k] = v; changed.push(`${k}=${JSON.stringify(v)}`); };
  const num = (lo: number, hi: number) => (wild && rng.chance(0.3) ? rng.pick([-1, 0, hi * 20, 100000, 255]) : rng.int(lo, hi));

  if (cfg.productType === 'thermostat') {
    const heat = rng.int(50, 75);
    set(s, 'workMode', rng.pick(s.supportMode));
    set(s, 'workStatus', rng.int(0, 3));
    set(s, 'fanMode', rng.pick(cfg.fanModes));
    set(s, 'ecoType', rng.pick(cfg.ecoTypes));
    set(s, 'temperature', wild && rng.chance(0.3) ? rng.pick([-300, 500]) : rng.int(550, 900) / 10);
    set(s, 'humidity', num(20, 80));
    set(s, 'heatToTemp', heat);
    set(s, 'coolToTemp', heat + rng.int(2, 12));
    return changed.join(' ');
  }

  if (rng.chance(0.4)) {
    const on = rng.chance(0.6);
    reportPower(d, on);
    changed.push(`power=${on}`);
  }
  const modes: string[] = Array.isArray(cfg.modes) ? cfg.modes : Object.values(cfg.modes ?? cfg.mistModes ?? {});
  const levels: number[] = cfg.fanLevels ?? cfg.mistLevels ?? [1, 2, 3];
  const level = () => (wild && rng.chance(0.3) ? rng.pick([-1, 0, 50]) : rng.chance(0.1) ? 0 : rng.pick(levels));

  const walk = (o: Json, depth: number) => {
    for (const [k, v] of Object.entries(o)) {
      if (isDict(v)) {
        if (depth === 0 && NESTED.test(k)) walk(v, 1);
        continue;
      }
      if (!rng.chance(0.35)) continue;
      if ((k === 'mode' || k === 'workMode') && modes.length) set(o, k, wild && rng.chance(0.2) ? 'mystery' : rng.pick(modes));
      else if (/^(level|fanSpeedLevel|manualSpeedLevel|mist_virtual_level|virtualLevel)$/.test(k)) set(o, k, level());
      else if (/^(mist_level|mistLevel|warm_level|warmLevel)$/.test(k)) set(o, k, rng.int(0, 3));
      else if (/filter_?life|^percent$/i.test(k) && typeof v === 'number') set(o, k, num(0, 100));
      else if (/^(air_quality_value|PM25|PM10|PM1|VOC|AQI)$/.test(k)) set(o, k, num(0, 300));
      else if (k === 'CO2') set(o, k, num(400, 2500));
      else if (/^(air_quality|AQLevel)$/.test(k)) set(o, k, wild ? rng.int(-1, 7) : rng.int(1, 4));
      else if (k === 'airQuality') set(o, k, rng.pick(['excellent', 'good', 'moderate', 'poor']));
      else if (k === 'humidity') set(o, k, num(10, 95));
      else if (/^(auto_target_humidity|targetHumidity)$/.test(k)) set(o, k, wild && rng.chance(0.3) ? rng.pick([0, 10, 99]) : rng.int(...((cfg.targetMinmax ?? [40, 60]) as [number, number])));
      else if (k === 'temperature') set(o, k, wild && rng.chance(0.3) ? rng.pick([-5000, 9999]) : v > 200 ? rng.int(500, 900) : rng.int(50, 90));
      else if (/bright/i.test(k)) set(o, k, typeof v === 'string' ? String(num(0, 100)) : num(0, 100));
      else if (/^(colorTemp|colorTempe)$/.test(k)) set(o, k, num(0, 100));
      else if (/^(red|green|blue)$/.test(k)) set(o, k, rng.int(0, 255));
      else if (k === 'hue') set(o, k, rng.int(0, 10000));
      else if (k === 'saturation') set(o, k, rng.int(0, 10000));
      else if (k === 'value') set(o, k, rng.int(0, 100));
      else if (k === 'colorMode' && cfg.colorModes) set(o, k, rng.pick(cfg.colorModes));
      else if (/^(power|realTimePower)$/.test(k) && !String(v).includes(':')) set(o, k, typeof v === 'string' ? String(num(0, 2000)) : num(0, 2000));
      else if (/^(energy|electricalEnergy|current)$/.test(k)) set(o, k, num(0, 50) / 3);
      else if (k === 'workState') set(o, k, rng.pick(['dehumidification', 'standby']));
      else if ((k === 'type' || k === 'autoPreferenceType') && cfg.autoPreferences?.length) set(o, k, rng.pick(cfg.autoPreferences));
      else if (k === 'room_size' || k === 'roomSize') set(o, k, rng.pick([0, 300, 800]));
      else if (k === 'night_light' || k === 'nightLightStatus') set(o, k, rng.pick(['on', 'off', ...(cfg.nightlightModes ?? [])]));
      else if (k === 'autoCleanState') { set(o, k, 1); set(o, 'autoCleanRemainTime', rng.int(5, 60)); }
      else if (typeof v === 'boolean' && !/Forever|PtStatus/.test(k)) set(o, k, !v);
      else if ((v === 0 || v === 1) && /(Switch|State|childLock|Status)$/.test(k) && !/power|Open/i.test(k)) set(o, k, 1 - v);
      else if ((v === 'on' || v === 'off') && (WORDS.test(k) || (k === 'action' && o === s.rgbNightLight))) set(o, k, v === 'on' ? 'off' : 'on');
    }
  };
  walk(s, 0);
  return changed.join(' ') || 'nothing';
}

/** A status response with fields missing or of the wrong type. */
function damage(rng: Rng, d: CloudDevice): Json | null {
  const body = structuredClone(d.details);
  if (!body) return null;
  const inner: Json = isDict(body.result?.result) ? body.result.result : isDict(body.result) ? body.result : body;
  const r = rng.next();
  if (r < 0.1) return null;
  if (r < 0.2) return { code: 0, msg: null, result: rng.pick([null, {}, [], { code: 0, result: null }, { code: 11000000, result: {} }]) };
  for (const k of rng.some(Object.keys(inner), rng.int(1, 4))) {
    if (rng.chance(0.25)) delete inner[k];
    else inner[k] = rng.pick([null, '', 'n/a', -1, 1e9, {}, []]);
  }
  return body;
}

// ---- the run ----

type Fault = number | 'network';
const FAULTS: [number, Fault][] = [[5, CODES.rejected], [3, 'network'], [2, CODES.server], [0.7, CODES.offline], [1, 11018000], [0.1, CODES.rateLimit]];

interface Run {
  seed: number;
  models: readonly string[];
  steps: number;
  config: Json;
  /** Share of requests that fail at random. */
  faults: number;
  /** Also report values outside the plausible range and damaged responses. */
  wild?: boolean;
}

interface Outcome { writes: number; accepted: number; polls: number; faults: number }

async function run(r: Run): Promise<Outcome> {
  const rng = new Rng(r.seed);
  const time = virtualTime();
  const cloud = account(r.models);
  const all = [...cloud.devices];
  const out: Outcome = { writes: 0, accepted: 0, polls: 0, faults: 0 };
  const trace: string[] = [];
  let faultRate = 0;
  let jitter = false;

  rememberPower(...all);
  for (const d of all) {
    const answer = d.answer.bind(d);
    const tickDown = countdown(d);
    const serve = async (call: Call, sig: string) => {
      const done = tickDown();
      try { return await answer(call, sig); } finally { done(); }
    };
    d.answer = async (call: Call, sig: string) => {
      if (jitter) for (let i = rng.int(0, 3); i > 0; i--) await turn();
      if (r.wild && faultRate > 0 && call.isStatus && rng.chance(0.15)) {
        const body = damage(rng, d);
        trace.push(`  damaged status from ${d.model}: ${JSON.stringify(body).slice(0, 300)}`);
        d.calls.push(call);
        return body;
      }
      if (faultRate > 0 && rng.chance(faultRate)) {
        const fault = rng.weighted(FAULTS);
        out.faults++;
        trace.push(`  fault ${fault} on ${d.model} ${call.op}`);
        const saved = [d.failStatus, d.failCommands] as const;
        if (call.isStatus) d.failStatus = fault; else d.failCommands = fault;
        try { return await serve(call, sig); } finally { [d.failStatus, d.failCommands] = saved; }
      }
      return serve(call, sig);
    };
  }

  let h: Harness = await boot({ cloud, config: r.config, options: { rateLimit: { backoffMs: 5000, maxBackoffMs: 10000 } } });
  faultRate = r.faults;
  jitter = true;
  const registered = h.live.length;

  const targets = (): PlatformAccessory[] => h.live.filter((a) => controls(a).some((p) => writable(p.c)));
  const writesFor = (a: PlatformAccessory, n: number): [Characteristic, unknown][] => {
    const list = rng.some(controls(a).filter((p) => writable(p.c)), n).map((p: Point) => ({ p, v: valueFor(rng, p.c) }));
    trace.push(`  ${label(a)}: ${list.map(({ p, v }) => `${p.s.subtype || p.s.constructor.name}.${p.c.displayName}=${v}`).join(', ')}`);
    return list.map(({ p, v }) => [p.c, v]);
  };
  const send = async (writes: [Characteristic, unknown][]) => {
    const results = await together(writes);
    out.writes += results.length;
    for (const s of results) {
      if (s === 0) out.accepted++;
      else if (s !== NO_RESPONSE) throw new Error(`write failed with unexpected status ${s}`);
    }
  };
  const cycle = async () => { out.polls++; await poll(h); };
  const heal = (d: CloudDevice) => { d.failStatus = null; d.failCommands = null; d.raw.connectionStatus = 'online'; };

  const actions: [number, [string, () => Promise<void>]][] = [
    [30, ['write', () => send(writesFor(rng.pick(targets()), 1))]],
    [15, ['scene on one device', () => send(writesFor(rng.pick(targets()), rng.int(2, 6)))]],
    [6, ['scene across devices', () => send(rng.some(targets(), rng.int(2, 8)).flatMap((a) => writesFor(a, rng.int(1, 3))))]],
    [8, ['overlapping writes', async () => {
      const a = rng.pick(targets());
      const first = send(writesFor(a, rng.int(1, 3)));
      first.catch(() => undefined);
      await turn();
      time.runDue();
      for (let i = rng.int(0, 4); i > 0; i--) await turn();
      const second = send(writesFor(a, rng.int(1, 3)));
      await Promise.all([first, second]);
    }]],
    [12, ['poll', cycle]],
    [5, ['writes during a poll', async () => {
      const p = cycle();
      p.catch(() => undefined);
      for (let i = rng.int(0, 6); i > 0; i--) await turn();
      await Promise.all([p, send(rng.some(targets(), 3).flatMap((a) => writesFor(a, 2)))]);
    }]],
    [12, ['external change', () => {
      for (const d of rng.some(all, rng.int(1, 4))) trace.push(`  ${d.model}: ${disturb(rng, d, !!r.wild)}`);
      return cycle();
    }]],
    [10, ['time passes', () => {
      const ms = rng.pick([1000, 3500, 16000, 31000, 70000, 200000]);
      trace.push(`  ${ms} ms`);
      return time.advance(ms, h);
    }]],
  ];
  if (r.faults > 0) {
    actions.push(
      [5, ['device misbehaves', () => {
        const sick = all.filter((d) => d.failStatus !== null || d.failCommands !== null || !cloud.devices.includes(d));
        const d = sick.length && rng.chance(0.5) ? rng.pick(sick) : rng.pick(all);
        const kind = sick.includes(d) ? 'healed' : rng.pick(['offline', 'unreachable', 'rejecting', 'gone']);
        trace.push(`  ${d.model} ${kind}`);
        if (kind === 'offline') { d.raw.connectionStatus = rng.chance(0.7) ? 'offline' : 'online'; d.failStatus = d.failCommands = CODES.offline; }
        if (kind === 'unreachable') d.failStatus = rng.pick<Fault>(['network', CODES.server, CODES.rejected]);
        if (kind === 'rejecting') d.failCommands = rng.pick<Fault>(['network', CODES.rejected]);
        if (kind === 'gone' && cloud.devices.includes(d) && cloud.devices.length > 1) cloud.remove(d);
        if (kind === 'healed') { heal(d); if (!cloud.devices.includes(d)) cloud.devices.push(d); }
        return cycle();
      }]],
      [2, ['outage', async () => {
        cloud.failList = rng.pick<Fault>(['network', 'network', CODES.server, CODES.rateLimit]);
        trace.push(`  ${cloud.failList}`);
        for (let i = rng.int(1, 4); i > 0; i--) await cycle();
        await send(writesFor(rng.pick(targets()), 2));
        cloud.failList = null;
        if (rng.chance(0.8)) {
          await time.advance(11000, h);
          await cycle();
        }
      }]],
      [1, ['token expires', () => { cloud.expired.add(cloud.lastToken); return cycle(); }]],
    );
  }
  actions.push([1.5, ['restart', async () => {
    // Random faults pause while the platform starts; devices left broken stay broken.
    const rate = faultRate;
    faultRate = 0;
    h = await reboot(h);
    faultRate = rate;
  }]]);

  const context = () => `seed ${r.seed} (${JSON.stringify(r.config)})\n${trace.slice(-40).join('\n')}`;
  const check = async () => {
    await settle(h);
    // The plugin clears a countdown up to two seconds after it runs out.
    const expiring = () => h.live.some((a) => {
      const link = h.link(keyOf(a));
      return link?.available && !link.device.state.timer?.running
        && a.services.some((s) => s.subtype === 'timer' && s.characteristics.some((c) => c.UUID === C.On.UUID && c.value === true));
    });
    for (let i = 0; i < 3 && expiring(); i++) await time.advance(2100, h);
    const problems = [...takeWarnings(h), ...errors(h).filter((e) => !/Re-login limit/.test(e))];
    // Countdowns are pushed on events only, so the cached remainder may be older than the read.
    problems.push(...await drift(h.live, 43200));
    if (h.live.length !== registered || h.hb.unregistered.length) problems.push(`accessories changed: ${h.live.map(label)}`);
    if (h.state !== 'running') problems.push(`platform is ${h.state}`);
    for (const a of h.live) {
      const link = h.link(keyOf(a));
      if (link?.available) continue;
      const p = controls(a).find((x) => readable(x.c));
      if (p && (await read(p.c))?.failed !== NO_RESPONSE) problems.push(`${where(p)} still answers while unavailable`);
    }
    if (problems.length) assert.fail(`${problems.slice(0, 10).join('\n')}\n${context()}`);
  };

  try {
    await check();
    for (let i = 0; i < r.steps; i++) {
      const [name, act] = rng.weighted(actions);
      trace.push(`#${i} ${name}`);
      if (trace.length > 400) trace.splice(0, 200);
      await time.drive(act());
      await check();
      if (i % 20 === 19) {
        for (const d of all) d.clear();
        cloud.calls.length = 0;
        cloud.sent.length = 0;
        h.log.lines.length = 0;
      }
    }

    // Whatever happened, a healthy cloud brings every device back.
    trace.push('recover');
    faultRate = 0;
    jitter = false;
    cloud.failList = null;
    for (const d of all) {
      heal(d);
      d.details = structuredClone(d.fx.details);
      d.timer = null;
      if (!cloud.devices.includes(d)) cloud.devices.push(d);
    }
    await time.advance(900000, h);
    for (let i = 0; i <= OFFLINE_PROBE_EVERY; i++) {
      await cycle();
      if (all.every((d) => h.link(d)?.available)) break;
    }
    await cycle();
    await time.advance(5000, h);
    await check();
    assert.deepEqual(await failedReads(h.live), [], context());
    for (const a of h.live) serialize(a);
  } catch (e) {
    if (e instanceof Error && !e.message.includes(`seed ${r.seed}`)) e.message += `\n${context()}`;
    throw e;
  } finally {
    h.stop();
  }
  return out;
}

// ---- cases ----

const STEPS = Number(process.env.E2E_STEPS) || 150;
const SEED = process.env.E2E_SEED ? Number(process.env.E2E_SEED) : 0;
const RICH: Json = { extras: ALL_EXTRAS };

/** Every supported model, dealt into interleaved groups so each group mixes families. */
const GROUPS = 4;
const group = (i: number): string[] => SUPPORTED.filter((_, n) => n % GROUPS === i);

/** A spread of models: one of each family plus a few more. */
function sample(seed: number, n = 14): string[] {
  const rng = new Rng(seed * 7919);
  const families = [...new Set(SUPPORTED.map((m) => FIXTURES[m].family))];
  const chosen = families.map((f) => rng.pick(SUPPORTED.filter((m) => FIXTURES[m].family === f)));
  return [...chosen, ...rng.some(SUPPORTED.filter((m) => !chosen.includes(m)), n - chosen.length)];
}

type Spec = Omit<Run, 'models' | 'steps'> & { models?: readonly string[] };
const RUNS: [string, Spec][] = [
  ['healthy cloud, default layout', { seed: 11, config: {}, faults: 0 }],
  ['healthy cloud, all extras', { seed: 12, config: RICH, faults: 0 }],
  ...Array.from({ length: GROUPS }, (_, i): [string, Spec] => [`flaky cloud, model group ${i + 1}`, {
    seed: 20 + i, config: i % 2 ? { ...RICH, separateAirQuality: false } : RICH, faults: 0.08, models: group(i),
  }]),
  ['flaky cloud, default layout', { seed: 30, config: {}, faults: 0.15 }],
  ['implausible and damaged readings', { seed: 31, config: RICH, faults: 0.05, wild: true }],
  ['every driver at once', { seed: 41, config: RICH, faults: 0.06, models: PER_DRIVER }],
];

describe('random sequences', () => {
  for (const [name, spec] of RUNS) {
    const seed = spec.seed + SEED;
    test(`${name} (seed ${seed})`, async (t) => {
      const out = await run({ ...spec, seed, models: spec.models ?? sample(seed), steps: STEPS });
      t.diagnostic(`${out.accepted}/${out.writes} writes accepted, ${out.polls} polls, ${out.faults} injected faults`);
      assert.ok(out.writes > 0 && out.polls > 0, JSON.stringify(out));
      if (spec.faults === 0) assert.ok(out.accepted > out.writes * 0.8, `too many writes failed: ${JSON.stringify(out)}`);
      else assert.ok(out.faults > 0, JSON.stringify(out));
    });
  }
});
