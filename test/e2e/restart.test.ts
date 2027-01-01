import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ALL_EXTRAS, CODES, Controller, type Harness, type Json, LAYOUTS, PATHS, PER_DRIVER, account, assertClean, assertSameLayout, boot,
  controls, ctl, drift, failedReads, isOn, label, layouts, linkOf, platform, polls, powerChar, reboot, rejectsHap, rememberPower,
  responds, serialize, settle, snapshot, uuids, writable, write,
} from './shared';

const cacheOf = (h: Harness): Json[] => JSON.parse(JSON.stringify(h.live.map(serialize)));

function assertNothingRegistered(h: Harness): void {
  assert.deepEqual(h.hb.registered.map(label), [], 'registered again');
  assert.deepEqual(h.hb.unregistered.map(label), [], 'unregistered');
}

for (const [name, config] of LAYOUTS) {
  test(`a restart restores every accessory unchanged (${name})`, async () => {
    const cloud = account();
    const first = await boot({ cloud, config });
    await first.next();
    const shape = layouts(first);
    const values = await snapshot(first.live);
    const ids = uuids(first.live);
    const cache = cacheOf(first);
    first.stop();

    const h = platform({ cloud, config, dir: first.dir, cached: cache });
    assert.deepEqual(uuids(h.live), ids);
    for (const a of h.cached) assert.equal(await responds(a), false, `${label(a)} answered before discovery`);
    for (const d of cloud.devices) d.clear();
    await h.start();

    assertNothingRegistered(h);
    assert.deepEqual(uuids(h.live), ids);
    h.live.forEach((a, i) => assert.equal(a, h.cached[i]));
    assertSameLayout(layouts(h), shape);
    assert.deepEqual(await drift(h.live, 2), []);
    assert.deepEqual(await snapshot(h.live), values);
    for (const d of cloud.devices) assert.equal(polls(d), 1, d.model);
    assert.equal(cloud.count(PATHS.auth), 1, 'the stored session is reused');

    await h.next();
    assert.deepEqual(h.hb.updates.flat().map(label), [], 'an unchanged restart rewrote the cache');
    assert.deepEqual(cacheOf(h).map((a) => a.context), cache.map((a) => a.context));
    assertClean(h);
  });
}

describe('restart', () => {
  test('repeated restarts stay stable', async () => {
    let h = await boot({ cloud: account(PER_DRIVER), config: { extras: ALL_EXTRAS } });
    const shape = layouts(h);
    for (let i = 0; i < 3; i++) {
      h = await reboot(h);
      assertNothingRegistered(h);
      assertSameLayout(layouts(h), shape);
    }
    assert.deepEqual(await failedReads(h.live), []);
    assertClean(h);
  });

  test('devices keep taking commands afterwards', async () => {
    const cloud = account(PER_DRIVER.filter((m) => m !== 'LTM-A401S-WUS'));
    const h = await reboot(await boot({ cloud }));
    const targets = cloud.devices.map((d) => ({ d, c: powerChar(h.get(d)), on: !linkOf(h, d).device.isOn }));
    await Promise.all(targets.map(({ c, on }) => write(c, c.props.format === 'bool' ? on : Number(on))));
    await settle(h);
    for (const { d, on } of targets) {
      assert.equal(linkOf(h, d).device.isOn, on, d.model);
      assert.equal(await isOn(h.get(d)), on, d.model);
    }
    assertClean(h);
  });

  test('a restart after using every control is stable', async () => {
    const cloud = account(PER_DRIVER);
    rememberPower(...cloud.devices);
    const first = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    const shape = layouts(first);
    await Promise.all(first.live.map(async (a) => {
      for (const { c } of controls(a).filter((p) => writable(p.c))) {
        const p = c.props;
        const v = p.format === 'bool' ? !c.value : p.validValues?.length ? p.validValues[p.validValues.length - 1]
          : Math.round(((p.minValue ?? 0) + (p.maxValue ?? 100)) / 2);
        await write(c, v).catch(() => undefined);
      }
    }));
    await settle(first);
    await first.next();
    const h = await reboot(first);
    await h.next();
    assertNothingRegistered(h);
    assertSameLayout(layouts(h), shape);
    assert.deepEqual(await failedReads(h.live), []);
    assert.deepEqual(await drift(h.live, 5), []);
    const again = await reboot(h);
    await again.next();
    assert.deepEqual(again.hb.updates.flat().map(label), [], 'the cache keeps changing');
    assertClean(again);
  });

  test('saved settings survive', async () => {
    const cloud = account(['LAP-V201S', 'XYD0001']);
    const [purifier, bulb] = cloud.devices;
    const first = await boot({ cloud, config: { extras: { timer: true } } });
    await ctl(first, purifier).set('SetDuration', 1200, 'timer');
    await ctl(first, bulb).scene(['Hue', 200], ['Saturation', 60]);
    await settle(first);
    const h = await reboot(first);
    assert.equal(await ctl(h, purifier).get('SetDuration', 'timer'), 1200);
    assert.equal(await ctl(h, bulb).get('Hue'), 200);
    assert.equal(await ctl(h, bulb).get('Saturation'), 60);
    await ctl(h, purifier).set('On', true, 'timer');
    assert.equal(purifier.timer?.total, 1200);
    assertClean(h);
  });

  test('devices offline at restart keep their layout and recover', async () => {
    const cloud = account(PER_DRIVER);
    const first = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    const shape = layouts(first);
    for (const d of cloud.devices) {
      d.raw.connectionStatus = 'offline';
      d.failStatus = CODES.offline;
    }
    const h = await reboot(first);
    assertNothingRegistered(h);
    for (const a of h.live) {
      assert.equal(await responds(a), false, label(a));
      for (const p of controls(a)) if (writable(p.c)) await rejectsHap(write(p.c, p.c.value ?? 1));
    }
    for (const d of cloud.devices) {
      d.raw.connectionStatus = 'online';
      d.failStatus = null;
    }
    await h.next();
    assert.deepEqual(await failedReads(h.live), []);
    assertSameLayout(layouts(h), shape);
    assertNothingRegistered(h);
  });

  test('a restart during an outage keeps every accessory', async () => {
    const cloud = account(PER_DRIVER);
    const first = await boot({ cloud });
    const shape = layouts(first);
    cloud.failList = 'network';
    const h = await reboot(first);
    await h.next(2);
    assertNothingRegistered(h);
    for (const a of h.live) assert.equal(await responds(a), false);
    cloud.failList = null;
    await h.next();
    assertNothingRegistered(h);
    assertSameLayout(layouts(h), shape);
    assert.deepEqual(await failedReads(h.live), []);
  });

  test('changing the layout options applies on restart', async () => {
    const cloud = account(PER_DRIVER);
    const first = await boot({ cloud });
    const plain = layouts(first);
    const sensors = first.live.filter((a) => a.context.isAQSensor).length;
    assert.ok(sensors > 0);

    const rich = await reboot(first, { config: { extras: ALL_EXTRAS, separateAirQuality: false } });
    assert.equal(rich.hb.registered.length, 0);
    assert.equal(rich.hb.unregistered.length, sensors);
    assert.ok(rich.hb.unregistered.every((a) => a.context.isAQSensor));
    assert.equal(rich.live.filter((a) => new Controller(a).find('air-quality')).length, sensors);
    assert.deepEqual(await failedReads(rich.live), []);
    assertClean(rich);

    const back = await reboot(rich, { config: {} });
    assert.equal(back.hb.registered.length, sensors);
    assert.equal(back.hb.unregistered.length, 0);
    assertSameLayout(layouts(back), plain);
    assert.deepEqual(await failedReads(back.live), []);
    assertClean(back);
  });

  test('a device renamed while stopped keeps its accessory', async () => {
    const cloud = account(['Core300S']);
    const d = cloud.devices[0];
    const first = await boot({ cloud });
    const ids = uuids(first.live);
    d.raw.deviceName = 'Study Purifier';
    const h = await reboot(first);
    assertNothingRegistered(h);
    assert.deepEqual(uuids(h.live), ids);
    assert.equal(h.get(d).displayName, 'Study Purifier');
    assert.equal(h.get(d, '-AQ').displayName, 'Study Purifier Air Quality');
  });
});
