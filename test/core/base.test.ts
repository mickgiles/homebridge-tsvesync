import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type { PlatformAccessory } from 'homebridge';
import type { VeSyncDehumidifier } from 'tsvesync';
import { type AccessoryHost, BaseAccessory, CommandError } from '../../src/accessories/base';
import { DeviceLink, MAX_POLL_FAILURES } from '../../src/link';
import { C, CODES, Controller, FakeCloud, type Json, type MountOptions, NO_RESPONSE, S, hap, mount, newAccessory, rejectsHap, testConfig, testLog, tick, watchWarnings } from '../helpers/harness';

const MODEL = 'LDH-H251S';
const NAME = 'LDH-H251S-NAME';
const TARGET = 'RelativeHumidityDehumidifierThreshold';

interface Writes { active: boolean; target: number; mode: string }

/** A small but realistic accessory wired to the dehumidifier driver. */
class Dehumidifier extends BaseAccessory<VeSyncDehumidifier, Writes> {
  batches: Partial<Writes>[] = [];
  protected setup() {
    const d = this.device;
    const s = this.service(this.S.HumidifierDehumidifier);
    this.bind(s, this.C.Active, { get: () => Number(d.isOn), write: (v) => ({ active: Boolean(v) }) });
    this.bind(s, this.C.CurrentHumidifierDehumidifierState, { get: () => (!d.isOn ? 0 : d.state.isDehumidifying ? 3 : 1) });
    this.bind(s, this.C.TargetHumidifierDehumidifierState, { get: () => 2, props: { validValues: [2] } });
    this.bind(s, this.C.CurrentRelativeHumidity, { get: () => d.state.humidity });
    this.bind(s, this.C.RelativeHumidityDehumidifierThreshold, { get: () => d.state.targetHumidity, write: (v) => ({ target: Number(v) }), props: { minValue: 35, maxValue: 70 } });
    this.addChildLock(s, () => d.state.childLock, (on) => d.toggleChildLock(on));
    this.addSwitch('Ventilation', 'ventilation', () => d.state.mode === 'ventilation', { write: (on) => ({ mode: on ? 'ventilation' : 'auto' }) });
    this.addFilter(() => d.state.filterLife);
    this.addDisplay(() => d.state.displayStatus, (on) => d.toggleDisplay(on), true);
  }
  protected override async apply(b: Partial<Writes>) {
    this.batches.push(b);
    if (b.active !== undefined) await this.power(b.active);
    if (b.target !== undefined) await this.cmd('set target', this.device.setHumidity(b.target));
    if (b.mode !== undefined) await this.cmd('set mode', this.device.setMode(b.mode));
  }
}

interface Spec {
  apply?: (p: any, batch: Json) => unknown;
  suffix?: string;
}

/** Build a subclass from a setup callback. `p` exposes the protected helpers. */
function probe(setup: (p: any) => void, spec: Spec = {}) {
  return class extends BaseAccessory<any, Json> {
    batches: Json[] = [];
    setups = 0;
    protected override get nameSuffix() { return spec.suffix ?? super.nameSuffix; }
    protected setup() { this.setups++; setup(this); }
    protected override async apply(b: Json) {
      this.batches.push(b);
      await spec.apply?.(this, b);
    }
  };
}

async function open(setup: (p: any) => void, opts: MountOptions & Spec = {}) {
  const { apply, suffix, ...rest } = opts;
  const m = await mount(MODEL, { ...rest, using: probe(setup, { apply, suffix }) });
  return Object.assign(m, { p: m.handler as any });
}

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

/** Construct an accessory by hand, for cases `mount` does not cover. */
async function manual(using: new (h: AccessoryHost, a: PlatformAccessory, l: DeviceLink<any>) => BaseAccessory<any, any>,
  o: { host?: Partial<AccessoryHost>; accessory?: PlatformAccessory; link?: DeviceLink<any>; model?: string } = {}) {
  let link = o.link;
  if (!link) {
    link = new DeviceLink(new FakeCloud().device(o.model ?? MODEL).device, testLog());
    await link.poll(true);
    const l = link;
    cleanup.push(() => l.close());
  }
  const accessory = o.accessory ?? newAccessory('Manual', hap.uuid.generate('manual'));
  const warnings = watchWarnings(accessory);
  const host: AccessoryHost = { hap, config: testConfig(), persist: () => {}, writeWindowMs: 2, ...o.host };
  const handler = new using(host, accessory, link);
  cleanup.push(() => handler.dispose());
  return { handler, p: handler as any, link, accessory, warnings, ctl: new Controller(accessory) };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(cond: () => boolean, what = 'condition') {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const status = (c: unknown) => (c as any).statusCode as number;

describe('BaseAccessory end to end', () => {
  test('reads, applies a scene, reports rejection and survives a restart', async () => {
    const m = await mount<VeSyncDehumidifier>(MODEL, { using: Dehumidifier });
    assert.equal(m.describe(), 'HumidifierDehumidifier, Switch:ventilation, FilterMaintenance:filter, Switch:display');
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get('CurrentHumidifierDehumidifierState'), 3);
    assert.equal(await m.get('CurrentRelativeHumidity'), 55);
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 80);
    assert.deepEqual(m.cloud.calls, [], 'reads never touch the network');

    await m.scene(['Active', 0], [TARGET, 50]);
    assert.deepEqual((m.handler as Dehumidifier).batches, [{ active: false, target: 50 }]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setTargetHumidity']);
    assert.deepEqual(m.cloud.commands[0].data, { powerSwitch: 0, switchIdx: 0 });
    assert.deepEqual(m.cloud.last.data, { targetHumidity: 50 });
    assert.equal(m.cached('Active'), 0);
    assert.equal(m.cached('CurrentHumidifierDehumidifierState'), 0);
    assert.equal(m.cached(TARGET), 50);

    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, 'display'));
    assert.equal(m.state.displayStatus, 'on');
    assert.equal(await m.get('On', 'display'), true);

    const r = await m.remount();
    assert.equal(r.describe(), m.describe());
    assert.equal(await r.get('Active'), 1);
    assert.deepEqual(JSON.parse(JSON.stringify(r.char(TARGET).props)), JSON.parse(JSON.stringify(m.char(TARGET).props)));
  });

  test('polls push external changes', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    assert.equal(await m.report({ powerSwitch: 0, humidity: 61, childLockSwitch: 1, filterLifePercent: 5, screenState: 0 }), true);
    assert.equal(m.cached('Active'), 0);
    assert.equal(m.cached('CurrentRelativeHumidity'), 61);
    assert.equal(m.cached('LockPhysicalControls'), 1);
    assert.equal(m.cached('FilterChangeIndication', 'filter'), 1);
    assert.equal(m.cached('On', 'display'), false);
  });

  test('repeated commands are all sent', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    for (const v of [0, 1, 0, 1]) await m.set('Active', v);
    assert.deepEqual(m.cloud.commands.map((c) => c.data.powerSwitch), [0, 1, 0, 1]);
  });
});

describe('BaseAccessory lifecycle', () => {
  test('setup runs once, from init, after subclass fields exist', async () => {
    class Fields extends BaseAccessory {
      readonly field = 'ready';
      seen: unknown[] = [];
      protected setup() { this.seen.push(this.field); this.service(this.S.Switch); }
    }
    const { handler, ctl } = await manual(Fields);
    assert.deepEqual((handler as Fields).seen, []);
    assert.equal(ctl.services.length, 0);
    assert.equal(handler.init(), handler);
    assert.deepEqual((handler as Fields).seen, ['ready']);
  });

  test('exposes host and link context', async () => {
    const m = await open((p) => p.service(S.Switch), { config: { debug: true } });
    assert.equal(m.handler.device, m.device);
    assert.equal(m.handler.accessory, m.accessory);
    assert.equal(m.p.hap, hap);
    assert.equal(m.p.C, hap.Characteristic);
    assert.equal(m.p.S, hap.Service);
    assert.equal(m.p.log, m.log);
    assert.equal(m.p.config.debug, true);
    assert.equal(m.p.link, m.link);
  });

  test('refresh does nothing before init or after dispose', async () => {
    let reads = 0;
    const { handler, p } = await manual(probe((q) => q.bind(q.service(S.Switch), C.On, { get: () => { reads++; return true; } })));
    handler.refresh();
    assert.equal(reads, 0);
    handler.init();
    assert.equal(reads, 1);
    handler.dispose();
    handler.refresh();
    assert.equal(reads, 1);
    assert.equal(p.setups, 1);
  });

  test('refresh during setup is ignored', async () => {
    let reads = 0;
    await open((p) => {
      p.bind(p.service(S.Switch), C.On, { get: () => { reads++; return true; } });
      p.refresh();
      assert.equal(reads, 0);
    });
    assert.ok(reads > 0);
  });

  test('dispose detaches, guards controls and rejects later writes', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    const before = (m.char('Active') as any).setHandler;
    m.handler.dispose();
    m.state.deviceStatus = 'off';
    m.link.refresh();
    assert.equal(m.cached('Active'), 1);
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.set('Active', 0));
    await rejectsHap(m.set('On', false, 'display'));
    assert.equal(await m.get('Name'), NAME);
    // A handler captured before disposal refuses too.
    await rejectsHap(before(0));
    assert.deepEqual(m.cloud.ops, []);
    m.handler.dispose();
  });

  test('dispose cancels a write that has not started', async () => {
    const m = await mount(MODEL, { using: Dehumidifier, windowMs: 50 });
    const pending = m.char('Active').handleSetRequest(0);
    assert.equal(m.handler.writing, true);
    m.handler.dispose();
    await rejectsHap(pending);
    assert.equal(m.handler.writing, false);
    assert.deepEqual(m.cloud.ops, []);
  });

  test('dispose during a running write leaves the accessory guarded', async () => {
    const gate = deferred();
    let started = false;
    const m = await open((p) => p.bind(p.service(S.Switch), C.On, { get: () => false, set: async () => { started = true; await gate.promise; } }));
    const pending = m.char('On').handleSetRequest(true);
    await until(() => started);
    m.handler.dispose();
    gate.resolve();
    await pending.catch(() => {});
    await tick();
    await rejectsHap(m.get('On'));
    await rejectsHap(m.set('On', true));
  });

  test('two accessories can share one link', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    let polls = 0;
    const other = await manual(probe((p) => {
      p.bind(p.service(S.HumiditySensor), C.CurrentRelativeHumidity, { get: () => p.device.state.humidity });
      p.onPoll(async () => { polls++; });
    }, { suffix: 'Sensor' }), { link: m.link });
    other.handler.init();
    assert.equal(other.handler.name, `${NAME} Sensor`);
    assert.equal(other.ctl.cached('CurrentRelativeHumidity'), 55);
    await m.report({ humidity: 70 });
    assert.equal(m.cloud.calls.length, 1);
    assert.equal(polls, 1);
    assert.equal(m.cached('CurrentRelativeHumidity'), 70);
    assert.equal(other.ctl.cached('CurrentRelativeHumidity'), 70);

    // A write on one accessory refreshes the other.
    m.state.humidity = 40;
    await m.set('Active', 0);
    assert.equal(other.ctl.cached('CurrentRelativeHumidity'), 40);

    other.handler.dispose();
    await m.report({ humidity: 50 });
    assert.equal(polls, 1);
    assert.equal(m.cached('CurrentRelativeHumidity'), 50);
  });

  test('the default write window is used when the host gives none', async () => {
    const { handler, p, ctl } = await manual(probe((q) => q.bind(q.service(S.Switch), C.On, { get: () => true, write: (v: boolean) => ({ on: v }) })), { host: { writeWindowMs: undefined } });
    handler.init();
    const start = Date.now();
    await ctl.set('On', false);
    assert.deepEqual(p.batches, [{ on: false }]);
    assert.ok(Date.now() - start >= 40);
  });

  test('the default apply accepts a batch', async () => {
    class Plain extends BaseAccessory<any, Json> {
      protected setup() { this.bind(this.service(this.S.Switch), this.C.On, { get: () => false, write: (v) => ({ on: v }) }); }
    }
    const m = await mount(MODEL, { using: Plain });
    await m.set('On', true);
    assert.equal(m.cached('On'), false);
    assert.ok(m.link.lastWriteAt > 0);
  });
});

describe('accessory information', () => {
  const info = (m: Controller, name: string) => m.cached(name, 'AccessoryInformation');

  test('fills in name, manufacturer, model and serial number', async () => {
    const m = await open((p) => p.service(S.Switch));
    assert.equal(info(m, 'Name'), NAME);
    assert.equal(info(m, 'Manufacturer'), 'VeSync');
    assert.equal(info(m, 'Model'), 'LDH-H251S-WUS');
    assert.equal(info(m, 'SerialNumber'), 'LDH-H251S-UUID');
    assert.equal(info(m, 'FirmwareRevision'), '0.0.0');
  });

  test('sanitizes the name and applies the suffix', async () => {
    const m = await open((p) => { p.service(S.Switch); p.service(S.HumiditySensor, undefined, 'h'); }, { raw: { deviceName: 'OasisMist™ 4.5L' }, suffix: 'Air Quality' });
    assert.equal(m.handler.name, 'OasisMist 4.5L Air Quality');
    assert.equal(info(m, 'Name'), 'OasisMist 4.5L Air Quality');
    assert.equal(m.cached('Name'), 'OasisMist 4.5L Air Quality');
    assert.equal(m.cached('Name', 'h'), 'OasisMist 4.5L Air Quality');
    assert.equal(m.device.deviceName, 'OasisMist™ 4.5L', 'the driver keeps the raw name');
  });

  test('falls back for unusable names and identifiers', async () => {
    const m = await open((p) => p.service(S.Switch), { raw: { deviceName: '💨', uuid: null } });
    assert.equal(info(m, 'Name'), 'VeSync Device');
    assert.equal(info(m, 'SerialNumber'), 'LDH-H251S-CID');
    const n = await open((p) => p.service(S.Switch), { raw: { uuid: '', cid: 'x', macID: 'AA:BB' } });
    assert.equal(info(n, 'SerialNumber'), 'AA:BB');
  });

  test('publishes a normalized firmware version', async () => {
    const m = await open((p) => p.service(S.Switch), { raw: { currentFirmVersion: 'v1.2.3-rc1' } });
    assert.equal(info(m, 'FirmwareRevision'), '1.2.3');
    const n = await open((p) => p.service(S.Switch), { raw: { currentFirmVersion: 'unknown' } });
    assert.equal(info(n, 'FirmwareRevision'), '0.0.0');
  });

  test('tolerates an accessory without an information service', async () => {
    const accessory = newAccessory('Bare', hap.uuid.generate('bare'));
    accessory.removeService(accessory.getService(S.AccessoryInformation)!);
    const { handler } = await manual(probe((p) => p.service(S.Switch)), { accessory });
    handler.init();
    assert.equal(accessory.services.length, 1);
  });
});

describe('service()', () => {
  test('the first service is primary', async () => {
    const m = await open((p) => { p.service(S.Fanv2); p.service(S.Switch, 'Extra', 'extra'); });
    const [first, second] = m.services;
    assert.equal(first.isPrimaryService, true);
    assert.equal(second.isPrimaryService, false);
    assert.equal(m.p.primary, first);
    assert.equal(first.subtype || undefined, undefined);
    assert.equal(m.cached('Name', first), NAME);
    assert.equal(second.subtype, 'extra');
    assert.equal(second.displayName, 'Extra');
    assert.equal(m.cached('Name', second), 'Extra');
  });

  test('a named primary keeps its name and subtype', async () => {
    const m = await open((p) => p.service(S.Switch, 'Main', 'main'));
    assert.equal(m.primary.subtype, 'main');
    assert.equal(m.primary.displayName, 'Main');
    assert.equal(m.cached('Name'), 'Main');
  });

  test('an unnamed secondary service takes the accessory name', async () => {
    const m = await open((p) => { p.service(S.Fanv2); p.service(S.HumiditySensor, undefined, 'hum'); p.service(S.TemperatureSensor); });
    assert.equal(m.svc('hum').displayName, NAME);
    assert.equal(m.cached('Name', 'hum'), NAME);
    assert.equal(m.cached('Name', 'TemperatureSensor'), NAME);
  });

  test('service names are sanitized', async () => {
    const m = await open((p) => { p.service(S.Fanv2); p.service(S.Switch, 'Sleep_Mode (Night) Fan', 'sleep'); });
    assert.equal(m.svc('sleep').displayName, 'Sleep Mode Night Fan');
    assert.equal(m.cached('Name', 'sleep'), 'Sleep Mode Night Fan');
  });

  test('several services of one type coexist by subtype', async () => {
    const m = await open((p) => { p.service(S.Switch); p.service(S.Switch, 'One', 'one'); p.service(S.Switch, 'Two', 'two'); });
    assert.equal(m.describe(), 'Switch, Switch:one, Switch:two');
    const r = await m.remount();
    assert.equal(r.describe(), m.describe());
  });

  test('links secondary services to the primary on request', async () => {
    const m = await open((p) => {
      p.service(S.Fanv2, undefined, undefined, { link: true });
      p.service(S.FilterMaintenance, 'Filter', 'filter', { link: true });
      p.service(S.Switch, 'Other', 'other', { link: false });
      p.service(S.Switch, 'Plain', 'plain');
    });
    assert.deepEqual((m.primary as any).linkedServices, [m.svc('filter')]);
    const r = await m.remount();
    assert.equal((r.primary as any).linkedServices.length, 1);
    assert.equal((r.primary as any).linkedServices[0], r.svc('filter'));
  });
});

describe('reading', () => {
  /** One numeric characteristic backed by `box.v`. */
  async function reader(initial: unknown, binding: Json = {}, type = C.RotationSpeed, opts: MountOptions = {}) {
    const box = { v: initial as any };
    const m = await open((p) => p.bind(p.service(S.Fanv2), type, { get: () => { if (box.v instanceof Error) throw box.v; return box.v; }, ...binding }), opts);
    const name: string = new type().constructor.name;
    return { m, box, name, set: (v: unknown) => { box.v = v; m.link.refresh(); } };
  }

  test('getters are read live and refresh pushes them', async () => {
    const { m, box } = await reader(20);
    assert.equal(m.cached('RotationSpeed'), 20);
    box.v = 60;
    assert.equal(m.cached('RotationSpeed'), 20);
    m.link.refresh();
    assert.equal(m.cached('RotationSpeed'), 60);
    box.v = 80;
    assert.equal(await m.get('RotationSpeed'), 80);
  });

  test('values are fitted to the characteristic', async () => {
    const { m, set } = await reader(250, { props: { minValue: 10, maxValue: 90, minStep: 10 } });
    assert.equal(m.cached('RotationSpeed'), 90);
    set(-4);
    assert.equal(m.cached('RotationSpeed'), 10);
    set(44);
    assert.equal(await m.get('RotationSpeed'), 40);
  });

  test('by default an unknown value keeps the last known one', async () => {
    const { m, set } = await reader(42);
    for (const v of [null, undefined, NaN, Infinity, -Infinity]) {
      set(v);
      assert.equal(m.cached('RotationSpeed'), 42);
      assert.equal(await m.get('RotationSpeed'), 42);
    }
    set(0);
    set(null);
    assert.equal(await m.get('RotationSpeed'), 0, 'zero is a known value');
  });

  test('keep survives a restart', async () => {
    const { m, box } = await reader(37, { unknown: 'keep' });
    box.v = null;
    const r = await m.remount();
    assert.equal(await r.get('RotationSpeed'), 37);
  });

  test('keep reports No Response when there has never been a value', async () => {
    const def = { name: 'Watts', uuid: 'E863F10D-079E-48FF-8F27-9C2605A29F52', format: 'float' };
    const box = { v: null as number | null };
    const m = await open((p) => p.bind(p.service(S.Outlet), def, { get: () => box.v }));
    assert.equal(status(m.char('Watts')), NO_RESPONSE);
    await rejectsHap(m.get('Watts'));
    box.v = 12.5;
    assert.equal(await m.get('Watts'), 12.5);
    box.v = null;
    assert.equal(await m.get('Watts'), 12.5);
  });

  test('unavailable reports No Response for that characteristic only', async () => {
    const box = { v: null as number | null };
    const m = await open((p) => {
      const s = p.service(S.Fanv2);
      p.bind(s, C.Active, { get: () => 1 });
      p.bind(s, C.RotationSpeed, { get: () => box.v, unknown: 'unavailable' });
    });
    assert.equal(status(m.char('RotationSpeed')), NO_RESPONSE);
    await rejectsHap(m.get('RotationSpeed'));
    assert.equal(await m.get('Active'), 1);
    box.v = 30;
    m.link.refresh();
    assert.equal(status(m.char('RotationSpeed')), 0);
    assert.equal(await m.get('RotationSpeed'), 30);
    box.v = null;
    await rejectsHap(m.get('RotationSpeed'));
  });

  test('a fixed fallback is used for unknown values', async () => {
    const { m, set } = await reader(null, { unknown: 25 });
    assert.equal(await m.get('RotationSpeed'), 25);
    set(70);
    assert.equal(await m.get('RotationSpeed'), 70);
    set(null);
    assert.equal(m.cached('RotationSpeed'), 25);
  });

  test('fallbacks of 0 and false work and are normalized', async () => {
    const zero = await reader(3, { unknown: 0 }, C.AirQuality);
    zero.set(null);
    assert.equal(await zero.m.get('AirQuality'), 0);
    const off = await reader(true, { unknown: false }, C.StatusActive);
    off.set(null);
    assert.equal(await off.m.get('StatusActive'), false);
    const high = await reader(null, { unknown: 500 });
    assert.equal(await high.m.get('RotationSpeed'), 100);
  });

  test('a throwing getter is logged and treated as unknown', async () => {
    const { m, set } = await reader(15);
    set(new Error('getter broke'));
    assert.match(m.log.text('error'), /Failed to read Rotation Speed: getter broke/);
    assert.equal(await m.get('RotationSpeed'), 15);
    const strict = await reader(new Error('nope'), { unknown: 'unavailable' });
    await rejectsHap(strict.m.get('RotationSpeed'));
  });

  test('string values are supported', async () => {
    const { m } = await reader('Custom', {}, C.ConfiguredName);
    assert.equal(await m.get('ConfiguredName'), 'Custom');
  });

  test('an unavailable link reports No Response everywhere', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    m.link.setReachable(false);
    assert.equal(status(m.char('Active')), NO_RESPONSE);
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.get('FilterLifeLevel', 'filter'));
    await rejectsHap(m.set('Active', 0));
    await rejectsHap(m.set('On', false, 'display'));
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(await m.get('Name'), NAME);
    m.link.setReachable(true);
    assert.equal(status(m.char('Active')), 0);
    assert.equal(await m.get('Active'), 1);
  });

  test('an offline device mounts and recovers', async () => {
    const m = await mount(MODEL, { using: Dehumidifier, prepare: (c) => { c.failStatus = CODES.offline; } });
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.set('Active', 1));
    m.cloud.failStatus = null;
    assert.equal(await m.report(), true);
    assert.equal(m.cached('Active'), 1);
    assert.equal(await m.get('CurrentRelativeHumidity'), 55);
  });

  test('transient poll failures keep serving cached state', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    m.cloud.failStatus = 'network';
    for (let i = 1; i < MAX_POLL_FAILURES; i++) {
      await m.link.poll();
      assert.equal(await m.get('CurrentRelativeHumidity'), 55);
    }
    await m.link.poll();
    await rejectsHap(m.get('CurrentRelativeHumidity'));
    m.cloud.failStatus = null;
    await m.link.poll();
    assert.equal(await m.get('CurrentRelativeHumidity'), 55);
  });

  test('failure() is a communication failure', async () => {
    const m = await open((p) => p.service(S.Switch));
    const e = m.p.failure();
    assert.ok(e instanceof hap.HapStatusError);
    assert.equal(e.hapStatus, NO_RESPONSE);
  });
});

describe('writing', () => {
  test('write contributions from several characteristics form one batch', async () => {
    const m = await open((p) => {
      const s = p.service(S.Lightbulb);
      p.bind(s, C.On, { get: () => true, write: (v: boolean) => ({ on: v, source: 'on' }) });
      p.bind(s, C.Hue, { get: () => 0, write: (v: number) => ({ hue: v }) });
      p.bind(s, C.Saturation, { get: () => 0, write: (v: number) => ({ sat: v }) });
    }, { windowMs: 10 });
    await m.scene(['On', true], ['Hue', 100], ['Saturation', 50], ['Hue', 200]);
    assert.deepEqual(m.p.batches, [{ on: true, source: 'on', hue: 200, sat: 50 }]);
  });

  test('an empty contribution sends nothing and restores the real value', async () => {
    const m = await open((p) => p.bind(p.service(S.Fanv2), C.RotationSpeed, { get: () => 40, write: () => ({}) }));
    await m.set('RotationSpeed', 0);
    assert.deepEqual(m.p.batches, []);
    assert.equal(m.cached('RotationSpeed'), 40);
  });

  test('a value the device did not adopt is corrected after the write', async () => {
    const m = await open((p) => {
      const s = p.service(S.Fanv2);
      p.bind(s, C.RotationSpeed, { get: () => 50, write: (v: number) => ({ speed: v }) });
      p.bind(s, C.SwingMode, { get: () => 0, set: async () => {} });
    });
    await m.set('RotationSpeed', 73);
    assert.equal(m.cached('RotationSpeed'), 50);
    await m.set('SwingMode', 1);
    assert.equal(m.cached('SwingMode'), 0);
  });

  test('independent commands run after apply, `first` ones ahead', async () => {
    const order: string[] = [];
    const m = await open((p) => {
      const s = p.service(S.Lightbulb);
      p.bind(s, C.Brightness, { get: () => 10, set: async (v: number) => { order.push(`b${v}`); } });
      p.bind(s, C.Hue, { get: () => 10, set: async (v: number) => { order.push(`h${v}`); } });
      p.bind(s, C.Saturation, { get: () => 10, first: true, set: async (v: number) => { order.push(`s${v}`); } });
      p.bind(s, C.On, { get: () => true, write: (v: boolean) => ({ on: v }) });
    }, { windowMs: 10, apply: () => { order.push('apply'); } });
    await m.scene(['Brightness', 20], ['Hue', 30], ['Saturation', 40], ['On', true], ['Brightness', 25]);
    assert.deepEqual(order, ['apply', 's40', 'b25', 'h30']);
  });

  test('the same characteristic on different services is independent', async () => {
    const seen: string[] = [];
    const m = await open((p) => {
      p.bind(p.service(S.Switch), C.On, { get: () => false, set: async () => { seen.push('main'); } });
      p.bind(p.service(S.Switch, 'A', 'a'), C.On, { get: () => false, set: async () => { seen.push('a'); } });
      p.bind(p.service(S.Switch, 'B', 'b'), C.On, { get: () => false, set: async () => { seen.push('b'); } });
    });
    await m.scene(['On', true], ['On', true, 'a'], ['On', true, 'b']);
    assert.deepEqual(seen, ['main', 'a', 'b']);
  });

  test('a command-only batch skips apply', async () => {
    const m = await mount<VeSyncDehumidifier>(MODEL, { using: Dehumidifier });
    await m.set('LockPhysicalControls', 1);
    assert.deepEqual((m.handler as Dehumidifier).batches, []);
    assert.deepEqual(m.cloud.ops, ['setChildLock']);
  });

  test('write takes precedence over set', async () => {
    let called = false;
    const m = await open((p) => p.bind(p.service(S.Switch), C.On, { get: () => true, write: () => ({ a: 1 }), set: async () => { called = true; } }));
    await m.set('On', false);
    assert.deepEqual(m.p.batches, [{ a: 1 }]);
    assert.equal(called, false);
  });

  test('write-only bindings work', async () => {
    const seen: unknown[] = [];
    const m = await open((p) => {
      const s = p.service(S.Lightbulb);
      p.bind(s, C.On, { set: async (v: unknown) => { seen.push(v); } });
      p.bind(s, C.Brightness, { write: (v: number) => ({ b: v }) });
    });
    await m.scene(['On', true], ['Brightness', 30]);
    assert.deepEqual(seen, [true]);
    assert.deepEqual(m.p.batches, [{ b: 30 }]);
    assert.equal(await m.get('Brightness'), 30);
  });

  test('writes during a running batch wait and coalesce', async () => {
    const gate = deferred();
    let value = 0;
    const m = await open((p) => p.bind(p.service(S.Fanv2), C.RotationSpeed, { get: () => value, write: (v: number) => ({ v }) }), {
      apply: async (_p, b) => { if (b.v === 10) await gate.promise; value = b.v; },
    });
    const c = m.char('RotationSpeed');
    const first = c.handleSetRequest(10);
    assert.equal(m.handler.writing, true);
    assert.equal(m.link.writing, true);
    await until(() => m.p.batches.length === 1);
    const rest = [c.handleSetRequest(20), c.handleSetRequest(30)];
    await tick(10);
    assert.equal(m.p.batches.length, 1);
    gate.resolve();
    await Promise.all([first, ...rest]);
    await tick();
    assert.deepEqual(m.p.batches, [{ v: 10 }, { v: 30 }]);
    assert.equal(m.cached('RotationSpeed'), 30);
    assert.equal(m.handler.writing, false);
  });

  test('writes wait for an in-flight poll', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    const gate = deferred();
    void m.link.queue.run(() => gate.promise);
    const pending = m.set('Active', 0);
    await tick(15);
    assert.deepEqual(m.cloud.ops, []);
    gate.resolve();
    await pending;
    assert.deepEqual(m.cloud.ops, ['setSwitch']);
  });

  test('successful writes are timestamped and logged', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    assert.equal(m.link.lastWriteAt, 0);
    const start = Date.now();
    await m.set('Active', 0);
    assert.ok(m.link.lastWriteAt >= start);
    assert.match(m.log.text('debug'), /device Active -> 0/);
    m.link.lastWriteAt = 0;
    await m.set('On', false, 'display');
    assert.ok(m.link.lastWriteAt >= start);
    assert.match(m.log.text('debug'), /Display On -> false/);
  });

  test('a rejected command fails the write and leaves state alone', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('Active', 0));
    await tick();
    assert.equal(m.device.isOn, true);
    assert.equal(m.cached('Active'), 1);
    assert.equal(await m.get('Active'), 1);
    assert.equal(m.link.lastWriteAt, 0);
    assert.match(m.log.text('warn'), /Failed to turn off: .*\[11000000\]/);
    m.cloud.failCommands = null;
    await m.set('Active', 0);
    assert.equal(m.cached('Active'), 0);
  });

  test('a rejected independent command is not recorded as a successful write', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('LockPhysicalControls', 1));
    assert.equal(m.link.lastWriteAt, 0);
  });

  test('transport and rate limit errors during a write become No Response', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    for (const code of ['network', CODES.rateLimit, CODES.server] as const) {
      m.cloud.failCommands = code;
      await rejectsHap(m.set('Active', 0));
      await rejectsHap(m.set('LockPhysicalControls', 1));
    }
    assert.match(m.log.text('warn'), /Failed to turn off: Network unreachable/);
    assert.equal(m.link.available, true);
  });

  test('a command answered with offline takes the accessory offline', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    m.cloud.failCommands = CODES.offline;
    await rejectsHap(m.set('Active', 0));
    assert.equal(m.link.available, false);
    assert.equal(status(m.char('CurrentRelativeHumidity')), NO_RESPONSE);
  });

  test('independent commands still run after a failed apply', async () => {
    const m = await mount(MODEL, { using: Dehumidifier });
    m.cloud.handler = (c) => (c.op === 'setSwitch' ? { code: CODES.rejected, msg: 'no', result: null } : undefined);
    await rejectsHap(m.scene(['Active', 0], ['LockPhysicalControls', 1]));
    await tick();
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setChildLock']);
    assert.equal(m.state.childLock, true);
    assert.equal(m.cached('LockPhysicalControls'), 1);
    assert.equal(m.cached('Active'), 1);
  });

  test('one failed command does not stop the others, and the first error wins', async () => {
    const ran: string[] = [];
    const busy = hap.HAPStatus.RESOURCE_BUSY;
    const m = await open((p) => {
      const s = p.service(S.Lightbulb);
      p.bind(s, C.On, { get: () => false, set: async () => { throw new hap.HapStatusError(busy); } });
      p.bind(s, C.Brightness, { get: () => 0, set: async () => { throw new Error('second'); } });
      p.bind(s, C.Hue, { get: () => 0, set: async () => { ran.push('hue'); } });
    });
    const results = await Promise.allSettled([m.char('On').handleSetRequest(true), m.char('Brightness').handleSetRequest(5), m.char('Hue').handleSetRequest(5)]);
    assert.deepEqual(results.map((r) => (r as PromiseRejectedResult).reason), [busy, busy, busy]);
    assert.deepEqual(ran, ['hue']);
    assert.match(m.log.text('warn'), /second/);
  });

  test('HapStatusError from apply keeps its status', async () => {
    const code = hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE;
    const m = await open((p) => p.bind(p.service(S.Switch), C.On, { get: () => false, write: () => ({ a: 1 }) }), {
      apply: () => { throw new hap.HapStatusError(code); },
    });
    await rejectsHap(m.set('On', true), code);
  });

  test('errors thrown while mapping a write become No Response', async () => {
    const m = await open((p) => {
      const s = p.service(S.Lightbulb);
      p.bind(s, C.On, { get: () => false, write: () => { throw new Error('mapping'); } });
      p.bind(s, C.Brightness, { get: () => 0, write: () => { throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST); } });
      p.bind(s, C.Hue, { get: () => 0, set: () => { throw 'plain string'; } });
    });
    await rejectsHap(m.set('On', true));
    await rejectsHap(m.set('Brightness', 5), hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    await rejectsHap(m.set('Hue', 5));
    assert.match(m.log.text('warn'), /plain string/);
    assert.equal(m.handler.writing, false);
  });
});

describe('command helpers', () => {
  const bare = (opts: MountOptions = {}) => open((p) => p.service(S.Switch), opts);

  test('cmd resolves on success', async () => {
    const m = await bare();
    assert.equal(await m.p.cmd('do it', Promise.resolve(true)), undefined);
  });

  test('cmd explains a rejection', async () => {
    const m = await bare();
    await assert.rejects(m.p.cmd('set target', m.device.setHumidity(5)), (e: Error) => e instanceof CommandError && e.message === 'Failed to set target');
    m.cloud.failCommands = CODES.rejected;
    await assert.rejects(m.p.cmd('set target', m.device.setHumidity(50)), { message: /^Failed to set target: .*simulated failure \[11000000\]$/ });
    m.cloud.failCommands = null;
    m.cloud.handler = () => null;
    await assert.rejects(m.p.cmd('set target', m.device.setHumidity(50)), { message: 'Failed to set target: No response from API for setHumidity' });
    m.device.lastResponse = null;
    await assert.rejects(m.p.cmd('nothing', Promise.resolve(false)), { message: 'Failed to nothing' });
  });

  test('cmd wraps thrown errors', async () => {
    const m = await bare();
    await assert.rejects(m.p.cmd('do it', Promise.reject(new Error('socket'))), (e: Error) => e instanceof CommandError && e.message === 'Failed to do it: socket');
    await assert.rejects(m.p.cmd('do it', Promise.reject('text')), { message: 'Failed to do it: text' });
  });

  test('power always sends the command', async () => {
    const m = await bare();
    await m.p.power(true);
    await m.p.power(false);
    await m.p.power(false);
    assert.deepEqual(m.cloud.commands.map((c) => [c.op, c.data.powerSwitch]), [['setSwitch', 1], ['setSwitch', 0], ['setSwitch', 0]]);
    m.cloud.failCommands = CODES.rejected;
    await assert.rejects(m.p.power(true), /Failed to turn on/);
    await assert.rejects(m.p.power(false), /Failed to turn off/);
  });

  test('power fails cleanly on a device without power control', async () => {
    const m = await bare();
    Object.defineProperty(m.device, 'toggleSwitch', { value: undefined });
    await assert.rejects(m.p.power(true), (e: Error) => e instanceof CommandError && /no power control/.test(e.message));
    m.state.deviceStatus = 'off';
    await assert.rejects(m.p.ensureOn(), /no power control/);
  });

  test('ensureOn powers on only when needed', async () => {
    const m = await bare();
    await m.p.ensureOn();
    assert.deepEqual(m.cloud.ops, []);
    m.state.deviceStatus = 'off';
    await m.p.ensureOn();
    assert.deepEqual(m.cloud.last.data, { powerSwitch: 1, switchIdx: 0 });
    assert.equal(m.device.isOn, true);
    await m.p.ensureOn();
    assert.equal(m.cloud.ops.length, 1);
  });
});
