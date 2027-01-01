import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { accessoriesFor } from '../src/accessories';
import {
  AuthCloud, CODES, DEHUMIDIFIER, DUAL_OUTLET, FIXTURES, FRYER, FakeCloud, Harness, OUTLET, S, SWITCH, addDevice, deserialize,
  hap, launch, legacyAccessory, models, newAccessory, polls, probes, responds, serialize, testConfig, tick,
} from './helpers/platform';

const DAY = 86400000;

function setup(n = 2) {
  const cloud = new AuthCloud();
  const ds = Array.from({ length: n }, (_, i) => addDevice(cloud, DEHUMIDIFIER, i + 1));
  return { cloud, ds, d: ds[0] };
}

describe('building accessories', () => {
  test('polls before creating handlers', async () => {
    const { cloud, d } = setup(1);
    const p = probes();
    const h = await launch({ cloud, options: p.options });
    assert.equal(p.made[0].hadData, true);
    assert.equal(p.made[0].afterPolls, 1);
    assert.equal(p.made[0].contextAtSetup.device.cid, d.cid);
    await h.next();
    assert.equal(p.made.length, 1, 'handlers are reused');
    assert.equal(p.made[0].afterPolls, 2);
  });

  test('the real accessory has data when registered', async () => {
    const { cloud, d } = setup(1);
    d.raw.deviceStatus = 'off';
    const h = new Harness({ cloud });
    let seen: number | undefined;
    (h.hb.api as any).on('registerPlatformAccessories', () => { seen = polls(d); });
    await h.start();
    assert.equal(seen, 1);
    assert.equal(h.link(d)!.device.isOn, true);
  });

  test('a device whose first poll fails is still added and recovers', async () => {
    const { cloud, d } = setup(1);
    d.failStatus = CODES.server;
    const h = await launch({ cloud });
    assert.equal(await responds(h.get(d)), false);
    d.failStatus = null;
    await h.next();
    assert.equal(await responds(h.get(d)), true);
  });

  test('sub-devices sharing a cid get their own accessories', async () => {
    const cloud = new AuthCloud();
    const a = addDevice(cloud, DUAL_OUTLET, undefined, { subDeviceNo: 1, deviceName: 'Left' });
    const b = addDevice(cloud, DUAL_OUTLET, undefined, { subDeviceNo: 2, deviceName: 'Right' });
    const h = await launch({ cloud });
    assert.equal(h.get(a).UUID, hap.uuid.generate(`${a.cid}_1`));
    assert.equal(h.get(b).UUID, hap.uuid.generate(`${a.cid}_2`));
    assert.equal(h.get(b).context.device.subDeviceNo, 2);
    assert.notEqual(h.link(a), h.link(b));
  });

  test('subDeviceNo 0 keeps the plain cid as UUID seed', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DEHUMIDIFIER, 1, { subDeviceNo: 0 });
    const h = await launch({ cloud, cached: [legacyAccessory(d.raw)] });
    const link = h.link(d.cid);
    await h.next();
    assert.equal(h.get(d.cid), h.cached[0]);
    assert.equal(h.link(d.cid), link);
    assert.equal(h.cached[0].context.device.subDeviceNo, 0);
  });

  test('a null uuid is stored as null', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DEHUMIDIFIER, 1, { uuid: null });
    const h = await launch({ cloud });
    assert.equal(h.get(d).context.device.uuid, null);
  });
});

describe('restoring', () => {
  test('1.x accessories keep their UUID', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DEHUMIDIFIER);
    const o = addDevice(cloud, OUTLET);
    const sub = addDevice(cloud, DUAL_OUTLET, undefined, { subDeviceNo: 2 });
    const cached = [d, o, sub].map((x) => legacyAccessory(x.raw, { context: { fanTimerDuration: 600 } }));
    const h = await launch({ cloud, cached });
    assert.equal(h.hb.registered.length, 0);
    assert.equal(h.hb.unregistered.length, 0);
    assert.deepEqual(h.live.map((a) => a.UUID), cached.map((c) => c.UUID));
    for (const [i, x] of [d, o, sub].entries()) {
      const a = h.get(x);
      assert.equal(a, h.cached[i]);
      assert.equal(await responds(a), true);
      assert.equal(a.context.fanTimerDuration, 600, 'other context keys survive');
      assert.deepEqual(Object.keys(a.context.device).sort(), ['cid', 'configModule', 'deviceName', 'deviceType', 'productType', 'subDeviceNo', 'uuid']);
    }
    assert.equal(h.hb.updates.length, 1, 'one batched write');
    assert.equal(h.hb.updates[0].length, 3);
  });

  test('handlers can read 1.x context during setup', async () => {
    const { cloud, d } = setup(1);
    const p = probes({ setup: (x) => x.keep('brightness', x.contextAtSetup.device.details.brightness) });
    const h = await launch({ cloud, options: p.options, cached: [legacyAccessory(d.raw)] });
    assert.deepEqual(h.get(d).context.saved, { brightness: 40 });
    assert.equal(h.hb.updates.length, 1);
  });

  test('a restart writes nothing when nothing changed (I27)', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DEHUMIDIFIER);
    addDevice(cloud, OUTLET);
    const first = await launch({ cloud });
    await first.next(3);
    assert.equal(first.hb.updates.length, 0);
    const h = await first.restart();
    await h.next(3);
    assert.equal(h.hb.registered.length, 0);
    assert.equal(h.hb.updates.length, 0);
    assert.equal(await responds(h.get(d)), true);
  });

  test('saved values survive later polls (I26)', async () => {
    const { cloud, d } = setup(1);
    const p = probes();
    const h = await launch({ cloud, options: p.options });
    p.made[0].keep('level', 3);
    p.made[0].keep('other', 4);
    await tick(1);
    assert.equal(h.hb.updates.length, 1, 'writes outside a cycle are coalesced');
    d.raw.deviceName = 'Renamed';
    await h.next(2);
    assert.deepEqual(h.get(d).context.saved, { level: 3, other: 4 });
    assert.equal(h.get(d).context.device.deviceName, 'Renamed');
    assert.equal(h.get(d).displayName, 'Renamed');
    assert.equal(h.hb.updates.length, 2);
  });

  test('saves during a cycle are batched; saves on creation ride along', async () => {
    const { cloud } = setup(3);
    let n = 0;
    const p = probes({ setup: (x) => x.keep('a', 1), afterPoll: async (x) => { await tick(1); x.keep('n', n); } });
    const h = await launch({ cloud, options: p.options });
    assert.equal(h.hb.updates.length, 0);
    n = 1;
    await h.next();
    assert.equal(h.hb.updates.length, 1);
    assert.equal(h.hb.updates[0].length, 3);
  });

  test('a changed layout on a restored accessory is saved', async () => {
    const { cloud } = setup(1);
    const p = probes();
    const first = await launch({ cloud, options: p.options });
    const cached = serialize(first.live[0]);
    first.stop();
    const a = deserialize(cached);
    a.addService(new S.Lightbulb('Stale', 'stale'));
    const h = await launch({ cloud, options: p.options, cached: [a] });
    assert.equal(h.hb.updates.length, 1);
  });

  test('cached accessories without context are adopted', async () => {
    const { cloud, d } = setup(1);
    const a = newAccessory('Bare', hap.uuid.generate(d.cid));
    (a as any).context = undefined;
    const h = await launch({ cloud, cached: [a] });
    assert.equal(h.hb.registered.length, 0);
    assert.equal(a.context.device.cid, d.cid);
  });
});

describe('exclusion', () => {
  const cases: [string, object][] = [
    ['type', { type: ['outlet'] }],
    ['model', { model: ['ESW10'] }],
    ['marketing name (I34)', { model: ['Round WiFi Outlet'] }],
    ['name', { name: ['ESW10-USA-NAME'] }],
    ['namePattern', { namePattern: ['^ESW10'] }],
    ['id', { id: ['ESW10-USA-CID'] }],
    ['uuid', { id: ['ESW10-USA-UUID'] }],
  ];
  for (const [name, exclude] of cases) {
    test(`by ${name}: never polled, cached accessory removed`, async () => {
      const cloud = new AuthCloud();
      const keep = addDevice(cloud, DEHUMIDIFIER);
      const drop = addDevice(cloud, OUTLET);
      const h = await launch({ cloud, config: { exclude }, cached: [legacyAccessory(drop.raw)] });
      await h.next();
      assert.equal(drop.calls.length, 0);
      assert.deepEqual(h.hb.unregistered, h.cached);
      assert.deepEqual(h.live.map((a) => a.UUID), [h.get(keep).UUID]);
      assert.equal(h.link(drop), undefined);
      assert.equal(h.lines(/missing/).length, 0);
    });
  }

  test('by type for a 1.x accessory that is no longer on the account (I31)', async () => {
    const h = await launch({ config: { exclude: { type: ['switch'] } }, cached: [legacyAccessory(FIXTURES[SWITCH].device)] });
    assert.equal(h.hb.unregistered.length, 1);
  });

  test('by id works even when login fails', async () => {
    const raw = FIXTURES[OUTLET].device;
    const h = await launch({ config: { password: 'wrong-password', exclude: { id: [raw.cid] } }, cached: [legacyAccessory(raw)] });
    assert.equal(h.hb.unregistered.length, 1);
  });

  test('one socket of a 1.x dual outlet', async () => {
    const raw = FIXTURES[DUAL_OUTLET].device;
    const h = await launch({
      config: { exclude: { id: [`${raw.cid}_2`] } },
      cached: [legacyAccessory({ ...raw, subDeviceNo: 1 }), legacyAccessory({ ...raw, subDeviceNo: 2 })],
    });
    assert.deepEqual(h.hb.unregistered, [h.cached[1]]);
  });

  test('a live device renamed into an exclusion is removed', async () => {
    const { cloud, d } = setup(1);
    const p = probes({ aq: true });
    const h = await launch({ cloud, options: p.options, config: { exclude: { name: ['Gone'] } } });
    d.raw.deviceName = 'Gone';
    await h.next();
    assert.equal(h.hb.unregistered.length, 2);
    assert.ok(p.made.every((x) => x.gone));
    assert.equal(polls(d), 1);
    assert.equal(h.link(d), undefined);
  });
});

describe('missing devices', () => {
  test('are kept unreachable with one warning naming the cid', async () => {
    const { cloud, ds: [a, b] } = setup();
    const h = await launch({ cloud });
    cloud.remove(a);
    await h.next(3);
    assert.equal(h.hb.unregistered.length, 0);
    assert.equal(await responds(h.get(a)), false);
    assert.equal(await responds(h.get(b)), true);
    const warnings = h.lines(/missing from the VeSync device list/, 'warn');
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(a.cid));
    assert.ok(warnings[0].includes('exclude.id'));
    assert.equal(h.hb.updates.length, 0);
    assert.equal(polls(a), 1);
  });

  test('following the removal advice works', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DUAL_OUTLET, undefined, { subDeviceNo: 2 });
    const h = await launch({ cloud });
    cloud.remove(d);
    await h.next();
    const msg = h.lines(/missing/, 'warn')[0];
    assert.ok(msg.includes(`cid ${d.cid}`));
    const id = /add "([^"]+)" to exclude\.id/.exec(msg)![1];
    const again = await h.restart({ config: { exclude: { id: [id] } } });
    assert.equal(again.hb.unregistered.length, 1);
  });

  test('a returning device gets rebuilt handlers on the same accessory', async () => {
    const { cloud, d } = setup(1);
    const p = probes();
    const h = await launch({ cloud, options: p.options });
    const a = h.get(d);
    const before = h.link(d)!;
    cloud.remove(d);
    await h.next();
    cloud.devices.push(d);
    await h.next();
    assert.equal(h.get(d), a);
    assert.equal(h.hb.registered.length, 1);
    assert.notEqual(h.link(d), before);
    assert.equal(p.made.length, 2);
    assert.ok(p.made[0].gone);
    assert.equal(p.made[1].device, h.link(d)!.device);
    assert.ok(p.made[1].hadData);
    assert.equal(await responds(a), true);
    assert.equal(h.lines(/is back in the VeSync device list/).length, 1);
    cloud.remove(d);
    await h.next();
    assert.equal(h.lines(/missing/, 'warn').length, 2, 'warns again on a later absence');
  });

  test('an instance replaced between polls is rebuilt', async () => {
    const { cloud, d } = setup(1);
    const h = await launch({ cloud });
    const before = h.link(d)!.device;
    h.client.devices.clear();
    await h.next();
    assert.notEqual(h.link(d)!.device, before);
    assert.equal(await responds(h.get(d)), true);
  });

  test('the same instance returning becomes reachable again', async () => {
    const { cloud, d } = setup(1);
    let hide = false;
    const h = await launch({ cloud, client: (c) => {
      const get = c.getDevices.bind(c);
      let kept: any;
      c.getDevices = async () => {
        if (hide) { kept ??= c.devices.toArray()[0]; c.devices.clear(); return true; }
        if (kept) c.devices.add(kept);
        return get();
      };
    } });
    const link = h.link(d);
    hide = true;
    await h.next();
    assert.equal(await responds(h.get(d)), false);
    hide = false;
    await h.next();
    assert.equal(h.link(d), link);
    assert.equal(await responds(h.get(d)), true);
  });

  test('cached accessories for absent devices warn once per device', async () => {
    const raw = FIXTURES[OUTLET].device;
    const h = await launch({ cached: [legacyAccessory(raw, { suffix: '-AQ' }), legacyAccessory(raw, { name: 'Main One' })] });
    await h.next();
    const w = h.lines(/missing/, 'warn');
    assert.equal(w.length, 1);
    assert.ok(w[0].includes('Main One'));
    assert.equal(h.live.length, 2);
  });

  test('a cached accessory without identity is kept', async () => {
    const a = newAccessory('Mystery', hap.uuid.generate('mystery'));
    const h = await launch({ cached: [a] });
    assert.match(h.log.text('warn'), /"Mystery" is missing.*accessory cache/);
    assert.equal(h.live.length, 1);
  });

  test('removeMissingAfterDays removes across restarts', async () => {
    const { cloud, d } = setup(1);
    const config = { removeMissingAfterDays: 2 };
    const h = await launch({ cloud, config });
    cloud.remove(d);
    await h.next();
    const since = h.get(d).context.missingSince;
    assert.equal(since, h.clock.time);
    assert.match(h.log.text('warn'), /removed after 2 days/);
    await h.next();
    assert.equal(h.hb.updates.length, 1);

    const cached = [serialize(h.get(d))];
    h.stop();
    const later = new Harness({ cloud, config, cached });
    later.clock.time = since + 2 * DAY - 1;
    await later.start();
    assert.equal(later.hb.unregistered.length, 0);
    later.clock.time = since + 2 * DAY;
    await later.next();
    assert.equal(later.hb.unregistered.length, 1);
    assert.match(later.log.text('info'), /more than 2 days/);
  });

  test('expiry also drops the live link', async () => {
    const { cloud, d } = setup(1);
    const h = await launch({ cloud, config: { removeMissingAfterDays: 1 } });
    cloud.remove(d);
    await h.next();
    assert.match(h.log.text('warn'), /after 1 day /);
    h.clock.time += DAY;
    await h.next();
    assert.equal(h.hb.unregistered.length, 1);
    assert.equal(h.link(d), undefined);
    assert.match(h.log.text('info'), /more than 1 day\)/);
  });

  test('returning clears the missing marker', async () => {
    const { cloud, d } = setup(1);
    const h = await launch({ cloud, config: { removeMissingAfterDays: 3 } });
    cloud.remove(d);
    await h.next();
    cloud.devices.push(d);
    const again = await h.restart();
    assert.equal('missingSince' in again.get(d).context, false);
    assert.equal(again.hb.updates.length, 1);
    assert.equal(again.lines(/is back/).length, 1);
  });

  test('stale or invalid markers are reset', async () => {
    const raw = FIXTURES[OUTLET].device;
    const off = await launch({ cached: [legacyAccessory(raw, { context: { missingSince: 5 } })] });
    assert.equal('missingSince' in off.cached[0].context, false);
    const on = await launch({ config: { removeMissingAfterDays: 1 }, cached: [legacyAccessory(raw, { context: { missingSince: Date.now() + 10 * DAY } })] });
    assert.equal(on.cached[0].context.missingSince, on.clock.time);
  });
});

describe('separate air quality accessory', () => {
  test('shares one link and keeps the 1.x keys (I18)', async () => {
    const { cloud, d } = setup(1);
    const p = probes({ aq: true });
    const h = await launch({ cloud, options: p.options });
    const main = h.get(d);
    const aq = h.get(d, '-AQ');
    assert.equal(aq.context.isAQSensor, true);
    assert.equal(aq.context.parentUUID, main.UUID);
    assert.deepEqual(aq.context.device, main.context.device);
    assert.equal(p.made[0].theLink, p.made[1].theLink);
    await h.next();
    assert.equal(polls(d), 2);
  });

  test('restores 1.x pairs', async () => {
    const { cloud, d } = setup(1);
    const p = probes({ aq: true });
    const h = await launch({ cloud, options: p.options, cached: [legacyAccessory(d.raw), legacyAccessory(d.raw, { suffix: '-AQ' })] });
    assert.equal(h.hb.registered.length, 0);
    assert.equal(h.live.length, 2);
    assert.equal(await responds(h.get(d, '-AQ')), true);
  });

  test('is removed when separateAirQuality is turned off', async () => {
    const { cloud, d } = setup(1);
    d.failStatus = CODES.offline;
    const p = probes({ aq: true });
    const h = await launch({ cloud, options: p.options, config: { separateAirQuality: false }, cached: [legacyAccessory(d.raw), legacyAccessory(d.raw, { suffix: '-AQ' })] });
    assert.deepEqual(h.hb.unregistered, [h.cached[1]]);
  });

  test('is removed with the real factory when the parent has none', async () => {
    const { cloud, d } = setup(1);
    const h = await launch({ cloud, cached: [legacyAccessory(d.raw), legacyAccessory(d.raw, { suffix: '-AQ' })] });
    assert.deepEqual(h.hb.unregistered, [h.cached[1]]);
  });

  test('stays while the parent is missing', async () => {
    const raw = FIXTURES[OUTLET].device;
    const h = await launch({ config: { separateAirQuality: false }, cached: [legacyAccessory(raw), legacyAccessory(raw, { suffix: '-AQ' })] });
    assert.equal(h.hb.unregistered.length, 0);
  });

  test('removal waits for data when it depends on the device', async () => {
    const { cloud, d } = setup(1);
    d.failStatus = CODES.server;
    const p = probes({ aq: false });
    const h = await launch({ cloud, options: p.options, cached: [legacyAccessory(d.raw), legacyAccessory(d.raw, { suffix: '-AQ' })] });
    assert.equal(h.hb.unregistered.length, 0);
    d.failStatus = null;
    await h.next();
    assert.deepEqual(h.hb.unregistered, [h.cached[1]]);
  });

  test('can appear and disappear at runtime', async () => {
    const { cloud, d } = setup(1);
    const p = probes({ aq: false });
    const h = await launch({ cloud, options: p.options });
    p.hooks.aq = true;
    await h.next();
    assert.ok(h.find(d, '-AQ'));
    p.hooks.aq = false;
    await h.next();
    assert.equal(h.find(d, '-AQ'), undefined);
    assert.ok(p.made[1].gone);
    assert.ok(!p.made[0].gone);
  });

  test('works with a real purifier', async (t) => {
    const model = models('purifier').find((m) => {
      const { device } = new FakeCloud().device(m);
      return accessoriesFor(device, hap, testConfig()).some((s) => s.suffix === '-AQ');
    });
    if (!model) return t.skip('no purifier with air quality');
    const cloud = new AuthCloud();
    const d = addDevice(cloud, model);
    const h = await launch({ cloud });
    assert.equal(h.get(d, '-AQ').context.parentUUID, h.get(d).UUID);
    assert.equal(polls(d), 1);
    const off = await h.restart({ config: { separateAirQuality: false } });
    assert.equal(off.hb.unregistered.length, 1);
    assert.equal(off.hb.unregistered[0].context.isAQSensor, true);
  });
});

describe('unsupported devices', () => {
  test('are logged once and never polled', async () => {
    const cloud = new AuthCloud();
    const unknown = addDevice(cloud, DEHUMIDIFIER, 1, { deviceType: 'NOPE-9000', deviceName: 'Gadget' });
    const fryer = addDevice(cloud, FRYER);
    addDevice(cloud, DEHUMIDIFIER, 2, { deviceType: 'NOPE-9001', deviceName: 'Hidden' });
    const h = await launch({ cloud, config: { exclude: { name: ['Hidden'] } } });
    await h.next(2);
    assert.equal(h.lines(/unsupported.*"Gadget" \(NOPE-9000\)/, 'info').length, 1);
    assert.equal(h.lines(/not supported in HomeKit/, 'info').length, 1);
    assert.equal(h.lines(/Hidden/, 'info').length, 0);
    assert.equal(unknown.calls.length + fryer.calls.length, 0);
    assert.equal(h.hb.registered.length, 0);
  });
});

describe('isolation', () => {
  test('a failing accessory does not affect others', async () => {
    const { cloud, ds: [a, b] } = setup();
    let fail = true;
    const p = probes({ setup: (x) => { if (fail && x.device.cid === a.cid) throw new Error('bad setup'); } });
    const h = await launch({ cloud, options: p.options });
    assert.equal(h.find(a), undefined);
    assert.equal(await responds(h.get(b)), true);
    await h.next();
    assert.equal(h.lines(/bad setup/, 'error').length, 1);
    fail = false;
    await h.next();
    assert.equal(await responds(h.get(a)), true);
  });

  test('a cached accessory that fails to build stays guarded and cached', async () => {
    const { cloud, d } = setup(1);
    const p = probes({ setup: () => { throw new Error('bad setup'); } });
    const h = await launch({ cloud, options: p.options, cached: [legacyAccessory(d.raw)] });
    assert.equal(await responds(h.cached[0]), false);
    assert.equal(h.lines(/missing/).length, 0);
    assert.equal(h.hb.unregistered.length, 0);
  });

  test('a failing factory is isolated', async () => {
    const { cloud, ds: [a, b] } = setup();
    let calls = 0;
    let mode: 'first' | 'second' | 'ok' = 'first';
    const p = probes({ factory: (x) => {
      if (x.cid !== a.cid) return;
      calls++;
      if (mode === 'first' || (mode === 'second' && calls === 2)) throw new Error('factory broke');
    } });
    const h = await launch({ cloud, options: p.options, cached: [legacyAccessory(a.raw)] });
    assert.ok(h.find(b));
    assert.equal(h.lines(/missing/).length, 0);
    mode = 'second';
    calls = 0;
    await h.next();
    assert.equal(h.lines(/factory broke/, 'error').length, 2);
    mode = 'ok';
    await h.next();
    assert.equal(await responds(h.get(a)), true);
  });

  test('errors in refresh, extra reads and dispose are contained', async () => {
    const { cloud, ds: [a, b] } = setup();
    let armed = false;
    const p = probes({
      afterPoll: async (x) => { if (x.device.cid === a.cid) throw new Error('extra'); },
      refresh: (x) => { if (armed && x.device.cid === a.cid) throw new Error('refresh'); },
      dispose: (x) => { if (x.device.cid === a.cid) throw new Error('dispose'); },
    });
    const h = await launch({ cloud, options: p.options });
    assert.equal(h.live.length, 2);
    armed = true;
    await h.next();
    assert.match(h.log.text('error'), /Failed to poll device: refresh/);
    assert.equal(polls(b), 2);
    cloud.failList = 'network';
    await h.next();
    cloud.failList = null;
    h.stop();
    assert.match(h.log.text('error'), /dispose/);
    assert.ok(p.made.every((x) => x.gone));
  });

  test('Homebridge API errors are contained', async () => {
    const { cloud } = setup(1);
    const h = new Harness({ cloud });
    h.hb.api.registerPlatformAccessories = () => { throw new Error('bridge full'); };
    await h.start();
    assert.match(h.log.text('error'), /bridge full/);
    assert.equal(h.state, 'running');
  });
});
