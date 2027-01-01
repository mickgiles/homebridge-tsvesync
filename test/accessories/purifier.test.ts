import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PurifierAccessory } from '../../src/accessories/purifier';
import { notchFor, notchToPercent, optionLabels, percentToNotch, sliderNotches, sliderStep, statusFlag } from '../../src/accessories/purifier-slider';
import { C, CODES, type Json, type Mounted, S, hap, mount, newAccessory, rejectsHap, serialize, tick } from '../helpers/harness';

/** Mount a purifier whose driver advertises different modes or levels. */
function variant(fields: Json) {
  return class extends PurifierAccessory {
    protected override setup() { Object.assign(this.device, fields); super.setup(); }
  };
}

const sent = (m: Mounted) => m.cloud.commands.map((c) => [c.op, c.data]);
const spyPolls = (m: Mounted) => {
  const polls: number[] = [];
  m.link.pollLater = (ms: number) => { polls.push(ms); };
  return polls;
};
function permutations<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

describe('slider mapping', () => {
  test('notches are sleep, manual levels, turbo', () => {
    assert.deepEqual(sliderNotches(['turbo', 'manual', 'sleep', 'auto'], [2, 1]), [
      { mode: 'sleep' }, { mode: 'manual', level: 1 }, { mode: 'manual', level: 2 }, { mode: 'turbo' }]);
    assert.deepEqual(sliderNotches(['manual'], [1]), [{ mode: 'manual', level: 1 }]);
  });

  test('step is always an integer', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 8].map(sliderStep), [1, 100, 50, 1, 25, 20, 1, 1]);
  });

  test('percentages map by range', () => {
    assert.deepEqual([0, -5, NaN, 0.5, 1, 25, 25.1, 50, 51, 75, 99, 100, 150].map((p) => percentToNotch(p, 4)), [0, 0, 0, 1, 1, 1, 2, 2, 3, 3, 4, 4, 4]);
    assert.equal(percentToNotch(50, 0), 0);
    assert.equal(notchToPercent(0, 4), 0);
    assert.equal(notchToPercent(1, 0), 0);
  });

  test('every reported percentage maps back to its notch', () => {
    for (let n = 1; n <= 20; n++) {
      for (let k = 1; k <= n; k++) {
        const pct = notchToPercent(k, n);
        assert.ok(Number.isInteger(pct) && pct > 0);
        assert.equal(pct % sliderStep(n), 0);
        assert.equal(percentToNotch(pct, n), k, `${k}/${n}`);
      }
    }
  });

  test('mode and level pick a notch', () => {
    const n = sliderNotches(['sleep', 'turbo'], [1, 2, 3]);
    assert.equal(notchFor(n, 'sleep', 3), 1);
    assert.equal(notchFor(n, 'turbo', 0), 5);
    assert.equal(notchFor(n, 'manual', 2), 3);
    assert.equal(notchFor(n, 'auto', 9), 4);
    assert.equal(notchFor(n, 'auto', 0), 0);
    assert.equal(notchFor(n, 'auto', null), 0);
  });

  test('small helpers', () => {
    assert.deepEqual(['on', 'off', 'unknown', null].map(statusFlag), [true, false, null, null]);
    assert.deepEqual(optionLabels(['odorShieldQuiet', 'odorShieldBalanced']), ['Quiet', 'Balanced']);
    assert.deepEqual(optionLabels(['eco', 'ecoPlus']), ['Eco', 'Eco Plus']);
    assert.deepEqual(optionLabels(['onlyOne']), ['Only One']);
  });
});

describe('reading state', () => {
  test('power comes only from isOn', async () => {
    for (const mode of ['sleep', 'manual', 'auto', 'turbo']) {
      const m = await mount('EL551S', { status: { powerSwitch: 0, workMode: mode } });
      assert.equal(await m.get('Active'), 0);
      assert.equal(m.cached('Active'), 0);
      assert.equal(await m.get('CurrentAirPurifierState'), 0);
      assert.equal(await m.get('RotationSpeed'), 0);
      await m.report({ powerSwitch: 1 });
      assert.equal(m.cached('Active'), 1);
      assert.equal(m.cached('CurrentAirPurifierState'), 2);
    }
  });

  test('target state', async () => {
    const m = await mount('LAP-V201S');
    for (const [mode, want] of [['auto', 1], ['pet', 1], ['manual', 0], ['sleep', 0], ['AUTO', 1], ['something', 0]] as const) {
      m.patch({ mode });
      assert.equal(await m.get('TargetAirPurifierState'), want, mode);
    }
    m.patch({ mode: 'auto' });
    m.patch({ mode: 'unknown' });
    assert.equal(await m.get('TargetAirPurifierState'), 1, 'unknown keeps the last value');
    m.patch({ mode: '' });
    assert.equal(await m.get('TargetAirPurifierState'), 1);
  });

  test('slider positions', async () => {
    const m = await mount('EL551S');
    assert.equal(m.char('RotationSpeed').props.minStep, 20);
    for (const [mode, fanLevel, want] of [['sleep', 0, 20], ['manual', 1, 40], ['manual', 2, 60], ['manual', 3, 80], ['turbo', 0, 100],
      ['auto', 2, 60], ['auto', 0, 0], ['auto', 7, 80]] as const) {
      m.patch({ mode, fanLevel });
      assert.equal(await m.get('RotationSpeed'), want, `${mode} ${fanLevel}`);
    }
    m.patch({ mode: 'manual', fanLevel: 0, fanSetLevel: 3 });
    assert.equal(await m.get('RotationSpeed'), 80, 'manual falls back to the set level');
    m.patch({ fanLevel: 0, fanSetLevel: 0 });
    assert.equal(await m.get('RotationSpeed'), 0);
    m.patch({ fanLevel: 2 });
    m.patch({ fanLevel: null, fanSetLevel: null });
    assert.equal(await m.get('RotationSpeed'), 60, 'unknown keeps the last value');
  });

  test('Everest idle sentinel in auto reads 0', async () => {
    const m = await mount('EL551S', { status: { workMode: 'auto', fanSpeedLevel: 255 } });
    assert.equal(await m.get('RotationSpeed'), 0);
    assert.equal(await m.get('TargetAirPurifierState'), 1);
  });

  test('turning on in sleep shows the sleep notch', async () => {
    const m = await mount('Core300S', { status: { enabled: false, mode: 'sleep', level: 1 } });
    await m.set('Active', 1);
    assert.deepEqual(sent(m), [['setSwitch', { enabled: true, id: 0 }]]);
    assert.equal(m.cached('RotationSpeed'), 25);
  });

  test('manual level 3 after turbo is 80%', async () => {
    const m = await mount('EL551S');
    await m.set('RotationSpeed', 100);
    assert.deepEqual(m.cloud.last.data, { workMode: 'turbo' });
    await m.report({ workMode: 'turbo' });
    await m.report({ workMode: 'manual', fanSpeedLevel: 3, manualSpeedLevel: 3 });
    assert.equal(m.cached('RotationSpeed'), 80);
    await m.set('RotationSpeed', 100);
    await m.set('Active', 0);
    assert.equal(await m.get('RotationSpeed'), 0);
  });

  test('a stale controller grid still reaches the right speed', async () => {
    const m = await mount('Core300S');
    assert.equal(m.char('RotationSpeed').props.minStep, 25);
    await m.set('RotationSpeed', 20);
    assert.deepEqual(m.cloud.last.data, { mode: 'sleep' });
    for (const [pct, level] of [[40, 1], [60, 2], [80, 3], [100, 3]]) {
      await m.set('RotationSpeed', pct);
      assert.deepEqual(m.cloud.last.data, { id: 0, level, type: 'wind' });
    }
  });

  test('devices without sleep or with an uneven grid', async () => {
    const m = await mount('Core300S', { using: variant({ modes: ['manual', 'auto'] }) });
    assert.equal(m.char('RotationSpeed').props.minStep, 1);
    assert.equal(await m.get('RotationSpeed'), 33);
    await m.set('RotationSpeed', 10);
    assert.equal(m.cloud.last.data.level, 1);
    await m.set('RotationSpeed', 100);
    assert.equal(await m.get('RotationSpeed'), 100);
    const none = await mount('Core300S', { using: variant({ modes: ['auto'], fanLevels: [] }) });
    assert.equal(none.has('RotationSpeed'), false);
  });

  test('Eleva top notch is manual level 4', async () => {
    const m = await mount('LAP-C341S');
    await m.set('RotationSpeed', 100);
    assert.deepEqual(sent(m), [['setLevel', { levelIdx: 0, manualSpeedLevel: 4, levelType: 'wind' }]]);
  });
});

describe('batches', () => {
  const off = () => mount('Core300S', { status: { enabled: false } });
  const ON = ['setSwitch', { enabled: true, id: 0 }];
  const OFF = ['setSwitch', { enabled: false, id: 0 }];
  const AUTO = ['setPurifierMode', { mode: 'auto' }];
  const level = (l: number) => ['setLevel', { id: 0, level: l, type: 'wind' }];

  test('explicit off wins', async () => {
    const m = await mount('Core300S');
    await m.scene(['RotationSpeed', 75], ['TargetAirPurifierState', 1], ['Active', 0]);
    assert.deepEqual(sent(m), [OFF]);
    assert.equal(m.cached('RotationSpeed'), 0);
    assert.equal(m.cached('TargetAirPurifierState'), 0);
  });

  test('explicit power writes are sent even when cached state matches', async () => {
    const m = await off();
    await m.set('Active', 0);
    await m.set('RotationSpeed', 0);
    assert.deepEqual(sent(m), [OFF, OFF]);
    const on = await mount('Core300S');
    await on.set('Active', 1);
    assert.deepEqual(sent(on), [ON]);
  });

  test('lone 0% turns off', async () => {
    const m = await mount('Core300S');
    await m.set('RotationSpeed', 0);
    assert.deepEqual(sent(m), [OFF]);
  });

  test('0% with on is ignored', async () => {
    const m = await off();
    await m.scene(['Active', 1], ['RotationSpeed', 0]);
    assert.deepEqual(sent(m), [ON]);
    assert.equal(m.cached('RotationSpeed'), 50);
    const c = await mount('Core200S', { status: { enabled: false } });
    await c.scene(['RotationSpeed', 0], ['Active', 1]);
    assert.deepEqual(sent(c), [ON]);
  });

  test('0% with a mode is ignored', async () => {
    const m = await off();
    await m.scene(['RotationSpeed', 0], ['TargetAirPurifierState', 1]);
    assert.deepEqual(sent(m), [ON, AUTO]);
    m.cloud.clear();
    await m.scene(['RotationSpeed', 0], ['TargetAirPurifierState', 0]);
    assert.deepEqual(sent(m), [level(1)]);
  });

  test('AUTO beats the slider in any order', async () => {
    for (const pct of [0, 20, 60]) {
      const orders = permutations<[string, number]>([['RotationSpeed', pct], ['TargetAirPurifierState', 1], ['Active', 1]]);
      assert.equal(orders.length, 6);
      for (const order of orders) {
        const m = await off();
        await m.scene(...order);
        assert.deepEqual(sent(m), [ON, AUTO], order.join(' '));
        assert.equal(m.cached('TargetAirPurifierState'), 1);
        assert.equal(m.cached('RotationSpeed'), 50);
        m.close();
      }
    }
  });

  test('the slider beats MANUAL', async () => {
    const m = await off();
    await m.scene(['Active', 1], ['TargetAirPurifierState', 0], ['RotationSpeed', 20]);
    assert.deepEqual(sent(m), [ON, ['setPurifierMode', { mode: 'sleep' }]]);
    m.cloud.clear();
    await m.scene(['Active', 1], ['TargetAirPurifierState', 0], ['RotationSpeed', 75]);
    assert.deepEqual(sent(m), [ON, level(2)]);
    m.cloud.clear();
    await m.scene(['RotationSpeed', 100], ['TargetAirPurifierState', 0]);
    assert.deepEqual(sent(m), [level(3)]);
  });

  test('the slider powers on first and leaves auto directly', async () => {
    const m = await mount('Core300S', { status: { enabled: false, mode: 'auto' } });
    await m.set('RotationSpeed', 75);
    assert.deepEqual(sent(m), [ON, level(2)]);
    assert.equal(m.cached('TargetAirPurifierState'), 0);
    assert.equal(m.cached('Active'), 1);
  });

  test('MANUAL leaves sleep on Core200S and its aliases', async () => {
    for (const raw of [{}, { deviceType: 'LAP-C201S-AUSR', configModule: '' }]) {
      const m = await mount('Core200S', { raw, status: { mode: 'sleep', level: 2 } });
      assert.deepEqual(m.char('TargetAirPurifierState').props.validValues, [0]);
      await m.set('TargetAirPurifierState', 0);
      assert.deepEqual(sent(m), [level(2)]);
      assert.equal(m.state.mode, 'manual');
      assert.equal(m.cached('RotationSpeed'), 75);
    }
  });

  test('each driver chooses its own manual command', async () => {
    const e = await mount('LAP-C341S', { status: { workMode: 'auto', fanSpeedLevel: 1, manualSpeedLevel: 3 } });
    await e.set('TargetAirPurifierState', 0);
    assert.deepEqual(sent(e), [['setPurifierMode', { workMode: 'manual' }]]);
    assert.equal(e.cached('RotationSpeed'), 80);
    const p = await mount('LAP-P501S', { status: { workMode: 'odorShieldQuiet', fanSpeedLevel: 0, manualSpeedLevel: 3 } });
    assert.equal(await p.get('TargetAirPurifierState'), 1);
    await p.set('TargetAirPurifierState', 0);
    assert.equal(p.cloud.last.data.manualSpeedLevel, 3);
    await p.set('TargetAirPurifierState', 1);
    assert.deepEqual(p.cloud.last.data, { workMode: 'odorShieldQuiet' });
    const a = await mount('LV-PUR131S', { status: { mode: 'auto', level: 2 } });
    await a.set('TargetAirPurifierState', 0);
    assert.match(a.cloud.last.op, /airPurifierSpeedCtl$/);
    assert.equal(a.cloud.last.data.level, 2);
  });

  test('overlapping writes apply in order', async () => {
    const m = await mount('Core300S');
    m.cloud.delayMs = 10;
    const c = m.char('RotationSpeed');
    const writes = [c.handleSetRequest(50)];
    await tick(6);
    writes.push(c.handleSetRequest(75));
    await tick(6);
    writes.push(c.handleSetRequest(100));
    await Promise.all(writes);
    assert.equal(m.state.fanLevel, 3);
    assert.equal(m.cloud.commands[0].data.level, 1);
  });

  test('a failed power-on stops the batch', async () => {
    const m = await off();
    m.cloud.failCommands = 'network';
    await rejectsHap(m.scene(['Active', 1], ['RotationSpeed', 75]));
    assert.deepEqual(m.cloud.ops, ['setSwitch']);
    assert.equal(m.cached('Active'), 0);
  });

  test('a failed speed change keeps the previous mode', async () => {
    const m = await mount('Core300S', { status: { mode: 'auto' } });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('RotationSpeed', 100));
    assert.equal(await m.get('TargetAirPurifierState'), 1);
    await m.report();
    assert.equal(m.cached('TargetAirPurifierState'), 1);
    assert.match(m.log.text('warn'), /fan speed 3/);
    const e = await mount('EL551S');
    e.cloud.failCommands = CODES.rejected;
    await rejectsHap(e.set('RotationSpeed', 100));
    assert.equal(await e.get('RotationSpeed'), 40);
  });
});

describe('follow-up polls', () => {
  test('only when the driver leaves state unknown', async () => {
    // Every Core driver reports a status lag, so take it away to reach this path.
    class Prompt extends PurifierAccessory {
      protected override setup() { Object.defineProperty(this.device, 'statusLagSeconds', { value: 0 }); super.setup(); }
    }
    const m = await mount('Core300S', { status: { enabled: false, level: 0 }, using: Prompt });
    const polls = spyPolls(m);
    await m.set('Active', 1);
    assert.equal(polls.length, 1);
    await m.set('Active', 1);
    await m.set('RotationSpeed', 75);
    assert.equal(polls.length, 1);

    assert.deepEqual(polls, [3000]);

    const unknown = await mount('Core300S', { status: { enabled: false, mode: '' }, using: Prompt });
    const up = spyPolls(unknown);
    await unknown.set('Active', 1);
    assert.equal(up.length, 1, 'unknown mode');

    const r = await mount('LV-RH131S', { status: { mode: 'sleep', level: 4 } });
    const rp = spyPolls(r);
    await r.set('TargetAirPurifierState', 0);
    assert.deepEqual(r.cloud.last.data, { mode: 'manual' });
    assert.equal(rp.length, 1);
  });

  test('never early on devices with lagging status', async () => {
    for (const model of ['LAP-C341S', 'LAP-V201S', 'LAP-P501S']) {
      const m = await mount(model, { status: { powerSwitch: 0, fanSpeedLevel: 0, manualSpeedLevel: 0 } });
      const polls = spyPolls(m);
      await m.set('Active', 1);
      assert.equal(polls.length, 0, model);
    }
    for (const status of [{ enabled: false, level: 0 }, { enabled: false, mode: '' }]) {
      const m = await mount('Core300S', { status });
      const polls = spyPolls(m);
      await m.set('Active', 1);
      assert.equal(polls.length, 0, JSON.stringify(status));
    }
  });
});

describe('pet mode', () => {
  const pet = (on: boolean): [string, boolean, string] => ['On', on, 'pet-mode'];
  const mode = (workMode: string) => ['setPurifierMode', { workMode }];

  test('switch layout', async () => {
    const m = await mount('LAP-V201S');
    const s = m.svc('pet-mode');
    assert.equal(s.UUID, S.Switch.UUID);
    assert.equal(s.displayName, 'Pet Mode');
    assert.equal(await m.get('On', 'pet-mode'), false);
    const hidden = await mount('LAP-V201S', { config: { extras: { modes: false } } });
    assert.equal(hidden.find('pet-mode'), undefined);
  });

  test('on reports AUTO, off returns to auto', async () => {
    const m = await mount('LAP-V201S');
    await m.set(...pet(true));
    assert.deepEqual(sent(m), [mode('pet')]);
    assert.equal(await m.get('On', 'pet-mode'), true);
    assert.equal(m.cached('TargetAirPurifierState'), 1);
    await m.report();
    assert.equal(m.cached('On', 'pet-mode'), true, 'held against a stale read');
    m.cloud.clear();
    await m.set(...pet(false));
    assert.deepEqual(sent(m), [mode('auto')]);
    assert.equal(await m.get('On', 'pet-mode'), false);
  });

  test('off without auto returns to manual', async () => {
    const m = await mount('LAP-V201S', { status: { workMode: 'pet' }, using: variant({ modes: ['sleep', 'manual', 'pet'] }) });
    assert.equal(await m.get('TargetAirPurifierState'), 0);
    await m.set(...pet(false));
    assert.deepEqual(m.cloud.ops, ['setLevel']);
    assert.equal(m.state.mode, 'manual');
  });

  test('follows the slider and power', async () => {
    const m = await mount('LAP-V201S', { status: { workMode: 'pet' } });
    assert.equal(await m.get('On', 'pet-mode'), true);
    await m.set('RotationSpeed', 60);
    assert.equal(m.cached('On', 'pet-mode'), false);
    await m.set(...pet(true));
    await m.set('Active', 0);
    assert.equal(m.cached('On', 'pet-mode'), false);
    assert.equal(await m.get('On', 'pet-mode'), false);
  });

  test('powers on first', async () => {
    const m = await mount('LAP-V201S', { status: { powerSwitch: 0, workMode: 'pet' } });
    assert.equal(await m.get('On', 'pet-mode'), false);
    await m.set(...pet(false));
    assert.deepEqual(m.cloud.ops, [], 'off while powered off does nothing');
    await m.set(...pet(true));
    assert.deepEqual(sent(m), [['setSwitch', { powerSwitch: 1, switchIdx: 0 }], mode('pet')]);
  });

  test('off outside pet mode does nothing', async () => {
    const m = await mount('LAP-V201S');
    await m.set(...pet(false));
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(m.state.mode, 'manual');
  });

  test('in scenes', async () => {
    const m = await mount('LAP-V201S', { status: { powerSwitch: 0 } });
    await m.scene(['Active', 1], ['TargetAirPurifierState', 1], ['RotationSpeed', 40], pet(true));
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setPurifierMode']);
    assert.equal(m.state.mode, 'pet');

    m.cloud.clear();
    await m.scene(['RotationSpeed', 0], pet(true));
    assert.deepEqual(sent(m), [mode('pet')]);

    m.cloud.clear();
    await m.scene(pet(false), ['RotationSpeed', 100]);
    assert.deepEqual(m.cloud.ops, ['setLevel']);

    await m.set(...pet(true));
    m.cloud.clear();
    await m.scene(['Active', 1], pet(false));
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setPurifierMode']);
    assert.equal(m.state.mode, 'auto');

    m.cloud.clear();
    await m.scene(pet(true), ['Active', 0]);
    assert.deepEqual(sent(m), [['setSwitch', { powerSwitch: 0, switchIdx: 0 }]]);
    assert.equal(m.cached('On', 'pet-mode'), false);

    await m.set(...pet(true));
    m.cloud.clear();
    await m.scene(['RotationSpeed', 0], pet(false));
    assert.deepEqual(sent(m), [['setSwitch', { powerSwitch: 0, switchIdx: 0 }]]);
  });

  test('rejected', async () => {
    const m = await mount('LAP-V201S');
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set(...pet(true)));
    assert.equal(await m.get('On', 'pet-mode'), false);
    assert.equal(m.state.mode, 'manual');
  });
});

describe('child lock and filter', () => {
  test('child lock', async () => {
    const m = await mount('Core300S', { status: { child_lock: false } });
    assert.equal(await m.get('LockPhysicalControls'), 0);
    await m.set('LockPhysicalControls', 1);
    assert.deepEqual(sent(m), [['setChildLock', { child_lock: true }]]);
    assert.equal(m.state.childLock, true);
    await m.set('LockPhysicalControls', 0);
    assert.equal(m.state.childLock, false);
    await m.report({ child_lock: false });
    await m.report({ child_lock: true });
    assert.equal(m.cached('LockPhysicalControls'), 1);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('LockPhysicalControls', 0));
    assert.equal(m.state.childLock, true);
    assert.equal(await m.get('LockPhysicalControls'), 1);
    assert.match(m.log.text('warn'), /child lock/);
    m.patch({ childLock: null });
    assert.equal(await m.get('LockPhysicalControls'), 1);
    assert.equal((await mount('LV-PUR131S')).has('LockPhysicalControls'), false);
  });

  test('child lock applies alongside power off', async () => {
    const m = await mount('LAP-P501S');
    await m.scene(['LockPhysicalControls', 0], ['Active', 0]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setChildLock']);
    assert.deepEqual(m.cloud.last.data, { childLockAutoSwitch: 0, childLockAutoSwitchTime: 60, childLockSwitch: 0 });
  });

  test('filter thresholds', async () => {
    const m = await mount('Core300S');
    for (const [life, change, shown] of [[100, 0, 100], [10, 0, 10], [9, 1, 9], [0, 1, 0], [-5, 1, 0], [120, 0, 100]]) {
      await m.report({ filter_life: life });
      assert.equal(m.cached('FilterChangeIndication', 'filter'), change);
      assert.equal(await m.get('FilterLifeLevel', 'filter'), shown);
    }
    m.patch({ filterLife: 60 });
    m.patch({ filterLife: null });
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 60);
    assert.equal(await m.get('FilterChangeIndication', 'filter'), 0);
  });

  test('missing filter data raises no alert', async () => {
    const m = await mount('LV-PUR131S', { status: { filterLife: null } });
    assert.equal(m.state.filterLife, null);
    assert.equal(await m.get('FilterChangeIndication', 'filter'), 0);
    // With nothing known yet, the level sits at HAP's initial 0. Only the indication raises alerts.
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 0);
    await m.report({ filterLife: { change: false, useHour: 100, percent: 64 } });
    assert.equal(m.cached('FilterLifeLevel', 'filter'), 64);
    const r = await m.remount();
    assert.equal(r.state.filterLife, null);
    assert.equal(await r.get('FilterLifeLevel', 'filter'), 64, 'the last known level survives a restart');
    assert.equal(await r.get('FilterChangeIndication', 'filter'), 0);
  });

  test('Sprout Air reports filter life', async () => {
    const m = await mount('LAP-B851S-WUS');
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 72);
    await m.report({ filterLifePercent: 5 });
    assert.equal(m.cached('FilterChangeIndication', 'filter'), 1);
  });

  test('Eleva has a second, independent carbon filter', async () => {
    for (const model of ['LAP-C341S', 'LAP-C511S']) {
      const m = await mount(model, { status: { carbonFilterLifePercent: 3 } });
      const svc = m.svc('carbon-filter');
      assert.equal(svc.UUID, S.FilterMaintenance.UUID);
      assert.equal(svc.displayName, 'Carbon Filter');
      assert.deepEqual(m.primary.linkedServices.map((s) => s.subtype), ['filter', 'carbon-filter']);
      assert.equal(await m.get('FilterLifeLevel', 'carbon-filter'), 3);
      assert.equal(await m.get('FilterChangeIndication', 'carbon-filter'), 1);
      assert.equal(await m.get('FilterLifeLevel', 'filter'), 96);
      assert.equal(await m.get('FilterChangeIndication', 'filter'), 0);
      await m.report({ carbonFilterLifePercent: 100 });
      assert.equal(m.cached('FilterLifeLevel', 'carbon-filter'), 100);
      assert.equal(m.cached('FilterChangeIndication', 'carbon-filter'), 0);
      await m.report({ carbonFilterLifePercent: null });
      assert.equal(await m.get('FilterLifeLevel', 'carbon-filter'), 100, 'missing data keeps the last value');
    }
    const m = await mount('LAP-C341S', { config: { extras: { resetFilter: true } } });
    assert.equal(m.has('ResetFilterIndication', 'carbon-filter'), false);
    const r = await m.remount();
    assert.equal(r.describe(), 'AirPurifier, FilterMaintenance:filter, FilterMaintenance:carbon-filter');
    assert.equal(r.primary.linkedServices.length, 2);
    assert.equal((await mount('LAP-V201S')).find('carbon-filter'), undefined);
  });

  test('no filter services without the capabilities', async () => {
    class Bare extends PurifierAccessory {
      protected override setup() {
        const real = this.device.supports.bind(this.device);
        this.device.supports = (c: string) => !/filterLife/i.test(c) && real(c);
        super.setup();
      }
    }
    assert.equal((await mount('LAP-C341S', { using: Bare })).describe(), 'AirPurifier');
  });

  test('filter reset is opt-in', async () => {
    const config = { extras: { resetFilter: true } };
    const m = await mount('Core400S', { config });
    const polls = spyPolls(m);
    await m.set('ResetFilterIndication', 1, 'filter');
    assert.deepEqual(m.cloud.ops, ['resetFilter']);
    assert.equal(polls.length, 1);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('ResetFilterIndication', 1, 'filter'));
    const other = await mount('Core300S', { config });
    assert.equal(other.has('ResetFilterIndication', 'filter'), false);
  });
});

describe('availability', () => {
  test('offline devices report No Response', async () => {
    const m = await mount('LAP-V201S');
    m.cloud.failStatus = CODES.offline;
    await m.report();
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.get('RotationSpeed'));
    await rejectsHap(m.get('On', 'pet-mode'));
    await rejectsHap(m.set('Active', 0));
    assert.deepEqual(m.cloud.ops, []);
    m.cloud.failStatus = null;
    await m.report();
    assert.equal(await m.get('Active'), 1);
  });

  test('LV-PUR131S reporting offline', async () => {
    const m = await mount('LV-PUR131S', { status: { connectionStatus: 'offline' } });
    await rejectsHap(m.get('Active'));
  });
});

describe('migration from 1.x', () => {
  function legacy(build: (a: any, s: any) => void): Json {
    const a: any = newAccessory('Old', hap.uuid.generate('old'));
    a.context.device = { deviceName: 'Old', deviceStatus: 'on' };
    const s = a.addService(S.AirPurifier);
    s.setPrimaryService(true);
    s.getCharacteristic(C.TargetAirPurifierState).setProps({ validValues: [0, 1] });
    s.getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 33.33 });
    s.getCharacteristic(C.Name).updateValue('Old');
    build(a, s);
    return serialize(a);
  }
  const inlineFilter = (s: any) => {
    s.addOptionalCharacteristic(C.FilterChangeIndication);
    s.addOptionalCharacteristic(C.FilterLifeLevel);
    s.getCharacteristic(C.FilterChangeIndication);
    s.getCharacteristic(C.FilterLifeLevel).setProps({ minValue: 0, maxValue: 100, minStep: 1 });
  };

  test('filter moves to a linked service and stale controls go', async () => {
    const cached = legacy((a, s) => {
      inlineFilter(s);
      s.getCharacteristic(C.LockPhysicalControls);
      a.addService(S.Switch, 'Pet Mode', 'pet-mode');
      a.addService(S.AirQualitySensor);
    });
    const m = await mount('LV-PUR131S', { cached });
    assert.equal(m.describe(), 'AirPurifier, FilterMaintenance:filter');
    assert.equal(m.has('FilterLifeLevel'), false);
    assert.equal(m.has('FilterChangeIndication'), false);
    assert.equal(m.has('LockPhysicalControls'), false);
    assert.equal(m.char('RotationSpeed').props.minStep, 25);
    await m.set('RotationSpeed', 100);
    assert.equal(await m.get('RotationSpeed'), 100);
  });

  test('Core200S loses the AUTO option', async () => {
    const m = await mount('Core200S', { cached: legacy((_a, s) => { inlineFilter(s); s.getCharacteristic(C.TargetAirPurifierState).updateValue(1); }) });
    assert.deepEqual(m.char('TargetAirPurifierState').props.validValues, [0]);
    assert.equal(await m.get('TargetAirPurifierState'), 0);
  });

  test('existing pet switch and filter service are kept', async () => {
    const cached = legacy((a, s) => {
      s.getCharacteristic(C.LockPhysicalControls);
      const f = a.addService(S.FilterMaintenance, 'Filter', 'filter');
      f.getCharacteristic(C.FilterLifeLevel);
      s.addLinkedService(f);
      a.addService(S.Switch, 'Pet Mode', 'pet-mode');
    });
    const m = await mount('LAP-V201S', { cached });
    assert.equal(m.describe(), 'AirPurifier, FilterMaintenance:filter, Switch:pet-mode');
    assert.equal(m.primary.linkedServices.length, 1);
    assert.doesNotMatch(m.log.text('debug'), /Removing/);
    await m.set('On', true, 'pet-mode');
    assert.equal(m.state.mode, 'pet');
  });

  test('an adopted filter service stays the main one beside the carbon filter', async () => {
    const cached = legacy((a) => { a.addService(S.FilterMaintenance).getCharacteristic(C.FilterLifeLevel).updateValue(42); });
    const m = await mount('LAP-C341S', { cached, status: { carbonFilterLifePercent: null } });
    const [main, carbon] = m.services.filter((s) => s.UUID === S.FilterMaintenance.UUID);
    assert.equal(m.services.length, 3, m.describe());
    assert.equal(carbon.subtype, 'carbon-filter');
    assert.equal(await m.get('FilterLifeLevel', main), 96);
    assert.equal(await m.get('FilterLifeLevel', carbon), 0, 'the cached main filter level is not reused');
    assert.doesNotMatch(m.log.text('debug'), /Removing/);
  });

  test('an old embedded sensor is adopted when embedding', async () => {
    const cached = legacy((a) => { a.addService(S.AirQualitySensor); a.addService(S.FilterMaintenance); });
    const m = await mount('Core300S', { cached, config: { separateAirQuality: false } });
    assert.equal(m.services.filter((s) => s.UUID === S.AirQualitySensor.UUID).length, 1);
    assert.equal(m.services.filter((s) => s.UUID === S.FilterMaintenance.UUID).length, 1);
    assert.doesNotMatch(m.log.text('debug'), /Removing/);
    assert.equal(await m.get('AirQuality', 'AirQualitySensor'), 2);
  });
});
