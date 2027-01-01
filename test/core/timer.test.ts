import assert from 'node:assert/strict';
import { type TestContext, describe, test } from 'node:test';
import { Timer, VeSyncRateLimitError } from 'tsvesync';
import { BaseAccessory } from '../../src/accessories/base';
import { C, type CloudDevice, CODES, type Json, type MountOptions, type Mounted, S, hap, mount, newAccessory, rejectsHap, serialize } from '../helpers/harness';

const PURIFIER = 'Core300S';
// Unlike a purifier's, this driver's timer turns a stopped device on.
const OUTLET = 'ESW10-USA';
const T0 = 1_800_000_000_000;

class Timed extends BaseAccessory<any, { active: boolean }> {
  protected setup() {
    const s = this.service(this.S.Fanv2);
    this.bind(s, this.C.Active, { get: () => Number(this.device.isOn), write: (v) => ({ active: Boolean(v) }) });
    this.addTimer(true);
  }
  protected override async apply(b: { active?: boolean }) {
    if (b.active !== undefined) await this.power(b.active);
  }
}

const open = (opts: MountOptions = {}, model = PURIFIER) => mount(model, { using: Timed, ...opts });

/** Wire commands with timer operations normalized across drivers. */
const ops = (m: Mounted) => m.cloud.ops.map((op) => (/^(add|set)Timer/.test(op) ? 'set' : /^(del|clear)Timer/.test(op) ? 'clear' : /^getTimer/.test(op) ? 'get' : op));
const on = (m: Mounted) => m.get('On', 'timer');
const left = (m: Mounted) => m.get('RemainingDuration', 'timer');
const duration = (m: Mounted) => m.get('SetDuration', 'timer');
const turn = (m: Mounted, v: boolean) => m.set('On', v, 'timer');
const setFor = (m: Mounted, s: number) => m.set('SetDuration', s, 'timer');
/** Make the simulated device report a running timer, or none. */
function deviceTimer(c: CloudDevice, total: number | null) {
  c.timer = total === null ? null : { id: 1, total, action: 'off' };
  if ('timerRemain' in c.status) c.status.timerRemain = total ?? 0;
  if (c.status.extension && 'timer_remain' in c.status.extension) c.status.extension.timer_remain = total ?? 0;
}
const running = (total: number) => (c: CloudDevice) => deviceTimer(c, total);

function withContext(context: Json): Json {
  const a = newAccessory('Test', hap.uuid.generate('test'));
  Object.assign(a.context, context);
  return serialize(a);
}

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

/** Freeze the wall clock so countdowns are exact. Real timeouts keep running. */
function freeze(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
}

/** Take over timeouts and the clock. Use after mounting. */
function manualClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  const write = async (m: Mounted, name: string, v: number | boolean) => {
    const done = m.char(name, 'timer').handleSetRequest(v);
    done.catch(() => {});
    await flush();
    await advance(5);
    await done;
    await advance(5);
  };
  return { advance, write };
}

describe('timer availability', () => {
  test('opt-in by default', async () => {
    class Default extends BaseAccessory { protected setup() { this.service(this.S.Fanv2); this.addTimer(); } }
    const m = await open({ using: Default });
    assert.equal(m.find('timer'), undefined);
    await m.report();
    assert.deepEqual(ops(m), [], 'no timer reads when the control is off');
    assert.ok((await open({ using: Default, config: { extras: { timer: true } } })).find('timer'));
  });

  test('config overrides the default', async () => {
    assert.equal((await open({ config: { extras: { timer: false } } })).find('timer'), undefined);
  });

  test('absent on devices without a timer', async () => {
    const m = await open({ config: { extras: true } }, 'LDH-H251S');
    assert.equal(m.find('timer'), undefined);
  });

  test('absent on a driver whose timer commands are withdrawn', async () => {
    const m = await open({ config: { extras: true }, prepare: running(900) }, 'LTF-F422S');
    assert.equal(m.find('timer'), undefined);
    await m.report();
    assert.deepEqual(ops(m), []);
  });

  test('exposes a switch, a duration and a countdown', async () => {
    const m = await open();
    assert.equal(m.cached('Name', 'timer'), 'Timer');
    assert.equal(await on(m), false);
    assert.equal(await left(m), 0);
    assert.equal(await duration(m), 3600);
    const d = m.char('SetDuration', 'timer').props;
    const r = m.char('RemainingDuration', 'timer').props;
    assert.deepEqual([d.minValue, d.maxValue, d.minStep], [60, 43200, 1]);
    assert.deepEqual([r.minValue, r.maxValue, r.minStep], [0, 43200, 1]);
  });
});

for (const model of [PURIFIER, OUTLET]) {
  describe(`timer lifecycle on ${model}`, () => {
    test('arm, observe and cancel', async (t) => {
      freeze(t);
      const m = await open({}, model);
      await turn(m, true);
      assert.deepEqual(ops(m), ['set']);
      assert.equal(m.cloud.last.data.total, 3600);
      assert.equal(m.state.timer.timerDuration, 3600);
      assert.equal(m.cached('On', 'timer'), true);
      assert.equal(m.cached('RemainingDuration', 'timer'), 3600);

      t.mock.timers.tick(600_000);
      assert.equal(await left(m), 3000);

      m.cloud.clear();
      await turn(m, false);
      assert.deepEqual(ops(m), ['clear']);
      assert.equal(m.cloud.timer, null);
      assert.equal(m.cached('On', 'timer'), false);
      assert.equal(m.cached('RemainingDuration', 'timer'), 0);
    });

    test('redundant writes send nothing', async () => {
      const m = await open({}, model);
      await turn(m, false);
      assert.deepEqual(ops(m), []);
      await turn(m, true);
      m.cloud.clear();
      await turn(m, true);
      assert.deepEqual(ops(m), []);
      assert.equal(await on(m), true);
    });

    test('picks up a timer started elsewhere', async (t) => {
      freeze(t);
      const m = await open({ prepare: running(900) }, model);
      assert.equal(await on(m), true);
      assert.equal(await left(m), 900);
      assert.equal(await duration(m), 3600, 'the preferred duration is unchanged');
      deviceTimer(m.cloud, null);
      await m.report();
      assert.equal(m.cached('On', 'timer'), false);
      deviceTimer(m.cloud, 1200);
      await m.report();
      assert.equal(m.cached('On', 'timer'), true);
      assert.equal(m.cached('RemainingDuration', 'timer'), 1200);
    });

    test('rejected commands leave the timer unchanged', async () => {
      const m = await open({}, model);
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(turn(m, true));
      assert.equal(await on(m), false);
      assert.match(m.log.text('warn'), /Failed to set timer/);
      m.cloud.failCommands = null;
      await turn(m, true);
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(turn(m, false));
      assert.equal(await on(m), true);
      assert.match(m.log.text('warn'), /Failed to clear timer/);
    });

    test('a scene that powers on and arms the timer powers on first', async () => {
      const m = await open({ status: { enabled: false } }, model);
      assert.equal(m.device.isOn, false);
      await m.scene(['On', true, 'timer'], ['Active', 1]);
      assert.deepEqual(ops(m), ['setSwitch', 'set']);
      assert.equal(m.cloud.timer?.action, 'off');
      assert.equal(m.cached('On', 'timer'), true);
    });
  });
}

test('a timer armed alongside power off schedules power on', async () => {
  const m = await open({}, OUTLET);
  await m.scene(['On', true, 'timer'], ['Active', 0]);
  assert.deepEqual(ops(m), ['setSwitch', 'set']);
  assert.equal(m.cloud.timer?.action, 'on');
  assert.equal(m.device.isOn, false);
  assert.equal(m.cached('On', 'timer'), true);
});

describe('timer duration', () => {
  test('setting a duration while idle only stores it', async () => {
    const m = await open();
    await setFor(m, 1800);
    assert.deepEqual(ops(m), []);
    assert.equal(await duration(m), 1800);
    assert.equal(m.persisted.length, 1);
    const r = await m.remount();
    assert.equal(await duration(r), 1800);
    await turn(r, true);
    assert.equal(r.cloud.last.data.total, 1800);
  });

  test('accepts both limits', async () => {
    const m = await open();
    for (const s of [60, 43200]) {
      await setFor(m, s);
      assert.equal(await duration(m), s);
    }
  });

  test('values that bypass HAP validation are rounded and clamped', async () => {
    const m = await open();
    for (const [given, want] of [[10, 60], [99_999, 43200], [120.6, 121]]) {
      await m.char('SetDuration', 'timer').handleSetRequest(given);
      assert.equal(m.accessory.context.saved.timerDuration, want);
    }
  });

  test('changing the duration of a running timer restarts it', async (t) => {
    freeze(t);
    const m = await open();
    await turn(m, true);
    m.cloud.clear();
    await setFor(m, 600);
    assert.deepEqual(ops(m), ['clear', 'set']);
    assert.equal(m.cloud.last.data.total, 600);
    assert.equal(m.cached('RemainingDuration', 'timer'), 600);
    assert.equal(await duration(m), 600);
    m.cloud.clear();
    await setFor(m, 600);
    assert.deepEqual(ops(m), [], 'the same duration does not restart');
  });

  test('a duration and power-on in one scene arm the new duration', async () => {
    const m = await open();
    await m.scene(['On', true, 'timer'], ['SetDuration', 1200, 'timer']);
    assert.deepEqual(ops(m), ['set']);
    assert.equal(m.cloud.last.data.total, 1200);
  });

  test('a duration and power-off in one scene end with the timer off', async () => {
    const m = await open({ prepare: running(900) });
    await m.scene(['On', false, 'timer'], ['SetDuration', 1200, 'timer']);
    assert.equal(m.cloud.timer, null);
    assert.equal(await on(m), false);
    assert.equal(await duration(m), 1200);
  });

  test('a failed restart keeps the old duration', async () => {
    const m = await open({ prepare: running(900) });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(setFor(m, 600));
    assert.deepEqual(ops(m), ['clear']);
    assert.equal(await duration(m), 3600);
    assert.equal(await on(m), true);
    assert.equal(m.persisted.length, 0);
  });

  test('reads the duration saved by 1.x', async () => {
    const m = await open({ cached: withContext({ fanTimerDuration: 7200 }) }, OUTLET);
    assert.equal(await duration(m), 7200);
    await setFor(m, 5400);
    assert.equal(await duration(await m.remount()), 5400);
  });

  test('invalid stored durations fall back to one hour', async () => {
    for (const v of [30, 50_000, '600', null]) {
      assert.equal(await duration(await open({ cached: withContext({ saved: { timerDuration: v } }) })), 3600, String(v));
    }
    assert.equal(await duration(await open({ cached: withContext({ fanTimerDuration: 2 }) })), 3600);
    assert.equal(await duration(await open({ cached: withContext({ saved: { timerDuration: 90.4 } }) })), 90);
  });

  test('a 1.x timer service is reused', async () => {
    const a = newAccessory('Test', hap.uuid.generate('test'));
    a.context.fanTimerDuration = 1800;
    a.addService(S.Fanv2);
    const s = a.addService(S.Switch, 'Timer', 'timer');
    s.addOptionalCharacteristic(C.SetDuration);
    s.addOptionalCharacteristic(C.RemainingDuration);
    s.getCharacteristic(C.SetDuration).updateValue(1800);
    s.getCharacteristic(C.SetDuration).setProps({ minValue: 60, maxValue: 43200, minStep: 1 });
    s.getCharacteristic(C.RemainingDuration).setProps({ minValue: 0, maxValue: 43200, minStep: 1 });
    const m = await open({ cached: serialize(a) }, OUTLET);
    assert.equal(m.describe(), 'Fanv2, Switch:timer');
    assert.equal(await duration(m), 1800);
    await turn(m, true);
    assert.equal(m.cloud.last.data.total, 1800);
  });
});

describe('timer state', () => {
  test('each poll refreshes the timer', async (t) => {
    const m = await open();
    const spy = t.mock.method(m.device, 'refreshTimer');
    await m.report();
    assert.equal(spy.mock.callCount(), 1);
  });

  test('a failed timer read keeps the known timer', async (t) => {
    const m = await open({ prepare: running(900) });
    m.cloud.failCommands = CODES.rejected;
    assert.equal(await m.report(), true);
    assert.equal(await on(m), true);
    m.cloud.failCommands = null;
    const spy = t.mock.method(m.device, 'refreshTimer', async () => { throw new Error('timer read broke'); });
    assert.equal(await m.report(), true);
    assert.equal(await on(m), true);
    assert.match(m.log.text('debug'), /timer read broke/);
    spy.mock.mockImplementation(async () => { throw new VeSyncRateLimitError(); });
    await assert.rejects(m.report(), VeSyncRateLimitError);
  });

  test('countdowns beyond the maximum are capped', async (t) => {
    freeze(t);
    const m = await open();
    m.patch({ timer: new Timer({ timerDuration: 86_400, action: 'off' }) });
    assert.equal(m.cached('RemainingDuration', 'timer'), 43200);
    assert.equal(m.cached('On', 'timer'), true);
  });

  test('paused and finished timers read as off', async () => {
    const m = await open();
    const timer = new Timer({ timerDuration: 600, action: 'off' });
    timer.pause();
    m.patch({ timer });
    assert.equal(await on(m), false);
    assert.equal(await left(m), 0);
    timer.start();
    timer.end();
    m.patch({ timer });
    assert.equal(await on(m), false);
    await turn(m, true);
    assert.deepEqual(ops(m), ['set']);
  });
});

describe('timer expiry', () => {
  const statusReads = (m: Mounted) => m.cloud.calls.filter((c) => c.isStatus).length;

  test('expiry turns the switch off and triggers a follow-up poll', async (t) => {
    const m = await open();
    const { advance, write } = manualClock(t);
    await write(m, 'SetDuration', 120);
    await write(m, 'On', true);
    assert.equal(m.cached('On', 'timer'), true);
    m.cloud.clear();

    await advance(100_000);
    assert.equal(m.cached('On', 'timer'), true);
    assert.equal(statusReads(m), 0);

    // The device switches itself off when the countdown ends.
    deviceTimer(m.cloud, null);
    m.cloud.status.enabled = false;
    await advance(22_000);
    assert.equal(m.cached('On', 'timer'), false);
    assert.equal(m.cached('RemainingDuration', 'timer'), 0);
    assert.equal(m.cached('Active'), 1, 'the follow-up poll has not run yet');

    await advance(2_000);
    assert.equal(statusReads(m), 1);
    assert.equal(m.cached('Active'), 0);
    assert.equal(m.cached('On', 'timer'), false);

    await advance(600_000);
    assert.equal(statusReads(m), 1, 'expiry fires once');
  });

  test('a timer found by polling also expires on its own', async (t) => {
    const m = await open();
    const { advance } = manualClock(t);
    deviceTimer(m.cloud, 300);
    await m.report();
    assert.equal(m.cached('On', 'timer'), true);
    deviceTimer(m.cloud, null);
    m.cloud.clear();
    await advance(299_000);
    assert.equal(m.cached('On', 'timer'), true);
    await advance(2_000);
    assert.equal(m.cached('On', 'timer'), false);
    await advance(2_000);
    assert.equal(statusReads(m), 1);
  });

  test('reading the countdown keeps the expiry on schedule', async (t) => {
    const m = await open();
    const { advance } = manualClock(t);
    m.patch({ timer: new Timer({ timerDuration: 100, action: 'off' }) });
    await advance(60_000);
    assert.equal(await on(m), true);
    assert.equal(await left(m), 40);
    await advance(41_000);
    assert.equal(m.cached('On', 'timer'), false);
  });

  test('cancelling the timer cancels the expiry', async (t) => {
    const m = await open();
    const { advance, write } = manualClock(t);
    await write(m, 'SetDuration', 60);
    await write(m, 'On', true);
    await write(m, 'On', false);
    m.cloud.clear();
    await advance(120_000);
    await advance(5_000);
    assert.deepEqual(m.cloud.calls, []);
  });

  test('restarting moves the expiry', async (t) => {
    const m = await open();
    const { advance, write } = manualClock(t);
    await write(m, 'SetDuration', 60);
    await write(m, 'On', true);
    await write(m, 'SetDuration', 600);
    m.cloud.clear();
    await advance(120_000);
    await advance(5_000);
    assert.equal(m.cached('On', 'timer'), true);
    assert.equal(statusReads(m), 0);
    deviceTimer(m.cloud, null);
    await advance(490_000);
    assert.equal(m.cached('On', 'timer'), false);
  });

  test('dispose cancels the expiry', async (t) => {
    const m = await open();
    const { advance } = manualClock(t);
    m.patch({ timer: new Timer({ timerDuration: 60, action: 'off' }) });
    const spy = t.mock.method(m.link, 'pollLater');
    m.handler.dispose();
    await advance(120_000);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(m.cloud.calls, []);
  });

  test('an expired timer can be armed again', async (t) => {
    freeze(t);
    const m = await open();
    await setFor(m, 60);
    await turn(m, true);
    t.mock.timers.tick(61_000);
    m.cloud.clear();
    await turn(m, true);
    assert.deepEqual(ops(m), ['set']);
    assert.equal(await left(m), 60);
  });
});
