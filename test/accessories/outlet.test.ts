import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { VeSyncOutlet } from 'tsvesync';
import { accessoriesFor } from '../../src/accessories';
import { OutletAccessory } from '../../src/accessories/outlet';
import { DeviceLink, OFFLINE_PROBE_EVERY } from '../../src/link';
import {
  C, CODES, type Call, type CloudDevice, Controller, FIXTURES, type Json, type MountOptions, type Mounted, S,
  hap, models, mount, newAccessory, rejectsHap, serialize, testConfig, testLog, watchWarnings,
} from '../helpers/harness';
import { AuthCloud, launch, polls, responds } from '../helpers/platform';

const V1 = '/cloud/v1/deviceManaged/';
const ALL = { extras: true };
const ENERGY = { extras: { energy: true } };
const NIGHT = { extras: { nightlight: true } };
const eve = (id: string) => `E863F${id}-079E-48FF-8F27-9C2605A29F52`;
const WATTS = eve('10D'), KWH = eve('10C'), VOLTS = eve('10A'), AMPS = eve('126');

const open = (model: string, opts: MountOptions = {}) => mount<VeSyncOutlet>(model, opts);

/** Power state carried by a command, whatever the protocol. */
function sentPower(c: Call): boolean {
  if (c.method === 'put') return c.path.endsWith('/status/on');
  const d = c.data;
  if ('powerSwitch_1' in d) return d.powerSwitch_1 === 1;
  if ('enabled' in d) return d.enabled;
  assert.ok(d.status === 'on' || d.status === 'off', `not a power command: ${c.op} ${JSON.stringify(d)}`);
  return d.status === 'on';
}

/** Set the power state the cloud reports. */
function cloudPower(cloud: CloudDevice, on: boolean): void {
  const s = cloud.status;
  const word = on ? 'on' : 'off';
  if ('powerSwitch_1' in s) s.powerSwitch_1 = Number(on);
  else if ('enabled' in s) s.enabled = on;
  else if (s.subDevices) for (const sub of s.subDevices) { if (sub.subDeviceNo === cloud.raw.subDeviceNo) sub.subDeviceStatus = word; }
  else s.deviceStatus = word;
}

function cloudWatts(cloud: CloudDevice, watts: number): void {
  const s = cloud.status;
  if ('realTimePower' in s) s.realTimePower = watts;
  else s.power = watts;
}

function watchPolls(m: Mounted<VeSyncOutlet>): number[] {
  const polls: number[] = [];
  m.link.pollLater = (ms) => { polls.push(ms); };
  return polls;
}

async function exercise(m: Mounted<VeSyncOutlet>): Promise<void> {
  for (const svc of m.services) {
    for (const c of svc.characteristics) {
      const perms = c.props.perms as string[];
      if (perms.includes('pr')) assert.notEqual(await c.handleGetRequest(), null, c.displayName);
      if (!perms.includes('pw')) continue;
      if (c.props.format === 'bool') {
        const now = Boolean(await c.handleGetRequest());
        await m.set(c.UUID, !now, svc);
        assert.equal(await c.handleGetRequest(), !now, c.displayName);
        await m.set(c.UUID, now, svc);
      } else {
        await m.set(c.UUID, c.props.maxValue, svc);
        assert.equal(await c.handleGetRequest(), c.props.maxValue);
      }
    }
  }
}

const layout = (m: Controller) => m.services.map((s) => `${s.constructor.name}:${s.subtype ?? ''}[${s.characteristics.map((c) => c.UUID).sort().join()}]`).join(' ');

describe('OutletAccessory on every model', () => {
  for (const model of models('outlet')) {
    for (const [label, config] of [['default', {}], ['all extras', ALL]] as const) {
      test(`${model} works with ${label} layout`, async () => {
        const m = await open(model, { config });
        const d = m.device;
        assert.ok(m.handler instanceof OutletAccessory);
        assert.equal(m.primary.UUID, S.Outlet.UUID);
        assert.ok(m.primary.isPrimaryService);
        const extras = label !== 'default';
        assert.equal(!!m.find('timer'), extras && d.supports('timer'));
        assert.equal(!!m.find('night-light'), extras && d.supports('nightlight'));
        assert.equal(m.has(WATTS), extras && d.supports('energy'));
        assert.equal(m.has(AMPS), extras && d.state.current !== null);
        if (!extras) {
          assert.equal(m.describe(), 'Outlet');
          assert.deepEqual(m.primary.characteristics.map((c) => c.UUID).sort(), [C.On.UUID, C.OutletInUse.UUID, C.Name.UUID].sort());
        }
        await exercise(m);
        const r = await m.remount();
        assert.equal(layout(r), layout(m));
      });
    }

    test(`${model} switches, follows polls and rejects failures`, async () => {
      const m = await open(model, { prepare: (c) => { cloudPower(c, true); if (FIXTURES[model].className !== 'VeSyncESW10USA') cloudWatts(c, 40); } });
      assert.equal(await m.get('On'), true);
      assert.equal(await m.get('OutletInUse'), true);

      await m.set('On', false);
      assert.equal(m.cloud.commands.length, 1);
      assert.equal(sentPower(m.cloud.last), false);
      assert.equal(m.state.deviceStatus, 'off');
      assert.equal(m.cached('On'), false);
      assert.equal(m.cached('OutletInUse'), false, 'OutletInUse follows at once');

      cloudPower(m.cloud, false);
      if (m.device.supports('energy')) cloudWatts(m.cloud, 0);
      await m.report();
      await m.set('On', true);
      assert.equal(sentPower(m.cloud.last), true);
      assert.equal(m.state.deviceStatus, 'on');
      assert.equal(m.cached('OutletInUse'), true, 'OutletInUse follows at once');

      cloudPower(m.cloud, false);
      await m.report();
      assert.equal(m.cached('On'), false);

      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set('On', true));
      assert.equal(m.state.deviceStatus, 'off');
      assert.equal(await m.get('On'), false);
      assert.equal(await m.get('OutletInUse'), false);
    });
  }
});

describe('OutletAccessory power', () => {
  const wire: [string, string, Json][] = [
    ['wifi-switch-1.3', '/v1/wifi-switch-1.3/wifi-switch-1.3-CID/status/off', {}],
    ['ESW03', `${V1}deviceStatus`, { status: 'off' }],
    ['ESW15-USA', `${V1}deviceStatus`, { status: 'off' }],
    ['ESO15-TB', `${V1}deviceStatus`, { switchNo: '1', status: 'off' }],
    ['ESW10-USA', 'setSwitch', { id: 0, enabled: false }],
    ['WHOGPLUG', 'setSwitch', { id: 0, enabled: false }],
    ['BSDOG01', 'setProperty', { powerSwitch_1: 0 }],
  ];
  for (const [model, op, data] of wire) {
    test(`${model} wire command`, async () => {
      const m = await open(model);
      await m.set('On', 0);
      assert.equal(m.cloud.last.op, op);
      assert.deepEqual(m.cloud.last.data, data);
    });
  }

  test('ESW03-USA is served like ESW01-EU', async () => {
    const m = await open('ESW03', { raw: { deviceType: 'ESW03-USA' } });
    await m.set('On', false);
    assert.equal(m.state.deviceStatus, 'off');
  });

  test('quick on-off-on sequences and repeated writes all arrive in order', async () => {
    const m = await open('ESW03');
    for (const on of [false, true, false, false]) await m.set('On', on);
    assert.deepEqual(m.cloud.commands.map(sentPower), [false, true, false, false]);
  });

  test('a batch sends only the last value', async () => {
    const m = await open('ESW03');
    await m.scene(['On', true], ['On', false]);
    assert.deepEqual(m.cloud.commands.map(sentPower), [false]);
  });

  test('network errors reject the write', async () => {
    const m = await open('WHOGPLUG');
    m.cloud.failCommands = 'network';
    await rejectsHap(m.set('On', false));
    assert.equal(m.state.deviceStatus, 'on');
    assert.match(m.log.text('warn'), /Failed to turn off/);
  });

  test('offline outlets report No Response and recover', async () => {
    const m = await open('ESW15-USA', { config: ALL, status: { connectionStatus: 'offline' } });
    for (const [name, svc] of [['On'], ['OutletInUse'], [WATTS], ['On', 'night-light'], ['On', 'timer']]) await rejectsHap(m.get(name, svc));
    await rejectsHap(m.set('On', false));
    await rejectsHap(m.set('On', false, 'night-light'));
    assert.deepEqual(m.cloud.ops, []);
    await m.report({ connectionStatus: 'online' });
    assert.equal(await m.get('On'), true);
    assert.equal(await m.get(WATTS), 20);
  });

  test('an offline ESW10 logs no warning', async () => {
    const cloud = new AuthCloud();
    const d = cloud.add('ESW10-USA', { connectionStatus: 'offline' });
    d.failStatus = CODES.offline;
    const h = await launch({ cloud });
    await h.next(2 * OFFLINE_PROBE_EVERY);
    assert.ok(polls(d) >= 3, `polled ${polls(d)} times`);
    assert.equal(await responds(h.get(d)), false);
    assert.deepEqual(h.problems, []);
    assert.ok(h.lines(/error getting details/, 'debug').length >= 3, 'the driver log reaches the platform');

    d.raw.connectionStatus = 'online';
    d.failStatus = null;
    await h.next();
    assert.equal(await responds(h.get(d)), true);
    d.failStatus = CODES.offline;
    await h.next(2 * OFFLINE_PROBE_EVERY);
    assert.equal(await responds(h.get(d)), false);
    assert.deepEqual(h.problems, []);
  });

  test('an unknown power status keeps the last known value', async () => {
    const m = await open('BSDOG01');
    await m.report({ powerSwitch_1: 7 });
    assert.equal(m.state.deviceStatus, 'unknown');
    assert.equal(await m.get('On'), true);
    assert.equal(await m.get('OutletInUse'), true);
  });
});

describe('OutletInUse', () => {
  test('mirrors On by default, whatever the outlet draws', async () => {
    // As captured from a real 7A outlet that was on.
    const m = await open('wifi-switch-1.3', { status: { deviceStatus: 'on', energy: 23.9124, activeTime: 1899315, power: '0', voltage: '0' } });
    const polls = watchPolls(m);
    assert.equal(m.state.power, 0);
    assert.equal(await m.get('OutletInUse'), true);
    await m.set('On', false);
    assert.equal(m.cached('OutletInUse'), false);
    await m.set('On', true);
    await m.report();
    assert.equal(m.cached('OutletInUse'), true);
    assert.deepEqual(polls, []);
    assert.equal(m.accessory.context.saved, undefined);
  });

  for (const model of models('outlet').filter((x) => FIXTURES[x].className !== 'VeSyncESW10USA')) {
    test(`${model} mirrors On without the energy extra`, async () => {
      const m = await open(model, { config: { extras: { timer: true, energy: false } }, prepare: (c) => { cloudPower(c, true); cloudWatts(c, 0); } });
      const polls = watchPolls(m);
      assert.equal(await m.get('OutletInUse'), true);
      await m.set('On', false);
      assert.equal(m.cached('OutletInUse'), false);
      assert.deepEqual(polls, []);
    });
  }

  test('with energy readings, follows measured power above a small threshold', async () => {
    const m = await open('ESW15-USA', { config: ENERGY });
    for (const [watts, inUse] of [[0, false], [0.3, false], [0.5, false], [0.6, true], [1, true], [1500, true]] as const) {
      await m.report({ power: watts });
      assert.equal(m.cached('OutletInUse'), inUse, `${watts} W`);
      assert.equal(await m.get('OutletInUse'), inUse);
      assert.equal(await m.get('On'), true);
    }
  });

  test('is false while off even if power is reported', async () => {
    const m = await open('ESW15-USA', { config: ENERGY, status: { deviceStatus: 'off', power: 30 } });
    assert.equal(await m.get('OutletInUse'), false);
  });

  test('mirrors On without energy monitoring', async () => {
    const m = await open('ESW10-USA', { config: ENERGY });
    const polls = watchPolls(m);
    m.patch({ power: 0 });
    assert.equal(await m.get('OutletInUse'), true);
    await m.set('On', false);
    assert.equal(m.cached('OutletInUse'), false);
    assert.deepEqual(polls, []);
  });

  test('mirrors On while power is unknown', async () => {
    const m = await open('WHOGPLUG', { config: ENERGY, status: { power: null } });
    assert.equal(m.state.power, null);
    assert.equal(await m.get('OutletInUse'), true);
    await m.report({ power: 0 });
    assert.equal(await m.get('OutletInUse'), false);
  });

  test('ignores the stale reading after a toggle until the follow-up poll', async () => {
    const m = await open('ESW15-USA', { config: ENERGY, status: { deviceStatus: 'off', power: 0 } });
    const polls = watchPolls(m);
    await m.set('On', true);
    assert.equal(polls.length, 1);
    assert.equal(await m.get('OutletInUse'), true);
    await m.report({ deviceStatus: 'on', power: 0 });
    assert.equal(m.cached('OutletInUse'), false);
    // Repeating the same state changes nothing, so the reading stays valid.
    await m.set('On', true);
    assert.equal(polls.length, 1);
    assert.equal(await m.get('OutletInUse'), false);
  });

  test('a rejected toggle keeps the reading', async () => {
    const m = await open('ESW15-USA', { config: ENERGY, status: { power: 0 } });
    const polls = watchPolls(m);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false));
    assert.deepEqual(polls, []);
    assert.equal(await m.get('OutletInUse'), false);
  });

  test('a socket number of 0 is a single outlet', async () => {
    const m = await open('BSDOG01', { config: ENERGY, raw: { subDeviceNo: 0 }, status: { realTimePower: 0 } });
    assert.equal(await m.get('OutletInUse'), false);
    assert.equal(await m.get(WATTS), 0);
  });
});

describe('energy readings', () => {
  test('are Eve characteristics on the Outlet service', async () => {
    const m = await open('WHOGPLUG', { config: ENERGY, status: { power: 61.26, energy: 12.3456, voltage: 231.4, current: 0.274 } });
    assert.equal(m.describe(), 'Outlet');
    const expected: [string, string, string, number][] = [
      [WATTS, 'Consumption', 'W', 61.3], [KWH, 'Total Consumption', 'kWh', 12.346],
      [VOLTS, 'Voltage', 'V', 231.4], [AMPS, 'Electric Current', 'A', 0.27],
    ];
    for (const [uuid, name, unit, value] of expected) {
      const c = m.char(uuid);
      assert.equal(c.displayName, name);
      assert.equal(c.props.unit, unit);
      assert.equal(c.props.format, 'float');
      assert.deepEqual([...c.props.perms].sort(), ['ev', 'pr']);
      assert.equal(await m.get(uuid), value);
    }
    await m.report({ power: 100, current: 0.43 });
    assert.equal(m.cached(WATTS), 100);
    assert.equal(m.cached(AMPS), 0.43);
    assert.deepEqual(m.cloud.ops, [], 'no extra requests');
  });

  test('decode the 7A hex readings and ESW03 strings', async () => {
    const a = await open('wifi-switch-1.3', { config: ENERGY });
    assert.deepEqual([await a.get(WATTS), await a.get(KWH), await a.get(VOLTS)], [1, 10, 120]);
    const b = await open('ESW03', { config: ENERGY });
    assert.deepEqual([await b.get(WATTS), await b.get(KWH), await b.get(VOLTS)], [20, 10, 120]);
  });

  test('only reported readings are exposed', async () => {
    const m = await open('WHOGPLUG_S', { config: ENERGY });
    assert.equal(await m.get(WATTS), 0);
    assert.equal(await m.get(VOLTS), 243.3);
    assert.equal(m.has(KWH), false);
    assert.equal(m.has(AMPS), false);
    const none = await open('ESW10-USA', { config: ENERGY });
    assert.equal(none.has(WATTS), false);
  });

  test('out-of-range readings are clamped', async () => {
    const m = await open('WHOGPLUG', { config: ENERGY, status: { power: -3, voltage: 9999, energy: 5e9, current: -1 } });
    assert.equal(await m.get(WATTS), 0);
    assert.equal(await m.get(VOLTS), 500);
    assert.equal(await m.get(KWH), 1000000);
    assert.equal(await m.get(AMPS), 0);
  });

  test('a reading that goes missing keeps its last value, also across restarts', async () => {
    const m = await open('WHOGPLUG', { config: ENERGY });
    await m.report({ power: null, current: null });
    assert.equal(await m.get(WATTS), 20);
    assert.equal(await m.get(AMPS), 0.5);
    const r = await m.remount({ status: { power: null, current: null } });
    assert.equal(layout(r), layout(m));
    assert.equal(await r.get(AMPS), 0.5);
    await r.report({ current: 1.5 });
    assert.equal(r.cached(AMPS), 1.5);
  });

  test('are removed when the extra is turned off', async () => {
    const m = await open('WHOGPLUG', { config: ENERGY });
    const r = await m.remount({ config: {} });
    for (const uuid of [WATTS, KWH, VOLTS, AMPS]) assert.equal(r.has(uuid), false);
  });

  test('appear on the first successful read when setup ran before it', async () => {
    const all = [WATTS, KWH, VOLTS, AMPS];
    const m = await open('WHOGPLUG', { config: ENERGY, prepare: (c) => { c.failStatus = CODES.rejected; } });
    assert.deepEqual(all.map((u) => m.has(u)), [false, false, false, false]);
    await rejectsHap(m.get('On'));
    m.cloud.failStatus = null;
    await m.report();
    assert.deepEqual(all.map((u) => m.cached(u)), [20, 10, 120, 0.5]);
    const saves = m.persisted.length;
    assert.ok(saves > 0);
    await m.report();
    assert.equal(m.persisted.length, saves);

    // A restart while the outlet is unreachable keeps them.
    const r = await m.remount();
    assert.equal(layout(r), layout(m));
    await rejectsHap(r.get(WATTS));
    r.cloud.failStatus = null;
    await r.report();
    assert.equal(await r.get(WATTS), 20);
  });
});

describe('total consumption', () => {
  const metered = (energy: number | null, model = 'WHOGPLUG') => open(model, { config: ENERGY, status: { energy } });
  async function feed(m: Mounted<VeSyncOutlet>, ...readings: (number | null)[]): Promise<number[]> {
    const out: number[] = [];
    for (const energy of readings) {
      await m.report({ energy });
      out.push(m.cached(KWH));
    }
    return out;
  }

  test('adds up increases across resets of the counter', async () => {
    const m = await metered(1.5);
    assert.equal(await m.get(KWH), 1.5);
    assert.deepEqual(await feed(m, 1.75, 2, 2), [1.75, 2, 2]);
    // Reset to 0, then a reset first seen after some use.
    assert.deepEqual(await feed(m, 0, 0.5, 0.2, 0.3), [2, 2.5, 2.7, 2.8]);
    assert.equal(await m.get(KWH), 2.8);
    assert.deepEqual(m.cloud.ops, []);
  });

  test('follows an Etekcity outlet through a power cycle', async () => {
    const m = await open('ESW03', { config: ENERGY, status: { energy: 0.4 } });
    await m.report({ energy: 0.6 });
    await m.report({ deviceStatus: 'off', power: '0', energy: 0 });
    assert.equal(m.cached(KWH), 0.6);
    await m.report({ deviceStatus: 'on', power: '50', energy: 0.1 });
    assert.equal(m.cached(KWH), 0.7);
  });

  test('works with thing-model readings', async () => {
    const m = await open('BSDOG01', { config: ENERGY, status: { electricalEnergy: 6.5 } });
    await m.report({ electricalEnergy: 0.25 });
    assert.equal(m.cached(KWH), 6.75);
  });

  test('ignores small dips', async () => {
    const m = await metered(4);
    assert.deepEqual(await feed(m, 3.9, 3.6, 4, 4.1), [4, 4, 4, 4.1]);
    assert.deepEqual(await feed(m, 3), [7.1], 'a larger drop is a reset');
  });

  test('does not build up rounding errors', async () => {
    const m = await metered(0);
    for (let i = 1; i <= 30; i++) await m.report({ energy: Number((i * 0.0001).toFixed(4)) });
    await m.report({ energy: 0 });
    for (let i = 1; i <= 30; i++) await m.report({ energy: Number((i * 0.1).toFixed(1)) });
    assert.equal(m.accessory.context.saved.energy.total, 3.003);
  });

  test('survives restarts and counts what was used meanwhile', async () => {
    const m = await metered(5);
    await feed(m, 1);
    const r = await m.remount({ status: { energy: 1 } });
    assert.equal(await r.get(KWH), 6);
    assert.equal(r.persisted.length, 0, 'nothing changed');
    const later = await r.remount({ status: { energy: 1.5 } });
    assert.equal(later.cached(KWH), 6.5);
    const reset = await later.remount({ status: { energy: 0.5 } });
    assert.equal(await reset.get(KWH), 7);
    // Turning the extra off for a while keeps the total.
    const hidden = await reset.remount({ config: {} });
    assert.equal(hidden.has(KWH), false);
    const back = await hidden.remount({ config: ENERGY });
    assert.equal(await back.get(KWH), 7);
  });

  test('keeps the total through missing and invalid readings', async () => {
    const m = await metered(3);
    assert.deepEqual(await feed(m, null, -1, 3.5), [3, 3, 3.5]);
    const r = await m.remount({ status: { energy: null } });
    assert.equal(await r.get(KWH), 3.5);
    const never = await metered(-1);
    assert.equal(never.has(KWH), false);
    await never.report({ energy: 2 });
    assert.equal(never.cached(KWH), 2);
  });

  test('ignores readings from an offline outlet', async () => {
    const m = await metered(3, 'ESW15-USA');
    await m.report({ connectionStatus: 'offline', energy: 0 });
    await m.report({ connectionStatus: 'online', energy: 3.5 });
    assert.equal(await m.get(KWH), 3.5);
  });

  test('starts over from malformed saved totals', async () => {
    const m = await metered(3);
    for (const energy of ['x', null, { total: 5 }, { total: -1, last: 1 }, { total: 5, last: 'a' }]) {
      m.accessory.context.saved = { energy };
      const r = await open('WHOGPLUG', { config: ENERGY, status: { energy: 3 }, cached: serialize(m.accessory) });
      assert.equal(await r.get(KWH), 3, JSON.stringify(energy));
    }
  });
});

describe('night light', () => {
  test('switches independently of the outlet', async () => {
    const m = await open('ESW15-USA', { config: NIGHT });
    assert.equal(m.describe(), 'Outlet, Lightbulb:night-light');
    assert.equal(await m.get('On', 'night-light'), true);
    await m.set('On', false, 'night-light');
    assert.equal(m.cloud.last.op, `${V1}outletNightLightCtl`);
    assert.deepEqual(m.cloud.last.data, { mode: 'off' });
    assert.equal(m.state.nightlightStatus, 'off');
    assert.equal(m.state.deviceStatus, 'on');
    await m.set('On', true, 'night-light');
    assert.deepEqual(m.cloud.last.data, { mode: 'on' });
  });

  test('applies in a scene that turns the outlet off', async () => {
    const m = await open('ESW15-USA', { config: NIGHT });
    await m.scene(['On', false, 'night-light'], ['On', false]);
    assert.deepEqual(m.cloud.ops, [`${V1}deviceStatus`, `${V1}outletNightLightCtl`]);
    assert.equal(m.state.nightlightStatus, 'off');
  });

  test('maps reported states', async () => {
    const m = await open('ESW15-USA', { config: NIGHT, status: { nightLightStatus: 'off' } });
    for (const [status, on] of [['auto', true], ['off', false], ['on', true], ['unknown', true], [null, true], ['off', false], [null, false]] as const) {
      await m.report({ nightLightStatus: status });
      assert.equal(await m.get('On', 'night-light'), on, String(status));
    }
  });

  test('a rejected command leaves state alone', async () => {
    const m = await open('ESW15-USA', { config: NIGHT });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, 'night-light'));
    assert.equal(m.state.nightlightStatus, 'on');
    assert.equal(await m.get('On', 'night-light'), true);
  });

  test('adapts to the modes a driver offers', async () => {
    const base = await open('ESW15-USA');
    const build = (modes: string[]) => {
      Object.defineProperty(base.device, 'nightlightModes', { value: modes, configurable: true });
      const a = newAccessory('Test', hap.uuid.generate('modes'));
      const h = new OutletAccessory({ hap, config: testConfig(NIGHT), persist() {}, writeWindowMs: 1 }, a, base.link).init();
      return { c: new Controller(a), h };
    };
    const sent: string[] = [];
    base.device.setNightlightState = async (mode) => { sent.push(mode); return true; };
    const auto = build(['off', 'auto']);
    await auto.c.set('On', true, 'night-light');
    assert.deepEqual(sent, ['auto']);
    auto.h.dispose();
    const odd = build(['on']);
    assert.equal(odd.c.find('night-light'), undefined);
    odd.h.dispose();
  });
});

describe('outlet timer', () => {
  for (const model of ['wifi-switch-1.3', 'ESW10-USA', 'ESW15-USA', 'ESO15-TB']) {
    test(`${model} arms a timer after powering on in a scene`, async () => {
      const m = await open(model, { config: { extras: { timer: true } }, prepare: (c) => cloudPower(c, false) });
      await m.scene(['On', true, 'timer'], ['On', true]);
      assert.equal(m.cloud.commands.length, 2);
      assert.equal(sentPower(m.cloud.commands[0]), true);
      assert.equal(m.cloud.last.data.action, 'off');
      assert.equal(m.state.timer.timerDuration, 3600);
      assert.equal(await m.get('On', 'timer'), true);
      await m.report();
      assert.equal(await m.get('On', 'timer'), true);
      await m.set('On', false, 'timer');
      assert.equal(m.state.timer, null);
    });
  }

  // The 7A cannot read timers set elsewhere.
  for (const model of ['ESW10-USA', 'ESW15-USA', 'ESO15-TB']) {
    test(`${model} shows a timer set elsewhere`, async () => {
      const m = await open(model, { config: { extras: { timer: true } } });
      assert.equal(await m.get('On', 'timer'), false);
      m.cloud.timer = { id: 1, total: 900, action: 'off' };
      await m.report();
      assert.equal(m.cached('On', 'timer'), true);
      assert.equal(m.state.timer.timerDuration, 900);
      assert.ok(m.cached('RemainingDuration', 'timer') > 890);
      m.cloud.timer = null;
      await m.report();
      assert.equal(m.cached('On', 'timer'), false);
      assert.equal(m.cached('RemainingDuration', 'timer'), 0);
    });
  }

  test('a rejected timer fails', async () => {
    const m = await open('ESW15-USA', { config: ALL });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', true, 'timer'));
    assert.equal(m.state.timer, null);
  });
});

describe('ESO15-TB sockets sharing a cid', () => {
  async function pair(config: Json = {}) {
    const a = await open('ESO15-TB', { config, raw: { subDeviceNo: 1, deviceName: 'Patio' } });
    const { device, cloud } = a.fake.device<VeSyncOutlet>('ESO15-TB', { subDeviceNo: 2, deviceName: 'Patio' });
    // One physical plug: both sockets read the same status.
    cloud.details = a.cloud.details;
    const sockets = a.cloud.status.subDevices as Json[];
    const timers = new Map<number, Json>();
    a.cloud.handler = cloud.handler = (call) => {
      const d = call.data ?? {};
      if (call.path.endsWith('/deviceStatus')) sockets[Number(d.switchNo) - 1].subDeviceStatus = d.status;
      if (call.path.endsWith('/addTimer')) {
        timers.set(Number(d.switchNo), { timerID: String(d.switchNo), counterTimer: d.counterTime, action: d.action, status: 'on', resetTime: d.counterTime });
        return { code: 0, msg: null, result: { timerID: String(d.switchNo) } };
      }
      if (call.path.endsWith('/getTimers')) {
        const t = timers.get(Number(d.switchNo));
        return { code: 0, msg: null, result: { timers: t ? [t] : [] } };
      }
      if (call.path.endsWith('/deleteTimer')) timers.delete(Number(d.timerId));
      return undefined;
    };
    const link = new DeviceLink(device, testLog());
    await link.poll(true);
    const cfg = testConfig(config);
    const [spec] = accessoriesFor(device, hap, cfg);
    const accessory = newAccessory(spec.name, spec.uuid, spec.category);
    const warnings = watchWarnings(accessory);
    const handler = spec.create({ hap, config: cfg, persist() {}, writeWindowMs: 2 }, accessory, link);
    await handler.afterPoll();
    const b = new Controller(accessory);
    const close = () => { handler.dispose(); link.close(); assert.deepEqual(warnings, []); };
    return { a, b, device, cloud, link, sockets, close };
  }

  test('have separate identities and switch independently', async () => {
    const { a, b, device, cloud, sockets, close } = await pair();
    try {
      assert.equal(a.device.cid, device.cid);
      assert.equal(a.accessory.UUID, hap.uuid.generate(`${device.cid}_1`));
      assert.equal(b.accessory.UUID, hap.uuid.generate(`${device.cid}_2`));

      await b.set('On', false);
      assert.deepEqual(cloud.last.data, { switchNo: '2', status: 'off' });
      assert.deepEqual(a.cloud.ops, []);
      assert.equal(await a.get('On'), true);
      assert.equal(await b.get('On'), false);
      assert.equal(await a.get('OutletInUse'), true);
      assert.equal(await b.get('OutletInUse'), false);

      // The same command to both sockets at once reaches each of them.
      await a.set('On', false);
      a.cloud.clear();
      cloud.clear();
      await Promise.all([a.set('On', true), b.set('On', true)]);
      assert.deepEqual(a.cloud.commands.map((c) => c.data), [{ switchNo: '1', status: 'on' }]);
      assert.deepEqual(cloud.commands.map((c) => c.data), [{ switchNo: '2', status: 'on' }]);
      assert.deepEqual(sockets.map((s) => s.subDeviceStatus), ['on', 'on']);
    } finally { close(); }
  });

  test('read their own state and fail independently', async () => {
    const { a, b, device, link, sockets, close } = await pair(ENERGY);
    try {
      sockets[0].subDeviceStatus = 'off';
      await Promise.all([a.link.poll(true), link.poll(true)]);
      assert.equal(a.cached('On'), false);
      assert.equal(b.cached('On'), true);
      assert.equal(a.cached('OutletInUse'), false);
      assert.equal(b.cached('OutletInUse'), true);
      assert.equal(await a.get(WATTS), 20);

      a.cloud.handler = (call) => (call.isStatus ? undefined : { code: CODES.rejected, msg: 'no', result: null });
      const [ra, rb] = await Promise.allSettled([a.set('On', true), b.set('On', false)]);
      assert.equal(ra.status, 'rejected');
      assert.equal(rb.status, 'fulfilled');
      assert.equal(a.state.deviceStatus, 'off');
      assert.equal(device.state.deviceStatus, 'off');
    } finally { close(); }
  });

  test('show the shared readings on the first socket only', async () => {
    const { a, b, device, link, close } = await pair(ENERGY);
    try {
      const polls = watchPolls(a);
      assert.deepEqual([WATTS, KWH, VOLTS].map((u) => a.has(u)), [true, true, true]);
      assert.deepEqual([WATTS, KWH, VOLTS].map((u) => b.has(u)), [false, false, false]);
      assert.equal(device.state.power, 20);
      await a.report({ energy: 12 });
      await link.poll(true);
      assert.equal(a.cached(KWH), 12);
      assert.equal(b.has(KWH), false);
      assert.equal(b.accessory.context.saved, undefined);
      await a.set('On', false);
      assert.equal(polls.length, 1, 'the shared reading is refreshed');
    } finally { close(); }
  });

  test('mirror On for OutletInUse even with energy readings', async () => {
    const { a, b, link, close } = await pair(ENERGY);
    try {
      const polls: number[] = [];
      link.pollLater = (ms) => { polls.push(ms); };
      await a.report({ power: 0 });
      await link.poll(true);
      assert.equal(a.cached('OutletInUse'), true);
      assert.equal(b.cached('OutletInUse'), true);
      await a.report({ power: 300 });
      await link.poll(true);
      await b.set('On', false);
      assert.equal(b.cached('OutletInUse'), false);
      assert.deepEqual(polls, []);
    } finally { close(); }
  });

  test('readings cached on a second socket are removed', async () => {
    const m = await open('ESO15-TB', { config: ENERGY });
    assert.equal(m.has(WATTS), true);
    const r = await m.remount({ raw: { subDeviceNo: 2 } });
    assert.deepEqual(r.primary.characteristics.map((c) => c.UUID).sort(), [C.On.UUID, C.OutletInUse.UUID, C.Name.UUID].sort());
  });

  test('keep separate timers', async () => {
    const { a, b, device, cloud, link, close } = await pair({ extras: { timer: true } });
    try {
      await b.set('On', true, 'timer');
      assert.equal(cloud.last.data.switchNo, 2);
      await Promise.all([a.link.poll(true), link.poll(true)]);
      assert.equal(await a.get('On', 'timer'), false);
      assert.equal(await b.get('On', 'timer'), true);
      await b.set('On', false, 'timer');
      assert.equal(device.state.timer, null);
    } finally { close(); }
  });

  test('a socket without a number rejects writes', async () => {
    const m = await open('ESO15-TB', { raw: { subDeviceNo: null } });
    await rejectsHap(m.set('On', false));
    assert.deepEqual(m.cloud.ops, []);
  });
});

describe('outlet migration from 1.x', () => {
  function legacy(model: string, withPower = false): Json {
    const d = FIXTURES[model].device;
    const key = d.subDeviceNo ? `${d.cid}_${d.subDeviceNo}` : d.cid;
    const a = newAccessory(d.deviceName, hap.uuid.generate(key), hap.Categories.OUTLET);
    a.context.device = { cid: d.cid, deviceName: d.deviceName, deviceStatus: 'off', deviceType: d.deviceType, uuid: d.uuid, deviceCategory: 'outlets', details: {}, config: {} };
    const svc = a.addService(S.Outlet);
    svc.getCharacteristic(C.On).updateValue(false);
    svc.getCharacteristic(C.OutletInUse).updateValue(false);
    svc.getCharacteristic(C.Name).updateValue(d.deviceName);
    if (withPower) {
      const p = a.addService(S.Switch, 'Power Consumption', 'power-consumption');
      p.addCharacteristic(new hap.Characteristic('Power', '7B2B25B0-DB50-4351-9A8B-5B9F3E3E3E3E', {
        format: hap.Formats.FLOAT, unit: 'W' as any, minValue: 0, maxValue: 10000, minStep: 0.1, perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
      })).updateValue(5);
    }
    return serialize(a);
  }

  for (const model of ['ESW15-USA', 'ESO15-TB', 'wifi-switch-1.3']) {
    test(`${model} adopts the cached service`, async () => {
      const cached = legacy(model);
      const m = await open(model, { cached });
      assert.equal(accessoriesFor(m.device, hap, testConfig())[0].uuid, cached.UUID);
      assert.equal(m.describe(), 'Outlet');
      assert.equal(await m.get('On'), true);
      assert.equal(await m.get('OutletInUse'), true);
      await m.set('On', false);
      assert.equal(m.state.deviceStatus, 'off');
    });
  }

  test('replaces the old power service with Eve readings', async () => {
    const m = await open('ESW15-USA', { cached: legacy('ESW15-USA', true), config: ENERGY });
    assert.equal(m.describe(), 'Outlet');
    assert.equal(await m.get(WATTS), 20);
  });
});
