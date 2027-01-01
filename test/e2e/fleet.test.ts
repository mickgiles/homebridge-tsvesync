import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEVICE_MAP } from 'tsvesync';
import { accessoriesFor } from '../../src/accessories';
import { hasAirQuality } from '../../src/accessories/airQuality';
import { DEVICE_TYPES, deviceKey } from '../../src/config';
import {
  ALL_EXTRAS, C, type CloudDevice, Controller, DUAL_OUTLET, FakeCloud, FIXTURES, type Harness, LAYOUTS, PATHS, PER_DRIVER, S,
  SUPPORTED, UNSUPPORTED, accessoriesOf, account, assertClean, assertNoSecrets, boot, controls, drift, emptyAccount, failedReads,
  hap, label, linkOf, polls, powerChar, readable, reportPower, settle, testConfig, together, uuidFor, uuids, write,
} from './shared';

const PRIMARY: Record<string, string> = {
  purifier: 'AirPurifier', humidifier: 'HumidifierDehumidifier', dehumidifier: 'HumidifierDehumidifier', fan: 'Fanv2',
  bulb: 'Lightbulb', outlet: 'Outlet', switch: 'Switch', thermostat: 'Thermostat',
};

const isTimerRead = (op: string) => /getTimers?(V2)?$/.test(op);

function assertOnePoll(h: Harness, devices: CloudDevice[], when: string): void {
  const wrong: string[] = [];
  for (const d of devices) {
    const n = polls(d);
    if (n !== 1) wrong.push(`${d.model}: ${n} status requests`);
    const extra = d.commands.map((c) => c.op);
    const timed = accessoriesOf(h, d).some((a) => a.services.some((s) => s.subtype === 'timer'));
    // The only other traffic a poll may cause is one timer read for a device that shows a timer.
    if (extra.length > (timed ? 1 : 0) || !extra.every(isTimerRead)) wrong.push(`${d.model}: unexpected ${extra.join(', ')}`);
  }
  assert.deepEqual(wrong, [], when);
}

test('every supported product type and driver has a fixture', () => {
  const families = new Set(SUPPORTED.map((m) => FIXTURES[m].family));
  assert.deepEqual([...families].sort(), [...DEVICE_TYPES].sort());
  const covered = new Set(SUPPORTED.map((m) => FIXTURES[m].className));
  const missing = DEVICE_MAP.filter((e) => (DEVICE_TYPES as readonly string[]).includes(e.productType) && !covered.has(e.className));
  assert.deepEqual([...new Set(missing.map((e) => e.className))], [], 'drivers without a fixture in test/fixtures/devices.json');
});

for (const [name, config] of LAYOUTS) {
  describe(`every model on one account (${name})`, () => {
    test('registers, reads and polls each device once', async () => {
      const cloud = account();
      const h = await boot({ cloud, config });
      assert.equal(h.state, 'running');

      const expected: string[] = [];
      for (const d of cloud.devices) {
        const link = linkOf(h, d);
        assert.ok(link.available, `${d.model} is unavailable`);
        const key = deviceKey(d.raw as any);
        const family = d.fx.family;
        const main = new Controller(h.get(d));
        const want = family === 'switch' && link.device.supports('brightness') ? 'Lightbulb' : PRIMARY[family];
        assert.equal(main.primary.UUID, S[want].UUID, `${d.model}: ${main.describe()}`);
        assert.equal(main.services.filter((s) => s.isPrimaryService).length, 1, `${d.model} needs one primary service`);
        expected.push(uuidFor(key));

        const senses = family === 'purifier' && hasAirQuality(link.device);
        const separate = senses && config.separateAirQuality !== false;
        if (separate) {
          expected.push(uuidFor(key, '-AQ'));
          assert.equal(new Controller(h.get(d, '-AQ')).primary.UUID, S.AirQualitySensor.UUID);
        }
        assert.equal(!!main.find('AirQualitySensor'), senses && !separate, `${d.model}: embedded air quality`);
        assert.equal(accessoriesFor(link.device, hap, testConfig(config)).length, separate ? 2 : 1);
      }
      assert.deepEqual(uuids(h.hb.registered), expected.sort());
      assert.equal(h.hb.unregistered.length, 0);

      assertOnePoll(h, cloud.devices, 'at startup');
      assert.deepEqual(await drift(h.live, 2), []);
      assert.deepEqual(await failedReads(h.live), []);

      for (let i = 1; i <= 2; i++) {
        for (const d of cloud.devices) d.clear();
        await h.next();
        assertOnePoll(h, cloud.devices, `on poll ${i}`);
        assert.equal(cloud.count(PATHS.devices), i + 1);
      }
      assert.deepEqual(await failedReads(h.live), []);
      assert.equal(h.hb.registered.length, expected.length);
      assert.equal(h.hb.unregistered.length, 0);
      assert.equal(cloud.count(PATHS.auth), 1);
      assertClean(h);
      assertNoSecrets(h.log.text());
    });

    test('serves every model while switched off', async () => {
      const cloud = account();
      const switched = cloud.devices.filter((d) => reportPower(d, false));
      assert.ok(switched.length >= SUPPORTED.length - 1);
      const h = await boot({ cloud, config });
      for (const d of switched) {
        assert.equal(linkOf(h, d).device.isOn, false, d.model);
        assert.equal(Boolean(await powerChar(h.get(d)).handleGetRequest()), false, d.model);
      }
      assert.deepEqual(await failedReads(h.live), []);
      assert.deepEqual(await drift(h.live, 2), []);

      for (const d of switched) reportPower(d, true);
      await h.next();
      for (const d of switched) assert.equal(Boolean(powerChar(h.get(d)).value), true, `${d.model} was not pushed as on`);
      assert.deepEqual(await drift(h.live, 2), []);
      assertClean(h);
    });
  });
}

describe('account-wide behavior', () => {
  test('extras add controls without removing any', async () => {
    const shape = (h: Harness) => new Set(h.live.flatMap((a) => controls(a).map((p) => `${label(a)} ${p.s.UUID}/${p.s.subtype ?? ''}/${p.c.UUID}`)));
    const plain = shape(await boot({ cloud: account() }));
    const rich = shape(await boot({ cloud: account(), config: { extras: ALL_EXTRAS } }));
    assert.deepEqual([...plain].filter((k) => !rich.has(k)), []);
    assert.ok(rich.size > plain.size * 1.5, `${rich.size} controls with extras, ${plain.size} without`);
  });

  test('turning every extra off leaves the primary controls', async () => {
    const off = Object.fromEntries(Object.keys(ALL_EXTRAS).map((k) => [k, false]));
    const h = await boot({ cloud: account(PER_DRIVER), config: { extras: off } });
    const optional = h.live.flatMap((a) => a.services.filter((s) => /^(display|timer)$/.test(s.subtype ?? '')).map((s) => `${label(a)} ${s.subtype}`));
    assert.deepEqual(optional, []);
    assert.deepEqual(await failedReads(h.live), []);
    assertClean(h);
  });

  test('copes with sparse and unusual device list entries', async () => {
    const cloud = account(PER_DRIVER);
    const firmware = [null, 'v1.2.3.4', 'unknown', '7', '2.0.1-beta'];
    cloud.devices.forEach((d, i) => Object.assign(d.raw, {
      deviceName: 'Display', macID: null, deviceImg: null, type: null, isOwner: i % 2 === 0, currentFirmVersion: firmware[i % firmware.length],
      uuid: i % 3 === 0 ? null : i % 3 === 1 ? d.raw.uuid + 'x'.repeat(80) : d.raw.uuid, subDeviceNo: d.raw.subDeviceNo ?? (i % 2 ? 0 : null),
    }));
    const h = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    for (const d of cloud.devices) {
      const info = h.get(d).getService(S.AccessoryInformation)!;
      const serial = String(info.getCharacteristic(C.SerialNumber).value);
      assert.ok(serial.length >= 2 && serial.length <= 64 && !serial.startsWith('Default'), `${d.model}: ${serial}`);
      assert.match(String(info.getCharacteristic(C.FirmwareRevision).value), /^\d+(\.\d+){0,2}$/, d.model);
    }
    assert.deepEqual(await failedReads(h.live), []);
    assertClean(h);
  });

  test('unsupported devices share the account quietly', async () => {
    const cloud = account([...UNSUPPORTED, 'Core300S', 'ESW10-USA']);
    const odd = cloud.add('ESW10-USA', { cid: 'odd-cid', uuid: 'odd-uuid', deviceType: 'NOPE-9000', deviceName: 'Mystery' });
    const h = await boot({ cloud });
    await h.next(2);
    assert.equal(h.live.length, 3);
    for (const d of cloud.devices) if (UNSUPPORTED.includes(d.model) || d === odd) assert.equal(d.calls.length, 0, d.model);
    assert.equal(h.lines(/not supported in HomeKit/, 'info').length, UNSUPPORTED.length);
    assert.equal(h.lines(/unsupported VeSync device "Mystery"/, 'info').length, 1);
    assertClean(h);
  });

  test('awkward device names are made acceptable to HomeKit', async () => {
    const names = ['OasisMist™ 4.5L', 'Fan ✨ (Upstairs)', '  ', '!!!', 'x'.repeat(90), 'Café – Küche', 'Kid’s room ❤️', '<b>Lamp</b>'];
    const cloud = emptyAccount();
    names.forEach((deviceName, i) => cloud.add(i % 2 ? 'LTF-F422S' : 'Core300S', { cid: `n${i}`, uuid: `u${i}`, deviceName }));
    const h = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    assert.equal(h.live.length, names.length + names.length / 2);
    for (const a of h.live) {
      for (const s of a.services) {
        const v = String(await s.getCharacteristic(C.Name).handleGetRequest());
        assert.ok(v.length > 0 && v.length <= 64, `${label(a)}: "${v}"`);
        assert.match(v, /^[\p{L}\p{N}].*[\p{L}\p{N}]$|^[\p{L}\p{N}]$/u);
      }
    }
    assertClean(h);
  });

  test('both sockets of a dual outlet are independent', async () => {
    const cloud = emptyAccount();
    const one = cloud.add(DUAL_OUTLET, { subDeviceNo: 1, deviceName: 'Left' });
    const two = cloud.add(DUAL_OUTLET, { subDeviceNo: 2, deviceName: 'Right' });
    two.details = one.details;
    reportPower(two, false);
    const h = await boot({ cloud });
    assert.equal(await powerChar(h.get(one)).handleGetRequest(), true);
    assert.equal(await powerChar(h.get(two)).handleGetRequest(), false);
    assert.deepEqual(await together([[powerChar(h.get(one)), false], [powerChar(h.get(two)), true]]), [0, 0]);
    await settle(h);
    assert.equal(one.commands.length, 1);
    assert.equal(two.commands.length, 1);
    assert.equal(linkOf(h, one).device.isOn, false);
    assert.equal(linkOf(h, two).device.isOn, true);
  });

  test('debug logging stays free of secrets', async () => {
    const cloud = account(['Core300S', 'wifi-switch-1.3', 'ESL100CW', 'LTM-A401S-WUS']);
    const h = await boot({ cloud, config: { debug: true } });
    await write(powerChar(h.get(cloud.devices[0])), 0);
    await h.next();
    assert.ok(h.lines(/\[debug\]/).length > 0);
    assertNoSecrets(h.log.text());
    assertClean(h);
  });

  test('reads never reach the cloud', async () => {
    const cloud = account();
    const h = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    const before = cloud.sent.length;
    for (const a of h.live) for (const p of controls(a)) if (readable(p.c)) await p.c.handleGetRequest();
    assert.equal(cloud.sent.length, before);
  });

  test('the factory covers exactly the supported fixtures', () => {
    const fake = new FakeCloud();
    for (const m of [...SUPPORTED, ...UNSUPPORTED]) {
      const { device } = fake.device(m);
      assert.equal(accessoriesFor(device, hap, testConfig()).length > 0, SUPPORTED.includes(m), m);
    }
  });
});
