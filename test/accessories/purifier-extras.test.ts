import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PurifierAccessory } from '../../src/accessories/purifier';
import { CODES, type Json, type Mounted, S, mount, rejectsHap } from '../helpers/harness';

const only = (extra: string) => ({ extras: { [extra]: true } });
const sent = (m: Mounted) => m.cloud.commands.map((c) => [c.op, c.data]);
const spyPolls = (m: Mounted) => {
  const polls: number[] = [];
  m.link.pollLater = (ms: number) => { polls.push(ms); };
  return polls;
};
function variant(fields: Json) {
  return class extends PurifierAccessory {
    protected override setup() { Object.assign(this.device, fields); super.setup(); }
  };
}

describe('display', () => {
  test('opt-in and backed by the display setting', async () => {
    assert.equal((await mount('Core300S')).find('display'), undefined);
    const m = await mount('Core300S', { config: only('display') });
    assert.equal(await m.get('On', 'display'), true);
    await m.set('On', false, 'display');
    assert.deepEqual(sent(m), [['setDisplay', { state: false }]]);
    assert.equal(m.state.displayStatus, 'on');
    assert.equal(await m.get('On', 'display'), false);
    m.patch({ displaySetStatus: null });
    assert.equal(await m.get('On', 'display'), true, 'falls back to the lit state');
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, 'display'));
  });

  test('keeps the Vital Pet schedule', async () => {
    const m = await mount('LAP-P501S', { config: only('display'), status: { screenSwitch: 0, screenPreference: { screenOnType: 2, screenStartTime: 100, screenEndTime: 200 } } });
    await m.set('On', true, 'display');
    assert.deepEqual(m.cloud.last.data, { screenEndTime: 200, screenOnType: 2, screenStartTime: 100, screenSwitch: 1 });
  });

  describe('refused by the purifier', () => {
    const config = only('display');
    const OFF = 11005000, UNSUPPORTED = 11017000, ASLEEP = 11018000;
    const refusal = (code: number) => ({ traceId: '1', code: 0, msg: 'request success', result: { traceId: '1', code } });
    const refuse = (m: Mounted, code: number) => { m.cloud.handler = (c) => (c.op === 'setDisplay' ? refusal(code) : undefined); };
    const running = { powerSwitch: 1, workMode: 'manual', fanSpeedLevel: 2, manualSpeedLevel: 2, screenSwitch: 1, lightDetectionSwitch: 0 };

    test('a scene that turns the purifier off still succeeds', async () => {
      const m = await mount('Core300S', { config });
      refuse(m, OFF);
      await m.scene(['Active', 0], ['On', false, 'display']);
      assert.deepEqual(m.cloud.ops, ['setSwitch', 'setDisplay']);
      assert.equal(m.cached('Active'), 0);
      assert.equal(m.state.displaySetStatus, 'on');
      assert.equal(m.cached('On', 'display'), true, 'the switch shows the unchanged setting');
      assert.equal(m.log.text('warn'), '');
      assert.match(m.log.text('debug'), /Display change ignored \[11005000\]/);
    });

    test('a scene that selects sleep still succeeds', async () => {
      const m = await mount('LAP-C511S', { config, status: running });
      refuse(m, ASLEEP);
      await m.scene(['Active', 1], ['RotationSpeed', 20], ['TargetAirPurifierState', 0], ['On', false, 'display']);
      assert.deepEqual(m.cloud.ops, ['setSwitch', 'setPurifierMode', 'setDisplay']);
      assert.equal(m.state.mode, 'sleep');
      assert.equal(m.cached('RotationSpeed'), 20);
      assert.equal(await m.get('On', 'display'), true);
      assert.equal(m.link.isSettling, true);
      assert.equal(m.log.text('warn'), '');
    });

    test('is ignored while off or asleep, whatever the code', async () => {
      for (const status of [{ powerSwitch: 0 }, { workMode: 'sleep' }, { workMode: 'sleep', lightDetectionSwitch: 1 }]) {
        for (const code of [ASLEEP, UNSUPPORTED, CODES.rejected]) {
          const m = await mount('LAP-V102S', { config, status: { ...running, ...status } });
          refuse(m, code);
          await m.set('On', false, 'display');
          assert.deepEqual(m.cloud.ops, ['setDisplay']);
          assert.equal(m.cached('On', 'display'), true);
          assert.equal(m.link.isSettling, false, 'nothing to hold');
          assert.equal(m.log.text('warn'), '');
        }
      }
    });

    test('is ignored when the purifier turns out to be off', async () => {
      const m = await mount('Core300S', { config });
      refuse(m, OFF);
      await m.set('On', false, 'display');
      assert.equal(m.cached('On', 'display'), true);
      assert.equal(m.log.text('warn'), '');
    });

    test('fails in any other running state', async () => {
      for (const workMode of ['manual', 'auto', 'pet']) {
        const m = await mount('LAP-V201S', { config, status: { ...running, workMode } });
        refuse(m, ASLEEP);
        await rejectsHap(m.set('On', false, 'display'));
        assert.match(m.log.text('warn'), /Failed to set display.*11018000/);
      }
      const m = await mount('LAP-C511S', { config, status: { ...running, workMode: 'sleep' } });
      refuse(m, ASLEEP);
      await rejectsHap(m.scene(['RotationSpeed', 80], ['On', false, 'display']));
      assert.equal(m.state.mode, 'manual', 'judged by the state the scene leaves');
    });

    test('other failures are reported while off or asleep', async () => {
      for (const status of [{ enabled: false }, { mode: 'sleep' }]) {
        for (const failure of [CODES.rejected, CODES.server, OFF, 'network'] as const) {
          const m = await mount('Core300S', { config, status });
          m.cloud.failCommands = failure;
          await rejectsHap(m.set('On', false, 'display'));
          assert.match(m.log.text('warn'), /Failed to set display/);
        }
      }
    });

    test('an earlier refusal does not excuse a command the driver declined', async () => {
      const m = await mount('LAP-P501S', { config, status: { powerSwitch: 0, screenSwitch: 0 } });
      refuse(m, OFF);
      await m.set('On', false, 'display');
      m.patch({ displayOnType: null });
      m.cloud.clear();
      await rejectsHap(m.set('On', true, 'display'));
      assert.deepEqual(m.cloud.ops, []);
    });

    test('explains that light detection is in control', async () => {
      const m = await mount('LAP-V102S', { config: { extras: { display: true, settings: true } }, status: { ...running, lightDetectionSwitch: 1 } });
      refuse(m, UNSUPPORTED);
      await rejectsHap(m.set('On', false, 'display'));
      assert.deepEqual(m.log.lines.filter((l) => l.level === 'warn').map((l) => l.msg),
        ['Failed to set display: light detection controls the display. Turn light detection off to change it [11017000]']);
      assert.equal(m.cached('On', 'display'), true);
      m.cloud.handler = null;
      await m.set('On', false, 'light-detection');
      await m.set('On', false, 'display');
      assert.deepEqual(sent(m).slice(1), [['setLightDetection', { lightDetectionSwitch: 0 }], ['setDisplay', { screenSwitch: 0 }]]);
      assert.equal(m.cached('On', 'display'), false);
    });

    test('blames light detection only for its own refusal', async () => {
      const cases: [string, Json, number][] = [
        ['LAP-V102S', { ...running, lightDetectionSwitch: 0 }, UNSUPPORTED],
        ['LAP-V102S', { ...running, lightDetectionSwitch: 1 }, CODES.rejected],
        ['Core300S', {}, UNSUPPORTED],
      ];
      for (const [model, status, code] of cases) {
        const m = await mount(model, { config, status });
        if (model === 'Core300S') m.patch({ lightDetectionSwitch: 'on' });
        refuse(m, code);
        await rejectsHap(m.set('On', false, 'display'));
        assert.match(m.log.text('warn'), new RegExp(`Failed to set display.*${code}`));
        assert.doesNotMatch(m.log.text(), /light detection/);
      }
    });
  });
});

describe('timer', () => {
  test('arms after power-on in a scene', async () => {
    const m = await mount('Core300S', { config: only('timer'), status: { enabled: false } });
    await m.scene(['On', true, 'timer'], ['Active', 1]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'addTimer']);
    assert.deepEqual(m.cloud.last.data, { action: 'off', total: 3600 });
    assert.equal(await m.get('On', 'timer'), true);
    await m.set('On', false, 'timer');
    assert.equal(m.cloud.last.op, 'delTimer');
    assert.equal(m.state.timer, null);
  });

  test('V2 timer and unsupported models', async () => {
    const m = await mount('LAP-V201S', { config: only('timer') });
    await m.set('SetDuration', 600, 'timer');
    await m.set('On', true, 'timer');
    assert.equal(m.cloud.last.op, 'addTimerV2');
    assert.equal(m.cloud.last.data.total, 600);
    assert.equal((await mount('LV-PUR131S', { config: only('timer') })).find('timer'), undefined);
  });
});

describe('night light', () => {
  const L = 'night-light';
  const config = only('nightlight');
  const nl = (v: string) => ['setNightLight', { night_light: v }];

  test('only where controllable', async () => {
    assert.equal((await mount('Core200S')).find(L), undefined);
    assert.equal((await mount('Core300S', { config })).find(L), undefined);
    assert.equal((await mount('LAP-B851S-WUS', { config })).find(L), undefined);
    assert.equal((await mount('Core200S', { config })).svc(L).UUID, S.Lightbulb.UUID);
  });

  test('reads on, dim and off', async () => {
    const m = await mount('Core200S', { config });
    for (const [s, on, b] of [['on', true, 100], ['dim', true, 50], ['off', false, 0]] as const) {
      await m.report({ night_light: s });
      assert.equal(await m.get('On', L), on);
      assert.equal(await m.get('Brightness', L), b);
    }
    await m.report({ night_light: 'dim' });
    m.patch({ nightlightStatus: 'unknown' });
    assert.equal(await m.get('On', L), true);
    assert.equal(await m.get('Brightness', L), 50);
  });

  test('writes', async () => {
    const m = await mount('Core200S', { config });
    const check = async (want: string) => { assert.deepEqual(sent(m), [nl(want)]); assert.equal(m.state.nightlightStatus, want); m.cloud.clear(); };
    await m.set('On', false, L); await check('off');
    await m.set('On', true, L); await check('on');
    await m.set('Brightness', 30, L); await check('dim');
    await m.set('On', true, L); await check('dim');
    await m.set('Brightness', 80, L); await check('on');
    await m.set('Brightness', 0, L); await check('off');
    await m.scene(['On', true, L], ['Brightness', 50, L]); await check('dim');
    await m.scene(['Brightness', 100, L], ['On', false, L]); await check('off');
    await m.scene(['Brightness', 0, L], ['On', true, L]); await check('on');
  });

  test('independent of purifier power', async () => {
    const m = await mount('Core200S', { config });
    await m.scene(['Active', 0], ['On', false, L]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setNightLight']);
    m.cloud.clear();
    m.cloud.handler = (c) => (c.op === 'setSwitch' ? { code: CODES.rejected, msg: 'no', result: null } : undefined);
    await rejectsHap(m.scene(['Active', 1], ['On', true, L]));
    assert.equal(m.state.nightlightStatus, 'on');
    assert.equal(m.device.isOn, false);
    m.cloud.handler = null;
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, L));
    assert.equal(await m.get('On', L), true);
  });

  test('no brightness without a dim mode', async () => {
    const m = await mount('Core200S', { config, using: variant({ nightlightModes: ['on', 'off'] }) });
    assert.equal(m.has('Brightness', L), false);
  });
});

describe('auto preferences', () => {
  const config = only('autoPreference');
  const core = (type: string, room_size: number) => ({ configuration: { display: true, display_forever: true, auto_preference: { type, room_size } } });
  const states = (m: Mounted) => Promise.all(['default', 'efficient', 'quiet'].map((p) => m.get('On', `auto-${p}`)));

  test('one switch per preference', async () => {
    const m = await mount('Core300S', { config });
    assert.equal(m.svc('auto-efficient').displayName, 'Auto Efficient');
    assert.deepEqual(await states(m), [true, false, false]);
    assert.equal((await mount('Core200S', { config })).find('auto-default'), undefined);
    assert.equal((await mount('Core300S')).find('auto-default'), undefined);
    assert.equal((await mount('EL551S', { config })).describe(), 'AirPurifier, FilterMaintenance:filter', 'Everest Air has other preferences');
  });

  test('efficient uses the driver default when no room size is known', async () => {
    const m = await mount('Core300S', { config });
    await m.set('On', true, 'auto-efficient');
    assert.deepEqual(sent(m), [['setAutoPreference', { type: 'efficient', room_size: 800 }]]);
    assert.deepEqual(await states(m), [false, true, false]);
    assert.equal(m.state.mode, 'manual');
    const v = await mount('LAP-V201S', { config });
    await v.set('On', true, 'auto-efficient');
    assert.deepEqual(v.cloud.last.data, { autoPreferenceType: 'efficient', roomSize: 600 });
  });

  const pref = (autoPreferenceType: string, roomSize: number) => ({ autoPreference: { autoPreferenceType, roomSize } });
  const saved = (m: Mounted) => m.accessory.context.saved?.autoRoomSize;

  test('keeps the room size the device reports', async () => {
    const m = await mount('LAP-V102S', { config, status: pref('default', 450) });
    await m.set('On', true, 'auto-efficient');
    assert.deepEqual(m.cloud.last.data, { autoPreferenceType: 'efficient', roomSize: 450 });
    await m.report(pref('efficient', 350));
    await m.set('On', true, 'auto-quiet');
    assert.deepEqual(m.cloud.last.data, { autoPreferenceType: 'quiet', roomSize: 350 });
    await m.report(pref('quiet', 0));
    const r = await m.remount({ status: pref('quiet', 0) });
    await r.set('On', true, 'auto-efficient');
    assert.deepEqual(r.cloud.last.data, { autoPreferenceType: 'efficient', roomSize: 350 });
  });

  test('remembers a room size seen only in a poll', async () => {
    const m = await mount('LAP-V201S', { config });
    assert.equal(saved(m), undefined);
    await m.report(pref('efficient', 320));
    assert.equal(saved(m), 320);
    assert.equal(m.persisted.length, 1);
    await m.report(pref('quiet', 0));
    await m.set('On', true, 'auto-efficient');
    assert.deepEqual(m.cloud.last.data, { autoPreferenceType: 'efficient', roomSize: 320 });
  });

  test('remembers a room size used before any poll saw it', async () => {
    const m = await mount('LAP-V201S', { config, status: pref('default', 280) });
    assert.equal(saved(m), undefined);
    await m.set('On', true, 'auto-efficient');
    await m.set('On', true, 'auto-quiet');
    assert.equal(saved(m), 280);
    await m.report(pref('quiet', 0));
    await m.set('On', true, 'auto-efficient');
    assert.deepEqual(m.cloud.last.data, { autoPreferenceType: 'efficient', roomSize: 280 });
  });

  test('remembers room sizes from efficient only', async () => {
    const m = await mount('LAP-V201S', { config, status: pref('efficient', 320) });
    await m.report(pref('default', 100));
    await m.set('On', true, 'auto-quiet');
    assert.equal(saved(m), 320);
    await m.report(pref('quiet', 0));
    await m.set('On', true, 'auto-efficient');
    assert.equal(m.cloud.last.data.roomSize, 320);
  });

  test('a reported room size wins over a remembered one', async () => {
    const m = await mount('LAP-V201S', { config, status: pref('efficient', 320) });
    await m.report(pref('quiet', 410));
    await m.set('On', true, 'auto-efficient');
    assert.equal(m.cloud.last.data.roomSize, 410);
  });

  test('ignores an unusable remembered room size', async () => {
    const m = await mount('LAP-V201S', { config });
    m.accessory.context.saved = { autoRoomSize: -5 };
    await m.set('On', true, 'auto-efficient');
    assert.equal(m.cloud.last.data.roomSize, 600);
  });

  test('switching off returns to default', async () => {
    const m = await mount('Core300S', { config, status: core('quiet', 0) });
    await m.set('On', false, 'auto-efficient');
    assert.deepEqual(m.cloud.ops, []);
    await m.set('On', false, 'auto-quiet');
    assert.equal(m.cloud.last.data.type, 'default');
    m.cloud.clear();
    await m.set('On', false, 'auto-default');
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(m.cached('On', 'auto-default'), true);
  });

  test('a scene sends one command', async () => {
    const m = await mount('Core300S', { config, status: core('quiet', 0) });
    await m.scene(['On', false, 'auto-quiet'], ['On', true, 'auto-efficient'], ['On', false, 'auto-default'], ['TargetAirPurifierState', 1]);
    assert.deepEqual(m.cloud.ops, ['setPurifierMode', 'setAutoPreference']);
    assert.equal(m.state.autoPreferenceType, 'efficient');
    m.cloud.clear();
    await m.scene(['On', true, 'auto-quiet'], ['On', true, 'auto-default']);
    assert.deepEqual(m.cloud.commands.map((c) => c.data.type), ['quiet'], 'the last listed preference wins');
  });

  test('unknown and rejected', async () => {
    const m = await mount('Core300S', { config, status: core('quiet', 0) });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', true, 'auto-efficient'));
    assert.deepEqual(await states(m), [false, false, true]);
    m.patch({ autoPreferenceType: null });
    assert.deepEqual(await states(m), [false, false, true]);
  });
});

describe('auto mode types', () => {
  const config = only('autoPreference');
  const Q = 'auto-odor-shield-quiet', B = 'auto-odor-shield-balanced', P = 'auto-odor-shield-performance';
  const states = (m: Mounted) => Promise.all([Q, B, P].map((s) => m.get('On', s)));

  test('selecting a type enters auto', async () => {
    const m = await mount('LAP-P501S', { config, status: { powerSwitch: 0 } });
    assert.deepEqual([Q, B, P].map((s) => m.svc(s).displayName), ['Auto Quiet', 'Auto Balanced', 'Auto Performance']);
    assert.deepEqual(await states(m), [false, false, false]);
    await m.set('On', true, P);
    assert.deepEqual(sent(m), [['setSwitch', { powerSwitch: 1, switchIdx: 0 }], ['setPurifierMode', { workMode: 'odorShieldPerformance' }]]);
    assert.deepEqual(await states(m), [false, false, true]);
    assert.equal(m.cached('TargetAirPurifierState'), 1);
    await m.report();
    assert.deepEqual(await states(m), [false, false, true], 'held against a stale read');
    await m.report({ powerSwitch: 1, workMode: 'odorShieldPerformance' });
    await m.report({ workMode: 'odorShieldQuiet' });
    assert.deepEqual(await states(m), [true, false, false]);
    await m.report({ powerSwitch: 0 });
    assert.deepEqual(await states(m), [false, false, false]);
  });

  test('switching off the active type goes to manual', async () => {
    const m = await mount('LAP-P201S', { config, status: { workMode: 'odorShieldBalanced' } });
    await m.set('On', false, Q);
    assert.deepEqual(m.cloud.ops, []);
    await m.set('On', false, B);
    assert.deepEqual(m.cloud.ops, ['setLevel']);
    assert.equal(m.state.mode, 'manual');
    assert.equal(m.state.autoModeType, 'odorShieldBalanced');
    assert.deepEqual(await states(m), [false, false, false], 'no type is active outside auto');
    m.cloud.clear();
    await m.set('On', false, B);
    assert.deepEqual(m.cloud.ops, [], 'switching off outside auto does nothing');
    await m.report({ workMode: 'sleep' });
    assert.deepEqual(await states(m), [false, false, false]);
    await m.set('On', false, B);
    assert.deepEqual(m.cloud.ops, []);
    await m.set('TargetAirPurifierState', 1);
    assert.deepEqual(await states(m), [false, true, false]);
  });

  test('in scenes', async () => {
    const m = await mount('LAP-P501S', { config });
    await m.scene(['Active', 1], ['TargetAirPurifierState', 1], ['RotationSpeed', 50], ['On', false, B], ['On', true, Q]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setPurifierMode']);
    assert.equal(m.state.autoModeType, 'odorShieldQuiet');
    m.cloud.clear();
    await m.scene(['RotationSpeed', 0], ['On', true, B]);
    assert.deepEqual(sent(m), [['setPurifierMode', { workMode: 'odorShieldBalanced' }]]);
    m.cloud.clear();
    await m.scene(['On', true, P], ['On', true, Q]);
    assert.deepEqual(sent(m), [['setPurifierMode', { workMode: 'odorShieldPerformance' }]], 'the last listed type wins');
    await m.set('On', true, B);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', true, P));
    assert.deepEqual(await states(m), [false, true, false]);
  });
});

describe('settings', () => {
  const config = only('settings');
  const clean = (autoCleanState: number, autoCleanRemainTime: number) =>
    ({ autoCleanPreference: { autoCleanState, autoCleanRemainTime, autoCleanTotalTime: 720 } });

  for (const model of ['LAP-V102S', 'LAP-V201S']) {
    test(`${model} light detection`, async () => {
      const m = await mount(model, { config });
      assert.equal(m.svc('light-detection').displayName, 'Light Detection');
      assert.equal(await m.get('On', 'light-detection'), false);
      await m.set('On', true, 'light-detection');
      assert.deepEqual(sent(m), [['setLightDetection', { lightDetectionSwitch: 1 }]]);
      assert.equal(m.state.lightDetectionSwitch, 'on');
      m.patch({ lightDetectionSwitch: 'unknown' });
      assert.equal(await m.get('On', 'light-detection'), true);
    });
  }

  test('no light detection on models without it', async () => {
    for (const model of ['LAP-P201S', 'LAP-B851S-WUS', 'Core300S']) assert.equal((await mount(model, { config })).find('light-detection'), undefined, model);
  });

  test('buzzer is on while beeping', async () => {
    const m = await mount('LAP-P201S', { config });
    assert.equal(await m.get('On', 'buzzer'), true);
    await m.set('On', false, 'buzzer');
    assert.deepEqual(sent(m), [['setBuzzer', { buzzerSwitch: 1 }]]);
    assert.equal(m.find('auto-clean'), undefined);
  });

  test('quiet period', async () => {
    const m = await mount('LAP-C341S', { config });
    await m.set('On', true, 'quiet-period');
    assert.deepEqual(sent(m), [['setQuietPeriod', { quietPeriodSwitch: 1, modeIdx: 0 }]]);
    assert.equal(await m.get('On', 'quiet-period'), true);
    m.patch({ quietPeriodMode: null });
    await rejectsHap(m.set('On', false, 'quiet-period'));
    assert.equal(m.state.quietPeriodSwitch, true);
    m.patch({ quietPeriodSwitch: null });
    assert.equal(await m.get('On', 'quiet-period'), true, 'unknown keeps the last value');
  });

  test('auto clean', async () => {
    const m = await mount('LAP-P501S', { config });
    const polls = spyPolls(m);
    await m.set('On', true, 'auto-clean');
    assert.deepEqual(sent(m), [['setAutoClean', { autoCleanState: 1 }]]);
    assert.equal(await m.get('On', 'auto-clean'), true);
    await m.report();
    assert.equal(m.cached('On', 'auto-clean'), true, 'held against a stale read');

    await m.report(clean(1, 700));
    await m.set('RotationSpeed', 75);
    await m.set('Active', 0);
    assert.deepEqual(polls, [], 'an early poll would only return stale status');

    await m.set('On', false, 'auto-clean');
    assert.deepEqual(m.cloud.last.data, { autoCleanState: 2 });
    assert.equal(await m.get('On', 'auto-clean'), false);
    await m.report();
    assert.equal(m.cached('On', 'auto-clean'), false);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', true, 'auto-clean'));
    assert.equal(m.state.autoCleanStatus, false);
  });

  test('auto clean is read again when the run should be over', async () => {
    const m = await mount('LAP-P501S', { config });
    const polls = spyPolls(m);
    const h = m.handler as any;
    const timers = new Map<string, [number, () => void]>();
    const real = { later: h.later.bind(h), cancel: h.cancel.bind(h) };
    h.later = (key: string, ms: number, fn: () => void) => { if (key === 'auto-clean') timers.set(key, [ms, fn]); else real.later(key, ms, fn); };
    h.cancel = (key: string) => { timers.delete(key); real.cancel(key); };

    await m.report(clean(1, 700));
    assert.equal(timers.get('auto-clean')![0], 705000);
    timers.get('auto-clean')![1]();
    assert.deepEqual(polls, [0]);

    await m.report(clean(0, 300));
    assert.equal(timers.size, 0, 'a finished run needs no read');
    await m.report(clean(1, 300));
    await m.report(clean(1, 0));
    assert.equal(timers.size, 0);

    await m.report(clean(1, 300));
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, 'auto-clean'));
    assert.equal(timers.size, 1, 'a refused stop leaves the run going');
    m.cloud.failCommands = null;
    await m.set('On', false, 'auto-clean');
    assert.equal(timers.size, 0);
  });

  test('unknown auto clean state keeps the last value', async () => {
    const m = await mount('LAP-P501S', { config, status: clean(1, 300) });
    m.patch({ autoCleanStatus: null });
    assert.equal(await m.get('On', 'auto-clean'), true);
  });
});
