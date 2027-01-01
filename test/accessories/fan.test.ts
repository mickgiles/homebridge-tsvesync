import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory, Service } from 'homebridge';
import type { VeSyncFanBase } from 'tsvesync';
import { accessoriesFor } from '../../src/accessories';
import type { AccessoryHost } from '../../src/accessories/base';
import { FanAccessory } from '../../src/accessories/fan';
import type { DeviceLink } from '../../src/link';
import { C, CODES, type Json, type MountOptions, type Mounted, S, hap, models, mount, newAccessory, rejectsHap, serialize, testConfig, tick } from '../helpers/harness';

const TOWER = 'LTF-F422S';
const PEDESTAL = 'LPF-R423S';
const CW = C.RotationDirection.CLOCKWISE;
const CCW = C.RotationDirection.COUNTER_CLOCKWISE;

type M = Mounted<VeSyncFanBase>;
const tower = (status: Json = {}, opts: MountOptions = {}): Promise<M> =>
  mount<VeSyncFanBase>(TOWER, { status: { temperature: 780, manualSpeedLevel: 3, fanSpeedLevel: 3, oscillationSwitch: 0, oscillationState: 0, ...status }, ...opts });
const pedestal = (status: Json = {}, opts: MountOptions = {}): Promise<M> =>
  mount<VeSyncFanBase>(PEDESTAL, { status: { fanSpeedLevel: 3, horizontalOscillationState: 0, verticalOscillationState: 0, ...status }, ...opts });

const wire = (m: M) => m.cloud.commands.map((c) => [c.op, c.data]);
const temperature = async (m: M) => Number((await m.get('CurrentTemperature', 'temperature')).toFixed(1));
const power = (on: number) => ['setSwitch', { powerSwitch: on, switchIdx: 0 }];
const mode = (workMode: string) => ['setTowerFanMode', { workMode }];
const pmode = (workMode: string) => ['setFanMode', { workMode }];
const level = (manualSpeedLevel: number) => ['setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel }];
const swing = (on: number) => ['setOscillationSwitch', { oscillationSwitch: on }];
const horizontal = (on: number) => ['setOscillationStatus', { horizontalOscillationState: on, actType: 'default' }];
const vertical = (on: number) => ['setOscillationStatus', { verticalOscillationState: on, actType: 'default' }];

const snapshot = (m: M) => ({ ...m.state.toJSON(), lastUpdateTs: 0, timer: m.state.timer?.timerDuration ?? null });
const layout = (m: M) => m.services.map((s) => `${s.constructor.name}:${s.subtype ?? ''}:${s.isPrimaryService}:${s.characteristics.map((c) => c.UUID).sort().join()}`);

function followUps(m: M): number[] {
  const calls: number[] = [];
  m.link.pollLater = (ms: number) => { calls.push(ms); };
  return calls;
}

/** Mount a fan whose driver differs from the real one. */
function variant(model: string, change: (d: any) => void, opts: MountOptions = {}): Promise<M> {
  class Variant extends FanAccessory {
    constructor(host: AccessoryHost, a: PlatformAccessory, link: DeviceLink<VeSyncFanBase>) {
      change(link.device);
      super(host, a, link);
    }
  }
  return mount<VeSyncFanBase>(model, { ...opts, using: Variant });
}

function sample(c: Characteristic): any {
  const p = c.props;
  if (p.format === 'bool') return !c.value;
  if (p.validValues?.length) return p.validValues.find((v) => v !== c.value) ?? p.validValues[0];
  return Math.round(((p.minValue ?? 0) + (p.maxValue ?? 100)) / 2);
}

describe('fan family', () => {
  test('has models', () => assert.ok(models('fan').length >= 2));
  for (const model of models('fan')) {
    for (const extras of [false, true]) {
      test(`${model} works end to end${extras ? ' with extras' : ''}`, async () => {
        const m = await mount<VeSyncFanBase>(model, extras ? { config: { extras: true } } : {});
        assert.ok(m.handler instanceof FanAccessory);
        assert.equal(m.primary.UUID, S.Fanv2.UUID);
        assert.ok(m.primary.isPrimaryService);
        assert.equal(accessoriesFor(m.device, hap, testConfig())[0].category, hap.Categories.FAN);
        const all = m.services.flatMap((s: Service) => s.characteristics.map((c) => ({ s, c, perms: c.props.perms as string[] })));
        for (const { c, perms } of all) if (perms.includes('pr')) assert.notEqual(await c.handleGetRequest(), null);
        const writable = all.filter(({ perms }) => perms.includes('pw')).reverse();
        for (const { c } of writable) {
          await c.handleSetRequest(sample(c));
          await tick();
        }
        assert.ok(m.cloud.commands.length >= writable.length - 1, m.cloud.ops.join());
        assert.equal(m.log.text('warn'), '');
        const before = layout(m);
        const r = await m.remount();
        assert.deepEqual(layout(r), before);
      });
    }
  }
});

describe('tower fan', () => {
  for (const deviceType of ['LTF-F422S-WUS', 'LTF-F422S-WUSR', 'LTF-F422S-KEU', 'LTF-F422S-WJP', 'LTF-F422_WJP']) {
    test(`${deviceType} keeps the 1.x layout without the timer`, async () => {
      const m = await tower({}, { raw: { deviceType } });
      assert.equal(m.describe(), 'Fanv2, Switch:fan-mode, Switch:auto-mode, Switch:sleep-mode, Switch:display, TemperatureSensor:temperature');
      assert.ok(m.primary.isPrimaryService);
      assert.equal(m.services.filter((s) => s.isPrimaryService).length, 1);
      assert.deepEqual(m.services.slice(1).map((s) => s.displayName), ['Turbo Mode', 'Auto Mode', 'Sleep Mode', 'Display', 'Temperature']);
      for (const c of ['Active', 'CurrentFanState', 'RotationSpeed', 'SwingMode', 'RotationDirection']) assert.ok(m.has(c), c);
      assert.equal(m.has('LockPhysicalControls'), false);
      const p = m.char('RotationSpeed').props;
      assert.deepEqual([p.minValue, p.maxValue, p.minStep], [0, 100, 1]);
    });
  }

  test('power', async () => {
    const m = await tower();
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get('CurrentFanState'), C.CurrentFanState.BLOWING_AIR);
    await m.set('Active', 0);
    assert.equal(m.state.deviceStatus, 'off');
    assert.equal(m.cached('CurrentFanState'), C.CurrentFanState.INACTIVE);
    assert.equal(m.cached('RotationSpeed'), 25);
    await m.set('Active', 1);
    assert.equal(m.state.deviceStatus, 'on');
    assert.equal(m.cached('RotationSpeed'), 25);
    assert.deepEqual(wire(m), [power(0), power(1)]);
  });

  test('round-trips all 12 speeds', async () => {
    const m = await tower();
    for (let l = 1; l <= 12; l++) {
      const percent = Math.round((l / 12) * 100);
      await m.set('RotationSpeed', percent);
      assert.deepEqual(wire(m).at(-1), level(l));
      assert.equal(m.state.fanSetLevel, l);
      assert.equal(await m.get('RotationSpeed'), percent);
    }
    await m.set('RotationSpeed', 1);
    assert.deepEqual(wire(m).at(-1), level(1));
    assert.equal(m.cached('RotationSpeed'), 8);
  });

  test('0% turns off and a speed turns back on', async () => {
    const m = await tower();
    await m.set('RotationSpeed', 0);
    assert.equal(m.state.deviceStatus, 'off');
    assert.equal(m.cached('Active'), 0);
    assert.equal(m.cached('RotationSpeed'), 25);
    await m.set('RotationSpeed', 50);
    assert.deepEqual(wire(m), [power(0), power(1), level(6)]);
    assert.equal(m.cached('Active'), 1);
  });

  test('keeps showing the configured speed while off', async () => {
    const m = await tower({ powerSwitch: 0, manualSpeedLevel: 4, fanSpeedLevel: 0 });
    assert.equal(await m.get('RotationSpeed'), 33);
    await m.report({ manualSpeedLevel: 6 });
    assert.equal(m.cached('RotationSpeed'), 50);
    await m.report({ manualSpeedLevel: 0 });
    assert.equal(m.cached('RotationSpeed'), 50);
  });

  test('shows the manual setpoint, as 1.x did', async () => {
    const m = await tower({ workMode: 'turbo', manualSpeedLevel: 6, fanSpeedLevel: 12 });
    assert.equal(await m.get('RotationSpeed'), 50);
    await m.set('Active', 0);
    await m.set('Active', 1);
    await m.set('On', true, 'auto-mode');
    assert.equal(m.cached('RotationSpeed'), 50);
    await m.report({ workMode: 'auto', fanSpeedLevel: 9 });
    assert.equal(m.cached('RotationSpeed'), 50);
  });

  const modes: [string, string, string][] = [['fan-mode', 'turbo', 'turbo'], ['auto-mode', 'auto', 'auto'], ['sleep-mode', 'sleep', 'advancedSleep']];
  for (const [subtype, key, api] of modes) {
    test(`${subtype} switches ${key} mode`, async () => {
      const m = await tower();
      await m.set('On', true, subtype);
      assert.equal(m.state.mode, key);
      for (const [other] of modes) assert.equal(m.cached('On', other), other === subtype);
      await m.set('On', true, subtype);
      await m.set('On', false, subtype);
      assert.equal(m.state.mode, 'normal');
      assert.equal(m.cached('On', subtype), false);
      assert.deepEqual(wire(m), [mode(api), mode('normal')]);
    });
  }

  test('turning off an inactive mode does nothing', async () => {
    const m = await tower({ workMode: 'turbo' });
    await m.set('On', false, 'sleep-mode');
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(m.state.mode, 'turbo');
  });

  test('modes read off while powered off, and enabling one powers on', async () => {
    const m = await tower({ powerSwitch: 0, workMode: 'advancedSleep' });
    assert.equal(await m.get('On', 'sleep-mode'), false);
    await m.set('On', true, 'sleep-mode');
    assert.deepEqual(wire(m), [power(1)]);
    assert.equal(m.cached('On', 'sleep-mode'), true);
  });

  test('a speed change returns to normal mode', async () => {
    const m = await tower({ workMode: 'turbo' });
    await m.set('RotationSpeed', 50);
    assert.deepEqual(wire(m), [mode('normal'), level(6)]);
    assert.equal(m.cached('On', 'fan-mode'), false);
  });

  describe('follow-up reads', () => {
    test('pick up the oscillation that turbo starts', async () => {
      const m = await tower();
      const polls = followUps(m);
      await m.set('On', true, 'fan-mode');
      assert.deepEqual(polls, [3000]);
      await m.report({ workMode: 'turbo', fanSpeedLevel: 12, oscillationSwitch: 1, oscillationState: 1 });
      assert.equal(m.cached('SwingMode'), 1);
      assert.equal(m.cached('RotationDirection'), CW);
      await m.set('SwingMode', 0);
      assert.deepEqual(wire(m).at(-1), swing(0));
    });

    test('follow every mode change', async () => {
      const m = await tower();
      const polls = followUps(m);
      await m.set('On', true, 'auto-mode');
      await m.set('On', true, 'sleep-mode');
      await m.set('On', false, 'sleep-mode');
      assert.equal(polls.length, 3);
      await m.report({ workMode: 'turbo' });
      await m.set('RotationSpeed', 50);
      assert.equal(polls.length, 4, 'leaving a mode through the slider');
    });

    test('pick up the oscillation that power-on restores', async () => {
      const m = await tower({ powerSwitch: 0, fanSpeedLevel: 0 });
      const polls = followUps(m);
      await m.set('Active', 1);
      assert.deepEqual(polls, [3000]);
      await m.report({ powerSwitch: 1, fanSpeedLevel: 3, oscillationSwitch: 1, oscillationState: 1 });
      assert.equal(m.cached('SwingMode'), 1);
      for (const write of [['RotationSpeed', 50], ['On', true, 'fan-mode']] as [string, any, string?][]) {
        await m.report({ powerSwitch: 0, workMode: 'normal' });
        polls.length = 0;
        await m.set(...write);
        assert.equal(polls.length, 1, `${write[2] ?? write[0]} powers on`);
      }
    });

    test('are skipped when nothing else can have changed', async () => {
      const m = await tower();
      const polls = followUps(m);
      await m.set('Active', 1);
      await m.set('RotationSpeed', 50);
      await m.set('SwingMode', 1);
      await m.set('On', false, 'auto-mode');
      await m.set('Active', 0);
      await m.report({ powerSwitch: 1, workMode: 'turbo' });
      await m.set('On', true, 'fan-mode');
      assert.deepEqual(polls, []);
    });
  });

  describe('scenes', () => {
    test('power on beats 0% and the ignored value is corrected', async () => {
      const m = await tower({ powerSwitch: 0 });
      await m.scene(['Active', 1], ['RotationSpeed', 0]);
      assert.deepEqual(wire(m), [power(1)]);
      assert.equal(m.cached('RotationSpeed'), 25);
    });

    test('an enabled mode beats the speed', async () => {
      const m = await tower();
      await m.scene(['RotationSpeed', 75], ['On', true, 'auto-mode']);
      assert.deepEqual(wire(m), [mode('auto')]);
      assert.equal(m.cached('RotationSpeed'), 25);
      m.cloud.clear();
      await m.scene(['RotationSpeed', 0], ['On', true, 'sleep-mode']);
      assert.deepEqual(wire(m), [mode('advancedSleep')]);
    });

    test('an enabled mode beats disabled ones in any order', async () => {
      const m = await tower({ workMode: 'auto' });
      await m.scene(['On', true, 'sleep-mode'], ['On', false, 'auto-mode'], ['On', false, 'fan-mode']);
      assert.deepEqual(wire(m), [mode('advancedSleep')]);
    });

    test('the last of several enabled modes wins', async () => {
      const m = await tower();
      await m.scene(['On', true, 'fan-mode'], ['On', true, 'sleep-mode']);
      assert.deepEqual(wire(m), [mode('advancedSleep')]);
      assert.equal(m.cached('On', 'fan-mode'), false);
    });

    test('power off beats everything else', async () => {
      const m = await tower({ workMode: 'advancedSleep' });
      await m.scene(['On', true, 'fan-mode'], ['Active', 0], ['RotationSpeed', 100]);
      assert.deepEqual(wire(m), [power(0)]);
      assert.equal(m.state.mode, 'sleep');
      assert.equal(m.cached('On', 'fan-mode'), false);
      assert.equal(m.cached('RotationSpeed'), 25);
    });

    test('power on with a speed', async () => {
      const m = await tower({ powerSwitch: 0, workMode: 'auto' });
      await m.scene(['RotationSpeed', 100], ['On', false, 'auto-mode'], ['Active', 1]);
      assert.deepEqual(wire(m), [power(1), mode('normal'), level(12)]);
    });

    test('power on with a different speed leaves the remembered mode', async () => {
      const m = await tower({ powerSwitch: 0, workMode: 'advancedSleep' });
      await m.scene(['Active', 1], ['RotationSpeed', 50]);
      assert.deepEqual(wire(m), [power(1), mode('normal'), level(6)]);
    });

    test('power on that repeats the shown speed keeps the remembered mode', async () => {
      for (const [api, key] of [['advancedSleep', 'sleep'], ['auto', 'auto'], ['normal', 'normal']]) {
        const m = await tower({ powerSwitch: 0, workMode: api, manualSpeedLevel: 4, fanSpeedLevel: 0 });
        await m.scene(['Active', 1], ['RotationSpeed', await m.get('RotationSpeed')]);
        assert.deepEqual(wire(m), [power(1)]);
        assert.equal(m.state.mode, key);
        assert.equal(m.cached('RotationSpeed'), 33);
      }
      const m = await tower({ powerSwitch: 0, workMode: 'advancedSleep', manualSpeedLevel: 4 });
      await m.scene(['RotationSpeed', 33.3], ['Active', 1]);
      assert.deepEqual(wire(m), [power(1)]);
      assert.equal(m.cached('On', 'sleep-mode'), true);
      assert.equal(m.cached('RotationSpeed'), 33);
    });

    test('a repeated speed does not override the modes in its batch', async () => {
      const m = await tower({ powerSwitch: 0, workMode: 'auto' });
      await m.scene(['Active', 1], ['RotationSpeed', 25], ['On', false, 'auto-mode']);
      assert.deepEqual(wire(m), [power(1), mode('normal')]);
      await m.set('Active', 0);
      m.cloud.clear();
      await m.scene(['Active', 1], ['RotationSpeed', 25], ['On', true, 'sleep-mode']);
      assert.deepEqual(wire(m), [power(1), mode('advancedSleep')]);
    });

    test('the same speed applies on its own or to a running fan', async () => {
      const m = await tower({ powerSwitch: 0, workMode: 'auto' });
      await m.set('RotationSpeed', 25);
      assert.deepEqual(wire(m), [power(1), mode('normal'), level(3)]);
      await m.report({ powerSwitch: 1, workMode: 'auto' });
      m.cloud.clear();
      await m.scene(['Active', 1], ['RotationSpeed', 25]);
      assert.deepEqual(wire(m), [power(1), mode('normal'), level(3)]);
    });

    test('swing and display follow power on', async () => {
      const m = await tower({ powerSwitch: 0 });
      await m.scene(['On', false, 'display'], ['SwingMode', 1], ['Active', 1]);
      assert.deepEqual(wire(m), [power(1), swing(1), ['setDisplay', { screenSwitch: 0 }]]);
    });

    test('legacy direction follows power on', async () => {
      const m = await tower({ powerSwitch: 0 });
      await m.scene(['RotationDirection', CW], ['Active', 1]);
      assert.deepEqual(wire(m), [power(1), swing(1)]);
    });

    test('swing wins over a conflicting direction', async () => {
      const m = await tower();
      await m.scene(['RotationDirection', CCW], ['SwingMode', 1]);
      assert.deepEqual(wire(m), [swing(1)]);
      assert.equal(m.cached('RotationDirection'), CW);
    });

    test('swing is dropped alongside power off', async () => {
      const m = await tower({ oscillationSwitch: 1 });
      await m.scene(['SwingMode', 0], ['Active', 0]);
      await m.scene(['RotationDirection', CCW], ['Active', 0]);
      await m.scene(['RotationSpeed', 0], ['SwingMode', 0]);
      assert.deepEqual(wire(m), [power(0), power(0), power(0)]);
      assert.equal(m.state.oscillationSetStatus, 'on');
      assert.equal(m.cached('SwingMode'), 1);
      assert.equal(m.cached('RotationDirection'), CW);
    });

    test('the display still applies alongside power off', async () => {
      const m = await tower();
      await m.scene(['Active', 0], ['SwingMode', 1], ['On', false, 'display']);
      assert.deepEqual(wire(m), [power(0), ['setDisplay', { screenSwitch: 0 }]]);
    });

    test('swing on its own still reaches a stopped fan', async () => {
      const m = await tower({ powerSwitch: 0 });
      await m.set('SwingMode', 1);
      assert.deepEqual(wire(m), [swing(1)]);
    });

    test('overlapping writes keep their order', async () => {
      const m = await tower();
      m.cloud.delayMs = 15;
      const first = m.set('RotationSpeed', 50);
      await tick(8);
      await Promise.all([first, m.set('RotationSpeed', 100)]);
      assert.deepEqual(wire(m), [level(6), level(12)]);
      assert.equal(m.state.fanSetLevel, 12);
    });
  });

  test('swing and the legacy direction stay in sync', async () => {
    const m = await tower();
    assert.equal(await m.get('RotationDirection'), CCW);
    await m.set('SwingMode', 1);
    assert.equal(m.state.oscillationSetStatus, 'on');
    assert.equal(m.cached('RotationDirection'), CW);
    await m.set('RotationDirection', CCW);
    assert.equal(m.state.oscillationSetStatus, 'off');
    assert.equal(m.cached('SwingMode'), 0);
    await m.set('RotationDirection', CW);
    assert.equal(m.cached('SwingMode'), 1);
    assert.deepEqual(wire(m), [swing(1), swing(0), swing(1)]);
  });

  test('swing and display show the configured setting', async () => {
    const m = await tower({ oscillationSwitch: 1, oscillationState: 0, screenSwitch: 1, screenState: 0 });
    assert.equal(await m.get('SwingMode'), 1);
    assert.equal(await m.get('On', 'display'), true);
    for (const on of [false, true]) {
      await m.set('On', on, 'display');
      assert.deepEqual(wire(m).at(-1), ['setDisplay', { screenSwitch: Number(on) }]);
      assert.equal(m.cached('On', 'display'), on);
    }
    assert.equal(m.has('Brightness', 'display'), false);
    m.patch({ oscillationSetStatus: null, oscillationStatus: 'off', displaySetStatus: null, displayStatus: 'off' });
    assert.equal(await m.get('SwingMode'), 0);
    assert.equal(await m.get('On', 'display'), false);
  });

  test('mute is opt-in', async () => {
    const plain = await tower();
    assert.equal(plain.find('mute'), undefined);
    const m = await tower({ muteSwitch: 1, muteState: 0 }, { config: { extras: { settings: true } } });
    assert.equal(m.svc('mute').displayName, 'Mute');
    assert.equal(await m.get('On', 'mute'), true);
    await m.set('On', false, 'mute');
    assert.deepEqual(wire(m), [['setMuteSwitch', { muteSwitch: 0 }]]);
    assert.equal(m.state.muteSetStatus, 'off');
    assert.equal(m.cached('On', 'mute'), false);
  });

  test('default extras can be turned off', async () => {
    const m = await tower({}, { config: { extras: { display: false, sensors: false, modes: false } } });
    assert.equal(m.describe(), 'Fanv2');
  });

  test('has no timer, even when asked for', async () => {
    // Real tower fans reject the known timer commands.
    for (const config of [{}, { extras: { timer: true } }, { extras: true }]) {
      const m = await tower({ timerRemain: 500 }, { config });
      assert.equal(m.find('timer'), undefined);
      await m.report({ timerRemain: 900 });
      assert.deepEqual(m.cloud.ops, [], 'no timer reads');
    }
  });

  describe('temperature', () => {
    test('converts readings and follows polls without writes', async () => {
      const m = await tower();
      assert.equal(await temperature(m), 25.6);
      await m.report({ temperature: 320, workMode: 'advancedSleep', oscillationSwitch: 1, screenSwitch: 0 });
      assert.equal(m.cached('CurrentTemperature', 'temperature'), 0);
      assert.equal(await m.get('On', 'sleep-mode'), true);
      assert.equal(await m.get('SwingMode'), 1);
      assert.equal(await m.get('On', 'display'), false);
      assert.deepEqual(wire(m), []);
    });

    test('accepts numeric strings', async () => {
      const m = await tower({ temperature: '780' });
      assert.equal(await temperature(m), 25.6);
    });

    test('bad readings are unavailable, logged once, and recover', async () => {
      const m = await tower();
      await m.report({ temperature: 99999 });
      await rejectsHap(m.get('CurrentTemperature', 'temperature'));
      assert.equal(await m.get('Active'), 1);
      await m.report();
      assert.equal(m.log.lines.filter((l) => l.level === 'warn').length, 1);
      await m.report({ temperature: 320 });
      assert.equal(await m.get('CurrentTemperature', 'temperature'), 0);
      assert.match(m.log.text('info'), /restored/);
      await m.report({ temperature: -99999 });
      await rejectsHap(m.get('CurrentTemperature', 'temperature'));
      assert.equal(await m.get('Active'), 1);
      assert.equal(m.log.text('error'), '');
    });
  });

  const writes: [string, any, string?][] = [
    ['SwingMode', 1], ['RotationDirection', CW], ['On', false, 'display'], ['Active', 0], ['RotationSpeed', 100],
    ['RotationSpeed', 0], ['On', true, 'fan-mode'], ['On', false, 'mute'],
  ];
  for (const [name, value, svc] of writes) {
    test(`a rejected ${svc ?? name}=${value} fails and changes nothing`, async () => {
      const m = await tower({}, { config: { extras: true } });
      const before = snapshot(m);
      const shown = await m.get(name, svc);
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set(name, value, svc));
      await tick();
      assert.deepEqual(snapshot(m), before);
      assert.equal(m.cached(name, svc), shown);
      m.cloud.failCommands = null;
      await m.set(name, value, svc);
      if (name === 'RotationSpeed' && value === 0) assert.equal(m.cached('Active'), 0);
      else assert.equal(m.cached(name, svc), value);
    });
  }

  test('a rejected power on stops the rest of the batch', async () => {
    const m = await tower({ powerSwitch: 0 });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.scene(['RotationSpeed', 50], ['SwingMode', 1]));
    assert.deepEqual(wire(m), [power(1)]);
  });

  test('unknown values keep the last reading', async () => {
    const m = await tower({ workMode: 'turbo', oscillationSwitch: 1 });
    await m.report({ workMode: 'breeze', oscillationSwitch: 5, oscillationState: 5, manualSpeedLevel: 0 });
    assert.equal(m.state.mode, null);
    assert.equal(await m.get('On', 'fan-mode'), true);
    assert.equal(await m.get('SwingMode'), 1);
    assert.equal(await m.get('RotationSpeed'), 25);
    // As in 1.x, a speed change leaves an unknown mode for normal.
    await m.set('RotationSpeed', 50);
    assert.deepEqual(wire(m), [mode('normal'), level(6)]);
    m.patch({ deviceStatus: 'unknown' });
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get('CurrentFanState'), 2);
    assert.equal(await m.get('RotationSpeed'), 50);
    assert.equal(m.log.text('error'), '');
  });

  test('offline devices report No Response', async () => {
    const m = await tower();
    m.cloud.failStatus = CODES.offline;
    await m.report();
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.get('CurrentTemperature', 'temperature'));
    await rejectsHap(m.set('Active', 0));
    await rejectsHap(m.set('On', true, 'fan-mode'));
    assert.deepEqual(m.cloud.ops, []);
  });

  test('adopts a 1.x accessory', async () => {
    const a = newAccessory('Tower', hap.uuid.generate('LTF-F422S-CID'), hap.Categories.FAN);
    a.context.device = { cid: 'LTF-F422S-CID', deviceType: 'LTF-F422S-KEU', details: { mode: 'sleep' } };
    a.context.fanTimerDuration = 5400;
    const main = a.addService(S.Fanv2);
    main.updateCharacteristic(C.Active, 1);
    main.getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 1 }).updateValue(8);
    main.updateCharacteristic(C.SwingMode, 1);
    main.updateCharacteristic(C.RotationDirection, 0);
    main.getCharacteristic(C.Name);
    main.updateCharacteristic(C.CurrentFanState, 2);
    const add = (name: string, subtype: string) => a.addService(S.Switch, name, subtype).setCharacteristic(C.Name, name);
    add('Turbo Mode', 'fan-mode');
    add('Auto Mode', 'auto-mode');
    add('Sleep Mode', 'sleep-mode');
    add('Display', 'display');
    const timer = add('Timer', 'timer');
    timer.addOptionalCharacteristic(C.SetDuration);
    timer.addOptionalCharacteristic(C.RemainingDuration);
    timer.getCharacteristic(C.SetDuration).setProps({ minValue: 60, maxValue: 43200, minStep: 1 }).updateValue(5400);
    timer.getCharacteristic(C.RemainingDuration).setProps({ minValue: 0, maxValue: 43200, minStep: 1 });
    a.addService(S.TemperatureSensor, 'Temperature', 'temperature').getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100, minStep: 0.1 }).updateValue(20);

    const fresh = await tower();
    const m = await tower({}, { cached: serialize(a) });
    assert.deepEqual(layout(m), layout(fresh));
    assert.deepEqual(m.log.lines.filter((l) => /stale/.test(l.msg)).map((l) => l.msg), ['Removing stale service Timer (timer)']);
    await m.set('On', true, 'fan-mode');
    assert.deepEqual(wire(m), [mode('turbo')]);
  });

  test('upgrades controls cached before 1.7', async () => {
    const a = newAccessory('Tower', hap.uuid.generate('old'));
    a.addService(S.Switch, 'Fan Mode', 'fan-mode');
    a.addService(S.Lightbulb, 'Display', 'display').getCharacteristic(C.Brightness);
    const main = a.addService(S.Fanv2);
    main.getCharacteristic(C.LockPhysicalControls);
    main.getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 25 });
    a.addService(S.TemperatureSensor, 'Temperature', 'temperature').updateCharacteristic(C.CurrentTemperature, 22);

    const m = await tower({}, { cached: serialize(a) });
    assert.equal(m.primary.UUID, S.Fanv2.UUID);
    assert.ok(m.primary.isPrimaryService);
    assert.equal(m.svc('fan-mode').getCharacteristic(C.Name).value, 'Turbo Mode');
    assert.equal(m.find('Lightbulb'), undefined);
    assert.equal(m.has('LockPhysicalControls'), false);
    assert.equal(m.char('RotationSpeed').props.minStep, 1);
    assert.equal(m.services.length, 6);
    const r = await m.remount();
    assert.deepEqual(layout(r), layout(m));
  });
});

describe('pedestal fan', () => {
  test('layout', async () => {
    const m = await pedestal({}, { config: { extras: true } });
    assert.equal(m.describe(), 'Fanv2, Switch:fan-mode, Switch:eco-mode, Switch:sleep-mode, Switch:vertical-oscillation, TemperatureSensor:temperature');
    assert.equal(m.svc('eco-mode').displayName, 'Eco Mode');
    assert.equal(m.svc('vertical-oscillation').displayName, 'Vertical Oscillation');
    assert.ok(m.has('SwingMode'));
    assert.equal(m.has('RotationDirection'), false);
    assert.equal(m.has('LockPhysicalControls'), false);
    assert.equal(await temperature(m), 23.9);
  });

  for (const [subtype, key, api] of [['fan-mode', 'turbo', 'turbo'], ['eco-mode', 'eco', 'eco'], ['sleep-mode', 'sleep', 'advancedSleep']]) {
    test(`${subtype} switches ${key} mode and refreshes the speed`, async () => {
      const m = await pedestal();
      const polls = followUps(m);
      await m.set('On', true, subtype);
      assert.equal(m.state.mode, key);
      assert.equal(polls.length, 1);
      await m.report({ workMode: api, fanSpeedLevel: 12 });
      assert.equal(m.cached('RotationSpeed'), 100);
      await m.set('On', false, subtype);
      assert.deepEqual(wire(m), [pmode(api), pmode('normal')]);
    });
  }

  test('speed', async () => {
    const m = await pedestal({ workMode: 'eco' });
    await m.set('RotationSpeed', 75);
    assert.deepEqual(wire(m), [pmode('normal'), level(9)]);
    assert.equal(m.state.fanLevel, 9);
    assert.equal(m.cached('RotationSpeed'), 75);
  });

  test('refreshes the speed after powering on', async () => {
    const m = await pedestal({ powerSwitch: 0, fanSpeedLevel: -1 });
    const polls = followUps(m);
    assert.equal(await m.get('RotationSpeed'), 0);
    await m.set('Active', 1);
    assert.deepEqual(wire(m), [power(1)]);
    assert.equal(polls.length, 1);
    await m.report({ powerSwitch: 1, fanSpeedLevel: 6 });
    assert.equal(m.cached('RotationSpeed'), 50);
  });

  test('remembers the last speed while off and across restarts', async () => {
    const off = { powerSwitch: 0, workMode: 'advancedSleep', fanSpeedLevel: -1 };
    const m = await pedestal({ workMode: 'advancedSleep' });
    await m.report({ fanSpeedLevel: 6 });
    await m.report(off);
    assert.equal(m.cached('RotationSpeed'), 50);
    await m.set('RotationSpeed', 75);
    await m.set('Active', 0);
    await m.report(off);
    assert.equal(m.cached('RotationSpeed'), 75);

    const r = await m.remount({ status: off });
    const polls = followUps(r);
    assert.equal(await r.get('RotationSpeed'), 75);
    await r.scene(['Active', 1], ['RotationSpeed', 75]);
    assert.deepEqual(wire(r), [power(1)]);
    assert.equal(r.state.mode, 'sleep');
    assert.equal(r.cached('RotationSpeed'), 75);
    assert.equal(polls.length, 1);
  });

  test('each axis oscillates on its own', async () => {
    const m = await pedestal();
    await m.set('SwingMode', 1);
    assert.equal(m.state.horizontalOscillationStatus, 'on');
    assert.equal(m.cached('On', 'vertical-oscillation'), false);
    await m.set('On', true, 'vertical-oscillation');
    assert.equal(m.state.verticalOscillationStatus, 'on');
    await m.set('SwingMode', 0);
    assert.equal(await m.get('SwingMode'), 0);
    assert.equal(await m.get('On', 'vertical-oscillation'), true);
    await m.set('On', false, 'vertical-oscillation');
    assert.deepEqual(wire(m), [horizontal(1), vertical(1), horizontal(0), vertical(0)]);
  });

  test('oscillation follows power in a scene', async () => {
    const m = await pedestal({ powerSwitch: 0 });
    await m.scene(['On', true, 'vertical-oscillation'], ['SwingMode', 1], ['On', true, 'eco-mode']);
    assert.deepEqual(wire(m), [power(1), pmode('eco'), horizontal(1), vertical(1)]);
    m.cloud.clear();
    await m.scene(['Active', 0], ['On', false, 'vertical-oscillation'], ['SwingMode', 0]);
    assert.deepEqual(wire(m), [power(0)]);
    assert.equal(m.cached('SwingMode'), 1);
    assert.equal(m.cached('On', 'vertical-oscillation'), true);
  });

  for (const [name, value, svc] of [['SwingMode', 1], ['On', true, 'vertical-oscillation'], ['On', true, 'eco-mode'], ['RotationSpeed', 100]] as [string, any, string?][]) {
    test(`a rejected ${svc ?? name} fails`, async () => {
      const m = await pedestal();
      const before = snapshot(m);
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set(name, value, svc));
      assert.deepEqual(snapshot(m), before);
    });
  }

  test('a missing temperature is unavailable', async () => {
    const m = await pedestal({ temperature: 0 });
    await rejectsHap(m.get('CurrentTemperature', 'temperature'));
    assert.match(m.log.text('warn'), /no reading/);
    await m.report({ temperature: 680 });
    assert.equal(await temperature(m), 20);
    assert.match(m.log.text('info'), /restored/);
  });
});

describe('fan capabilities', () => {
  test('a bare fan has only power', async () => {
    const m = await variant(TOWER, (d) => { d.supports = () => false; d.fanLevels = []; d.modes = { auto: 'auto' }; });
    assert.equal(m.describe(), 'Fanv2');
    assert.equal(m.has('RotationSpeed'), false);
    assert.equal(m.has('SwingMode'), false);
    await m.set('Active', 0);
    assert.deepEqual(wire(m), [power(0)]);
  });

  test('a horizontal-only fan with five speeds', async () => {
    const m = await variant(PEDESTAL, (d) => {
      const caps = { ...d.capabilities, verticalOscillation: false };
      d.supports = (c: string) => caps[c] === true;
      d.fanLevels = [1, 2, 3, 4, 5];
    });
    assert.equal(m.find('vertical-oscillation'), undefined);
    assert.equal(await m.get('RotationSpeed'), 20);
    await m.set('RotationSpeed', 60);
    assert.deepEqual(wire(m), [level(3)]);
  });

  test('speed without a normal mode skips the mode change', async () => {
    const m = await variant(TOWER, (d) => { d.modes = { auto: 'auto' }; d.state.mode = 'auto'; });
    await m.set('RotationSpeed', 100);
    assert.deepEqual(wire(m), [level(12)]);
  });

  test('a fan without oscillation re-reads only for an unknown speed', async () => {
    const m = await variant(TOWER, (d) => {
      const caps = { ...d.capabilities, oscillation: false };
      d.supports = (c: string) => caps[c] === true;
    });
    const polls = followUps(m);
    await m.set('Active', 0);
    await m.set('Active', 1);
    await m.set('On', true, 'auto-mode');
    assert.equal(polls.length, 0);
    m.patch({ fanSetLevel: null });
    await m.set('On', true, 'fan-mode');
    assert.equal(polls.length, 1);
  });

  test('a fan that supports a timer offers it as an option', async () => {
    const change = (d: any) => {
      const caps = { ...d.capabilities, timer: true };
      d.supports = (c: string) => caps[c] === true;
    };
    assert.equal((await variant(TOWER, change)).find('timer'), undefined);
    const m = await variant(TOWER, change, { config: { extras: { timer: true } } });
    assert.equal(m.svc('timer').displayName, 'Timer');
  });

  test('other modes are opt-in', async () => {
    const change = (d: any) => { d.modes = { normal: 'normal', petCare: 'pet' }; };
    const plain = await variant(TOWER, change);
    assert.equal(plain.find('pet-care-mode'), undefined);
    const m = await variant(TOWER, change, { config: { extras: { modes: true } } });
    assert.equal(m.svc('pet-care-mode').displayName, 'Pet Care Mode');
    await m.set('On', true, 'pet-care-mode');
    assert.deepEqual(wire(m), [mode('pet')]);
  });
});
