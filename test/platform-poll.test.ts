import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { VeSyncLoginError, VeSyncRateLimitError } from 'tsvesync';
import {
  AuthCloud, C, CODES, DEHUMIDIFIER, Harness, OUTLET, PATHS, S, addDevice, deferred, isOn, launch, polls, powerChar, probes, reply,
  responds, tick, until,
} from './helpers/platform';

function setup(n = 1) {
  const cloud = new AuthCloud();
  const ds = Array.from({ length: n }, (_, i) => addDevice(cloud, DEHUMIDIFIER, i + 1));
  return { cloud, ds, d: ds[0] };
}

describe('poll loop', () => {
  test('polls on the configured interval and reflects changes', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud, config: { updateInterval: 300 } });
    assert.equal(h.clock.pending, 300000);
    d.status.powerSwitch = 0;
    await h.next();
    assert.equal(await isOn(h.get(d)), false);
    assert.equal(Boolean(powerChar(h.get(d)).value), false);
    assert.equal(polls(d), 2);
    assert.equal(cloud.count(PATHS.devices), 2);
    assert.equal(h.clock.timers.length, 1);
  });

  test('HomeKit writes reach the device', async () => {
    const cloud = new AuthCloud();
    const o = addDevice(cloud, OUTLET);
    const h = await launch({ cloud });
    await powerChar(h.get(o)).handleSetRequest(false);
    assert.equal(o.commands.length, 1);
    assert.equal(h.link(o)!.device.isOn, false);
  });

  test('out-of-range intervals are clamped (I35)', async () => {
    assert.equal((await launch({ config: { updateInterval: 1 } })).clock.pending, 120000);
    assert.equal((await launch({ config: { updateInterval: 1e12 } })).clock.pending, 3600000);
    assert.equal((await launch({ config: { updateInterval: 'soon' } })).clock.pending, 120000);
  });

  test('cycles never overlap', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud });
    const gate = deferred();
    cloud.gate = (r) => (r.path === PATHS.devices ? gate.promise : undefined);
    h.clock.fire();
    await until(() => cloud.count(PATHS.devices) === 2);
    await tick(10);
    assert.equal(h.clock.timers.length, 0);
    gate.resolve();
    await h.platform.settled();
    assert.equal(h.clock.timers.length, 1);
    assert.equal(polls(d), 2);
  });

  test('devices are polled concurrently, at most four at a time', async () => {
    const { cloud, ds } = setup(7);
    const h = await launch({ cloud });
    cloud.peak = 0;
    const gate = deferred();
    cloud.gate = (r) => (r.path === PATHS.devices ? undefined : gate.promise);
    h.clock.fire();
    await until(() => cloud.inFlight === 4, 'four concurrent polls');
    await tick(10);
    assert.equal(cloud.inFlight, 4);
    gate.resolve();
    await h.platform.settled();
    assert.equal(cloud.peak, 4);
    for (const d of ds) assert.equal(polls(d), 2);
  });

  test('a failed status read keeps state (I19)', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud });
    d.failStatus = CODES.server;
    await h.next();
    assert.equal(await isOn(h.get(d)), true);
    assert.equal((h.link(d)!.device.state as any).humidity, 55);
  });

  test('offline devices show No Response and are polled rarely (I12, I23)', async () => {
    const { cloud, d } = setup();
    d.raw.connectionStatus = 'offline';
    d.failStatus = CODES.offline;
    const h = await launch({ cloud });
    assert.equal(await responds(h.get(d)), false);
    await h.next(4);
    assert.equal(polls(d), 1);
    await h.next();
    assert.equal(polls(d), 2);
    d.raw.connectionStatus = 'online';
    d.failStatus = null;
    await h.next();
    assert.equal(await responds(h.get(d)), true);
  });

  test('an unexpected error in the loop is survived', async () => {
    const { cloud, d } = setup();
    let boom = false;
    const h = await launch({ cloud, client: (c) => {
      const run = c.runInBackground.bind(c);
      let n = 0;
      c.runInBackground = (fn) => {
        if (boom && ++n === 2) throw new Error('kaput');
        return run(fn);
      };
    } });
    boom = true;
    await h.next();
    assert.match(h.log.text('error'), /Unexpected error: kaput/);
    assert.equal(h.clock.pending, 120000);
    boom = false;
    await h.next();
    assert.equal(polls(d), 2);
  });
});

describe('discovery failures', () => {
  test('count against each device and recover (I20)', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud });
    // A local change must survive a failed refresh.
    d.status.powerSwitch = 0;
    assert.equal(await (h.link(d)!.device as any).turnOff(), true);
    cloud.failList = 'network';
    await h.next(2);
    assert.equal(await isOn(h.get(d)), false);
    assert.equal(polls(d), 1);
    assert.equal(h.clock.pending, 120000);
    await h.next();
    assert.equal(await responds(h.get(d)), false);
    await h.next();
    assert.equal(h.lines(/Could not get the device list/, 'warn').length, 2);
    assert.equal(h.hb.unregistered.length, 0);
    cloud.failList = null;
    await h.next();
    assert.equal(await responds(h.get(d)), true);
    assert.equal(h.lines(/available again/, 'info').length, 1);
  });

  test('malformed and rejected lists keep accessories', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud });
    cloud.queue(PATHS.devices, reply(0, 'ok', { list: 'nope' }), reply(CODES.rejected, 'no'));
    await h.next(2);
    assert.ok(h.find(d));
    assert.equal(h.lines(/missing/).length, 0);
  });

  test('retries sooner before the first successful discovery', async () => {
    const { cloud, d } = setup();
    cloud.failList = CODES.server;
    const h = await launch({ cloud });
    await h.next(5);
    assert.deepEqual(h.clock.delays, [10000, 20000, 40000, 80000, 120000, 120000]);
    cloud.failList = null;
    await h.next();
    assert.ok(h.find(d));
  });
});

describe('rate limits', () => {
  test('on discovery: skips the cycle without penalizing devices (I17)', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud, options: { rateLimit: { backoffMs: 0 } } });
    cloud.failList = CODES.rateLimit;
    await h.next(4);
    assert.equal(await responds(h.get(d)), true);
    assert.equal(polls(d), 1);
    assert.equal(h.lines(/limiting requests/, 'warn').length, 4);
    cloud.failList = null;
    await h.next();
    assert.equal(polls(d), 2);
  });

  test('honors a longer backoff from the client', async () => {
    const { cloud } = setup();
    const h = await launch({ cloud, options: { rateLimit: { backoffMs: 600000 } } });
    cloud.failList = CODES.rateLimit;
    // The client's pause is measured on the real clock.
    h.clock.fire(false);
    await h.platform.settled();
    assert.ok(h.clock.pending! > 590000 && h.clock.pending! <= 601000, String(h.clock.pending));
    assert.equal(h.problems.length, 1, h.problems.join('\n'));
  });

  test('on a device poll: stops the rest of the cycle', async () => {
    const { cloud, ds } = setup(8);
    const h = await launch({ cloud, options: { rateLimit: { backoffMs: 0 } } });
    for (const d of ds) d.failStatus = CODES.rateLimit;
    await h.next();
    const polled = ds.filter((d) => polls(d) === 2).length;
    assert.ok(polled >= 1 && polled <= 4, `polled ${polled}`);
    assert.equal(h.lines(/limiting requests/, 'warn').length, 1);
    for (const d of ds) {
      assert.equal(await responds(h.get(d)), true);
      d.failStatus = null;
    }
    await h.next();
    assert.ok(ds.every((d) => polls(d) >= 2));
  });

  test('new accessories wait for a poll that was not cut short', async () => {
    const { cloud, d } = setup();
    d.failStatus = CODES.rateLimit;
    const p = probes();
    const h = await launch({ cloud, options: { ...p.options, rateLimit: { backoffMs: 0 } } });
    assert.equal(h.hb.registered.length, 0);
    d.failStatus = null;
    await h.next();
    assert.equal(p.made.length, 1);
    assert.equal(p.made[0].hadData, true);
  });

  test('a rate-limited re-login counts as a rate limit', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud, options: { rateLimit: { backoffMs: 0 } } });
    cloud.expired.add(cloud.lastToken);
    cloud.queue(PATHS.auth, reply(CODES.rateLimit, 'slow down'));
    await h.next();
    assert.equal(h.lines(/limiting requests/, 'warn').length, 1);
    assert.equal(await responds(h.get(d)), true);
  });

  test('a login error wins over a rate limit in the same cycle', async () => {
    const { cloud } = setup(2);
    let armed = false;
    const p = probes({ afterPoll: async (x) => {
      if (!armed) return;
      if (x.device.cid === 'cid-1') throw new VeSyncRateLimitError();
      await tick(5);
      throw new VeSyncLoginError('odd');
    } });
    const h = await launch({ cloud, options: p.options });
    armed = true;
    await h.next();
    assert.equal(h.state, 'connecting');
  });
});

describe('daily quota', () => {
  const noon = new Date(2027, 0, 5, 12).getTime();

  async function limited(quota: { n: number }, count = 1, options = {}) {
    const s = setup(count);
    const h = new Harness({ cloud: s.cloud, options: { ...options, rateLimit: { minIntervalMs: 0, dailyQuota: () => quota.n } } });
    h.clock.time = noon;
    await h.start();
    return { ...s, h };
  }

  test('discovery counts as background traffic (I11)', async () => {
    const quota = { n: 1000 };
    const { cloud, d, h } = await limited(quota);
    quota.n = 0;
    const sent = cloud.sent.length;
    await h.next(5);
    assert.equal(cloud.sent.length, sent);
    assert.equal(await isOn(h.get(d)), true, 'last state is kept');
    assert.equal(h.problems.length, 1, h.problems.join('\n'));
    assert.match(h.problems[0], /quota reached \(\d+\/0\)/);
    assert.equal(h.clock.pending, 120000);
  });

  test('logs once per day and resumes', async () => {
    const quota = { n: 1000 };
    const { d, h } = await limited(quota);
    quota.n = 0;
    await h.next(3);
    h.clock.time += 24 * 3600 * 1000;
    await h.next(3);
    assert.equal(h.lines(/quota reached/, 'warn').length, 2);
    quota.n = 1000;
    await h.next();
    assert.equal(polls(d), 2);
  });

  test('running out mid-cycle keeps state and still allows commands', async () => {
    const quota = { n: 1000 };
    const p = probes();
    const { cloud, d, h } = await limited(quota, 1, p.options);
    quota.n = h.client.stats.today + 1;
    await h.next();
    assert.equal(cloud.count(PATHS.devices), 2);
    assert.equal(polls(d), 1);
    assert.equal(h.lines(/quota reached/, 'warn').length, 1);
    assert.equal(await isOn(h.get(d)), true);
    await powerChar(h.get(d)).handleSetRequest(false);
    assert.deepEqual(d.ops, ['setSwitch']);
  });

  test('extra reads after a poll count as background traffic', async () => {
    const quota = { n: 1000 };
    let extra = false;
    const p = probes({ afterPoll: async (x) => { if (extra) await x.device.getDetails(); } });
    const { d, h } = await limited(quota, 1, p.options);
    extra = true;
    quota.n = h.client.stats.today + 2;
    await h.next();
    assert.equal(polls(d), 2);
    assert.equal(h.lines(/quota reached/, 'warn').length, 1);
  });

  test('extra reads on creation count as background traffic', async () => {
    const p = probes({ afterPoll: async (x) => { await x.device.getDetails(); } });
    // Two login requests, one list, one status read.
    const { d, h } = await limited({ n: 4 }, 1, p.options);
    assert.equal(polls(d), 1);
    assert.ok(h.find(d));
    assert.equal(h.lines(/quota reached/, 'warn').length, 1);
  });

  test('message works without quota numbers', async () => {
    const cloud = new AuthCloud();
    addDevice(cloud, OUTLET);
    const h = await launch({ cloud, config: { quotaManagement: { enabled: false } }, client: (c) => {
      c.getDevices = async () => { throw new VeSyncRateLimitError('spent', 'quota'); };
    } });
    assert.match(h.log.text('warn'), /quota reached\. /);
  });
});

describe('device timeouts and throttling', () => {
  test('a single device timeout leaves the accessory available', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud });
    d.failStatus = CODES.timeout;
    await h.next();
    assert.equal(await isOn(h.get(d)), true);
    d.failStatus = null;
    d.status.powerSwitch = 0;
    await h.next();
    assert.equal(polls(d), 3);
    assert.equal(await isOn(h.get(d)), false);
    assert.deepEqual(h.problems, []);
  });

  test('a timed-out command can be retried at once', async () => {
    const cloud = new AuthCloud();
    const o = addDevice(cloud, OUTLET);
    const h = await launch({ cloud });
    o.failCommands = CODES.timeout;
    await assert.rejects(powerChar(h.get(o)).handleSetRequest(false));
    assert.equal(await responds(h.get(o)), true);
    o.failCommands = null;
    await powerChar(h.get(o)).handleSetRequest(false);
    assert.equal(h.link(o)!.device.isOn, false);
  });

  test('an offline answer for a device listed online is checked again on the next cycle', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud });
    d.failStatus = CODES.offline;
    await h.next();
    assert.equal(await responds(h.get(d)), false);
    assert.equal(h.lines(/\[Device 1\] Device is offline/, 'info').length, 1);
    d.failStatus = null;
    await h.next();
    assert.equal(await responds(h.get(d)), true);
  });

  const LIMITS: [number, string][] = [[-16903086, 'request is too frequent'], [-16901086, 'device or ip request is too frequent']];
  for (const [code, msg] of LIMITS) {
    for (const where of ['list', 'device'] as const) {
      test(`${code} "${msg}" on the ${where} pauses polling`, async () => {
        const { cloud, d } = setup();
        const h = await launch({ cloud, options: { rateLimit: { backoffMs: 600000 } } });
        if (where === 'list') cloud.always.set(PATHS.devices, reply(code, `${msg}, Please try again later`));
        else d.failStatus = code;
        h.clock.fire(false);
        await h.platform.settled();
        assert.ok(h.client.stats.backoffUntil);
        assert.ok(h.clock.pending! > 590000, String(h.clock.pending));
        assert.equal(h.lines(/limiting requests/, 'warn').length, 1);
        assert.equal(await responds(h.get(d)), true);
      });
    }
  }

  test('commands pass polls that are waiting for a request slot', async () => {
    // Four devices poll at a time, so the fifth is free to take a command.
    const { cloud, ds } = setup(5);
    const h = await launch({ cloud, config: { quotaManagement: { enabled: false } }, options: { rateLimit: { maxConcurrent: 1 } } });
    const gate = deferred();
    cloud.sent.length = 0;
    cloud.gate = (r) => (r.path === PATHS.devices ? undefined : gate.promise);
    h.clock.fire();
    await until(() => cloud.sent.length === 2, 'first poll');
    await tick(10);
    const write = powerChar(h.get(ds[4])).handleSetRequest(0);
    await tick(20);
    gate.resolve();
    await write;
    await h.platform.settled();
    assert.deepEqual(cloud.sent.slice(1, 3).map((s) => s.body.payload.method), ['getDeHumidifierStatus', 'setSwitch']);
  });
});

describe('firmware versions', () => {
  const firmware = (h: Harness, d: Parameters<Harness['get']>[0], suffix = '') =>
    h.get(d, suffix).getService(S.AccessoryInformation)!.getCharacteristic(C.FirmwareRevision).value;

  test('are looked up once after startup and saved', async () => {
    const { cloud, ds } = setup(2);
    cloud.firmware = '1.3.01';
    const p = probes({ aq: true });
    const h = await launch({ cloud, options: p.options });
    assert.equal(cloud.count(PATHS.firmware), 1);
    assert.ok(cloud.sent.findIndex((s) => s.path === PATHS.firmware) > cloud.sent.findIndex((s) => s.path.includes('bypassV2')));
    for (const d of ds) {
      assert.equal(firmware(h, d), '1.3.01');
      assert.equal(firmware(h, d, '-AQ'), '1.3.01');
    }
    assert.equal(h.hb.updates.length, 1, 'saved in one write');
    assert.equal(h.hb.updates[0].length, 4);
    await h.next(3);
    assert.equal(cloud.count(PATHS.firmware), 1);
    assert.deepEqual(h.problems, []);

    const again = await h.restart();
    assert.equal(firmware(again, ds[0]), '1.3.01');
    assert.equal(again.hb.updates.length, 0, 'an unchanged version is not saved again');
  });

  test('cover both sockets of a dual outlet', async () => {
    const cloud = new AuthCloud();
    cloud.firmware = '1.1.28';
    const a = addDevice(cloud, 'ESO15-TB', undefined, { subDeviceNo: 1 });
    const b = addDevice(cloud, 'ESO15-TB', undefined, { subDeviceNo: 2 });
    const h = await launch({ cloud });
    assert.equal(firmware(h, a), '1.1.28');
    assert.equal(firmware(h, b), '1.1.28');
  });

  for (const [name, answer] of [
    ['a network error', new Error('down')],
    ['a server error', reply(CODES.server, 'busy')],
    ['a refusal', reply(CODES.rejected, 'no')],
    ['a malformed answer', reply(0, 'ok', { cidFwInfoList: 'nope' })],
    ['an empty answer', reply(0, 'ok', { cidFwInfoList: [] })],
    ['no body', { status: 200, body: null }],
  ] as const) {
    test(`${name} is ignored`, async () => {
      const { cloud, d } = setup();
      d.raw.currentFirmVersion = '2.5';
      cloud.always.set(PATHS.firmware, answer);
      const h = await launch({ cloud });
      assert.equal(h.state, 'running');
      assert.equal(h.clock.pending, 120000);
      assert.equal(firmware(h, d), '2.5');
      assert.equal(await responds(h.get(d)), true);
      assert.deepEqual(h.problems, []);
      assert.equal(h.lines(/firmware/i, 'info').length, 0);
      await h.next();
      assert.equal(cloud.count(PATHS.firmware), 1, 'not retried');
      assert.equal(polls(d), 2);
    });
  }

  test('a missing version keeps the one from the device list', async () => {
    const { cloud, d } = setup();
    d.raw.currentFirmVersion = '2.5';
    cloud.always.set(PATHS.firmware, reply(0, 'ok', { cidFwInfoList: [{ deviceCid: d.cid, firmUpdateInfos: [{ currentVersion: null, latestVersion: null, isMainFw: true }] }] }));
    const h = await launch({ cloud });
    assert.equal(firmware(h, d), '2.5');
  });

  test('the lookup waits until a device is online', async () => {
    const { cloud, d } = setup();
    cloud.firmware = '3.0';
    d.raw.connectionStatus = 'offline';
    d.failStatus = CODES.offline;
    const h = await launch({ cloud });
    await h.next();
    assert.equal(cloud.count(PATHS.firmware), 0);
    assert.deepEqual(h.problems, []);
    d.raw.connectionStatus = 'online';
    d.failStatus = null;
    await h.next();
    assert.equal(firmware(h, d), '3.0');
  });

  test('the lookup waits for a cycle that was not cut short', async () => {
    const { cloud, d } = setup();
    cloud.firmware = '3.0';
    d.failStatus = CODES.rateLimit;
    const h = await launch({ cloud, options: { rateLimit: { backoffMs: 0 } } });
    assert.equal(cloud.count(PATHS.firmware), 0);
    d.failStatus = null;
    await h.next();
    assert.equal(firmware(h, d), '3.0');
  });

  test('is skipped for accounts without supported devices', async () => {
    const cloud = new AuthCloud();
    addDevice(cloud, 'CS358-AF');
    const h = await launch({ cloud });
    assert.equal(cloud.count(PATHS.firmware), 0);
    assert.deepEqual(h.problems, []);
  });

  test('counts as background traffic', async () => {
    const { cloud, d } = setup();
    // Two login requests, one list, one status read.
    const h = await launch({ cloud, options: { rateLimit: { dailyQuota: 4 } } });
    assert.equal(cloud.count(PATHS.firmware), 0);
    assert.equal(h.clock.pending, 120000);
    assert.equal(await responds(h.get(d)), true);
    assert.deepEqual(h.problems, []);
  });

  test('shutdown during the lookup leaves nothing behind', async () => {
    const { cloud } = setup();
    cloud.firmware = '3.0';
    const gate = deferred();
    cloud.gate = (r) => (r.path === PATHS.firmware ? gate.promise : undefined);
    const h = new Harness({ cloud });
    h.hb.api.signalFinished();
    await until(() => cloud.count(PATHS.firmware) === 1);
    assert.equal(h.hb.registered.length, 1, 'accessories do not wait for it');
    h.stop();
    gate.resolve();
    await h.platform.settled();
    assert.equal(h.clock.timers.length, 0);
    assert.equal(h.hb.updates.length, 0);
    assert.deepEqual(h.problems, []);
  });
});
