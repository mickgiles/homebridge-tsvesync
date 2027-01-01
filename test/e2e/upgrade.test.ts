// Upgrading from homebridge-tsvesync 1.9.1. test/fixtures/legacy-cache.json holds the accessory cache and
// session file that the 1.9.1 plugin itself wrote for the listed devices, running on Homebridge 1.6.1.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory, Service } from 'homebridge';
import { deviceKey } from '../../src/config';
import {
  ALL_EXTRAS, type AuthCloud, C, type CloudDevice, CODES, Controller, type Harness, type HarnessOptions, type Json, PATHS, S,
  assertClean, assertSameLayout, boot, controls, ctl, drift, emptyAccount, errors, failedReads, fixture, isOn, label, layouts,
  linkOf, platform, powerChar, readSession, reboot, rejectsHap, responds, settle, tempDir, uuidFor, writable, write, writeSession,
} from './shared';

interface Legacy {
  generatedBy: { plugin: string; homebridge: string };
  devices: { model: string; raw?: Json }[];
  session: Json;
  accessories: Json[];
}
const LEGACY: Legacy = fixture('legacy-cache.json');

/** Secondary switches that 1.x users build automations on. */
const AUTOMATED = ['pet-mode', 'fan-mode', 'auto-mode', 'sleep-mode', 'display', 'ventilation-mode'];
/** Secondary switches removed on purpose. Only the tower fan had a timer in 1.x, and real fans reject its commands. */
const REMOVED = ['timer'];

function legacyAccount(): AuthCloud {
  const cloud = emptyAccount();
  for (const { model, raw } of LEGACY.devices) cloud.add(model, raw);
  return cloud;
}

function upgraded(opts: HarnessOptions = {}): Harness {
  const dir = tempDir();
  writeSession(dir, LEGACY.session);
  return platform({ cloud: legacyAccount(), dir, cached: LEGACY.accessories, ...opts });
}

const device = (h: Harness, model: string, sub?: number): CloudDevice => {
  const d = h.cloud.devices.find((x) => x.model === model && (sub === undefined || x.raw.subDeviceNo === sub));
  assert.ok(d, model);
  return d;
};

const services = (a: PlatformAccessory): Service[] => a.services.filter((s) => s.UUID !== S.AccessoryInformation.UUID);
const primaryOf = (a: PlatformAccessory): Service => services(a).find((s) => s.isPrimaryService) ?? services(a)[0];

/** Controls on the primary service that automations read or write. */
const KEPT = ['Active', 'On', 'RotationSpeed', 'TargetAirPurifierState', 'TargetHumidifierDehumidifierState', 'CurrentAirPurifierState',
  'CurrentHumidifierDehumidifierState', 'CurrentRelativeHumidity', 'RelativeHumidityHumidifierThreshold',
  'RelativeHumidityDehumidifierThreshold', 'WaterLevel', 'SwingMode', 'RotationDirection', 'CurrentFanState', 'Brightness',
  'ColorTemperature', 'Hue', 'Saturation', 'OutletInUse', 'AirQuality'].map((n) => C[n].UUID as string);

interface Before {
  a: PlatformAccessory; uuid: string; name: string; primary: Service; kept: [Service, Characteristic][]; others: Service[]; removed: Service[];
}

/** Remember the restored objects. Keeping the same instances is what preserves HomeKit's identifiers. */
function remember(h: Harness): Before[] {
  return h.cached.map((a) => {
    const primary = primaryOf(a);
    const secondary = services(a).filter((s) => s !== primary);
    const removed = secondary.filter((s) => REMOVED.includes(s.subtype ?? ''));
    const others = secondary.filter((s) => !removed.includes(s));
    const kept: [Service, Characteristic][] = [
      ...primary.characteristics.filter((c) => KEPT.includes(c.UUID)).map((c): [Service, Characteristic] => [primary, c]),
      ...others.flatMap((s) => s.characteristics.map((c): [Service, Characteristic] => [s, c])),
    ];
    return { a, uuid: a.UUID, name: a.displayName, primary, kept, others, removed };
  });
}

function assertAdopted(h: Harness, before: Before[]): void {
  assert.deepEqual(h.hb.unregistered.map((a) => a.displayName), []);
  for (const b of before) {
    const now = h.live.find((a) => a.UUID === b.uuid);
    assert.ok(now === b.a, `${b.name} was replaced`);
    assert.equal(now.displayName, b.name);
    assert.ok(primaryOf(now) === b.primary && b.primary.isPrimaryService, `${b.name} lost its primary service`);
    for (const s of b.others) assert.ok(now.services.includes(s), `${b.name} lost service ${s.subtype || s.constructor.name}`);
    for (const [s, c] of b.kept) assert.ok(s.characteristics.includes(c), `${b.name} lost ${c.displayName}`);
    for (const s of b.removed) assert.ok(!now.services.includes(s), `${b.name} kept service ${s.subtype}`);
  }
}

describe('legacy cache fixture', () => {
  test('was written by 1.x and covers the supported families', () => {
    assert.match(LEGACY.generatedBy.plugin, /^1\./);
    const cloud = legacyAccount();
    assert.deepEqual([...new Set(cloud.devices.map((d) => d.fx.family))].sort(),
      ['bulb', 'dehumidifier', 'fan', 'humidifier', 'outlet', 'purifier', 'switch']);
    const ids = new Set(LEGACY.accessories.map((a) => a.UUID));
    for (const d of cloud.devices) assert.ok(ids.has(uuidFor(deviceKey(d.raw as any))), d.model);
    for (const a of LEGACY.accessories) {
      assert.equal(a.plugin, 'homebridge-tsvesync');
      assert.equal(a.platform, 'TSVESyncPlatform');
      assert.ok('details' in a.context.device && 'deviceCategory' in a.context.device, a.displayName);
    }
    const subtypes = new Set(LEGACY.accessories.flatMap((a) => a.services.map((s: Json) => s.subtype)));
    for (const s of [...AUTOMATED, ...REMOVED]) assert.ok(subtypes.has(s), `fixture lacks ${s}`);
  });
});

describe('upgrade from 1.x', () => {
  test('adopts every accessory with its UUID and services', async () => {
    const h = upgraded();
    const before = remember(h);
    for (const a of h.cached) {
      assert.equal(await responds(a), false, a.displayName);
      for (const p of controls(a)) if (writable(p.c)) await rejectsHap(write(p.c, p.c.value));
    }
    await h.start();
    assertAdopted(h, before);

    // Only air quality sensors that 1.x failed to create may be new.
    for (const a of h.hb.registered) assert.equal(a.context.isAQSensor, true, `unexpected new accessory ${label(a)}`);
    for (const d of h.cloud.devices) {
      const a = h.get(d);
      assert.ok(h.cached.includes(a), d.model);
      assert.equal(a.context.device.productType, d.fx.family);
      assert.equal(a.context.device.details, undefined);
    }
    assert.deepEqual(await drift(h.live, 2), []);
    assert.deepEqual(await failedReads(h.live), []);
    assert.equal(h.cloud.count(PATHS.auth), 0, 'the 1.x session is reused');
    assert.equal(h.cloud.to(PATHS.devices)[0].body.token, LEGACY.session.token);
    assertClean(h);
  });

  test('ends with the same layout as a fresh install', async () => {
    const h = await upgraded().start();
    const fresh = await boot({ cloud: legacyAccount() });
    assertSameLayout(layouts(h), layouts(fresh), true);
  });

  test('the migrated cache is saved and the next restart changes nothing', async () => {
    const h = await upgraded().start();
    const saved = new Set(h.hb.updates.flat());
    for (const a of h.cached) assert.ok(saved.has(a), `${label(a)} was not saved`);
    const shape = layouts(h);
    const again = await reboot(h);
    assert.deepEqual([again.hb.registered.length, again.hb.unregistered.length, again.hb.updates.length], [0, 0, 0]);
    assertSameLayout(layouts(again), shape, true);
    assertClean(again);
  });

  test('automated switches still drive their devices', async () => {
    const h = await upgraded().start();
    const cases: [string, string, (s: any) => unknown, unknown][] = [
      ['LAP-V201S', 'pet-mode', (s) => s.mode, 'pet'],
      ['LTF-F422S', 'fan-mode', (s) => s.mode, 'turbo'],
      ['LTF-F422S', 'auto-mode', (s) => s.mode, 'auto'],
      ['LTF-F422S', 'sleep-mode', (s) => s.mode, 'sleep'],
      ['LDH-H251S', 'ventilation-mode', (s) => s.mode, 'ventilation'],
    ];
    for (const [model, subtype, get, want] of cases) {
      const d = device(h, model);
      await ctl(h, d).set('On', true, subtype);
      assert.equal(get(linkOf(h, d).device.state), want, `${model} ${subtype}`);
      assert.equal(await ctl(h, d).get('On', subtype), true);
    }
    for (const model of ['LTF-F422S', 'LDH-H251S']) {
      const d = device(h, model);
      d.clear();
      await ctl(h, d).set('On', false, 'display');
      assert.equal(d.commands.length, 1, `${model} display`);
      assert.equal(await ctl(h, d).get('On', 'display'), false);
    }
    assertClean(h);
  });

  test('the fan timer is removed and its saved duration is left alone', async () => {
    const chosen = LEGACY.accessories.find((a) => a.context.fanTimerDuration)!.context.fanTimerDuration;
    for (const config of [{}, { extras: { timer: true } }]) {
      const h = await upgraded({ config }).start();
      const d = device(h, 'LTF-F422S');
      assert.equal(ctl(h, d).find('timer'), undefined);
      assert.deepEqual(d.ops, []);
      assert.equal(h.get(d).context.fanTimerDuration, chosen);
      assertClean(h);
    }
  });

  test('a timer keeps the duration saved by 1.x', async () => {
    // 1.x saved it only for the tower fan, so lend that value to a device that still has a timer.
    const chosen = LEGACY.accessories.find((a) => a.context.fanTimerDuration)!.context.fanTimerDuration;
    const h = upgraded({ config: { extras: { timer: true } } });
    const d = device(h, 'LAP-V201S');
    h.get(d).context.fanTimerDuration = chosen;
    await h.start();
    const purifier = ctl(h, d);
    assert.equal(await purifier.get('SetDuration', 'timer'), chosen);
    await purifier.set('On', true, 'timer');
    assert.equal(d.timer?.total, chosen);
    await purifier.set('SetDuration', 900, 'timer');
    assert.equal(d.timer?.total, 900);
    const again = await reboot(h);
    assert.equal(await ctl(again, d).get('SetDuration', 'timer'), 900);
  });

  test('every adopted device obeys its power control', async () => {
    const h = await upgraded().start();
    const targets = h.cloud.devices.map((d) => ({ d, c: powerChar(h.get(d)), on: !linkOf(h, d).device.isOn }));
    await Promise.all(targets.map(({ c, on }) => write(c, c.props.format === 'bool' ? on : Number(on))));
    await settle(h);
    for (const { d, on } of targets) {
      assert.ok(d.commands.length > 0, `${d.model} got no command`);
      assert.equal(await isOn(h.get(d)), on, d.model);
    }
    assert.deepEqual(await drift(h.live, 2), []);
    assertClean(h);
  });

  test('values from the old slider grid still work', async () => {
    const h = await upgraded().start();
    const d = device(h, 'LV-PUR131S');
    await write(ctl(h, d).char('RotationSpeed'), 99.99);
    await settle(h);
    const link = linkOf(h, d);
    assert.equal(link.device.state.fanLevel, Math.max(...link.device.fanLevels));
    assert.deepEqual(await drift(h.live, 2), []);
  });

  test('devices that are offline during the upgrade are adopted intact', async () => {
    const fresh = layouts(await boot({ cloud: legacyAccount() }));
    const h = upgraded();
    const before = remember(h);
    for (const d of h.cloud.devices) {
      d.raw.connectionStatus = 'offline';
      d.failStatus = CODES.offline;
    }
    await h.start();
    assertAdopted(h, before);
    for (const a of h.live) assert.equal(await responds(a), false, label(a));
    for (const d of h.cloud.devices) {
      d.raw.connectionStatus = 'online';
      d.failStatus = null;
    }
    await h.next();
    assert.deepEqual(await failedReads(h.live), []);
    assertSameLayout(layouts(h), fresh, true);
    assert.deepEqual(errors(h), []);
  });

  test('an expired 1.x session logs in again as the same client', async () => {
    const h = upgraded();
    h.cloud.expired.add(LEGACY.session.token);
    h.cloud.issued = 1;
    await h.start();
    assert.equal(h.state, 'running');
    assert.equal(h.cloud.to(PATHS.auth)[0].body.terminalId, LEGACY.session.terminalId);
    assert.equal(readSession(h.dir)!.token, h.cloud.lastToken);
    assert.equal(h.hb.unregistered.length, 0);
    assert.deepEqual(await failedReads(h.live), []);
  });

  test('a configuration written by 1.x keeps working', async () => {
    const config = {
      name: 'TSVESync', updateInterval: 30, debug: false, countryCode: 'US',
      exclude: { type: ['bulb'], model: ['ESWD16'], name: ['Office Purifier'], namePattern: ['^Patio'], id: ['ESWL01-CID'] },
      retry: { maxRetries: 3, initialDelay: 2000, maxDelay: 10000 },
      quotaManagement: { enabled: true, bufferPercentage: 95, priorityMethods: ['turnOn', 'turnOff'] },
    };
    const h = await upgraded({ config }).start();
    assert.equal(h.clock.pending, 120000);
    assert.deepEqual(errors(h), []);
    const gone = ['ESL100', 'ESL100CW', 'XYD0001', 'ESL100MC', 'ESWD16', 'Core600S', 'ESO15-TB', 'ESWL01'];
    for (const d of h.cloud.devices) assert.equal(!!h.find(d), !gone.includes(d.model), d.model);
    assert.equal(h.find(device(h, 'Core600S'), '-AQ'), undefined);
    assert.equal(h.hb.unregistered.length, 10);
    assert.deepEqual(await failedReads(h.live), []);
  });

  test('one socket of a dual outlet can be excluded before login', async () => {
    const cloud = legacyAccount();
    cloud.always.set(PATHS.auth, new Error('down'));
    const two = cloud.devices.find((d) => d.raw.subDeviceNo === 2)!;
    const h = await boot({ cloud, cached: LEGACY.accessories, config: { exclude: { id: [deviceKey(two.raw as any)] } } });
    assert.deepEqual(h.hb.unregistered.map((a) => a.displayName), [two.raw.deviceName]);
  });

  test('an accessory whose device is gone is kept', async () => {
    const h = upgraded();
    const d = device(h, 'Core300S');
    h.cloud.remove(d);
    await h.start();
    assert.equal(h.hb.unregistered.length, 0);
    assert.equal(await responds(h.get(d)), false);
    assert.equal(await responds(h.get(d, '-AQ')), false);
    assert.equal(h.lines(/missing from the VeSync device list/, 'warn').length, 1);
    h.cloud.devices.push(d);
    await h.next();
    assert.ok(h.cached.includes(h.get(d)));
    assert.deepEqual(await failedReads(h.live), []);
  });

  test('upgrading with extras or embedded air quality', async () => {
    const rich = upgraded({ config: { extras: ALL_EXTRAS } });
    const before = remember(rich);
    await rich.start();
    assertAdopted(rich, before);
    assert.deepEqual(await failedReads(rich.live), []);
    assertClean(rich);

    const h = await upgraded({ config: { separateAirQuality: false } }).start();
    const sensors = LEGACY.accessories.filter((a) => a.context.isAQSensor).map((a) => a.UUID).sort();
    assert.deepEqual(h.hb.unregistered.map((a) => a.UUID).sort(), sensors);
    assert.equal(h.hb.registered.length, 0);
    assert.ok(ctl(h, device(h, 'Core300S')).find('air-quality'));
    assertClean(h);
  });

  test('leftovers from older 1.x releases are cleaned up', async () => {
    const h = upgraded();
    const dimmer = h.get(device(h, 'ESWD16'));
    const main = primaryOf(dimmer);
    dimmer.addService(S.Lightbulb, 'Dimmer Indicator', 'indicator').getCharacteristic(C.Hue);
    const humidifier = h.get(device(h, 'LEH-S601S'));
    const filter = humidifier.addService(S.FilterMaintenance);
    const sensor = humidifier.addService(S.TemperatureSensor);
    const classic = h.get(device(h, 'Classic300S'));
    const light = classic.addService(S.Lightbulb, 'Night Light', 'night-light');
    light.getCharacteristic(C.Brightness);
    await h.start();
    assert.equal(new Controller(dimmer).describe(), 'Lightbulb');
    assert.ok(primaryOf(dimmer) === main);
    assert.ok(humidifier.services.includes(filter) && humidifier.services.includes(sensor));
    assert.ok(classic.services.includes(light));
    assert.deepEqual(await failedReads([dimmer, humidifier, classic]), []);
    assertClean(h);
  });
});
