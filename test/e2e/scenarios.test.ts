import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory } from 'homebridge';
import type { HttpRequest, Transport } from 'tsvesync';
import { MAX_POLL_FAILURES, OFFLINE_PROBE_EVERY } from '../../src/link';
import { MAX_CONCURRENT } from '../../src/platform-client';
import {
  ALL_EXTRAS, type AuthCloud, C, type CloudDevice, CODES, type Controller, FAILED, type Harness, type HarnessOptions, NO_RESPONSE,
  PATHS, PER_DRIVER, SUPPORTED, accessoriesOf, account, assertClean, assertSameLayout, boot, controls, ctl, drift, errors,
  failedReads, gate, isOn, label, layouts, linkOf, poll, polls, powerChar, read, rejectsHap, rememberPower, reportPower, responds,
  settle, snapshot, tick, together, until, virtualTime, writable, write,
} from './shared';

const HOME = ['Core300S', 'LAP-V201S', 'Classic300S', 'LEH-S601S', 'LTF-F422S', 'LDH-H251S', 'ESW15-USA', 'wifi-switch-1.3', 'ESWL01',
  'ESWD16', 'XYD0001', 'ESL100CW', 'LTM-A401S-WUS'];

type Write = [Characteristic, unknown];
const onOff = (c: Characteristic, on: boolean): Write => [c, c.props.format === 'bool' ? on : Number(on)];
const toggles = (d: CloudDevice) => d.fx.family !== 'thermostat';

/** A mixed household, with two sockets on one outdoor plug. */
function home(on = true): AuthCloud {
  const cloud = account(HOME);
  const a = cloud.add('ESO15-TB', { subDeviceNo: 1, deviceName: 'Patio 1' });
  const b = cloud.add('ESO15-TB', { subDeviceNo: 2, deviceName: 'Patio 2' });
  b.details = a.details;
  for (const d of cloud.devices) reportPower(d, on);
  rememberPower(...cloud.devices);
  return cloud;
}

const find = (h: Harness, model: string): CloudDevice => h.cloud.devices.find((d) => d.model === model)!;
const state = (h: Harness, model: string): any => linkOf(h, find(h, model)).device.state;
const at = (h: Harness, model: string, suffix = ''): Controller => ctl(h, find(h, model), suffix);

/** Collects writes for one scene. */
function scene(h: Harness) {
  const writes: Write[] = [];
  const s = {
    add(model: string, ...list: [string, unknown, string?][]) {
      for (const [name, v, svc] of list) writes.push([at(h, model).char(name, svc), v]);
      return s;
    },
    all(on: boolean, except: string[] = []) {
      for (const d of h.cloud.devices) if (toggles(d) && !except.includes(d.model)) writes.push(onOff(powerChar(h.get(d)), on));
      return s;
    },
    writes,
    async run(): Promise<number[]> {
      const out = await together(writes);
      await settle(h);
      return out;
    },
  };
  return s;
}

async function assertAll(list: PlatformAccessory[], up: boolean): Promise<void> {
  const wrong: string[] = [];
  for (const a of list) if ((await responds(a)) !== up) wrong.push(label(a));
  assert.deepEqual(wrong, [], up ? 'expected these to respond' : 'expected No Response from these');
}

/** A transport that can cut off the whole cloud. */
function outage(cloud: AuthCloud) {
  const o: { mode: null | 'network' | number; attempts: number; transport: Transport } = {
    mode: null,
    attempts: 0,
    transport: async (req: HttpRequest) => {
      if (o.mode === null) return cloud.http(req);
      o.attempts++;
      if (o.mode === 'network') throw new Error('getaddrinfo ENOTFOUND smartapi.vesync.com');
      return { status: o.mode, body: null };
    },
  };
  return o;
}

async function withOutage(cloud: AuthCloud, opts: HarnessOptions = {}) {
  const o = outage(cloud);
  const h = await boot({ ...opts, cloud, options: { ...opts.options, transport: o.transport } });
  return { h, o };
}

describe('scenes', () => {
  test('"good morning" across the whole home', async () => {
    const cloud = home(false);
    const h = await boot({ cloud, config: { extras: { timer: true } } });
    for (const d of cloud.devices) {
      d.clear();
      d.delayMs = 1;
    }
    cloud.peak = 0;
    const result = await scene(h)
      .add('Core300S', ['Active', 1], ['TargetAirPurifierState', 1], ['RotationSpeed', 50], ['LockPhysicalControls', 0])
      .add('LAP-V201S', ['Active', 1], ['On', true, 'pet-mode'])
      .add('Classic300S', ['Active', 1], ['TargetHumidifierDehumidifierState', 1 - (await at(h, 'Classic300S').get('TargetHumidifierDehumidifierState'))],
        ['RelativeHumidityHumidifierThreshold', 55],
        ['On', true, 'night-light'], ['Brightness', 60, 'night-light'])
      .add('LEH-S601S', ['Active', 1], ['RotationSpeed', 100])
      .add('LTF-F422S', ['SwingMode', 0], ['RotationSpeed', 75], ['Active', 1])
      .add('ESW15-USA', ['On', true, 'timer'], ['SetDuration', 1800, 'timer'], ['On', true])
      .add('LDH-H251S', ['Active', 1], ['RelativeHumidityDehumidifierThreshold', 50], ['On', false, 'display'])
      .add('ESWD16', ['On', true], ['Brightness', 40])
      .add('XYD0001', ['On', true], ['Hue', 120], ['Saturation', 80], ['Brightness', 70])
      .add('ESL100CW', ['On', true], ['ColorTemperature', 370], ['Brightness', 30])
      .add('LTM-A401S-WUS', ['TargetHeatingCoolingState', 1], ['TargetTemperature', 20])
      .all(true, ['Core300S', 'LAP-V201S', 'Classic300S', 'LEH-S601S', 'LTF-F422S', 'LDH-H251S', 'ESW15-USA', 'ESWD16', 'XYD0001', 'ESL100CW'])
      .run();
    assert.deepEqual(result.filter(Boolean), [], h.problems.join('\n'));
    assert.ok(cloud.peak > 1 && cloud.peak <= MAX_CONCURRENT, `${cloud.peak} requests in flight`);

    for (const d of cloud.devices.filter(toggles)) {
      assert.equal(linkOf(h, d).device.isOn, true, d.model);
      assert.equal(await isOn(h.get(d)), true, d.model);
    }
    // Each device is powered on once, before anything else.
    for (const m of ['Core300S', 'LAP-V201S', 'Classic300S', 'LEH-S601S', 'LTF-F422S']) {
      const ops = find(h, m).ops;
      assert.equal(ops[0], 'setSwitch', `${m}: ${ops}`);
      assert.equal(ops.filter((o) => o === 'setSwitch').length, 1, `${m}: ${ops}`);
    }

    assert.equal(state(h, 'Core300S').mode, 'auto');
    assert.equal(state(h, 'Core300S').childLock, false);
    assert.ok(!find(h, 'Core300S').ops.includes('setLevel'));
    assert.equal(state(h, 'LAP-V201S').mode, 'pet');
    assert.equal(state(h, 'Classic300S').mode, 'auto');
    assert.equal(state(h, 'Classic300S').targetHumidity, 55);
    assert.equal(await at(h, 'Classic300S').get('Brightness', 'night-light'), 60);
    assert.equal(await at(h, 'LEH-S601S').get('RotationSpeed'), 100);
    assert.equal(state(h, 'LTF-F422S').fanSetLevel, 9);
    assert.equal(await at(h, 'LTF-F422S').get('SwingMode'), 0);
    assert.deepEqual([find(h, 'ESW15-USA').timer?.total, find(h, 'ESW15-USA').timer?.action], [1800, 'off']);
    assert.equal(state(h, 'LDH-H251S').targetHumidity, 50);
    assert.equal(await at(h, 'LDH-H251S').get('On', 'display'), false);
    assert.equal(state(h, 'ESWD16').brightness, 40);
    assert.deepEqual([await at(h, 'XYD0001').get('Hue'), await at(h, 'XYD0001').get('Saturation'), await at(h, 'XYD0001').get('Brightness')], [120, 80, 70]);
    assert.deepEqual([state(h, 'ESL100CW').colorTemp, state(h, 'ESL100CW').brightness], [0, 30]);
    assert.equal(state(h, 'LTM-A401S-WUS').workMode, 1);
    assert.equal(state(h, 'LTM-A401S-WUS').heatToTemp, 68);
    assert.deepEqual(await drift(h.live, 2), []);
    assertClean(h);
  });

  test('"everything off" on every supported model', async () => {
    const cloud = account();
    for (const d of cloud.devices) reportPower(d, true);
    rememberPower(...cloud.devices);
    const h = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    const writes: Write[] = [];
    for (const d of cloud.devices.filter(toggles)) {
      for (const p of controls(h.get(d))) {
        if (!writable(p.c)) continue;
        if (p.c.UUID === C.Active.UUID || p.c.UUID === C.On.UUID) writes.push(onOff(p.c, false));
        else if (p.c.UUID === C.RotationSpeed.UUID || p.c.UUID === C.Brightness.UUID) writes.push([p.c, 0]);
      }
    }
    writes.push([at(h, 'LTM-A401S-WUS').char('TargetHeatingCoolingState'), 0]);
    const result = await together(writes);
    await settle(h);
    assert.deepEqual(result.filter(Boolean), [], h.problems.join('\n'));
    for (const d of cloud.devices.filter(toggles)) {
      assert.equal(linkOf(h, d).device.isOn, false, `${d.model}: ${d.ops}`);
      assert.equal(Boolean(powerChar(h.get(d)).value), false, d.model);
    }
    assert.equal(state(h, 'LTM-A401S-WUS').workMode, 0);
    assert.deepEqual(await drift(h.live, 2), []);
    assertClean(h);
  });

  test('one failing device does not hold up the others', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    find(h, 'Core300S').failCommands = CODES.rejected;
    find(h, 'ESWL01').failCommands = 'network';
    const targets = cloud.devices.filter(toggles);
    const result = await together(targets.map((d) => onOff(powerChar(h.get(d)), false)));
    await settle(h);
    targets.forEach((d, i) => {
      const failed = d.failCommands !== null;
      assert.equal(result[i], failed ? NO_RESPONSE : 0, d.model);
      assert.equal(linkOf(h, d).device.isOn, failed, d.model);
    });
    assert.deepEqual(await drift(h.live, 2), []);
    assert.deepEqual(errors(h), []);
  });

  test('a scene during a poll cycle is applied in full', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    const held = gate();
    cloud.gate = (r) => (r.path === PATHS.devices ? undefined : held.promise);
    h.clock.fire();
    await until(() => cloud.inFlight > 0, 'poll in flight');
    const s = scene(h).all(false);
    const done = together(s.writes);
    await tick(10);
    held.resolve();
    cloud.gate = null;
    assert.deepEqual((await done).filter(Boolean), []);
    await settle(h);
    for (const d of cloud.devices.filter(toggles)) {
      assert.equal(linkOf(h, d).device.isOn, false, d.model);
      assert.equal(d.commands.length, 1, d.model);
    }
    assert.deepEqual(await drift(h.live, 2), []);
    assertClean(h);
  });

  test('back-to-back scenes end in the state of the last one', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    for (const d of cloud.devices) d.delayMs = 2;
    const first = together(scene(h).all(false).writes);
    await tick(5);
    const second = together(scene(h).all(true).writes);
    const third = together(scene(h).all(false).writes);
    const results = (await Promise.all([first, second, third])).flat();
    assert.deepEqual(results.filter(Boolean), []);
    await settle(h);
    for (const d of cloud.devices.filter(toggles)) assert.equal(linkOf(h, d).device.isOn, false, d.model);
    assert.deepEqual(await drift(h.live, 2), []);
    assertClean(h);
  });

  test('commands to one device never overlap', async () => {
    const cloud = home();
    const busy = new Map<string, number>();
    const overlaps: string[] = [];
    const transport: Transport = async (req) => {
      const b = req.body ?? {};
      const key = String(b.cid ?? b.deviceId ?? b.uuid ?? req.url.replace(/status\/\w+$/, 'status'));
      // The two sockets of one plug are separate devices behind the same id.
      if (busy.get(key) && !key.startsWith('ESO15-TB')) overlaps.push(key);
      busy.set(key, 1);
      await tick(1);
      try { return await cloud.http(req); } finally { busy.delete(key); }
    };
    const h = await boot({ cloud, options: { transport }, config: { extras: ALL_EXTRAS } });
    const rounds: Promise<number[]>[] = [];
    h.clock.fire();
    for (let i = 0; i < 3; i++) {
      rounds.push(together(scene(h).all(i % 2 === 1).add('Core300S', ['LockPhysicalControls', i % 2]).add('LTF-F422S', ['On', i % 2 === 0, 'display']).writes));
      await tick(3);
    }
    assert.deepEqual((await Promise.all(rounds)).flat().filter(Boolean), []);
    await settle(h);
    assert.deepEqual(overlaps, []);
  });

  test('follow-up reads and expiring holds bring HomeKit up to date', async () => {
    const time = virtualTime();
    const cloud = account(['Core300S', 'LDH-H251S', 'LTM-A401S-WUS', 'LAP-V201S']);
    const h = await boot({ cloud, config: { extras: { timer: true } } });
    for (const d of cloud.devices) d.clear();
    rememberPower(find(h, 'LDH-H251S'));
    // The purifier accepts the command but keeps reporting its old mode.
    const done = together(scene(h)
      .add('Core300S', ['TargetAirPurifierState', 1])
      .add('LDH-H251S', ['Active', 0])
      .add('LTM-A401S-WUS', ['TargetHeatingCoolingState', 1])
      .add('LAP-V201S', ['SetDuration', 60, 'timer'], ['On', true, 'timer']).writes);
    assert.deepEqual(await time.drive(done), [0, 0, 0, 0, 0]);
    await settle(h);
    assert.equal(polls(find(h, 'LDH-H251S')), 0);
    Object.assign(find(h, 'LTM-A401S-WUS').status, { workMode: 1, workStatus: 1 });

    await time.advance(10000, h);
    assert.equal(polls(find(h, 'LDH-H251S')), 1);
    assert.equal(polls(find(h, 'LTM-A401S-WUS')), 1);
    assert.equal(at(h, 'LTM-A401S-WUS').cached('CurrentHeatingCoolingState'), 1);
    assert.deepEqual(await drift(h.live, 15), []);

    await poll(h);
    assert.equal(at(h, 'Core300S').cached('TargetAirPurifierState'), 1, 'the commanded mode outlasts a stale read');
    assert.equal(at(h, 'LAP-V201S').cached('On', 'timer'), true);

    // When the countdown ends the purifier switches itself off.
    Object.assign(find(h, 'LAP-V201S').status, { timerRemain: 0, powerSwitch: 0 });
    find(h, 'LAP-V201S').timer = null;
    await time.advance(70000, h);
    assert.equal(at(h, 'LAP-V201S').cached('On', 'timer'), false);
    assert.equal(at(h, 'LAP-V201S').cached('Active'), 0);
    await time.advance(60000, h);
    await poll(h);
    assert.equal(at(h, 'Core300S').cached('TargetAirPurifierState'), 1, 'and still does over two minutes later');
    await time.advance(600000, h);
    assert.equal(at(h, 'Core300S').cached('TargetAirPurifierState'), 0, 'the hold expires by itself');
    assert.deepEqual(await drift(h.live), []);
    assertClean(h);
  });
});

describe('outage and recovery', () => {
  for (const mode of ['network', 503] as const) {
    test(`the whole cloud is unreachable (${mode})`, async () => {
      const cloud = home();
      const { h, o } = await withOutage(cloud);
      const shape = layouts(h);
      const values = await snapshot(h.live);
      o.mode = mode;

      await h.next(MAX_POLL_FAILURES - 1);
      assert.deepEqual(await snapshot(h.live), values, 'a short outage keeps the last state');
      await rejectsHap(write(at(h, 'ESWL01').char('On'), false));
      await settle(h);
      assert.deepEqual(await drift(h.live, 2), []);

      await h.next();
      await assertAll(h.live, false);
      const attempts = o.attempts;
      assert.ok((await scene(h).all(false).run()).every((r) => r === NO_RESPONSE));
      assert.equal(o.attempts, attempts, 'no commands are sent to unreachable devices');
      await h.next(5);
      assert.equal(o.attempts, attempts + 5, 'one probe per cycle');
      assert.equal(h.hb.unregistered.length, 0);
      assert.equal(h.state, 'running');

      o.mode = null;
      reportPower(find(h, 'ESWL01'), false);
      await h.next();
      await assertAll(h.live, true);
      assertSameLayout(layouts(h), shape);
      assert.equal(await isOn(h.get(find(h, 'ESWL01'))), false);
      assert.deepEqual(await drift(h.live, 2), []);
      assert.deepEqual((await scene(h).all(true).run()).filter(Boolean), []);
      assert.equal(cloud.count(PATHS.auth), 1, 'recovery needs no new login');
      assert.equal(h.lines(/available again/, 'info').length, 1);
    });
  }

  test('status reads fail for every device while the list works', async () => {
    const cloud = account(PER_DRIVER);
    const h = await boot({ cloud });
    const values = await snapshot(h.live);
    for (const d of cloud.devices) d.failStatus = 'network';
    await h.next(MAX_POLL_FAILURES - 1);
    assert.deepEqual(await snapshot(h.live), values);
    await h.next();
    await assertAll(h.live, false);
    assert.equal(h.lines(/stopped responding/, 'warn').length, cloud.devices.length);
    for (const d of cloud.devices) d.failStatus = null;
    await h.next();
    assert.deepEqual(await snapshot(h.live), values);
    assert.equal(h.lines(/responding again/, 'info').length, cloud.devices.length);
    assert.deepEqual(errors(h), []);
  });

  test('isolated failures between successes never accumulate', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    for (let i = 0; i < 3; i++) {
      cloud.failList = CODES.server;
      await h.next(MAX_POLL_FAILURES - 1);
      cloud.failList = null;
      await h.next();
    }
    await assertAll(h.live, true);
  });

  test('starting without a network connects once it is back', async () => {
    const cloud = home();
    const o = outage(cloud);
    o.mode = 'network';
    const h = await boot({ cloud, options: { transport: o.transport } });
    assert.equal(h.state, 'connecting');
    await h.next(3);
    assert.equal(h.live.length, 0);
    assert.ok(h.clock.pending! > h.clock.delays[0], 'retries back off');
    o.mode = null;
    await h.next();
    assert.equal(h.state, 'running');
    for (const d of cloud.devices) h.get(d);
    await assertAll(h.live, true);
  });

  test('a rate limit pauses polling and commands until it passes', async () => {
    const time = virtualTime();
    const cloud = home();
    const h = await boot({ cloud, options: { rateLimit: { backoffMs: 60000 } } });
    find(h, 'Core300S').failStatus = CODES.rateLimit;
    await poll(h);
    assert.equal(h.lines(/limiting requests/, 'warn').length, 1);
    await assertAll(h.live, true);
    const sent = cloud.sent.length;
    assert.ok((await time.drive(together(scene(h).all(false).writes))).every((r) => r === NO_RESPONSE));
    assert.equal(cloud.sent.length, sent);
    await settle(h);
    assert.deepEqual(await drift(h.live), []);

    find(h, 'Core300S').failStatus = null;
    await time.advance(61000, h);
    await poll(h);
    assert.deepEqual((await time.drive(together(scene(h).all(false).writes))).filter(Boolean), []);
    await settle(h);
    assert.deepEqual(errors(h), []);
  });

  test('an expired token is renewed in the middle of a scene', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    cloud.expired.add(cloud.lastToken);
    assert.deepEqual((await scene(h).all(false).run()).filter(Boolean), [], h.problems.join('\n'));
    assert.equal(cloud.count(PATHS.auth), 2);
    for (const d of cloud.devices.filter(toggles)) assert.equal(linkOf(h, d).device.isOn, false, d.model);
    await h.next();
    assertClean(h);
  });
});

describe('a device going offline and back', () => {
  const offline = (d: CloudDevice, listed = true) => {
    if (listed) d.raw.connectionStatus = 'offline';
    d.failStatus = CODES.offline;
    d.failCommands = CODES.offline;
  };
  const online = (d: CloudDevice) => {
    d.raw.connectionStatus = 'online';
    d.failStatus = null;
    d.failCommands = null;
  };

  test('only that device and its sensor drop out', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    const d = find(h, 'Core300S');
    const mine = accessoriesOf(h, d);
    const others = h.live.filter((a) => !mine.includes(a));
    assert.equal(mine.length, 2);

    offline(d);
    await h.next();
    await assertAll(mine, false);
    await assertAll(others, true);
    for (const v of Object.values(await snapshot(mine))) assert.deepEqual(v, FAILED);
    await rejectsHap(write(at(h, 'Core300S').char('Active'), 0));
    assert.equal(d.commands.length, 0);
    await write(at(h, 'ESWL01').char('On'), false);

    d.clear();
    await h.next(OFFLINE_PROBE_EVERY);
    assert.equal(polls(d), 1, 'offline devices are probed sparingly');

    online(d);
    Object.assign(d.status, { enabled: false, air_quality_value: 42 });
    await h.next();
    await assertAll(mine, true);
    assert.deepEqual(accessoriesOf(h, d), mine);
    assert.equal(at(h, 'Core300S').cached('Active'), 0);
    assert.equal(at(h, 'Core300S', '-AQ').cached('PM2_5Density'), 42);
    assert.deepEqual(await drift(h.live, 2), []);
    assert.equal(h.hb.unregistered.length, 0);
    assert.deepEqual(errors(h), []);
  });

  test('every driver goes offline and comes back', async () => {
    const cloud = account(PER_DRIVER);
    const h = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    const shape = layouts(h);
    const values = await snapshot(h.live);
    for (const d of cloud.devices) offline(d);
    await h.next();
    await assertAll(h.live, false);
    assert.deepEqual(await drift(h.live), []);
    for (const d of cloud.devices) online(d);
    await h.next();
    assert.deepEqual(await failedReads(h.live), []);
    assert.deepEqual(await snapshot(h.live), values);
    assertSameLayout(layouts(h), shape);
    assertClean(h);
  });

  test('a command that finds the device offline marks it unavailable', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    const d = find(h, 'Classic300S');
    offline(d, false);
    await rejectsHap(write(at(h, 'Classic300S').char('Active'), 0));
    await settle(h);
    await assertAll([h.get(d)], false);
    assert.deepEqual(await drift(h.live, 2), []);
    // The list still shows it online, so the next cycle checks again.
    online(d);
    await h.next();
    await assertAll([h.get(d)], true);
  });

  test('devices offline at first start appear and come alive later', async () => {
    const fresh = layouts(await boot({ cloud: account(PER_DRIVER), config: { extras: ALL_EXTRAS } }));
    const cloud = account(PER_DRIVER);
    for (const d of cloud.devices) offline(d);
    const h = await boot({ cloud, config: { extras: ALL_EXTRAS } });
    assert.equal(h.live.length, Object.keys(fresh).length);
    await assertAll(h.live, false);
    for (const d of cloud.devices) online(d);
    await h.next();
    assert.deepEqual(await failedReads(h.live), []);
    assertSameLayout(layouts(h), fresh, true);
    assertClean(h);
  });

  test('a device that leaves the account and returns keeps its accessories', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    const d = find(h, 'LAP-V201S');
    const mine = accessoriesOf(h, d);
    const shape = layouts(h);
    cloud.remove(d);
    await h.next(2);
    await assertAll(mine, false);
    assert.equal(h.lines(/missing from the VeSync device list/, 'warn').length, 1);
    cloud.devices.push(d);
    await h.next();
    await assertAll(mine, true);
    mine.forEach((a, i) => assert.ok(accessoriesOf(h, d)[i] === a));
    assertSameLayout(layouts(h), shape);
    await write(at(h, 'LAP-V201S').char('On', 'pet-mode'), true);
    assert.equal(state(h, 'LAP-V201S').mode, 'pet');
    assert.deepEqual(await drift(h.live, 2), []);
  });

  test('shutting down mid-scene fails the writes still queued', async () => {
    const cloud = home();
    const h = await boot({ cloud });
    const held = gate();
    cloud.gate = () => held.promise;
    const done = together(scene(h).all(false).writes);
    await until(() => cloud.inFlight === MAX_CONCURRENT);
    const sent = cloud.sent.length;
    h.stop();
    held.resolve();
    const results = await done;
    assert.ok(results.every((r) => r === 0 || r === NO_RESPONSE));
    assert.ok(results.filter((r) => r === 0).length <= MAX_CONCURRENT, 'only commands already sent may succeed');
    assert.equal(cloud.sent.length, sent);
    for (const a of h.live) assert.deepEqual(await read(powerChar(a)), FAILED);
    assert.deepEqual(errors(h), []);
  });
});

test('the household covers every family', () => {
  const families = new Set(home().devices.map((d) => d.fx.family));
  assert.equal(families.size, new Set(account(SUPPORTED).devices.map((d) => d.fx.family)).size);
});
