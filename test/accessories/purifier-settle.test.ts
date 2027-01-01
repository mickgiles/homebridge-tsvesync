import assert from 'node:assert/strict';
import { type TestContext, describe, test } from 'node:test';
import { PurifierAccessory } from '../../src/accessories/purifier';
import { CODES, type Json, type MountOptions, type Mounted, mount, rejectsHap } from '../helpers/harness';

// The fake cloud keeps reporting its old status after a command, like the lagging VeSync cloud.

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** Manual clock. The plugin's delayed timers wait for `advance`; short ones such as write windows stay real. */
function fakeTime(t: TestContext) {
  const g = globalThis as any;
  const real = { set: g.setTimeout, clear: g.clearTimeout };
  let now = 1_800_000_000_000;
  const timers = new Set<{ at: number; fn: () => void }>();
  t.mock.method(Date, 'now', () => now);
  g.setTimeout = (fn: (...a: any[]) => void, ms = 0, ...args: any[]) => {
    const caller = ms < 100 ? '' : new Error().stack!.split('\n')[2];
    if (!/[/\\]src[/\\]/.test(caller) || caller.includes('node_modules')) return real.set(fn, ms, ...args);
    const timer: any = { at: now + ms, fn: () => fn(...args), unref: () => timer, ref: () => timer, hasRef: () => false };
    timers.add(timer);
    return timer;
  };
  g.clearTimeout = (timer: any) => { if (!timers.delete(timer)) real.clear(timer); };
  t.after(() => { g.setTimeout = real.set; g.clearTimeout = real.clear; });
  return {
    /** Seconds until each pending timer. */
    pending: () => [...timers].map((x) => (x.at - now) / 1000).sort((a, b) => a - b),
    advance: async (seconds: number) => {
      const end = now + seconds * 1000;
      for (;;) {
        const next = [...timers].filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

const sent = (m: Mounted) => m.cloud.commands.map((c) => [c.op, c.data]);
const reads = (m: Mounted) => m.cloud.calls.filter((c) => c.isStatus).length;
const shown = (m: Mounted) => ['Active', 'CurrentAirPurifierState', 'TargetAirPurifierState', 'RotationSpeed'].map((c) => m.cached(c));
const v2 = (workMode: string, fanSpeedLevel: number, manualSpeedLevel = fanSpeedLevel, powerSwitch = 1): Json =>
  ({ powerSwitch, workMode, fanSpeedLevel, manualSpeedLevel });
const level = (n: number) => ['setLevel', { levelIdx: 0, manualSpeedLevel: n, levelType: 'wind' }];
const mode = (workMode: string) => ['setPurifierMode', { workMode }];
const POWER_ON = ['setSwitch', { powerSwitch: 1, switchIdx: 0 }];

describe('power', () => {
  test('a scene that powers on survives a stale read', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-C341S', { status: v2('manual', 255, 2, 0) });
    await m.scene(['Active', 1], ['RotationSpeed', 80]);
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
    await time.advance(60);
    await m.report();
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
    assert.equal(await m.get('Active'), 1);
  });

  test('after powering off and a stale read, the slider powers on again', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-C341S');
    await m.set('Active', 0);
    await time.advance(60);
    await m.report();
    assert.deepEqual(shown(m), [0, 0, 0, 0]);
    m.cloud.clear();
    await m.set('RotationSpeed', 60);
    assert.deepEqual(sent(m), [POWER_ON, level(2)]);
  });

  test('power implied by a mode change is kept', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-P501S', { status: v2('manual', 255, 2, 0) });
    await m.set('TargetAirPurifierState', 1);
    await time.advance(60);
    await m.report();
    assert.deepEqual(shown(m).slice(0, 3), [1, 2, 1]);
  });

  test('powering on in manual shows the remembered level through a stale read', async () => {
    const m = await mount('LAP-V102S', { status: v2('manual', 255, 3, 0) });
    await m.set('Active', 1);
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
    await m.report();
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
  });
});

describe('settings', () => {
  const config = { extras: true };
  const cases: [string, string, string?][] = [
    ['LAP-C341S', 'LockPhysicalControls', undefined],
    ['LAP-C341S', 'On', 'display'],
    ['LAP-C341S', 'On', 'light-detection'],
    ['LAP-C341S', 'On', 'quiet-period'],
    ['LAP-P501S', 'LockPhysicalControls', undefined],
    ['LAP-P501S', 'On', 'buzzer'],
    ['LAP-P501S', 'On', 'auto-clean'],
    ['LAP-V201S', 'On', 'pet-mode'],
    ['LAP-V201S', 'On', 'auto-quiet'],
    ['LAP-P201S', 'On', 'auto-odor-shield-quiet'],
    ['Core300S', 'LockPhysicalControls', undefined],
    ['Core300S', 'On', 'display'],
    ['Core200S', 'On', 'night-light'],
    ['Core200S', 'LockPhysicalControls', undefined],
    ['Core300S', 'On', 'auto-quiet'],
    ['LV-PUR131S', 'On', 'display'],
  ];
  for (const [model, char, svc] of cases) {
    test(`${model} ${svc ?? char} survives a stale read`, async (t) => {
      const time = fakeTime(t);
      const m = await mount(model, { config });
      const was = await m.get(char, svc);
      const want = typeof was === 'boolean' ? !was : Number(!was);
      await m.set(char, want, svc);
      await time.advance(model.startsWith('LV-') ? 10 : 120);
      await m.report();
      assert.equal(m.cached(char, svc), want);
      assert.equal(await m.get(char, svc), want);
    });
  }
});

describe('mode and speed', () => {
  test('survives a stale read and ends when the device catches up', async () => {
    const m = await mount('Core300S');
    await m.set('TargetAirPurifierState', 1);
    await m.report({ filter_life: 50, child_lock: false });
    assert.equal(m.cached('TargetAirPurifierState'), 1);
    assert.equal(m.cached('FilterLifeLevel', 'filter'), 50, 'other values still update');
    assert.equal(m.cached('LockPhysicalControls'), 0);
    await m.report({ mode: 'auto' });
    await m.report({ mode: 'manual' });
    assert.equal(m.cached('TargetAirPurifierState'), 0);
  });

  test('a change made elsewhere shows at once', async () => {
    const m = await mount('LAP-V201S', { status: v2('manual', 1) });
    await m.set('RotationSpeed', 100);
    await m.report(v2('manual', 2));
    assert.equal(m.cached('RotationSpeed'), 60);
    await m.set('TargetAirPurifierState', 1);
    await m.report(v2('sleep', 1, 2));
    assert.deepEqual(shown(m), [1, 2, 0, 20]);
  });

  test('sleep and turbo notches are kept', async () => {
    const m = await mount('EL551S', { status: v2('manual', 2) });
    await m.set('RotationSpeed', 20);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 20);
    await m.set('RotationSpeed', 100);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 100);
    await m.report(v2('turbo', 4, 2));
    await m.set('RotationSpeed', 60);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 60, 'leaving turbo');
  });

  test('MANUAL without a level keeps the resumed level', async () => {
    for (const model of ['LAP-V201S', 'LAP-C341S']) {
      const m = await mount(model, { status: v2('auto', 1, 3) });
      await m.set('TargetAirPurifierState', 0);
      await m.report();
      assert.deepEqual(shown(m), [1, 2, 0, 80], model);
    }
    const c = await mount('Core300S', { status: { mode: 'auto', level: 0 } });
    await c.set('TargetAirPurifierState', 0);
    await c.report();
    assert.deepEqual(shown(c), [1, 2, 0, 50]);
  });

  test('a later external speed change shows once confirmed', async () => {
    const m = await mount('Core300S');
    await m.set('RotationSpeed', 75);
    await m.report({ level: 2 });
    assert.equal(m.link.isSettling, false, 'Core reports one level for both fields');
    await m.report({ level: 3 });
    assert.equal(m.cached('RotationSpeed'), 100);
  });

  test('the chosen level confirms a speed during an Eleva Quiet Period', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-C341S', { status: v2('manual', 2) });
    await m.set('RotationSpeed', 80);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 80);
    // The fan runs one level below the chosen level 3.
    await m.report(v2('manual', 2, 3));
    assert.equal(m.cached('RotationSpeed'), 60);
    assert.equal(m.link.isSettling, false);
    assert.deepEqual(time.pending(), []);
  });

  test('the running level in auto shows once the earlier speed is confirmed', async () => {
    const m = await mount('LAP-V201S', { status: v2('manual', 1) });
    await m.set('RotationSpeed', 100);
    await m.set('TargetAirPurifierState', 1);
    await m.report(v2('auto', 1, 4));
    assert.deepEqual(shown(m), [1, 2, 1, 40]);
  });

  test('an auto preference settles although the room size reads 0', async () => {
    const m = await mount('LAP-V201S', { config: { extras: { autoPreference: true } } });
    await m.set('On', true, 'auto-quiet');
    await m.report();
    assert.equal(m.cached('On', 'auto-quiet'), true);
    await m.report({ autoPreference: { autoPreferenceType: 'quiet', roomSize: 0 } });
    assert.equal(m.link.isSettling, false);
  });

  test('a rejected command keeps nothing', async () => {
    const m = await mount('LAP-V201S', { status: v2('manual', 1) });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('RotationSpeed', 100));
    assert.equal(m.link.isSettling, false);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 40);
  });
});

describe('commands that follow a stale read', () => {
  for (const [model, top] of [['LAP-V201S', 4], ['LAP-P501S', 3], ['LAP-B851S-WUS', 4]] as const) {
    test(`${model} resumes the speed just chosen`, async () => {
      const m = await mount(model, { status: v2('manual', 1) });
      await m.set('RotationSpeed', 100);
      await m.set('TargetAirPurifierState', 1);
      await m.report();
      m.cloud.clear();
      await m.set('TargetAirPurifierState', 0);
      assert.deepEqual(sent(m), [level(top)]);
      assert.equal(m.cached('RotationSpeed'), 100);
    });
  }

  test('Eleva shows the speed just chosen when returning to manual', async () => {
    const m = await mount('LAP-C341S', { status: v2('manual', 1) });
    await m.set('RotationSpeed', 100);
    await m.set('TargetAirPurifierState', 1);
    await m.report();
    m.cloud.clear();
    await m.set('TargetAirPurifierState', 0);
    assert.deepEqual(sent(m), [mode('manual')]);
    assert.equal(m.cached('RotationSpeed'), 100);
  });

  test('Core resumes the speed just chosen', async () => {
    const m = await mount('Core300S');
    await m.set('RotationSpeed', 100);
    await m.set('TargetAirPurifierState', 1);
    await m.report();
    await m.set('TargetAirPurifierState', 0);
    assert.equal(m.cloud.last.data.level, 3);
  });

  describe('auto mode types', () => {
    const Q = 'auto-odor-shield-quiet', B = 'auto-odor-shield-balanced', P = 'auto-odor-shield-performance';
    const opts: MountOptions = { config: { extras: { autoPreference: true } }, status: v2('odorShieldQuiet', 1, 2) };
    const states = (m: Mounted) => [Q, B, P].map((s) => m.cached('On', s));

    test('AUTO returns to the type just chosen after leaving auto', async () => {
      const m = await mount('LAP-P501S', opts);
      await m.set('On', true, P);
      await m.report();
      assert.deepEqual(states(m), [false, false, true]);
      await m.set('RotationSpeed', 50);
      await m.report();
      assert.deepEqual(states(m), [false, false, false]);
      m.cloud.clear();
      await m.set('TargetAirPurifierState', 1);
      assert.deepEqual(sent(m), [mode('odorShieldPerformance')]);
      await m.report();
      assert.deepEqual(states(m), [false, false, true]);
    });

    test('switching off acts on the type just chosen', async () => {
      const m = await mount('LAP-P501S', opts);
      await m.set('On', true, P);
      await m.report();
      m.cloud.clear();
      await m.set('On', false, Q);
      assert.deepEqual(sent(m), []);
      await m.set('On', false, P);
      assert.deepEqual(sent(m), [level(2)]);
    });

    test('re-entering auto from manual keeps the known type', async () => {
      const m = await mount('LAP-P501S', opts);
      await m.report(v2('manual', 2));
      await m.set('TargetAirPurifierState', 1);
      await m.report();
      assert.deepEqual(states(m), [true, false, false]);
      m.cloud.clear();
      await m.set('On', false, Q);
      assert.deepEqual(sent(m), [level(2)]);
    });
  });

  test('switching off an auto preference acts on the one just chosen', async () => {
    const m = await mount('LAP-V201S', { config: { extras: { autoPreference: true } } });
    await m.set('On', true, 'auto-quiet');
    await m.report();
    m.cloud.clear();
    await m.set('On', false, 'auto-quiet');
    assert.equal(m.cloud.last.data.autoPreferenceType, 'default');
  });
});

describe('a read that caught the state between two commands', () => {
  test('powering on and off again stays off', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-V201S', { status: v2('manual', 255, 2, 0) });
    await m.set('Active', 1);
    await time.advance(40);
    await m.set('Active', 0);
    await time.advance(30);
    await m.report(v2('manual', 2));
    assert.deepEqual(shown(m), [0, 0, 0, 0]);
    assert.equal(time.pending().length, 1, 're-read at expiry');
    m.cloud.clear();
    await m.set('RotationSpeed', 60);
    assert.deepEqual(sent(m), [POWER_ON, level(2)]);
  });

  test('the latest of two speeds is kept and resumed', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-V201S', { status: v2('manual', 1) });
    await m.set('RotationSpeed', 60);
    await time.advance(40);
    await m.set('RotationSpeed', 100);
    await time.advance(30);
    await m.report(v2('manual', 2));
    assert.equal(m.cached('RotationSpeed'), 100);
    await m.set('TargetAirPurifierState', 1);
    m.cloud.clear();
    await m.set('TargetAirPurifierState', 0);
    assert.deepEqual(sent(m), [level(4)]);
  });

  test('the latest of two modes is kept', async () => {
    const m = await mount('LAP-V201S', { status: v2('manual', 1) });
    await m.set('TargetAirPurifierState', 1);
    await m.set('On', true, 'pet-mode');
    await m.report(v2('auto', 1));
    assert.equal(m.cached('On', 'pet-mode'), true);
  });

  test('returning to the running speed of auto keeps the chosen speed', async () => {
    const m = await mount('LAP-V201S', { status: v2('auto', 1, 3) });
    await m.set('RotationSpeed', 60);
    await m.set('RotationSpeed', 40);
    await m.report();
    await m.set('TargetAirPurifierState', 1);
    m.cloud.clear();
    await m.set('TargetAirPurifierState', 0);
    assert.deepEqual(sent(m), [level(1)]);
  });
});

describe('a stale read with an unexpected running level', () => {
  const levels = (m: Mounted) => [m.state.fanLevel, m.state.fanSetLevel];
  /** Leave for auto and come back, returning the commands sent for the return. */
  const resume = async (m: Mounted) => {
    await m.set('TargetAirPurifierState', 1);
    m.cloud.clear();
    await m.set('TargetAirPurifierState', 0);
    return sent(m);
  };

  for (const [model, top, back] of [['LAP-V201S', 4, level(4)], ['LAP-P501S', 3, level(3)], ['LAP-C341S', 4, mode('manual')]] as const) {
    test(`${model} keeps a speed chosen after powering on`, async (t) => {
      const time = fakeTime(t);
      const m = await mount(model, { status: v2('manual', 255, 2, 0) });
      await m.set('Active', 1);
      await time.advance(30);
      await m.set('RotationSpeed', 100);
      await time.advance(30);
      await m.report(v2('manual', 2));
      assert.deepEqual(shown(m), [1, 2, 0, 100]);
      assert.deepEqual(levels(m), [top, top]);
      assert.deepEqual(await resume(m), [back]);
      assert.equal(m.cached('RotationSpeed'), 100);
    });
  }

  const between: [string, [string, any, string?], Json][] = [
    ['auto', ['TargetAirPurifierState', 1], v2('auto', 0, 4)],
    ['sleep', ['RotationSpeed', 20], v2('sleep', 0, 4)],
    ['pet', ['On', true, 'pet-mode'], v2('pet', 2, 4)],
    ['off', ['Active', 0], v2('manual', 255, 4, 0)],
  ];
  for (const [name, write, status] of between) {
    test(`keeps a speed chosen after ${name}`, async (t) => {
      const time = fakeTime(t);
      const m = await mount('LAP-V201S', { status: v2('manual', 4) });
      await m.set(...write);
      await time.advance(30);
      await m.set('RotationSpeed', 80);
      await time.advance(30);
      await m.report(status);
      assert.deepEqual(shown(m), [1, 2, 0, 80]);
      assert.deepEqual(levels(m), [3, 3]);
      await m.report(v2('manual', 3));
      assert.equal(m.link.isSettling, false);
    });
  }

  for (const drifted of [3, 4]) {
    test(`keeps a speed chosen in auto after the auto speed drifted to ${drifted}`, async () => {
      const m = await mount('LAP-V201S', { status: v2('auto', 0, 2) });
      await m.set('RotationSpeed', 100);
      await m.report(v2('auto', drifted, 2));
      assert.deepEqual(shown(m), [1, 2, 0, 100]);
      assert.deepEqual(await resume(m), [level(4)]);
    });
  }

  test('keeps a chosen speed that equals the earlier auto speed', async () => {
    const m = await mount('LAP-V201S', { status: v2('auto', 3, 1) });
    await m.set('RotationSpeed', 80);
    await m.report(v2('auto', 2, 1));
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
    await m.report(v2('manual', 3));
    assert.equal(m.link.isSettling, false);
  });

  test('keeps the resumed speed when MANUAL leaves the chosen level alone', async () => {
    for (const model of ['LAP-V201S', 'LAP-C341S']) {
      const m = await mount(model, { status: v2('auto', 0, 3) });
      await m.set('TargetAirPurifierState', 0);
      await m.report(v2('auto', 2, 3));
      assert.deepEqual(shown(m), [1, 2, 0, 80], model);
      await m.report(v2('manual', 3));
      assert.equal(m.link.isSettling, false, model);
    }
  });

  test('keeps the latest speed when the chosen level in between matches it', async () => {
    const m = await mount('LAP-V201S', { status: v2('auto', 0, 1) });
    await m.set('RotationSpeed', 80);
    await m.set('TargetAirPurifierState', 1);
    await m.set('RotationSpeed', 80);
    await m.report(v2('auto', 2, 3));
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
  });

  test('Core keeps a speed chosen after auto', async (t) => {
    const time = fakeTime(t);
    const m = await mount('Core400S', { status: { mode: 'manual', level: 4 } });
    await m.set('TargetAirPurifierState', 1);
    await time.advance(30);
    await m.set('RotationSpeed', 80);
    await time.advance(30);
    await m.report({ mode: 'auto', level: 1 });
    assert.deepEqual(shown(m), [1, 2, 0, 80]);
    assert.deepEqual(levels(m), [3, 3]);
    await resume(m);
    assert.equal(m.cloud.last.data.level, 3);
  });

  test('Core keeps a speed chosen in auto after the auto speed drifted', async () => {
    for (const drifted of [2, 4]) {
      const m = await mount('Core400S', { status: { mode: 'auto', level: 1 } });
      await m.set('RotationSpeed', 100);
      await m.report({ level: drifted });
      assert.deepEqual(shown(m), [1, 2, 0, 100]);
      await m.report({ level: 3 });
      assert.deepEqual(shown(m), [1, 2, 0, 100], 'still held');
      await m.report({ mode: 'manual', level: 4 });
      assert.equal(m.link.isSettling, false);
    }
  });

  test('Core keeps a speed while the power state is stale', async () => {
    const m = await mount('Core400S', { status: { enabled: false, mode: 'manual', level: 1 } });
    await m.set('RotationSpeed', 100);
    await m.report({ level: 2 });
    assert.deepEqual(shown(m), [1, 2, 0, 100]);
  });

  test('LV-PUR131S keeps a speed chosen in auto', async () => {
    const m = await mount('LV-PUR131S', { status: { mode: 'auto', level: 1 } });
    await m.set('RotationSpeed', 100);
    await m.report({ level: 2 });
    assert.deepEqual(shown(m), [1, 2, 0, 100]);
  });

  test('gives way when the window closes', async (t) => {
    const time = fakeTime(t);
    const m = await mount('LAP-V201S', { status: v2('manual', 255, 2, 0) });
    await m.set('Active', 1);
    await m.set('RotationSpeed', 100);
    await m.report(v2('manual', 2));
    assert.equal(m.cached('RotationSpeed'), 100);
    await time.advance(201);
    assert.equal(m.cached('RotationSpeed'), 60);
    assert.equal(m.link.isSettling, false);
    assert.deepEqual(time.pending(), []);
  });

  test('a change made elsewhere still shows at once', async () => {
    const m = await mount('LAP-V201S', { status: v2('manual', 255, 2, 0) });
    await m.set('Active', 1);
    await m.set('RotationSpeed', 100);
    await m.report(v2('manual', 3));
    assert.equal(m.cached('RotationSpeed'), 80);
    assert.equal(m.link.isSettling, false);

    const c = await mount('Core400S', { status: { mode: 'auto', level: 1 } });
    await c.set('RotationSpeed', 100);
    await c.report({ mode: 'manual', level: 2 });
    assert.deepEqual(shown(c), [1, 2, 0, 60]);
    assert.equal(c.link.isSettling, false);
  });

  test('the Eleva Quiet Period shows once a speed chosen from auto is confirmed', async () => {
    const m = await mount('LAP-C341S', { status: v2('auto', 0, 1) });
    await m.set('RotationSpeed', 80);
    await m.report(v2('manual', 2, 3));
    assert.deepEqual(shown(m), [1, 2, 0, 60]);
    assert.equal(m.link.isSettling, false);

    const r = await mount('LAP-C341S', { status: v2('auto', 0, 3) });
    await r.set('TargetAirPurifierState', 0);
    await r.report(v2('manual', 2, 3));
    assert.deepEqual(shown(r), [1, 2, 0, 60]);
    assert.equal(r.link.isSettling, false);
  });
});

describe('duration and expiry', () => {
  for (const [model, seconds] of [['Core300S', 200], ['Core400S', 200], ['Core600S', 200], ['LV-PUR131S', 30], ['LV-RH131S', 30], ['LAP-V102S', 200], ['LAP-V201S', 200],
    ['EL551S', 200], ['LAP-B851S-WUS', 200], ['LAP-P201S', 200], ['LAP-P501S', 200], ['LAP-C341S', 200], ['LAP-C511S', 200]] as const) {
    test(`${model} keeps commanded values for ${seconds} s`, async (t) => {
      const time = fakeTime(t);
      const m = await mount(model);
      await m.set('TargetAirPurifierState', 1);
      await time.advance(seconds - 1);
      await m.report();
      assert.equal(m.cached('TargetAirPurifierState'), 1);
      await time.advance(2);
      assert.equal(m.cached('TargetAirPurifierState'), 0, 're-read by itself at expiry');
      assert.equal(reads(m), 2);
    });
  }

  test('Core200S keeps a child lock change through a full refresh cycle of the cloud', async (t) => {
    // Measured on a Core 200S: the cloud's copy of the status changed about every 185 s.
    const time = fakeTime(t);
    const m = await mount('Core200S', { status: { child_lock: false } });
    await m.set('LockPhysicalControls', 1);
    await time.advance(185);
    await m.report();
    assert.equal(m.cached('LockPhysicalControls'), 1);
    await m.report({ child_lock: true });
    assert.equal(m.link.isSettling, false);
    await m.set('LockPhysicalControls', 0);
    await time.advance(185);
    await m.report();
    assert.equal(m.cached('LockPhysicalControls'), 0);
  });

  test('follows whatever lag the driver reports', async () => {
    class Slow extends PurifierAccessory {
      protected override setup() { Object.defineProperty(this.device, 'statusLagSeconds', { value: 45 }); super.setup(); }
    }
    const m = await mount('Core300S', { using: Slow });
    assert.equal(m.link.settleMs, 45000);
  });

  for (const [model, seconds, fresh] of [['LAP-C341S', 200, { workMode: 'auto' }], ['Core300S', 200, { mode: 'auto' }]] as const) {
    test(`${model} does not flash the old value at expiry`, async (t) => {
      const time = fakeTime(t);
      const m = await mount(model);
      await m.set('TargetAirPurifierState', 1);
      await time.advance(seconds / 2);
      await m.report();
      const [due, ...rest] = time.pending();
      assert.deepEqual(rest, []);
      assert.ok(due >= seconds / 2 && due < seconds / 2 + 1, `re-read due in ${due} s`);

      Object.assign(m.cloud.status, fresh);
      const seen: unknown[] = [];
      m.char('TargetAirPurifierState').on('change', (e: any) => { if (e.oldValue !== e.newValue) seen.push(e.newValue); });
      m.cloud.clear();
      await time.advance(seconds / 2 - 1);
      assert.equal(reads(m), 0);
      assert.equal(await m.get('TargetAirPurifierState'), 1);
      await time.advance(2);
      assert.equal(reads(m), 1);
      assert.deepEqual(seen, []);
      assert.equal(m.cached('TargetAirPurifierState'), 1);
      assert.deepEqual(time.pending(), []);
    });
  }
});

describe('timers', () => {
  const config = { extras: { timer: true } };
  const countdown = (timer_remain: number) => ({ extension: { schedule_count: 0, timer_remain } });

  test('a timer just set survives a stale countdown in the status', async () => {
    const m = await mount('Core300S', { config });
    await m.report();
    await m.set('On', true, 'timer');
    await m.report(countdown(0));
    assert.equal(m.cached('On', 'timer'), true);
    assert.ok(m.cached('RemainingDuration', 'timer') > 3500);
  });

  test('a timer just cleared stays cleared through a stale countdown', async () => {
    const m = await mount('Core300S', { config });
    await m.report();
    await m.set('On', true, 'timer');
    await m.report();
    await m.set('On', false, 'timer');
    await m.report(countdown(3500));
    assert.equal(m.cached('On', 'timer'), false);
    assert.equal(m.cloud.timer, null);
  });
});
