import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { accessoriesFor } from '../../src/accessories';
import { AirQualityAccessory, airQualityValue, hasAirQuality } from '../../src/accessories/airQuality';
import { C, CODES, Controller, type Json, type MountOptions, type Mounted, S, hap, models, mount, newAccessory, rejectsHap, serialize, testConfig } from '../helpers/harness';

const SPROUT = 'LAP-B851S-WUS';
const aq = (model: string, opts: MountOptions = {}) => mount(model, { suffix: '-AQ', ...opts });
const layout = (m: Mounted) => m.services.map((s) => `${s.UUID}/${s.subtype ?? ''}/${s.isPrimaryService}/${s.characteristics.map((c) => c.UUID).sort()}`);
const readable = (s: { characteristics: any[] }) => s.characteristics.filter((c) => c.UUID !== C.Name.UUID);
const EXTRA_SENSORS = 'TemperatureSensor:temperature, HumiditySensor:humidity, CarbonDioxideSensor:co2';

/** Readings of every purifier family's fixture. null: the model has no air quality sensor. */
const MODELS: Record<string, Json | null> = {
  Core200S: null,
  Core300S: { AirQuality: 2, PM2_5Density: 3 },
  Core400S: { AirQuality: 2, PM2_5Density: 3 },
  Core600S: { AirQuality: 2, PM2_5Density: 3 },
  'LV-PUR131S': { AirQuality: 2 },
  'LV-RH131S': { AirQuality: 1 },
  'LAP-V102S': { AirQuality: 2, PM2_5Density: 3 },
  'LAP-V201S': { AirQuality: 2, PM2_5Density: 3 },
  EL551S: { AirQuality: 2, PM2_5Density: 3, PM10Density: 5 },
  [SPROUT]: { AirQuality: 1, PM2_5Density: 3, PM10Density: 5 },
  'LAP-P501S': { AirQuality: 1, PM2_5Density: 3 },
  'LAP-P201S': { AirQuality: 2, PM2_5Density: 12 },
  'LAP-C341S': { AirQuality: 1, PM2_5Density: 2, PM10Density: 3 },
  'LAP-C511S': { AirQuality: 1, PM2_5Density: 1, PM10Density: 3 },
};

async function readings(svc: any): Promise<Json> {
  const out: Json = {};
  for (const c of readable(svc)) {
    assert.ok(!c.props.perms.includes('pw'));
    out[c.constructor.name] = await c.handleGetRequest();
  }
  return out;
}

describe('every model', () => {
  test('the table covers every purifier', () => assert.deepEqual(Object.keys(MODELS).sort(), models('purifier').sort()));

  for (const [model, want] of Object.entries(MODELS)) {
    if (!want) {
      test(`${model} has no sensor`, async () => {
        const m = await mount(model, { config: { separateAirQuality: false, extras: true } });
        assert.equal(m.find('AirQualitySensor'), undefined);
        assert.equal(accessoriesFor(m.device, hap, testConfig()).length, 1);
      });
      continue;
    }
    const sensors = model === SPROUT ? `, ${EXTRA_SENSORS}` : '';

    test(model, async () => {
      const m = await aq(model);
      assert.equal(m.describe(), `AirQualitySensor${sensors}`);
      assert.ok(m.handler.name.endsWith(' Air Quality'));
      assert.equal(await m.get('Name', 'AccessoryInformation'), m.handler.name);
      assert.deepEqual(await readings(m.primary), want);
      for (const s of m.services) await readings(s);
      assert.deepEqual(m.cloud.ops, []);
      const r = await m.remount();
      assert.deepEqual(layout(r), layout(m));
      assert.deepEqual(await readings(r.primary), want);
    });

    test(`${model} without extra sensors`, async () => {
      const m = await aq(model, { config: { extras: { sensors: false } } });
      assert.equal(m.describe(), 'AirQualitySensor');
      assert.deepEqual(await readings(m.primary), want);
    });

    test(`${model} embedded`, async () => {
      const config = { separateAirQuality: false, extras: true };
      const m = await mount(model, { config });
      assert.equal(accessoriesFor(m.device, hap, testConfig(config)).length, 1);
      const svc = m.svc('air-quality');
      assert.equal(svc.UUID, S.AirQualitySensor.UUID);
      assert.equal(svc.displayName, 'Air Quality');
      assert.equal(svc.isPrimaryService, false);
      assert.deepEqual(await readings(svc), want);
      assert.ok(m.describe().includes(`AirQualitySensor:air-quality${sensors}`), m.describe());
      assert.equal(m.services.filter((s) => /Sensor$/.test(s.constructor.name)).length, sensors ? 4 : 1);
    });
  }
});

describe('capabilities', () => {
  const only = (...caps: string[]) => ({ supports: (c: string) => caps.includes(c) }) as any;

  test('a density sensor alone is enough', () => {
    assert.equal(hasAirQuality(only('pm25')), true);
    assert.equal(hasAirQuality(only('pm10')), true);
    assert.equal(hasAirQuality(only('airQuality')), true);
    assert.equal(hasAirQuality(only()), false);
  });

  test('VOC and NO2 are never exposed', async () => {
    assert.equal(hasAirQuality(only('voc', 'no2')), false);
    for (const model of ['LAP-C511S', 'LAP-P501S', SPROUT]) {
      const m = await aq(model, { config: { extras: true }, status: { VOC: 284, NO2: 6 } });
      assert.equal(m.state.voc, 284);
      assert.deepEqual(Object.keys(await readings(m.primary)).sort(), Object.keys(MODELS[model]!).sort());
    }
  });
});

describe('air quality level', () => {
  test('mapping', () => {
    assert.deepEqual([1, 2, 3, 4].map((l) => airQualityValue(l, 500)), [1, 2, 3, 4]);
    assert.deepEqual([0, 12, 12.5, 35, 35.5, 55, 55.5, 999].map((p) => airQualityValue(null, p)), [1, 1, 2, 2, 3, 3, 4, 4]);
    assert.deepEqual([-1, 0, 5, 2.5, NaN, undefined].map((l) => airQualityValue(l, 20)), [2, 2, 2, 2, 2, 2]);
    assert.deepEqual([null, undefined, NaN, -1].map((p) => airQualityValue(-1, p)), [0, 0, 0, 0]);
  });

  test('device levels', async () => {
    const m = await aq('Core300S');
    assert.deepEqual(m.char('AirQuality').props.validValues, [0, 1, 2, 3, 4]);
    for (const l of [1, 2, 3, 4]) {
      await m.report({ air_quality: l });
      assert.equal(m.cached('AirQuality'), l);
      assert.equal(await m.get('AirQuality'), l);
    }
    const a = await aq('LV-PUR131S');
    for (const [s, l] of [['excellent', 1], ['good', 2], ['fine', 3], ['bad', 4], ['weird', 0]] as const) {
      await a.report({ airQuality: s });
      assert.equal(await a.get('AirQuality'), l);
    }
  });

  test('falls back to PM2.5, then unknown', async () => {
    const m = await aq('Core300S', { status: { air_quality: 9, air_quality_value: 40 } });
    assert.equal(await m.get('AirQuality'), 3);
    await m.report({ air_quality: null, air_quality_value: 120 });
    assert.equal(m.cached('AirQuality'), 4);
    await m.report({ air_quality_value: null });
    assert.equal(m.cached('AirQuality'), 0);
    await rejectsHap(m.get('PM2_5Density'));
  });

  test('ignores PM2.5 on devices without that sensor', async () => {
    const m = await aq('LV-PUR131S', { status: { airQuality: 'unknown' } });
    m.patch({ pm25: 5 });
    assert.equal(await m.get('AirQuality'), 0);
  });

  test('densities are clamped and pushed', async () => {
    const m = await aq('LAP-C511S');
    await m.report({ PM25: 1450, PM10: 31 });
    assert.equal(m.cached('PM2_5Density'), 1000);
    assert.equal(m.cached('PM10Density'), 31);
    await m.report({ PM25: 0 });
    assert.equal(m.cached('PM2_5Density'), 0);
    await m.report({ PM25: -1, PM10: null });
    await rejectsHap(m.get('PM2_5Density'));
    await rejectsHap(m.get('PM10Density'));
  });
});

describe('extra sensors', () => {
  test('temperature and humidity', async () => {
    const m = await aq(SPROUT, { status: { temperature: 680, humidity: 45 } });
    assert.equal(await m.get('CurrentTemperature', 'temperature'), 20);
    assert.equal(await m.get('CurrentRelativeHumidity', 'humidity'), 45);
    await m.report({ temperature: null, humidity: null });
    await rejectsHap(m.get('CurrentTemperature', 'temperature'));
    await rejectsHap(m.get('CurrentRelativeHumidity', 'humidity'));
  });

  test('CO2', async () => {
    const m = await aq(SPROUT);
    assert.equal(await m.get('CarbonDioxideLevel', 'co2'), 669);
    assert.equal(await m.get('CarbonDioxideDetected', 'co2'), 0);
    await m.report({ CO2: 999 });
    assert.equal(m.cached('CarbonDioxideDetected', 'co2'), 0);
    await m.report({ CO2: 1000 });
    assert.equal(m.cached('CarbonDioxideDetected', 'co2'), 1);
    assert.equal(m.cached('CarbonDioxideLevel', 'co2'), 1000);
    for (const CO2 of [0, null]) {
      await m.report({ CO2 });
      await rejectsHap(m.get('CarbonDioxideDetected', 'co2'));
      await rejectsHap(m.get('CarbonDioxideLevel', 'co2'));
    }
  });

  test('defaults differ between the two forms', async () => {
    assert.equal((await aq(SPROUT)).describe(), 'AirQualitySensor, TemperatureSensor:temperature, HumiditySensor:humidity, CarbonDioxideSensor:co2');
    assert.equal((await aq(SPROUT, { config: { extras: { sensors: false } } })).describe(), 'AirQualitySensor');
    assert.equal((await mount(SPROUT, { config: { separateAirQuality: false } })).describe(), 'AirPurifier, FilterMaintenance:filter, AirQualitySensor:air-quality');
    const on = await mount(SPROUT, { config: { separateAirQuality: false, extras: { sensors: true } } });
    assert.ok(on.find('co2') && on.find('temperature') && on.find('humidity'));
  });
});

describe('lifecycle', () => {
  test('shares the link with the purifier', async () => {
    const m = await mount('Core300S');
    const spec = accessoriesFor(m.device, hap, testConfig()).find((s) => s.suffix === '-AQ')!;
    const acc = newAccessory(spec.name, spec.uuid, spec.category);
    const h = spec.create({ hap, config: testConfig(), persist: () => undefined }, acc, m.link);
    assert.ok(h instanceof AirQualityAccessory);
    await m.report({ air_quality: 4, air_quality_value: 90 });
    assert.equal(m.cloud.calls.length, 1);
    const c = new Controller(acc);
    assert.equal(c.cached('AirQuality'), 4);
    assert.equal(c.cached('PM2_5Density'), 90);
    h.dispose();
  });

  test('offline', async () => {
    const m = await aq(SPROUT);
    m.cloud.failStatus = CODES.offline;
    await m.report();
    await rejectsHap(m.get('AirQuality'));
    await rejectsHap(m.get('PM2_5Density'));
    await rejectsHap(m.get('CarbonDioxideLevel', 'co2'));
    m.cloud.failStatus = null;
    await m.report({ AQLevel: 3 });
    assert.equal(await m.get('AirQuality'), 3);
  });

  test('migration from 1.x drops readings the model lacks', async () => {
    const a: any = newAccessory('Old Air Quality', hap.uuid.generate('old-aq'));
    a.context.isAQSensor = true;
    a.context.device = { deviceName: 'Old' };
    a.getService(S.AccessoryInformation).setCharacteristic(C.SerialNumber, 'cid-AQ');
    const s = a.addService(S.AirQualitySensor);
    s.setCharacteristic(C.Name, 'Old Air Quality');
    s.getCharacteristic(C.AirQuality).setProps({ validValues: [0, 1, 2, 3, 4] });
    s.getCharacteristic(C.PM2_5Density);
    s.getCharacteristic(C.PM10Density);
    const cached = serialize(a);

    const core = await aq('Core600S', { cached });
    assert.equal(core.services.length, 1);
    assert.ok(core.primary.isPrimaryService);
    assert.equal(core.has('PM2_5Density'), true);
    assert.equal(core.has('PM10Density'), false);
    assert.equal(await core.get('Name'), core.handler.name);

    const old = await aq('LV-PUR131S', { cached });
    assert.equal(old.has('PM2_5Density'), false);
    assert.equal(await old.get('AirQuality'), 2);
  });

  test('cached VOC and NO2 densities are removed', async () => {
    const a: any = newAccessory('Old Air Quality', hap.uuid.generate('old-aq'));
    const s = a.addService(S.AirQualitySensor);
    s.getCharacteristic(C.VOCDensity);
    s.getCharacteristic(C.NitrogenDioxideDensity);
    const m = await aq('LAP-C511S', { cached: serialize(a) });
    assert.deepEqual(await readings(m.primary), MODELS['LAP-C511S']);
  });
});
