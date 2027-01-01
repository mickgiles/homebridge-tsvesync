import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory, Service } from 'homebridge';
import type { VeSyncThermostat } from 'tsvesync';
import { accessoriesFor } from '../../src/accessories';
import type { AccessoryHost } from '../../src/accessories/base';
import { ThermostatAccessory } from '../../src/accessories/thermostat';
import type { DeviceLink } from '../../src/link';
import { C, CODES, type Json, type MountOptions, type Mounted, S, hap, models, mount, newAccessory, rejectsHap, serialize, testConfig, tick } from '../helpers/harness';

const MODEL = 'LTM-A401S-WUS';
const MODE = 'TargetHeatingCoolingState';
const NOW = 'CurrentHeatingCoolingState';
const TARGET = 'TargetTemperature';
const LOW = 'HeatingThresholdTemperature';
const HIGH = 'CoolingThresholdTemperature';
const UNITS = 'TemperatureDisplayUnits';
const OFF = 0, HEAT = 1, COOL = 2, AUTO = 3, EM_HEAT = 4, SMART = 5;

type M = Mounted<VeSyncThermostat>;
const fahrenheit = (status: Json = {}, opts: MountOptions = {}): Promise<M> => mount<VeSyncThermostat>(MODEL, { status, ...opts });
const celsius = (status: Json = {}, opts: MountOptions = {}): Promise<M> =>
  fahrenheit({ tempUnit: 'c', temperature: 21.3, heatToTemp: 19, coolToTemp: 25, deadband: 2, ...status }, opts);
const extras: MountOptions = { config: { extras: true } };

const wire = (m: M) => m.cloud.commands.map((c) => [c.op, c.data]);
const mode = (tsMode: number) => ['setTsMode', { tsMode }];
const heat = (heatToTemp: number) => ['setHoldStatus', { heatToTemp, holdStatus: 1 }];
const cool = (coolToTemp: number) => ['setHoldStatus', { coolToTemp, holdStatus: 1 }];
const fan = (fanMode: number) => ['setFanMode', { fanMode }];
const eco = (ecoType: number) => ['setECOType', { ecoType }];

const c = (f: number) => ((f - 32) * 5) / 9;
const tenth = (v: number) => Math.round(v * 10) / 10;
const read = async (m: M, name: string) => tenth(await m.get(name));
const snapshot = (m: M) => ({ ...m.state.toJSON(), lastUpdateTs: 0 });
const layout = (m: M) => m.services.map((s) => `${s.constructor.name}:${s.subtype ?? ''}:${s.isPrimaryService}:${s.characteristics.map((ch) => ch.UUID).sort().join()}`);

function followUps(m: M): number[] {
  const calls: number[] = [];
  m.link.pollLater = (ms: number) => { calls.push(ms); };
  return calls;
}

function variant(change: (d: any) => void, opts: MountOptions = {}): Promise<M> {
  class Variant extends ThermostatAccessory {
    constructor(host: AccessoryHost, a: PlatformAccessory, link: DeviceLink<VeSyncThermostat>) {
      change(link.device);
      super(host, a, link);
    }
  }
  return fahrenheit({}, { ...opts, using: Variant });
}

function sample(ch: Characteristic): any {
  const p = ch.props;
  if (p.format === 'bool') return !ch.value;
  if (p.validValues?.length) return p.validValues.find((v) => v !== ch.value && v !== 0) ?? p.validValues[0];
  return Math.round(((p.minValue ?? 0) + (p.maxValue ?? 100)) / 2);
}

describe('thermostat family', () => {
  test('has models', () => assert.ok(models('thermostat').length > 0));
  for (const model of models('thermostat')) {
    for (const all of [false, true]) {
      test(`${model} works end to end${all ? ' with extras' : ''}`, async () => {
        const m = await mount<VeSyncThermostat>(model, all ? extras : {});
        assert.ok(m.handler instanceof ThermostatAccessory);
        assert.equal(m.primary.UUID, S.Thermostat.UUID);
        assert.ok(m.primary.isPrimaryService);
        assert.equal(accessoriesFor(m.device, hap, testConfig())[0].category, hap.Categories.THERMOSTAT);
        const chars = m.services.flatMap((s: Service) => s.characteristics.map((ch) => ({ ch, perms: ch.props.perms as string[] })));
        for (const { ch, perms } of chars) if (perms.includes('pr')) assert.notEqual(await ch.handleGetRequest(), null);
        for (const { ch, perms } of chars) {
          if (!perms.includes('pw')) continue;
          await ch.handleSetRequest(sample(ch));
          await tick();
        }
        assert.ok(m.cloud.ops.includes('setTsMode'));
        assert.ok(m.cloud.ops.includes('setHoldStatus'));
        assert.equal(m.log.text('warn'), '');
        const before = layout(m);
        const r = await m.remount();
        assert.deepEqual(layout(r), before);
      });
    }
  }
});

describe('thermostat readings', () => {
  test('default layout and Fahrenheit readings in Celsius', async () => {
    const m = await fahrenheit();
    assert.equal(m.describe(), 'Thermostat');
    assert.equal(await m.get(MODE), AUTO);
    assert.equal(await m.get(NOW), C[NOW].COOL);
    assert.equal(await read(m, 'CurrentTemperature'), 24.2);
    assert.equal(await read(m, LOW), 15.6);
    assert.equal(await read(m, HIGH), 21.1);
    assert.equal(await read(m, TARGET), 18.3);
    assert.equal(await m.get('CurrentRelativeHumidity'), 56);
    assert.equal(await m.get(UNITS), C[UNITS].FAHRENHEIT);
    assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 2, 3]);
    assert.deepEqual(m.cloud.ops, []);
  });

  test('Celsius readings', async () => {
    const m = await celsius({ tempUnit: 'C' });
    assert.equal(await read(m, 'CurrentTemperature'), 21.3);
    assert.equal(await read(m, LOW), 19);
    assert.equal(await read(m, TARGET), 22);
    assert.equal(await m.get(UNITS), C[UNITS].CELSIUS);
  });

  for (const [work, hk, target] of [[HEAT, HEAT, 19], [EM_HEAT, HEAT, 19], [COOL, COOL, 25], [AUTO, AUTO, 22], [SMART, AUTO, 22]]) {
    test(`work mode ${work} reads as ${hk}`, async () => {
      const m = await celsius({ workMode: work });
      assert.equal(await m.get(MODE), hk);
      assert.equal(await read(m, TARGET), target);
    });
  }

  test('off keeps the last target', async () => {
    const m = await celsius({ workMode: COOL });
    await m.report({ workMode: OFF, workStatus: 0 });
    assert.equal(m.cached(MODE), OFF);
    assert.equal(m.cached(NOW), OFF);
    assert.equal(await read(m, TARGET), 25);
  });

  test('off from the start shows a setpoint until a mode is used', async () => {
    const cases: [number[], number][] = [[[0, 1, 2, 3, 5], 22], [[0, 1], 19], [[0, 4], 19], [[0, 2], 25], [[0, 1, 2], 19]];
    for (const [supportMode, target] of cases) {
      const m = await celsius({ workMode: OFF, workStatus: 0, supportMode });
      assert.equal(await read(m, TARGET), target, supportMode.join());
      assert.deepEqual(m.cloud.ops, []);
    }
    const f = await fahrenheit({ workMode: OFF });
    assert.equal(await read(f, TARGET), 18.3);
    await f.set(MODE, COOL);
    await f.set(MODE, OFF);
    assert.equal(tenth(f.cached(TARGET)), 21.1);

    const late = await celsius({}, { raw: { connectionStatus: 'offline' }, prepare: (cl) => { cl.failStatus = CODES.offline; cl.status.workMode = OFF; } });
    late.cloud.failStatus = null;
    await late.report();
    assert.equal(tenth(late.cached(TARGET)), 22);
  });

  for (const [status, hk] of [[0, 0], [1, 1], [2, 2], [3, 1]]) {
    test(`work status ${status} reads as ${hk}`, async () => {
      const m = await celsius({ workStatus: status });
      assert.equal(await m.get(NOW), hk);
    });
  }

  test('setpoint limits come from the driver', async () => {
    const f = await fahrenheit();
    const k = await celsius();
    for (const name of [TARGET, LOW, HIGH]) {
      const a = f.char(name).props, b = k.char(name).props;
      assert.deepEqual([a.minValue, a.maxValue, a.minStep], [0, 37.2, 0.1]);
      assert.deepEqual([b.minValue, b.maxValue, b.minStep], [0, 37, 0.1]);
    }
  });

  test('unknown values keep the last reading', async () => {
    const m = await celsius({ workMode: COOL, workStatus: 2, fanMode: 2, ecoType: 4 }, extras);
    await m.report({ workMode: 9, workStatus: 9, fanMode: 9, ecoType: 9, humidity: 140, temperature: 500 });
    assert.equal(await m.get(MODE), COOL);
    assert.equal(await m.get(NOW), COOL);
    assert.equal(await m.get('CurrentRelativeHumidity'), 56);
    assert.equal(await read(m, 'CurrentTemperature'), 21.3);
    assert.equal(await m.get('On', 'fan-on'), true);
    assert.equal(await m.get('On', 'eco-mode'), true);
    assert.equal(await m.get('On', 'smart-mode'), false);
    m.patch({ workMode: AUTO, temperatureUnit: 'k', fanMode: null, ecoType: null });
    assert.equal(await m.get(UNITS), C[UNITS].CELSIUS);
    assert.equal(await read(m, TARGET), 25);
    assert.equal(await read(m, LOW), 19);
    assert.equal(m.log.text('error'), '');
  });

  test('offline devices report No Response', async () => {
    const m = await fahrenheit();
    m.cloud.failStatus = CODES.offline;
    await m.report();
    await rejectsHap(m.get(MODE));
    await rejectsHap(m.get('CurrentTemperature'));
    await rejectsHap(m.set(MODE, OFF));
    assert.deepEqual(m.cloud.ops, []);
  });
});

describe('thermostat modes', () => {
  test('selects each mode and follows up', async () => {
    const m = await celsius();
    const polls = followUps(m);
    for (const v of [HEAT, COOL, AUTO, OFF]) {
      await m.set(MODE, v);
      assert.equal(m.state.workMode, v);
      assert.equal(m.cached(MODE), v);
    }
    assert.deepEqual(wire(m), [mode(HEAT), mode(COOL), mode(AUTO), mode(OFF)]);
    assert.equal(polls.length, 4);
    await m.set(MODE, OFF);
    assert.equal(m.cloud.ops.length, 4);
    assert.equal(polls.length, 4);
  });

  test('repeating the shown mode keeps emergency heat and smart mode', async () => {
    const em = await celsius({ workMode: EM_HEAT, supportMode: [0, 1, 2, 3, 4, 5] });
    await em.set(MODE, HEAT);
    assert.deepEqual(em.cloud.ops, []);
    await em.set(MODE, COOL);
    await em.set(MODE, HEAT);
    assert.deepEqual(wire(em), [mode(COOL), mode(HEAT)]);
    const smart = await celsius({ workMode: SMART });
    await smart.set(MODE, AUTO);
    assert.deepEqual(smart.cloud.ops, []);
  });

  test('falls back to the only variant a device has', async () => {
    const m = await celsius({ workMode: OFF, supportMode: [0, 4, 5] });
    assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 3]);
    await m.set(MODE, AUTO);
    await m.set(MODE, HEAT);
    assert.deepEqual(wire(m), [mode(SMART), mode(EM_HEAT)]);
  });

  test('a heat-only system has no thresholds', async () => {
    const m = await celsius({ workMode: HEAT, supportMode: [0, 1] }, extras);
    assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 3]);
    assert.equal(m.has(LOW), false);
    assert.equal(m.has(HIGH), false);
    assert.equal(m.find('smart-mode'), undefined);
    await rejectsHap(m.set(MODE, COOL), -70410);
    await assert.rejects((m.handler as any).apply({ mode: COOL }), /not supported/);
    assert.deepEqual(m.cloud.ops, []);
  });

  test('modes learned after setup are applied and remembered', async () => {
    const m = await fahrenheit({}, { raw: { connectionStatus: 'offline' }, prepare: (cl) => { cl.failStatus = CODES.offline; cl.status.supportMode = [0, 1]; cl.status.workMode = 1; } });
    assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 2, 3]);
    await rejectsHap(m.get(MODE));
    m.cloud.failStatus = null;
    await m.report();
    assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 3]);
    assert.equal(m.cached(MODE), HEAT);
    await m.set(MODE, OFF);
    await m.set(MODE, AUTO);
    assert.deepEqual(wire(m), [mode(OFF), mode(HEAT)]);
    const r = await m.remount();
    assert.deepEqual(r.char(MODE).props.validValues, [0, 1, 3]);
    assert.equal(r.has(LOW), false);
  });

  test('a device reporting no modes keeps the HomeKit defaults', async () => {
    const m = await celsius({ supportMode: [] });
    assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 2, 3]);
    const off = await celsius({ supportMode: [0], workMode: OFF });
    assert.deepEqual(off.char(MODE).props.validValues, [0]);
  });
});

describe('auto on a thermostat without auto mode', () => {
  for (const [supportMode, work, hk, command] of [[[0, 1], HEAT, HEAT, heat(23)], [[0, 4], EM_HEAT, HEAT, heat(23)], [[0, 2], COOL, COOL, cool(23)]] as [number[], number, number, unknown[]][]) {
    test(`Siri turns on a system with modes ${supportMode.join()}`, async () => {
      const m = await celsius({ workMode: OFF, workStatus: 0, supportMode });
      assert.deepEqual(m.char(MODE).props.validValues, [OFF, hk, AUTO]);
      assert.equal(m.has(LOW) || m.has(HIGH), false);
      await m.set(MODE, AUTO);
      assert.deepEqual(wire(m), [mode(work)]);
      assert.equal(m.cached(MODE), hk);
      await m.scene([MODE, AUTO], [TARGET, 23]);
      assert.deepEqual(wire(m), [mode(work), command]);
      assert.equal(m.cached(MODE), hk);
      await m.set(MODE, OFF);
      m.cloud.clear();
      await m.scene([TARGET, 23], [MODE, AUTO]);
      assert.deepEqual(wire(m), [mode(work)]);
      assert.equal(m.cached(MODE), hk);
    });
  }

  test('Siri sets the temperature of a heat-only system in Fahrenheit', async () => {
    const m = await fahrenheit({ workMode: OFF, workStatus: 0, supportMode: [0, 1] });
    await m.scene([MODE, AUTO], [TARGET, 22]);
    assert.deepEqual(wire(m), [mode(HEAT), heat(72)]);
    assert.equal(m.cached(MODE), HEAT);
  });

  const both = [0, 1, 2];
  const cases: [string, number, number | undefined, unknown[][]][] = [
    ['heats toward a higher target', OFF, 23, [mode(HEAT), heat(23)]],
    ['cools toward a lower target', OFF, 20, [mode(COOL), cool(20)]],
    ['heats without a target', OFF, undefined, [mode(HEAT)]],
    ['keeps cooling without a target', COOL, undefined, []],
    ['keeps heating without a target', HEAT, undefined, []],
    ['switches from heating to cooling for a lower target', HEAT, 20, [mode(COOL), cool(20)]],
  ];
  for (const [name, workMode, target, expected] of cases) {
    test(`with heat and cool it ${name}`, async () => {
      const m = await celsius({ workMode, supportMode: both });
      assert.deepEqual(m.char(MODE).props.validValues, [0, 1, 2, 3]);
      assert.equal(m.has(LOW) || m.has(HIGH), false);
      if (target === undefined) await m.set(MODE, AUTO);
      else await m.scene([MODE, AUTO], [TARGET, target]);
      assert.deepEqual(wire(m), expected);
      assert.equal(m.cached(MODE), m.state.workMode);
    });
  }

  test('a rejected mode leaves the system off', async () => {
    const m = await celsius({ workMode: OFF, supportMode: [0, 1] });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.scene([MODE, AUTO], [TARGET, 22]));
    assert.deepEqual(wire(m), [mode(HEAT)]);
    assert.equal(m.cached(MODE), OFF);
  });
});

describe('thermostat setpoints', () => {
  test('heat and cool use their own setpoint', async () => {
    const h = await celsius({ workMode: HEAT });
    const polls = followUps(h);
    await h.set(TARGET, 21.5);
    await h.set(TARGET, 21.5);
    assert.deepEqual(wire(h), [heat(21.5)]);
    assert.equal(h.state.heatToTemp, 21.5);
    assert.equal(polls.length, 1);
    const k = await celsius({ workMode: COOL });
    await k.set(TARGET, 23.2);
    assert.deepEqual(wire(k), [cool(23)]);
    assert.equal(tenth(k.cached(TARGET)), 23);
    const e = await celsius({ workMode: EM_HEAT });
    await e.set(TARGET, 20);
    assert.deepEqual(wire(e), [heat(20)]);
  });

  test('every whole degree Fahrenheit round-trips', async () => {
    const m = await fahrenheit({ workMode: HEAT });
    for (let f = 32; f <= 99; f++) {
      await m.report({ heatToTemp: f });
      const shown = await m.get(TARGET);
      await m.set(TARGET, shown);
      assert.deepEqual(m.cloud.ops, [], `${f} °F was rewritten`);
    }
    for (const f of [32, 55, 68, 72, 99]) {
      m.patch({ heatToTemp: 40 });
      await m.set(TARGET, tenth(c(f)));
      assert.deepEqual(wire(m).at(-1), heat(f));
    }
  });

  test('limits in Celsius', async () => {
    const m = await celsius({ workMode: HEAT });
    await m.set(TARGET, 0);
    await m.set(TARGET, 37);
    await (m.handler as any).apply({ target: -5 });
    assert.deepEqual(wire(m), [heat(0), heat(37), heat(0)]);
  });

  test('in heat or cool only the matching threshold applies', async () => {
    const h = await celsius({ workMode: HEAT });
    await h.set(HIGH, 28);
    await h.set(LOW, 20);
    await h.scene([TARGET, 20], [LOW, 21]);
    await h.scene([TARGET, 22], [LOW, 23]);
    assert.deepEqual(wire(h), [heat(20), heat(21), heat(22)]);
    const k = await celsius({ workMode: COOL });
    await k.set(LOW, 15);
    await k.set(HIGH, 26);
    assert.deepEqual(wire(k), [cool(26)]);
  });

  test('temperature writes while off are ignored', async () => {
    const m = await celsius({ workMode: OFF });
    await m.set(TARGET, 24);
    await m.set(LOW, 18);
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(tenth(m.cached(TARGET)), 22);
    const r = await celsius({ workMode: HEAT });
    await r.scene([TARGET, 25], [MODE, OFF]);
    assert.deepEqual(wire(r), [mode(OFF)]);
    assert.equal(tenth(r.cached(TARGET)), 19);
  });

  test('temperature writes fail while the mode or setpoints are unknown', async () => {
    const m = await celsius();
    m.patch({ workMode: 9 });
    await rejectsHap(m.set(TARGET, 20));
    m.patch({ workMode: AUTO, temperatureUnit: 'k' });
    await rejectsHap(m.set(TARGET, 20));
    m.patch({ temperatureUnit: 'c', coolToTemp: null });
    await rejectsHap(m.set(TARGET, 20));
    assert.deepEqual(m.cloud.ops, []);
    m.patch({ workMode: COOL });
    await m.set(TARGET, 24);
    assert.deepEqual(wire(m), [cool(24)]);
  });

  test('the display unit cannot be changed', async () => {
    const m = await fahrenheit();
    await m.set(UNITS, C[UNITS].CELSIUS);
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(m.cached(UNITS), C[UNITS].FAHRENHEIT);
  });
});

describe('thermostat auto range', () => {
  const cases: [string, [string, number][], unknown[][]][] = [
    ['moves one threshold', [[LOW, 20]], [heat(20)]],
    ['moves the other threshold', [[HIGH, 24]], [cool(24)]],
    ['ignores unchanged thresholds', [[LOW, 19], [HIGH, 25]], []],
    ['raises both, cooling first', [[LOW, 27], [HIGH, 30]], [cool(30), heat(27)]],
    ['lowers both, heating first', [[HIGH, 17], [LOW, 14]], [heat(14), cool(17)]],
    ['pushes cooling up to keep the deadband', [[LOW, 24]], [cool(26), heat(24)]],
    ['pushes heating down to keep the deadband', [[HIGH, 20]], [heat(18), cool(20)]],
    ['pushes when the other threshold is only repeated', [[LOW, 24], [HIGH, 25]], [cool(26), heat(24)]],
    ['widens a pair that is too close', [[LOW, 21], [HIGH, 21]], [cool(22), heat(20)]],
    ['untangles a crossed pair', [[LOW, 23], [HIGH, 21]], [cool(23), heat(21)]],
    ['stops at the upper limit', [[LOW, 37]], [cool(37), heat(35)]],
    ['stops at the lower limit', [[HIGH, 0]], [heat(0), cool(2)]],
    ['shifts the range for a single target', [[TARGET, 24]], [cool(27), heat(21)]],
    ['shifts the range down', [[TARGET, 20]], [heat(17), cool(23)]],
    ['keeps a shifted range inside the limits', [[TARGET, 36]], [cool(37), heat(31)]],
    ['ignores an unchanged target', [[TARGET, 22]], []],
    ['prefers changed thresholds over a target', [[TARGET, 30], [LOW, 18]], [heat(18)]],
    ['uses the target when thresholds are only repeated', [[TARGET, 23], [LOW, 19], [HIGH, 25]], [cool(26), heat(20)]],
  ];
  for (const [name, writes, expected] of cases) {
    test(name, async () => {
      const m = await celsius();
      await m.scene(...writes);
      assert.deepEqual(wire(m), expected);
      assert.ok(m.state.coolToTemp - m.state.heatToTemp >= 2);
      assert.equal(tenth(m.cached(LOW)), m.state.heatToTemp);
      assert.equal(tenth(m.cached(HIGH)), m.state.coolToTemp);
    });
  }

  test('keeps the deadband in Fahrenheit', async () => {
    const m = await fahrenheit();
    await m.set(LOW, tenth(c(69)));
    assert.deepEqual(wire(m), [cool(73), heat(69)]);
    m.cloud.clear();
    await m.scene([TARGET, await m.get(TARGET)], [LOW, await m.get(LOW)], [HIGH, await m.get(HIGH)], [MODE, AUTO]);
    await m.set(TARGET, await m.get(TARGET));
    assert.deepEqual(m.cloud.ops, []);
  });

  test('an odd Fahrenheit range replayed unchanged sends nothing', async () => {
    const m = await fahrenheit({ heatToTemp: 65, coolToTemp: 72 });
    await m.set(TARGET, await m.get(TARGET));
    assert.deepEqual(m.cloud.ops, []);
  });

  for (const deadband of [0, 10]) {
    test(`deadband ${deadband} is not enforced, but the pair never crosses`, async () => {
      const m = await celsius({ deadband });
      await m.set(LOW, 27);
      assert.deepEqual(wire(m), [cool(27), heat(27)]);
    });
  }
});

describe('thermostat smart mode', () => {
  const cases: [string, [string, number][], unknown[][]][] = [
    ['one threshold', [[LOW, 20]], [heat(20)]],
    ['the other threshold', [[HIGH, 24]], [cool(24)]],
    ['a wider range', [[MODE, AUTO], [LOW, 17], [HIGH, 27]], [heat(17), cool(27)]],
    ['a single target', [[TARGET, 23]], [cool(26), heat(20)]],
  ];
  for (const [name, writes, expected] of cases) {
    test(`${name} moves to auto and applies the range`, async () => {
      const m = await celsius({ workMode: SMART }, extras);
      const polls = followUps(m);
      await m.scene(...writes);
      assert.deepEqual(wire(m), [mode(AUTO), ...expected]);
      assert.equal(m.state.workMode, AUTO);
      assert.equal(m.cached(MODE), AUTO);
      assert.equal(m.cached('On', 'smart-mode'), false);
      assert.equal(tenth(m.cached(LOW)), m.state.heatToTemp);
      assert.equal(tenth(m.cached(HIGH)), m.state.coolToTemp);
      assert.equal(tenth(m.cached(TARGET)), (m.state.heatToTemp + m.state.coolToTemp) / 2);
      assert.equal(polls.length, 1);
    });
  }

  test('works in Fahrenheit', async () => {
    const m = await fahrenheit({ workMode: SMART });
    await m.set(TARGET, tenth(c(70)));
    assert.deepEqual(wire(m), [mode(AUTO), cool(75), heat(65)]);
  });

  test('unchanged setpoints stay in smart mode', async () => {
    for (const supportMode of [[0, 1, 2, 3, 5], [0, 1, 2, 5]]) {
      const m = await fahrenheit({ workMode: SMART, supportMode });
      await m.scene([MODE, AUTO], [TARGET, await m.get(TARGET)], [LOW, await m.get(LOW)], [HIGH, await m.get(HIGH)]);
      await m.set(TARGET, await m.get(TARGET));
      assert.deepEqual(m.cloud.ops, []);
      assert.equal(m.state.workMode, SMART);
    }
    const top = await celsius({ workMode: SMART, heatToTemp: 31, coolToTemp: 37 });
    await top.set(TARGET, 36);
    assert.deepEqual(top.cloud.ops, []);
  });

  test('without auto a new setpoint is rejected', async () => {
    const m = await celsius({ workMode: SMART, supportMode: [0, 1, 2, 5] });
    const before = snapshot(m);
    await rejectsHap(m.set(TARGET, 23));
    await rejectsHap(m.set(LOW, 20));
    await tick();
    assert.deepEqual(m.cloud.ops, []);
    assert.deepEqual(snapshot(m), before);
    assert.equal(tenth(m.cached(TARGET)), 22);
    assert.equal(tenth(m.cached(LOW)), 19);
    assert.match(m.log.text('warn'), /Smart mode/);
    await m.scene([MODE, HEAT], [TARGET, 21]);
    assert.deepEqual(wire(m), [mode(HEAT), heat(21)]);
  });

  test('the smart switch enters and leaves smart mode', async () => {
    const m = await celsius({ workMode: HEAT }, extras);
    await m.set('On', false, 'smart-mode');
    await m.set('On', true, 'smart-mode');
    await m.set('On', true, 'smart-mode');
    assert.equal(m.cached(MODE), AUTO);
    await m.set('On', false, 'smart-mode');
    assert.deepEqual(wire(m), [mode(SMART), mode(AUTO)]);
    m.cloud.clear();
    await m.scene([MODE, AUTO], ['On', true, 'smart-mode'], [TARGET, 22]);
    assert.deepEqual(wire(m), [mode(SMART)]);
    m.cloud.clear();
    await m.scene(['On', true, 'smart-mode'], [MODE, OFF]);
    assert.deepEqual(wire(m), [mode(OFF)]);
    m.cloud.clear();
    await m.scene([MODE, AUTO], ['On', true, 'smart-mode'], [TARGET, 20]);
    assert.deepEqual(wire(m), [mode(AUTO), heat(17), cool(23)]);
    assert.equal(m.cached('On', 'smart-mode'), false);
  });
});

describe('thermostat scenes', () => {
  test('the mode is applied before the setpoint it selects', async () => {
    const m = await celsius({ workMode: HEAT });
    await m.scene([TARGET, 26], [MODE, COOL]);
    assert.deepEqual(wire(m), [mode(COOL), cool(26)]);
  });

  test('from off into auto with both thresholds', async () => {
    const m = await celsius({ workMode: OFF });
    await m.scene([HIGH, 26], [LOW, 20], [MODE, AUTO]);
    assert.deepEqual(wire(m), [mode(AUTO), cool(26), heat(20)]);
  });

  test('rapid writes collapse into the last one', async () => {
    const m = await celsius({ workMode: HEAT }, { windowMs: 20 });
    await Promise.all([m.set(TARGET, 20), m.set(TARGET, 21), m.set(TARGET, 22)]);
    assert.deepEqual(wire(m), [heat(22)]);
  });
});

describe('thermostat extras', () => {
  test('layout', async () => {
    const m = await celsius({}, extras);
    assert.equal(m.describe(), 'Thermostat, Switch:smart-mode, Switch:eco-mode, Switch:fan-on, Switch:fan-circulate');
    const only = await celsius({}, { config: { extras: { settings: true } } });
    assert.equal(only.describe(), 'Thermostat, Switch:fan-on, Switch:fan-circulate');
  });

  test('eco mode restores the earlier level', async () => {
    const m = await celsius({ ecoType: 2 }, extras);
    assert.equal(await m.get('On', 'eco-mode'), false);
    await m.set('On', false, 'eco-mode');
    await m.set('On', true, 'eco-mode');
    assert.equal(m.state.ecoType, 4);
    await m.set('On', true, 'eco-mode');
    const r = await m.remount({ status: { ecoType: 4 } });
    await r.set('On', false, 'eco-mode');
    assert.deepEqual([...wire(m), ...wire(r)], [eco(4), eco(2)]);
  });

  test('eco mode falls back to balance', async () => {
    const m = await celsius({ ecoType: 5 }, extras);
    assert.equal(await m.get('On', 'eco-mode'), true);
    await m.set('On', false, 'eco-mode');
    m.patch({ ecoType: 9 });
    await m.set('On', true, 'eco-mode');
    assert.deepEqual(wire(m), [eco(3), eco(4)]);
  });

  test('fan switches', async () => {
    const m = await celsius({}, extras);
    await m.set('On', false, 'fan-on');
    await m.set('On', true, 'fan-on');
    await m.set('On', true, 'fan-on');
    assert.equal(m.state.fanMode, 2);
    await m.set('On', true, 'fan-circulate');
    assert.equal(m.cached('On', 'fan-on'), false);
    await m.set('On', false, 'fan-on');
    await m.set('On', false, 'fan-circulate');
    assert.deepEqual(wire(m), [fan(2), fan(3), fan(1)]);
  });

  test('fan switches in a scene', async () => {
    const m = await celsius({ fanMode: 2, workMode: OFF }, extras);
    await m.scene(['On', true, 'fan-circulate'], ['On', false, 'fan-on'], [MODE, HEAT]);
    assert.deepEqual(wire(m), [mode(HEAT), fan(3)]);
  });

  test('extras follow the driver capabilities', async () => {
    const m = await variant((d) => { d.fanModes = [1, 2]; d.ecoTypes = [1, 5]; }, extras);
    assert.equal(m.describe(), 'Thermostat, Switch:smart-mode, Switch:eco-mode, Switch:fan-on');
    await m.set('On', true, 'eco-mode');
    await m.set('On', false, 'eco-mode');
    assert.deepEqual(wire(m), [eco(5), eco(1)]);
    const bare = await variant((d) => { d.fanModes = [2]; d.ecoTypes = [4]; }, extras);
    assert.equal(bare.describe(), 'Thermostat, Switch:smart-mode');
    const circ = await variant((d) => { d.fanModes = [1, 3]; d.supports = (cap: string) => cap === 'fanMode'; }, extras);
    assert.equal(circ.describe(), 'Thermostat, Switch:smart-mode, Switch:fan-circulate');
    const fixed = await variant((d) => { d.supports = (cap: string) => cap !== 'fanMode'; }, extras);
    assert.equal(fixed.describe(), 'Thermostat, Switch:smart-mode, Switch:eco-mode');
  });

  test('the setpoint increment comes from the driver', async () => {
    const m = await variant((d) => { Object.defineProperty(d, 'temperatureStep', { value: 1 }); },
      { status: { tempUnit: 'c', workMode: HEAT, temperature: 21, heatToTemp: 19, coolToTemp: 25 } });
    await m.set(TARGET, 20.4);
    await m.set(TARGET, 20.3);
    assert.deepEqual(wire(m), [heat(20)]);
  });
});

describe('thermostat failures', () => {
  const writes: [string, any, string?, Json?][] = [
    [MODE, OFF], [TARGET, 30], [TARGET, 30, undefined, { workMode: HEAT }], [TARGET, 30, undefined, { workMode: COOL }],
    [TARGET, 30, undefined, { workMode: SMART }], [LOW, 20], [HIGH, 26],
    ['On', true, 'eco-mode'], ['On', false, 'eco-mode', { ecoType: 4 }], ['On', true, 'fan-on'], ['On', true, 'smart-mode'],
  ];
  for (const [name, value, svc, status] of writes) {
    test(`a rejected ${svc ?? name} ${JSON.stringify(status ?? {})} fails and changes nothing`, async () => {
      const m = await celsius(status, extras);
      const polls = followUps(m);
      const before = snapshot(m);
      const shown = await m.get(name, svc);
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set(name, value, svc));
      await tick();
      assert.deepEqual(snapshot(m), before);
      assert.equal(await m.get(name, svc), shown);
      assert.equal(polls.length, 0);
      m.cloud.failCommands = null;
      await m.set(name, value, svc);
      assert.equal(await m.get(name, svc), value);
    });
  }

  test('a rejected mode stops the setpoint', async () => {
    const m = await celsius({ workMode: HEAT });
    m.cloud.failCommands = 'network';
    await rejectsHap(m.scene([MODE, COOL], [TARGET, 27]));
    assert.deepEqual(wire(m), [mode(COOL)]);
  });

  test('a partial change still follows up', async () => {
    const m = await celsius({ workMode: HEAT });
    const polls = followUps(m);
    m.cloud.handler = (call) => (call.op === 'setHoldStatus' ? { code: CODES.rejected, msg: 'no', result: null } : undefined);
    await rejectsHap(m.scene([MODE, COOL], [TARGET, 27]));
    assert.equal(m.state.workMode, COOL);
    assert.equal(polls.length, 1);
  });
});

test('thermostat adopts a cached accessory with stale controls', async () => {
  const a = newAccessory('Hall', hap.uuid.generate('hall'));
  a.context.device = { cid: 'LTM-A401S-WUS-CID', deviceType: MODEL };
  const svc = a.addService(S.Thermostat);
  svc.updateCharacteristic(C[TARGET], 30);
  svc.getCharacteristic(C.TargetRelativeHumidity);
  a.addService(S.Switch, 'Old', 'old');
  const m = await fahrenheit({}, { cached: serialize(a) });
  assert.deepEqual(layout(m), layout(await fahrenheit()));
  assert.equal(m.char(TARGET).props.minValue, 0);
});
