// Replays anonymized responses captured from a real VeSync account (test/fixtures/live-account.json).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { HttpRequest, Transport } from 'tsvesync';
import {
  ALL_EXTRAS, C, type Controller, type Harness, type Json, PATHS, S, assertClean, assertSameLayout, boot, ctl, drift, emptyAccount,
  failedReads, fixture, layouts, linkOf, platform, reboot, settle, snapshot, uuidFor, uuids, write,
} from './shared';

interface Entry { path: string; method: string; op: string | null; cid: string | null; uuid: string | null; response: Json }
const CAPTURE: Entry[] = fixture('live-account.json');

const keyOf = (e: Omit<Entry, 'response'>) => [e.method, e.path, e.op, e.cid, e.uuid].join(' ');

function identify(req: HttpRequest): Omit<Entry, 'response'> {
  let path = new URL(req.url).pathname;
  const body = req.body ?? {};
  let cid: string | null = body.cid ?? body.deviceId ?? null;
  const inPath = /\/v1\/(?:device|wifi-switch-1\.3)\/([^/]+)\//.exec(path)?.[1];
  if (!cid && inPath) {
    cid = inPath;
    path = path.replace(inPath, '{cid}');
  }
  return { path, method: req.method.toLowerCase(), op: body.payload?.method ?? null, cid, uuid: body.uuid ?? null };
}

const ok = (result: unknown): Json => ({ traceId: '1', code: 0, msg: 'request success', module: null, stacktrace: null, result });

/** Serves the capture. Login goes to the fake account; commands, which were not captured, are accepted on request. */
function replay(opts: { edit?: (e: Entry) => void; commands?: boolean } = {}) {
  const entries = structuredClone(CAPTURE);
  if (opts.edit) entries.forEach(opts.edit);
  const byKey = new Map<string, Entry[]>();
  for (const e of entries) byKey.set(keyOf(e), [...(byKey.get(keyOf(e)) ?? []), e]);
  const cloud = emptyAccount();
  const served = new Map<string, number>();
  const misses: string[] = [];
  const commands: { op: string; cid: string | null; data: Json }[] = [];

  const transport: Transport = async (req) => {
    const id = identify(req);
    const key = keyOf(id);
    const list = byKey.get(key);
    if (!list && cloud.routes.has(id.path)) return cloud.http(req);
    if (list) {
      const n = served.get(key) ?? 0;
      served.set(key, n + 1);
      return { status: 200, body: structuredClone(list[Math.min(n, list.length - 1)].response) };
    }
    if (opts.commands) {
      commands.push({ op: id.op ?? id.path, cid: id.cid, data: req.body?.payload?.data ?? req.body ?? {} });
      if (id.path.startsWith('/v1/')) return { status: 200, body: null };
      return { status: 200, body: ok(id.op ? { traceId: '1', code: 0, result: {} } : {}) };
    }
    misses.push(key);
    return { status: 404, body: null };
  };
  const count = (match: (key: string) => boolean) => [...served].filter(([k]) => match(k)).reduce((n, [, v]) => n + v, 0);
  return { cloud, misses, commands, served, count, entries, options: { transport } };
}

const start = (r: ReturnType<typeof replay>, config: Json = {}) => boot({ cloud: r.cloud, options: r.options, config });

const isStatus = (k: string) => /Status |deviceDetail|\/detail /.test(k);
const isTimer = (k: string) => /getTimer/.test(k);

type Expect = Record<string, unknown>;
const outlet = (on: boolean, inUse = false): Expect => ({ On: on, OutletInUse: inUse });
const TARGET = 'TargetHumidifierDehumidifierState';

/** What HomeKit should show for each captured device. Keys are `Characteristic` or `subtype/Characteristic`. */
const EXPECTED: Record<string, { type: string; layout: string; values: Expect }> = {
  'cid-2': {
    type: 'LUH-A601S-WUSB', layout: 'HumidifierDehumidifier, Lightbulb:night-light',
    values: {
      Active: 0, CurrentHumidifierDehumidifierState: 0, CurrentRelativeHumidity: 50,
      RelativeHumidityHumidifierThreshold: 45, WaterLevel: 100, 'night-light/On': false,
    },
  },
  'cid-8': {
    type: 'Core300S', layout: 'AirPurifier, FilterMaintenance:filter',
    // Auto at level 2: the third of four notches (sleep, 1, 2, 3).
    values: {
      Active: 1, CurrentAirPurifierState: 2, TargetAirPurifierState: 1, RotationSpeed: 75, LockPhysicalControls: 0,
      'filter/FilterLifeLevel': 48, 'filter/FilterChangeIndication': 0,
    },
  },
  'cid-12': {
    type: 'Core200S', layout: 'AirPurifier, FilterMaintenance:filter',
    values: { Active: 0, CurrentAirPurifierState: 0, TargetAirPurifierState: 0, LockPhysicalControls: 0, 'filter/FilterLifeLevel': 82 },
  },
  'cid-16': {
    type: 'Core200S', layout: 'AirPurifier, FilterMaintenance:filter',
    values: { Active: 1, CurrentAirPurifierState: 2, TargetAirPurifierState: 0, RotationSpeed: 50, LockPhysicalControls: 0, 'filter/FilterLifeLevel': 70 },
  },
  'cid-20_1': { type: 'ESO15-TB', layout: 'Outlet', values: outlet(false) },
  'cid-20_2': { type: 'ESO15-TB', layout: 'Outlet', values: outlet(false) },
  'cid-24': { type: 'ESW03-USA', layout: 'Outlet', values: outlet(false) },
  'cid-27': { type: 'ESW03-USA', layout: 'Outlet', values: outlet(false) },
  // Draws 8.54 W.
  'cid-30': { type: 'wifi-switch-1.3', layout: 'Outlet', values: outlet(true, true) },
  // On, but reports no draw.
  'cid-33': { type: 'wifi-switch-1.3', layout: 'Outlet', values: { On: true } },
};
const KEYS = Object.keys(EXPECTED);

async function expectValues(c: Controller, values: Expect, who: string): Promise<void> {
  const got: Expect = {};
  for (const k of Object.keys(values)) {
    const [a, b] = k.split('/');
    got[k] = b ? await c.get(b, a) : await c.get(a);
  }
  assert.deepEqual(got, values, who);
}

const info = (h: Harness, key: string, name: string) => h.get(key).getService(S.AccessoryInformation)!.getCharacteristic(C[name]).value;

describe('live account replay', () => {
  test('exposes every supported device and skips the rest', async () => {
    const r = replay();
    const h = await start(r);
    assert.equal(h.state, 'running');
    assert.deepEqual(uuids(h.live), [...KEYS.map((k) => uuidFor(k)), uuidFor('cid-8', '-AQ')].sort());
    const listed: Json[] = CAPTURE[0].response.result.list;
    for (const k of KEYS) {
      const [cid, sub] = k.split('_');
      const raw = listed.find((d) => d.cid === cid && String(d.subDeviceNo ?? '') === (sub ?? ''))!;
      assert.equal(h.get(k).displayName, raw.deviceName);
      assert.equal(info(h, k, 'Model'), EXPECTED[k].type);
      assert.equal(info(h, k, 'SerialNumber'), raw.uuid);
      assert.equal(info(h, k, 'Manufacturer'), 'VeSync');
    }
    assert.equal(info(h, 'cid-30', 'FirmwareRevision'), '2.125');
    // Only the firmware lookup knows these.
    assert.equal(info(h, 'cid-2', 'FirmwareRevision'), '1.3.01');
    assert.equal(info(h, 'cid-8', 'FirmwareRevision'), '1.1.12');
    assert.equal(h.get('cid-8', '-AQ').getService(S.AccessoryInformation)!.getCharacteristic(C.FirmwareRevision).value, '1.1.12');
    assert.equal(info(h, 'cid-20_2', 'FirmwareRevision'), '1.1.28');
    assert.equal(h.lines(/unsupported VeSync device "Device-5" \(CMT-R161S\)/, 'info').length, 1);
    assert.deepEqual(r.misses, []);
    assert.deepEqual(await drift(h.live), []);
    assert.deepEqual(await failedReads(h.live), []);
    assertClean(h);
  });

  test('shows the captured state', async () => {
    const h = await start(replay());
    for (const [k, want] of Object.entries(EXPECTED)) {
      const shown = ctl(h, k).describe().split(', ');
      assert.equal(shown[0], want.layout.split(', ')[0], k);
      for (const s of want.layout.split(', ')) assert.ok(shown.includes(s), `${k} lacks ${s}`);
      await expectValues(ctl(h, k), want.values, `${k} (${want.type})`);
    }
    await expectValues(ctl(h, 'cid-8', '-AQ'), { AirQuality: 1, PM2_5Density: 1 }, 'cid-8 air quality');
    assert.deepEqual(ctl(h, 'cid-12').char('TargetAirPurifierState').props.validValues, [0]);
  });

  test('reads each device once per poll and nothing else', async () => {
    const r = replay();
    const h = await start(r);
    const before = await snapshot(h.live);
    assert.equal(r.count(isStatus), KEYS.length);
    await h.next(2);
    assert.equal(r.count(isStatus), KEYS.length * 3);
    assert.equal(r.count((k) => k.includes(PATHS.devices)), 3);
    assert.equal(r.count((k) => !/Firmware/.test(k)), (KEYS.length + 1) * 3);
    assert.equal(r.count((k) => /Firmware/.test(k)), 1);
    assert.deepEqual(await snapshot(h.live), before);
    assert.deepEqual(r.misses, []);
    assertClean(h);
  });

  test('serves every extra from the captured responses', async () => {
    const r = replay();
    const h = await start(r, { extras: ALL_EXTRAS });
    assert.deepEqual(r.misses, []);
    assert.deepEqual(await failedReads(h.live), []);
    assert.deepEqual(await drift(h.live), []);
    // The Core300S reports its countdown in the status.
    assert.ok(r.count(isTimer) <= 6);
    assert.equal(r.count((k) => isTimer(k) && k.includes('cid-8 ')), 0);
    for (const k of ['cid-2', 'cid-8', 'cid-12', 'cid-16', 'cid-20_1', 'cid-20_2']) await expectValues(ctl(h, k), { 'timer/On': false }, k);

    await expectValues(ctl(h, 'cid-2'), { 'display/On': true, 'auto-stop/On': true, 'timer/On': false, 'sleep-mode/On': false }, 'cid-2');
    await expectValues(ctl(h, 'cid-8'), { 'display/On': true, 'auto-default/On': true, 'timer/On': false }, 'cid-8');
    // The configured display setting, not the momentary one.
    await expectValues(ctl(h, 'cid-12'), { 'display/On': false, 'night-light/On': false }, 'cid-12');
    await expectValues(ctl(h, 'cid-30'), { Consumption: 8.5, Voltage: 122.2 }, 'cid-30');
    await expectValues(ctl(h, 'cid-24'), { Consumption: 0 }, 'cid-24');
    assert.equal(ctl(h, 'cid-24').find('timer'), undefined);
    assertClean(h);
  });

  test('embeds air quality on request', async () => {
    const h = await start(replay(), { separateAirQuality: false });
    assert.equal(h.live.length, KEYS.length);
    await expectValues(ctl(h, 'cid-8'), { 'air-quality/AirQuality': 1, 'air-quality/PM2_5Density': 1 }, 'cid-8');
    assertClean(h);
  });

  test('follows changes between polls', async () => {
    const r = replay();
    const h = await start(r, { extras: { timer: true } });
    const manual = await ctl(h, 'cid-2').get(TARGET);
    for (const e of r.entries) {
      const res = e.response.result;
      if (e.cid === 'cid-20' && e.path.endsWith('deviceDetail')) res.subDevices[1].subDeviceStatus = 'on';
      if (e.cid === 'cid-8' && e.op === 'getPurifierStatus') Object.assign(res.result, { air_quality: 4, air_quality_value: 80, filter_life: 5 });
      if (e.cid === 'cid-2' && e.op === 'getTimer') res.result.timers = [{ id: 4, remain: 1200, total: 1800, action: 'on' }];
      if (e.cid === 'cid-2' && e.op === 'getHumidifierStatus') Object.assign(res.result, { enabled: true, mode: 'auto', humidity: 40, automatic_stop_reach_target: false });
    }
    await h.next();
    await expectValues(ctl(h, 'cid-20_1'), outlet(false), 'socket 1');
    await expectValues(ctl(h, 'cid-20_2'), { On: true }, 'socket 2');
    await expectValues(ctl(h, 'cid-8', '-AQ'), { AirQuality: 4, PM2_5Density: 80 }, 'air quality');
    await expectValues(ctl(h, 'cid-8'), { 'filter/FilterLifeLevel': 5, 'filter/FilterChangeIndication': 1 }, 'filter');
    await expectValues(ctl(h, 'cid-2'), {
      Active: 1, CurrentHumidifierDehumidifierState: 2, [TARGET]: 1 - manual, CurrentRelativeHumidity: 40, 'timer/On': true,
    }, 'humidifier');
    assert.ok((await ctl(h, 'cid-2').get('RemainingDuration', 'timer')) > 1190);
    assertClean(h);
  });

  test('sends commands to the captured devices', async () => {
    const r = replay({ commands: true });
    const h = await start(r);
    await ctl(h, 'cid-2').set('Active', 1);
    await ctl(h, 'cid-8').set('RotationSpeed', 100);
    await ctl(h, 'cid-20_2').set('On', true);
    await write(ctl(h, 'cid-30').char('On'), false);
    await settle(h);
    assert.deepEqual(r.commands.map((c) => [c.cid, c.op]), [
      ['cid-2', 'setSwitch'], ['cid-8', 'setLevel'], ['cid-20', '/cloud/v1/deviceManaged/deviceStatus'], ['cid-30', '/v1/wifi-switch-1.3/{cid}/status/off'],
    ]);
    assert.equal(r.commands[0].data.enabled, true);
    assert.equal(r.commands[1].data.level, 3);
    assert.equal(String(r.commands[2].data.switchNo), '2');
    assert.equal(linkOf(h, 'cid-20_1').device.isOn, false);
    assert.equal(linkOf(h, 'cid-20_2').device.isOn, true);
    assert.deepEqual(await drift(h.live), []);
    assertClean(h);
  });

  test('survives a restart', async () => {
    const r = replay();
    const h = await start(r, { extras: ALL_EXTRAS });
    const shape = layouts(h);
    const values = await snapshot(h.live);
    const again = await reboot(h);
    assert.equal(again.hb.registered.length + again.hb.unregistered.length, 0);
    assertSameLayout(layouts(again), shape);
    assert.deepEqual(await snapshot(again.live), values);
    assert.equal(r.cloud.count(PATHS.auth), 1);
    assertClean(again);
  });

  test('honors exclusions on real model names', async () => {
    const r = replay();
    const h = await platform({ cloud: r.cloud, options: r.options, config: { exclude: { type: ['outlet'], model: ['Core200S'] } } }).start();
    assert.deepEqual(uuids(h.live), [uuidFor('cid-2'), uuidFor('cid-8'), uuidFor('cid-8', '-AQ')].sort());
    assert.equal(r.count(isStatus), 2);
  });
});
