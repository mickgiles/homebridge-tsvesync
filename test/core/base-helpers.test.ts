import assert from 'node:assert/strict';
import { type TestContext, describe, test } from 'node:test';
import { VeSyncRateLimitError } from 'tsvesync';
import { BaseAccessory } from '../../src/accessories/base';
import { EXTRAS } from '../../src/config';
import { C, CODES, FakeCloud, type Json, type MountOptions, NO_RESPONSE, S, hap, models, mount, newAccessory, rejectsHap, serialize, tick } from '../helpers/harness';

const MODEL = 'LDH-H251S';

/** Mount a probe whose capabilities can be overridden before setup. */
async function open(setup: (p: any) => void, opts: MountOptions & { caps?: Record<string, boolean>; model?: string } = {}) {
  const { caps = {}, model = MODEL, ...rest } = opts;
  class Probe extends BaseAccessory<any, Json> {
    batches: Json[] = [];
    protected setup() {
      const real = this.device.supports.bind(this.device);
      this.device.supports = (c: string) => caps[c] ?? real(c);
      setup(this);
    }
    protected override async apply(b: Json) { this.batches.push(b); }
  }
  const m = await mount(model, { ...rest, using: Probe });
  return Object.assign(m, { p: m.handler as any });
}
const bare = (opts: MountOptions = {}) => open((p) => p.service(S.Fanv2), opts);

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const ok = async () => true;

/** Take manual control of Date.now(). */
function fakeNow(t: TestContext) {
  const clock = { now: 1_800_000_000_000 };
  t.mock.method(Date, 'now', () => clock.now);
  return clock;
}

describe('extra and supports', () => {
  test('extra uses the fallback unless configured', async () => {
    const m = await bare({ config: { extras: { timer: true, display: false } } });
    assert.equal(m.p.extra('timer'), true);
    assert.equal(m.p.extra('timer', false), true);
    assert.equal(m.p.extra('display', true), false);
    assert.equal(m.p.extra('modes'), false);
    assert.equal(m.p.extra('modes', true), true);
  });

  test('extras: true enables all but filter reset', async () => {
    const m = await bare({ config: { extras: true } });
    for (const k of Object.keys(EXTRAS)) assert.equal(m.p.extra(k), k !== 'resetFilter', k);
  });

  test('supports reflects device capabilities', async () => {
    const m = await bare();
    assert.equal(m.p.supports('childLock'), true);
    assert.equal(m.p.supports('timer'), false);
    assert.equal(m.p.supports('warpDrive'), false);
  });
});

describe('onPoll and pollSoon', () => {
  test('pollers run in order after each successful poll, before the refresh', async () => {
    const order: string[] = [];
    const box = { v: 10 };
    const m = await open((p) => {
      p.bind(p.service(S.HumiditySensor), C.CurrentRelativeHumidity, { get: () => box.v });
      p.onPoll(async () => { await tick(1); order.push('a'); });
      p.onPoll(async () => { order.push('b'); box.v += 10; });
    });
    assert.deepEqual(order, ['a', 'b']);
    assert.equal(m.cached('CurrentRelativeHumidity'), 20);
    await m.report();
    assert.deepEqual(order, ['a', 'b', 'a', 'b']);
    assert.equal(m.cached('CurrentRelativeHumidity'), 30);
    m.cloud.failStatus = CODES.rejected;
    await m.report();
    assert.equal(order.length, 4);
  });

  test('a failing poller does not affect availability', async () => {
    let err: Error | null = null;
    const m = await open((p) => {
      p.bind(p.service(S.Switch), C.On, { get: () => p.device.isOn });
      p.onPoll(async () => { if (err) throw err; });
    });
    err = new Error('poller broke');
    assert.equal(await m.report({ powerSwitch: 0 }), true);
    assert.equal(m.cached('On'), false);
    assert.match(m.log.text('debug'), /poller broke/);
    err = new VeSyncRateLimitError();
    await assert.rejects(m.report(), VeSyncRateLimitError);
  });

  test('a poller can bind more characteristics and change limits', async () => {
    let late = false;
    const m = await open((p) => {
      const s = p.service(S.AirPurifier);
      const target = p.bind(s, C.TargetAirPurifierState, { get: () => 1 });
      p.onPoll(async () => {
        if (!late) return;
        late = false;
        p.bind(s, C.RotationSpeed, { get: () => 40 });
        target.setProps({ validValues: [0] });
      });
    });
    assert.equal(m.has('RotationSpeed'), false);
    assert.equal(m.cached('TargetAirPurifierState'), 1);
    late = true;
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 40);
    assert.equal(m.cached('TargetAirPurifierState'), 0);
  });

  test('pollSoon schedules one follow-up poll', async (t) => {
    const m = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    m.p.pollSoon();
    t.mock.timers.tick(2999);
    await flush();
    assert.equal(m.cloud.calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(m.cloud.calls.length, 1);
    m.p.pollSoon(500);
    m.p.pollSoon(500);
    t.mock.timers.tick(500);
    await flush();
    assert.equal(m.cloud.calls.length, 2);
  });
});

describe('later and cancel', () => {
  test('runs once after the delay', async (t) => {
    const { p } = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let n = 0;
    p.later('k', 100, () => n++);
    t.mock.timers.tick(99);
    assert.equal(n, 0);
    t.mock.timers.tick(1);
    assert.equal(n, 1);
    t.mock.timers.tick(1000);
    assert.equal(n, 1);
  });

  test('the same key replaces, other keys are independent', async (t) => {
    const { p } = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ran: string[] = [];
    p.later('a', 100, () => ran.push('a1'));
    p.later('b', 100, () => ran.push('b'));
    t.mock.timers.tick(50);
    p.later('a', 100, () => ran.push('a2'));
    t.mock.timers.tick(50);
    assert.deepEqual(ran, ['b']);
    t.mock.timers.tick(50);
    assert.deepEqual(ran, ['b', 'a2']);
  });

  test('a callback may reschedule itself', async (t) => {
    const { p } = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let n = 0;
    const again = () => { if (++n < 3) p.later('loop', 10, again); };
    p.later('loop', 10, again);
    for (let i = 0; i < 5; i++) t.mock.timers.tick(10);
    assert.equal(n, 3);
  });

  test('cancel stops a pending call', async (t) => {
    const { p } = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let n = 0;
    p.later('k', 10, () => n++);
    p.cancel('k');
    p.cancel('k');
    p.cancel('never');
    t.mock.timers.tick(100);
    assert.equal(n, 0);
  });

  test('errors in callbacks are logged', async (t) => {
    const m = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    m.p.later('k', 10, () => { throw new Error('later broke'); });
    t.mock.timers.tick(10);
    assert.equal(m.log.text('error'), 'later broke');
  });

  test('dispose clears pending calls and refuses new ones', async (t) => {
    const m = await bare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let n = 0;
    m.p.later('a', 10, () => n++);
    m.p.later('b', 20, () => n++);
    m.handler.dispose();
    m.p.later('c', 10, () => n++);
    t.mock.timers.tick(100);
    assert.equal(n, 0);
  });

  test('very long delays do not fire immediately', async (t) => {
    const { p } = await bare();
    const spy = t.mock.method(globalThis, 'setTimeout');
    let n = 0;
    p.later('far', 2 ** 40, () => n++);
    const handle = spy.mock.calls[0].result as unknown as NodeJS.Timeout;
    spy.mock.restore();
    await tick(15);
    assert.equal(n, 0);
    assert.equal(handle.hasRef(), false, 'timers do not keep the process alive');
  });
});

describe('holds', () => {
  test('held returns the reported value when nothing is held', async () => {
    const { p } = await bare();
    assert.equal(p.held('mode', 'auto'), 'auto');
    assert.equal(p.held('mode', null), null);
  });

  test('a hold masks lagging status until a poll confirms it', async () => {
    const m = await open((p) => p.bind(p.service(S.HumidifierDehumidifier), C.RelativeHumidityDehumidifierThreshold, {
      get: () => p.held('target', p.device.state.targetHumidity),
    }));
    m.p.hold('target', 60, 60_000, () => m.state.targetHumidity);
    m.link.refresh();
    assert.equal(m.cached('RelativeHumidityDehumidifierThreshold'), 60);
    await m.report({ targetHumidity: 45 });
    assert.equal(await m.get('RelativeHumidityDehumidifierThreshold'), 60);
    await m.report({ targetHumidity: 60 });
    assert.equal(m.cached('RelativeHumidityDehumidifierThreshold'), 60);
    await m.report({ targetHumidity: 50 });
    assert.equal(m.cached('RelativeHumidityDehumidifierThreshold'), 50, 'the confirmed hold is gone');
  });

  test('a hold expires', async (t) => {
    const { p } = await bare();
    const clock = fakeNow(t);
    p.hold('k', 'sleep', 1000, () => 'auto');
    clock.now += 999;
    assert.equal(p.held('k', 'auto'), 'sleep');
    clock.now += 2;
    assert.equal(p.held('k', 'auto'), 'auto');
  });

  test('a poll drops expired holds', async (t) => {
    const m = await bare();
    const clock = fakeNow(t);
    m.p.hold('short', 1, 100, () => 0);
    m.p.hold('long', 1, 10_000, () => 0);
    clock.now += 500;
    await m.report();
    clock.now -= 500; // an expired hold that survived the poll would show up again
    assert.equal(m.p.held('short', 0), 0);
    assert.equal(m.p.held('long', 0), 1);
  });

  test('holds are independent, replaceable and releasable', async () => {
    const { p } = await bare();
    p.hold('a', 1, 10_000, () => 0);
    p.hold('b', false, 10_000, () => true);
    p.hold('a', 2, 10_000, () => 0);
    assert.equal(p.held('a', 0), 2);
    assert.equal(p.held('b', true), false);
    p.release('a');
    p.release('missing');
    assert.equal(p.held('a', 0), 0);
    assert.equal(p.held('b', true), false);
  });

  test('a non-positive duration clears the hold', async () => {
    const { p } = await bare();
    for (const ms of [0, -5]) {
      p.hold('a', 1, 10_000, () => 0);
      p.hold('a', 2, ms, () => 0);
      assert.equal(p.held('a', 0), 0);
    }
  });
});

describe('persistence', () => {
  test('saved values survive a restart', async () => {
    const m = await bare();
    assert.equal(m.p.load('level'), undefined);
    m.p.save('level', 3);
    m.p.save('scene', { hue: 10, on: false });
    m.p.save('zero', 0);
    assert.equal(m.p.load('level'), 3);
    assert.equal(m.p.load('other'), undefined);
    assert.equal(m.persisted.length, 3);
    assert.equal(m.persisted[0], m.accessory);
    const r = await m.remount();
    const p = r.handler as any;
    assert.equal(p.load('level'), 3);
    assert.deepEqual(p.load('scene'), { hue: 10, on: false });
    assert.equal(p.load('zero'), 0);
    assert.equal(r.persisted.length, 0);
  });

  test('saving an unchanged value does not persist again', async () => {
    const m = await bare();
    m.p.save('k', { a: [1, 2] });
    m.p.save('k', { a: [1, 2] });
    m.p.save('unset', undefined);
    assert.equal(m.persisted.length, 1);
    m.p.save('k', { a: [1, 3] });
    assert.equal(m.persisted.length, 2);
  });

  test('other context is preserved and values load during setup', async () => {
    const a = newAccessory('Test', hap.uuid.generate('test'));
    a.context.device = { cid: 'c' };
    a.context.saved = { level: 2 };
    let seen: unknown;
    const m = await open((p) => { p.service(S.Switch); seen = p.load('level'); }, { cached: serialize(a) });
    assert.equal(seen, 2);
    m.p.save('more', true);
    assert.deepEqual(m.accessory.context, { device: { cid: 'c' }, saved: { level: 2, more: true } });
  });
});

describe('addSwitch', () => {
  test('with a set handler', async () => {
    let on: boolean | null = false;
    const seen: unknown[] = [];
    let svc: unknown;
    const m = await open((p) => {
      p.service(S.Fanv2);
      svc = p.addSwitch('Mute', 'mute', () => on, { set: async (v: boolean) => { seen.push(v); on = v; } });
    });
    assert.equal(svc, m.svc('mute'));
    assert.equal(m.cached('Name', 'mute'), 'Mute');
    assert.equal(await m.get('On', 'mute'), false);
    await m.set('On', true, 'mute');
    await m.set('On', 0, 'mute');
    await m.set('On', 1, 'mute');
    assert.deepEqual(seen, [true, false, true]);
    assert.equal(m.cached('On', 'mute'), true);
    on = null;
    assert.equal(await m.get('On', 'mute'), true, 'unknown keeps the last value');
  });

  test('with a write handler', async () => {
    const m = await open((p) => {
      p.bind(p.service(S.Fanv2), C.Active, { get: () => 1, write: (v: number) => ({ active: v }) });
      p.addSwitch('Sleep', 'sleep', () => false, { write: (v: boolean) => ({ sleep: v }) });
    });
    await m.scene(['Active', 1], ['On', 1, 'sleep']);
    assert.deepEqual(m.p.batches, [{ active: 1, sleep: true }]);
    assert.equal(m.cached('On', 'sleep'), false);
  });
});

describe('addChildLock', () => {
  const lock = (p: any) => p.addChildLock(p.service(S.HumidifierDehumidifier), () => p.device.state.childLock, (on: boolean) => p.device.toggleChildLock(on));

  test('reads and writes the lock', async () => {
    const m = await open(lock);
    assert.equal(await m.get('LockPhysicalControls'), 0);
    await m.set('LockPhysicalControls', 1);
    assert.deepEqual(m.cloud.last.data, { childLockSwitch: 1 });
    assert.equal(m.state.childLock, true);
    assert.equal(m.cached('LockPhysicalControls'), 1);
    await m.set('LockPhysicalControls', 0);
    assert.deepEqual(m.cloud.last.data, { childLockSwitch: 0 });
    assert.equal(m.state.childLock, false);
  });

  test('unknown state keeps the last value', async () => {
    const m = await open(lock, { status: { childLockSwitch: 1 } });
    m.patch({ childLock: null });
    assert.equal(await m.get('LockPhysicalControls'), 1);
    m.patch({ childLock: undefined });
    assert.equal(await m.get('LockPhysicalControls'), 1);
  });

  test('rejection is reported', async () => {
    const m = await open(lock);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('LockPhysicalControls', 1));
    assert.equal(await m.get('LockPhysicalControls'), 0);
    assert.match(m.log.text('warn'), /Failed to set child lock/);
  });

  test('absent without the capability', async () => {
    const m = await open(lock, { caps: { childLock: false } });
    assert.equal(m.has('LockPhysicalControls'), false);
  });
});

describe('addDisplay', () => {
  const display = (byDefault?: boolean) => (p: any) => {
    p.service(S.HumidifierDehumidifier);
    p.addDisplay(() => p.device.state.displayStatus, (on: boolean) => p.device.toggleDisplay(on), byDefault);
  };

  test('is opt-in by default', async () => {
    assert.equal((await open(display())).find('display'), undefined);
    assert.ok((await open(display(), { config: { extras: { display: true } } })).find('display'));
  });

  test('byDefault applies unless configured otherwise', async () => {
    assert.ok((await open(display(true))).find('display'));
    assert.equal((await open(display(true), { config: { extras: { display: false } } })).find('display'), undefined);
  });

  test('absent without the capability', async () => {
    const m = await open(display(true), { caps: { display: false }, config: { extras: true } });
    assert.equal(m.find('display'), undefined);
  });

  test('reads and writes the display', async () => {
    const m = await open(display(true));
    assert.equal(m.cached('Name', 'display'), 'Display');
    assert.equal(await m.get('On', 'display'), true);
    await m.set('On', false, 'display');
    assert.equal(m.cloud.last.op, 'setDisplay');
    assert.deepEqual(m.cloud.last.data, { screenSwitch: 0 });
    assert.equal(m.cached('On', 'display'), false);
    await m.set('On', true, 'display');
    assert.deepEqual(m.cloud.last.data, { screenSwitch: 1 });
    m.patch({ displayStatus: 'dim' });
    assert.equal(m.cached('On', 'display'), false);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', true, 'display'));
    assert.match(m.log.text('warn'), /Failed to set display/);
  });
});

describe('addFilter', () => {
  async function filter(initial: number | null | undefined, opts?: Json, more: Parameters<typeof open>[1] = {}) {
    const box = { life: initial, svc: undefined as unknown };
    const m = await open((p) => { p.service(S.AirPurifier); box.svc = opts ? p.addFilter(() => box.life, opts) : p.addFilter(() => box.life); }, more);
    const ref = opts?.subtype ?? 'filter';
    const read = async (life: number | null | undefined) => {
      box.life = life;
      return [await m.get('FilterLifeLevel', ref), await m.get('FilterChangeIndication', ref)];
    };
    return { m, box, read };
  }

  test('adds a linked FilterMaintenance service', async () => {
    const { m, box } = await filter(80);
    assert.equal(box.svc, m.svc('filter'));
    assert.equal(m.cached('Name', 'filter'), 'Filter');
    assert.equal((m.primary as any).linkedServices[0], box.svc);
    assert.equal(m.has('ResetFilterIndication', 'filter'), false);
  });

  test('reports life and flags replacement below 10%', async () => {
    const { read } = await filter(80);
    assert.deepEqual(await read(80), [80, 0]);
    assert.deepEqual(await read(10), [10, 0]);
    assert.deepEqual(await read(9), [9, 1]);
    assert.deepEqual(await read(0), [0, 1]);
    assert.deepEqual(await read(100), [100, 0]);
  });

  test('clamps out-of-range life', async () => {
    const { read } = await filter(80);
    assert.deepEqual(await read(140), [100, 0]);
    assert.deepEqual(await read(-3), [0, 1]);
  });

  test('unknown life keeps the last reading', async () => {
    const { read } = await filter(5);
    for (const v of [null, undefined, NaN]) assert.deepEqual(await read(v), [5, 1]);
    await read(70);
    assert.deepEqual(await read(null), [70, 0]);
  });

  test('honours name, subtype and threshold', async () => {
    const { m, read } = await filter(15, { name: 'Carbon Filter', subtype: 'carbon', threshold: 20 });
    assert.equal(m.cached('Name', 'carbon'), 'Carbon Filter');
    assert.deepEqual(await read(15), [15, 1]);
    assert.deepEqual(await read(20), [20, 0]);
    const zero = await filter(0, { threshold: 0 });
    assert.deepEqual(await zero.read(0), [0, 0]);
  });

  test('several filters coexist', async () => {
    const m = await open((p) => { p.service(S.AirPurifier); p.addFilter(() => 50); p.addFilter(() => 5, { name: 'Pre Filter', subtype: 'pre' }); });
    assert.equal((m.primary as any).linkedServices.length, 2);
    assert.equal(await m.get('FilterLifeLevel', 'pre'), 5);
  });

  const enabled = { caps: { resetFilter: true }, config: { extras: { resetFilter: true } } };

  test('reset needs a handler, the capability and explicit opt-in', async () => {
    const has = async (opts: Json, more: Parameters<typeof open>[1]) => (await filter(50, opts, more)).m.has('ResetFilterIndication', 'filter');
    assert.equal(await has({ reset: ok }, enabled), true);
    assert.equal(await has({}, enabled), false);
    assert.equal(await has({ reset: ok }, { ...enabled, caps: { resetFilter: false } }), false);
    assert.equal(await has({ reset: ok }, { ...enabled, config: {} }), false);
    assert.equal(await has({ reset: ok }, { ...enabled, config: { extras: true } }), false);
  });

  test('reset runs the command and schedules a poll', async (t) => {
    let calls = 0;
    const { m } = await filter(5, { reset: async () => { calls++; return true; } }, enabled);
    const soon = t.mock.method(m.link, 'pollLater');
    await m.set('ResetFilterIndication', 1, 'filter');
    assert.equal(calls, 1);
    assert.equal(soon.mock.callCount(), 1);
  });

  test('a rejected reset is reported', async (t) => {
    const { m } = await filter(5, { reset: async () => false }, enabled);
    const soon = t.mock.method(m.link, 'pollLater');
    await rejectsHap(m.set('ResetFilterIndication', 1, 'filter'));
    assert.match(m.log.text('warn'), /Failed to reset filter/);
    assert.equal(soon.mock.callCount(), 0);
  });

  test('reset works against a real driver', async (t) => {
    const model = models('purifier').find((k) => new FakeCloud().device(k).device.supports('resetFilter'));
    if (!model) return t.skip('no driver supports resetFilter');
    const m = await open((p) => {
      p.service(S.AirPurifier);
      p.addFilter(() => p.device.state.filterLife, { reset: () => p.device.resetFilter() });
    }, { model, config: enabled.config });
    await m.set('ResetFilterIndication', 1, 'filter');
    assert.equal(m.cloud.ops.length, 1);
    assert.match(m.cloud.last.op, /filter/i);
  });
});

describe('addTemperature', () => {
  async function sensor(initial: unknown) {
    const box = { v: initial as any, svc: undefined as unknown };
    const m = await open((p) => { p.service(S.Fanv2); box.svc = p.addTemperature(() => box.v); });
    return { m, box, read: (v: unknown) => { box.v = v; return m.get('CurrentTemperature', 'temperature'); } };
  }

  test('adds a sensor with a wide range', async () => {
    const { m, box } = await sensor(21);
    assert.equal(box.svc, m.svc('temperature'));
    assert.equal(m.cached('Name', 'temperature'), 'Temperature');
    const { minValue, maxValue, minStep } = m.char('CurrentTemperature', 'temperature').props;
    assert.deepEqual([minValue, maxValue, minStep], [-50, 100, 0.1]);
  });

  test('rounds to one decimal within range', async () => {
    const { read } = await sensor(21);
    for (const [v, want] of [[21.26, 21.3], [21.24, 21.2], [0, 0], [-12.5, -12.5], [-50, -50], [100, 100]]) {
      assert.ok(Math.abs((await read(v)) - want) < 1e-6, `${v} -> ${want}`);
    }
  });

  test('unknown and implausible readings are unavailable', async () => {
    const { m, box, read } = await sensor(null);
    assert.equal((m.char('CurrentTemperature', 'temperature') as any).statusCode, NO_RESPONSE);
    assert.equal(await read(20), 20);
    for (const v of [null, undefined, NaN, Infinity, -50.1, 100.1, 700, '20']) await rejectsHap(read(v));
    box.v = 22;
    m.link.refresh();
    assert.equal(m.cached('CurrentTemperature', 'temperature'), 22);
  });
});

describe('addHumidity', () => {
  test('adds a sensor that clamps readings', async () => {
    const box = { v: 55 as any, svc: undefined as unknown };
    const m = await open((p) => { p.service(S.Fanv2); box.svc = p.addHumidity(() => box.v); });
    assert.equal(box.svc, m.svc('humidity'));
    assert.equal(m.cached('Name', 'humidity'), 'Humidity');
    const read = (v: unknown) => { box.v = v; return m.get('CurrentRelativeHumidity', 'humidity'); };
    assert.equal(await read(55), 55);
    assert.equal(await read(0), 0);
    assert.equal(await read(130), 100);
    assert.equal(await read(-4), 0);
    for (const v of [null, undefined, NaN]) await rejectsHap(read(v));
    assert.equal(await read(40), 40);
  });

  test('can be the primary service', async () => {
    const m = await open((p) => p.addHumidity(() => p.device.state.humidity));
    assert.equal(m.primary.subtype, 'humidity');
    assert.equal(await m.get('CurrentRelativeHumidity'), 55);
  });
});
