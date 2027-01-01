import assert from 'node:assert/strict';
import { type TestContext, describe, test } from 'node:test';
import type { PlatformAccessory } from 'homebridge';
import { HumidifierAccessory } from '../../src/accessories/humidifier';
import { refusalCode } from '../../src/accessories/base';
import { planModes, selfRegulates, sliderStep } from '../../src/accessories/humidifier-util';
import { C, CODES, type CloudDevice, type Json, type MountOptions, type Mounted, S, hap, mount, newAccessory, rejectsHap, serialize, tick } from '../helpers/harness';

const STATE = 'CurrentHumidifierDehumidifierState';
const TARGET = 'TargetHumidifierDehumidifierState';
const THRESHOLD = 'RelativeHumidityHumidifierThreshold';
const MODES = { config: { extras: { modes: true } } };

/** Mount with auto stop on, as on real units. */
function open(model: string, status: Json = {}, opts: MountOptions = {}, autoStop = true): Promise<Mounted> {
  return mount(model, {
    ...opts,
    prepare: (c: CloudDevice) => {
      if ('powerSwitch' in c.status) c.status.autoStopSwitch = Number(autoStop);
      else c.status.configuration.automatic_stop = autoStop;
      Object.assign(c.status, status);
    },
  });
}
const classic = (status: Json = {}, opts: MountOptions = {}) => open('Classic300S', status, opts);
const superior = (status: Json = {}, opts: MountOptions = {}) => open('LEH-S601S', status, opts);
const lv600s = (status: Json = {}, opts: MountOptions = {}) => open('LUH-A602S-WUS', status, opts);
const oasis = (status: Json = {}, opts: MountOptions = {}) => open('LUH-M101S-WUS', status, opts);
const dry = (dryingState: number, autoDryingSwitch = 1) => ({ dryingLevel: 1, autoDryingSwitch, dryingState, dryingRemain: 7000 });

function wire(m: Mounted): unknown[][] {
  return m.cloud.commands.map(({ op, data: d }) => {
    switch (op) {
      case 'setSwitch': return ['power', Boolean(d.enabled ?? d.powerSwitch)];
      case 'setHumidityMode': return ['mode', d.mode ?? d.workMode];
      case 'setVirtualLevel': return ['mist', d.level ?? d.virtualLevel];
      case 'setTargetHumidity': return ['target', d.target_humidity ?? d.targetHumidity];
      default: return [op, d];
    }
  });
}
const take = (m: Mounted) => { const w = wire(m); m.cloud.clear(); return w; };

// Refusals as captured from real units.
const refusal = (code: number, msg?: string) => ({
  traceId: '1763230959', code: 0, msg: 'request success', module: null, stacktrace: null,
  result: { traceId: '1763230959', code, ...(msg ? { result: { msg } } : {}) },
});
const IN_MANUAL = refusal(11016000);
const IN_SLEEP = refusal(11018000, 'sleep mode cannot set target humidity!');
const IS_OFF = refusal(11005000, 'device is power off, Set target humidity fail!');
const MIST_IN_AUTO = refusal(11022000, 'Humidifier auto mode,can not adjust mist level');
const NO_WATER = refusal(11605000, 'Humidifier water lacks');
const INVALID = refusal(11000000);

/** A unit whose real power and mode may differ from the cache and which refuses like an OasisMist 1000S. */
function simulate(m: Mounted, real: { on?: boolean; mode: string }) {
  const unit = { on: true, ...real };
  m.cloud.handler = (c) => {
    if (c.op === 'setSwitch') unit.on = Boolean(c.data.enabled ?? c.data.powerSwitch);
    if (c.op === 'setHumidityMode') Object.assign(unit, { on: true, mode: c.data.mode ?? c.data.workMode });
    if (c.op === 'setTargetHumidity') return !unit.on ? IS_OFF : unit.mode === 'sleep' ? IN_SLEEP : unit.mode !== 'auto' ? IN_MANUAL : undefined;
    if (c.op === 'setVirtualLevel') return !unit.on ? IS_OFF : unit.mode !== 'manual' ? MIST_IN_AUTO : undefined;
    return undefined;
  };
  return unit;
}

function followUps(m: Mounted): number[] {
  const calls: number[] = [];
  m.link.pollLater = (ms: number) => { calls.push(ms); };
  return calls;
}

/** Take over the clock and every timer of a second or more. Returns a function that advances time. */
function fakeTime(t: TestContext): (ms: number) => void {
  let now = Date.now();
  const timers = new Map<object, { at: number; fn: () => void }>();
  const { setTimeout: st, clearTimeout: ct } = globalThis;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms < 1000) return st(fn, ms, ...args);
    const handle = { unref: () => handle, ref: () => handle };
    timers.set(handle, { at: now + ms, fn: () => fn(...args) });
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: any) => { if (!timers.delete(handle)) ct(handle); });
  return (ms) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  };
}

describe('wire format', () => {
  test('classic protocol', async () => {
    const m = await classic({ enabled: false });
    await m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 55]);
    await m.set('RotationSpeed', 100);
    assert.deepEqual(m.cloud.commands.map((c) => [c.op, c.data]), [
      ['setSwitch', { enabled: true, id: 0 }],
      ['setHumidityMode', { mode: 'auto' }],
      ['setTargetHumidity', { target_humidity: 55 }],
      ['setHumidityMode', { mode: 'manual' }],
      ['setVirtualLevel', { id: 0, level: 9, type: 'mist' }],
    ]);
  });

  test('camelCase protocol', async () => {
    const m = await superior({ powerSwitch: 0 });
    await m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 55]);
    await m.set('RotationSpeed', 100);
    assert.deepEqual(m.cloud.commands.map((c) => [c.op, c.data]), [
      ['setSwitch', { powerSwitch: 1, switchIdx: 0 }],
      ['setHumidityMode', { workMode: 'humidity' }],
      ['setTargetHumidity', { targetHumidity: 55 }],
      ['setHumidityMode', { workMode: 'manual' }],
      ['setVirtualLevel', { levelIdx: 0, virtualLevel: 9, levelType: 'mist' }],
    ]);
  });

  test('LV600S auto is sent as humidity', async () => {
    const m = await lv600s();
    await m.set(TARGET, 1);
    assert.deepEqual(m.cloud.last.data, { mode: 'humidity' });
    assert.equal(m.state.mode, 'auto');
  });
});

describe('mist slider', () => {
  test('a low level at startup does not cap the range', async () => {
    const m = await classic({ enabled: false, mist_virtual_level: 1, mist_level: 1 });
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['power', true], ['mist', 9]]);
  });

  test('reads the virtual level, not the coarse one', async () => {
    const m = await classic({ mist_virtual_level: 9, mist_level: 3 });
    assert.equal(await m.get('RotationSpeed'), 100);
    await m.report({ mist_virtual_level: 5, mist_level: 2 });
    assert.equal(m.cached('RotationSpeed'), 56);
    const s = await superior({ virtualLevel: 9, mistLevel: 3 });
    assert.equal(await s.get('RotationSpeed'), 100);
  });

  test('two-level models', async () => {
    const m = await open('Dual200S', { mist_virtual_level: 1 });
    assert.equal(m.char('RotationSpeed').props.minStep, 50);
    assert.equal(await m.get('RotationSpeed'), 50);
    await m.report({ mist_virtual_level: 2 });
    assert.equal(m.cached('RotationSpeed'), 100);
    await m.report({ mist_virtual_level: 0 });
    assert.equal(m.cached('RotationSpeed'), 0);
    await m.report({ mist_virtual_level: 2, enabled: false });
    assert.equal(await m.get('RotationSpeed'), 0);
    await m.report({ enabled: true });
    for (const [pct, level] of [[1, 1], [30, 1], [50, 1], [80, 2], [100, 2]]) {
      await m.set('RotationSpeed', pct);
      assert.deepEqual(take(m), [['mist', level]], `${pct}%`);
    }
  });

  test('slider steps are whole numbers', () => {
    assert.deepEqual([0, 2, 3, 4, 9].map(sliderStep), [1, 50, 1, 25, 1]);
  });

  test('leaving sleep through the slider selects manual', async () => {
    const m = await classic({ mode: 'sleep' });
    await m.set('RotationSpeed', 33);
    assert.deepEqual(take(m), [['mode', 'manual'], ['mist', 3]]);
  });

  test('a failed switch to manual sends no mist level', async () => {
    const m = await classic({ mode: 'auto' });
    m.cloud.handler = (c) => (c.op === 'setHumidityMode' ? INVALID : undefined);
    await rejectsHap(m.set('RotationSpeed', 100));
    assert.deepEqual(take(m), [['mode', 'manual']]);
    assert.equal(m.cached(TARGET), 1);
  });
});

describe('mist inside the target mode (LV600S)', () => {
  test('a mist change keeps the target mode', async () => {
    const m = await lv600s({ mode: 'humidity' });
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['mist', 9]]);
    assert.equal(m.state.mode, 'auto');
    assert.equal(m.cached(TARGET), 1);
    assert.equal(m.cached('RotationSpeed'), 100);
  });

  test('mist and target apply together', async () => {
    const m = await lv600s();
    await m.scene([TARGET, 1], [THRESHOLD, 55], ['RotationSpeed', 100]);
    assert.deepEqual(take(m), [['mode', 'humidity'], ['target', 55], ['mist', 9]]);
    const other = await open('LUH-A603S-WUS', { workMode: 'sleep' });
    await other.scene([THRESHOLD, 55], ['RotationSpeed', 100]);
    assert.deepEqual(take(other), [['mode', 'humidity'], ['target', 55], ['mist', 9]]);
  });

  test('explicit manual and sleep still lead to manual', async () => {
    const m = await lv600s({ mode: 'humidity' });
    await m.scene([TARGET, 0], ['RotationSpeed', 100]);
    assert.deepEqual(take(m), [['mode', 'manual'], ['mist', 9]]);
    const asleep = await lv600s({ mode: 'sleep' });
    await asleep.set('RotationSpeed', 100);
    assert.deepEqual(take(asleep), [['mode', 'manual'], ['mist', 9]]);
  });

  test('other warm mist models leave auto', async () => {
    const m = await open('LUH-O451S-WUS', { mode: 'auto' });
    simulate(m, { mode: 'auto' });
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['mode', 'manual'], ['mist', 9]]);
  });
});

describe('target state', () => {
  test('mode plan', () => {
    assert.deepEqual(planModes(['auto', 'sleep', 'manual'], ['auto', 'sleep']), { targets: ['auto', 'sleep'], manual: 'manual', extra: ['sleep'] });
    const plan = planModes(['auto', 'sleep', 'humidity', 'manual', 'unknown'], ['humidity']);
    assert.deepEqual(plan.extra, ['auto', 'sleep']);
    assert.deepEqual(['auto', 'humidity', 'sleep', 'manual', null].map((m) => selfRegulates(plan, m)), [true, false, false, false, false]);
    assert.equal(selfRegulates(planModes(['auto'], []), 'auto'), false);
  });

  test('1 is every mode that follows the target', async () => {
    const m = await classic();
    for (const [mode, want] of [['auto', 1], ['manual', 0], ['sleep', 1], ['manual', 0]] as const) {
      await m.report({ mode });
      assert.equal(await m.get(TARGET), want, mode);
    }
    const o = await oasis({ workMode: 'sleep' });
    assert.equal(await o.get(TARGET), 0);
  });

  test('an unknown mode keeps the last target state', async () => {
    const m = await classic({ mode: 'auto' });
    await m.report({ mode: 'mystery' });
    assert.equal(await m.get(TARGET), 1);
    assert.equal(await m.get(STATE), 2);
  });

  test('replaying the displayed state keeps sleep where sleep takes a target', async () => {
    const m = await classic({ mode: 'sleep' });
    await m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['power', true], ['target', 55]]);
    await m.set(TARGET, 0);
    assert.deepEqual(take(m), [['mode', 'manual']]);
  });

  test('explicit manual leaves sleep elsewhere', async () => {
    const m = await oasis({ workMode: 'sleep' });
    await m.set(TARGET, 0);
    assert.deepEqual(take(m), [['mode', 'manual']]);
  });

  test('legacy mapping swaps the values', async () => {
    const m = await classic({}, { config: { legacyHumidifierModes: true } });
    assert.equal(await m.get(TARGET), 1);
    await m.scene([TARGET, 0], [THRESHOLD, 55], ['RotationSpeed', 100]);
    assert.deepEqual(take(m), [['mode', 'auto'], ['target', 55]]);
    assert.equal(m.cached(TARGET), 0);
    await m.set(TARGET, 1);
    assert.deepEqual(take(m), [['mode', 'manual']]);
    assert.equal(m.cached(TARGET), 1);
  });
});

describe('devices with auto and humidity modes', () => {
  test('only humidity reads as the target mode', async () => {
    const m = await superior({ workMode: 'autoPro' });
    assert.equal(await m.get(TARGET), 0);
    assert.equal(await m.get(STATE), 2);
    await m.report({ workMode: 'humidity' });
    assert.equal(await m.get(TARGET), 1);
    assert.equal(await m.get(STATE), 2);
  });

  test('replaying the displayed state keeps auto', async () => {
    const m = await superior({ workMode: 'autoPro' });
    await m.scene(['Active', 1], [TARGET, 0], [THRESHOLD, 60]);
    assert.deepEqual(take(m), [['power', true]]);
    await m.scene(['Active', 1], [TARGET, 0], [THRESHOLD, 60], ['RotationSpeed', 33], ['On', true, 'auto-mode']);
    assert.deepEqual(take(m), [['power', true]]);
    assert.equal(m.state.mode, 'auto');
  });

  test('the mist slider leaves auto', async () => {
    const m = await superior({ workMode: 'autoPro' });
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['mode', 'manual'], ['mist', 9]]);
  });

  test('the target state selects humidity mode', async () => {
    const m = await superior({ workMode: 'autoPro' });
    await m.scene([TARGET, 1], [THRESHOLD, 45]);
    assert.deepEqual(take(m), [['mode', 'humidity'], ['target', 45]]);
  });

  test('auto has its own switch by default', async () => {
    const m = await superior({ workMode: 'humidity' });
    assert.equal(m.svc('auto-mode').displayName, 'Auto Mode');
    assert.equal(m.find('sleep-mode'), undefined);
    await m.set('On', true, 'auto-mode');
    assert.deepEqual(take(m), [['mode', 'autoPro']]);
    assert.equal(m.cached(TARGET), 0);
    assert.equal(m.cached('On', 'auto-mode'), true);
    await m.set('On', false, 'auto-mode');
    assert.deepEqual(take(m), [['mode', 'humidity']]);
    const hidden = await superior({}, { config: { extras: { modes: false } } });
    assert.equal(hidden.find('auto-mode'), undefined);
  });
});

describe('target humidity', () => {
  test('is independent of room humidity', async () => {
    const m = await open('Classic200S', { humidity: 20 });
    assert.equal(await m.get('CurrentRelativeHumidity'), 20);
    assert.equal(await m.get(THRESHOLD), 60);
  });

  test('unknown targets keep the last value', async () => {
    const m = await classic();
    await m.report({ configuration: { ...m.cloud.status.configuration, auto_target_humidity: 0 } });
    assert.equal(await m.get(THRESHOLD), 60);
    await m.report({ configuration: { ...m.cloud.status.configuration, auto_target_humidity: 95 } });
    assert.equal(await m.get(THRESHOLD), 80);
  });

  test('rounds and clamps writes to the device range', async () => {
    const m = await open('LUH-O451S-WUS', { mode: 'auto' });
    for (const [asked, sent] of [[55.4, 55], [35, 40], [0, 40], [40, 40], [80, 80], [95, 80]]) {
      await m.set(THRESHOLD, asked);
      assert.deepEqual(take(m), [['target', sent]], `${asked}`);
      assert.equal(m.cached(THRESHOLD), sent);
    }
  });

  test('leaves sleep first where sleep takes no target', async () => {
    const m = await open('LUH-O451S-WUS', { mode: 'sleep' });
    simulate(m, { mode: 'sleep' });
    await m.set(THRESHOLD, 55);
    assert.deepEqual(take(m), [['mode', 'auto'], ['target', 55]]);
    assert.equal(m.state.targetHumidity, 55);
    assert.equal(m.cached(TARGET), 1);
  });

  test('moves to auto when the mode refuses a target', async () => {
    const m = await classic({ mode: 'sleep' });
    simulate(m, { mode: 'sleep' });
    await m.set(THRESHOLD, 55);
    assert.deepEqual(take(m), [['target', 55], ['mode', 'auto'], ['target', 55]]);
    assert.equal(m.state.targetHumidity, 55);
  });

  test('other failures are reported', async () => {
    const m = await oasis({ workMode: 'auto' });
    m.cloud.handler = (c) => (c.isStatus ? undefined : refusal(11003000));
    await rejectsHap(m.set(THRESHOLD, 55));
    assert.deepEqual(take(m), [['target', 55]]);
    m.cloud.handler = null;
    for (const failure of ['network', CODES.rejected] as const) {
      m.cloud.failCommands = failure;
      await rejectsHap(m.set(THRESHOLD, 55));
      assert.deepEqual(take(m), [['target', 55]]);
    }
  });

  test('a failed retry still refreshes', async () => {
    const m = await classic({ mode: 'sleep' });
    const polls = followUps(m);
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' ? IN_SLEEP : undefined);
    await rejectsHap(m.set(THRESHOLD, 55));
    assert.deepEqual(take(m), [['target', 55], ['mode', 'auto'], ['target', 55]]);
    assert.equal(m.state.mode, 'auto');
    assert.ok(polls.length >= 1);
  });

  test('a refusal right after entering the target mode is final', async () => {
    const m = await oasis();
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' ? IN_MANUAL : undefined);
    await rejectsHap(m.set(THRESHOLD, 55));
    assert.deepEqual(take(m), [['mode', 'auto'], ['target', 55]]);
    const other = await oasis();
    other.cloud.handler = m.cloud.handler;
    await rejectsHap(other.scene([TARGET, 1], [THRESHOLD, 55]));
    assert.deepEqual(take(other), [['mode', 'auto'], ['target', 55]]);
  });

  test('an explicit mode in the same batch is respected', async () => {
    const m = await classic();
    await m.scene([TARGET, 0], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['target', 55]]);
    assert.equal(m.state.mode, 'manual');
  });

  test('a target accompanying manual is advisory', async () => {
    const m = await oasis({ powerSwitch: 0 });
    simulate(m, { on: false, mode: 'manual' });
    await m.scene(['Active', 1], [TARGET, 0], [THRESHOLD, 60]);
    assert.deepEqual(take(m), [['power', true]]);
    await m.scene(['Active', 1], [TARGET, 0], [THRESHOLD, 55], ['RotationSpeed', 100]);
    assert.deepEqual(take(m), [['power', true], ['target', 55], ['mist', 9]]);
    assert.equal(m.cached(THRESHOLD), 60);
    assert.equal(m.log.text('warn'), '');
  });

  test('any device refusal of an advisory target is dropped', async () => {
    const m = await open('LUH-O451S-WUS', {}, MODES);
    simulate(m, { mode: 'manual' });
    await m.scene(['On', true, 'sleep-mode'], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['mode', 'sleep'], ['target', 55]]);
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' ? refusal(-1) : undefined);
    await m.scene(['RotationSpeed', 100], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['mode', 'manual'], ['target', 55], ['mist', 9]]);
  });

  test('cloud and network failures of an advisory target are reported', async () => {
    const m = await oasis();
    for (const failure of ['network', CODES.rejected, CODES.offline] as const) {
      m.cloud.failCommands = failure;
      await rejectsHap(m.scene([TARGET, 0], [THRESHOLD, 55]));
      await m.report();
    }
    m.cloud.failCommands = null;
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' ? refusal(11) : undefined);
    await rejectsHap(m.scene([TARGET, 0], [THRESHOLD, 55]));
  });

  test('is sent before leaving a mode that takes it', async () => {
    const m = await classic({ mode: 'auto' });
    await m.scene(['RotationSpeed', 100], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['target', 55], ['mode', 'manual'], ['mist', 9]]);
  });

  test('in an unknown mode the target is sent as is', async () => {
    const m = await classic({ mode: 'mystery' });
    await m.set(THRESHOLD, 55);
    assert.deepEqual(take(m), [['target', 55]]);
  });

  test('a failed power-on stops the batch', async () => {
    const m = await classic({ enabled: false });
    m.cloud.handler = (c) => (c.isStatus ? undefined : INVALID);
    await rejectsHap(m.set(THRESHOLD, 55));
    assert.deepEqual(take(m), [['power', true]]);
    assert.equal(m.cached('Active'), 0);
  });

  test('only inner codes count as device refusals', async () => {
    const m = await oasis();
    assert.equal(refusalCode(null), null);
    assert.equal(refusalCode(m.device.lastResponse), null);
    m.cloud.handler = () => IN_MANUAL;
    await m.device.setHumidity(50);
    assert.equal(refusalCode(m.device.lastResponse), 11016000);
    m.cloud.handler = null;
    m.cloud.failCommands = 11016000;
    await m.device.setHumidity(50);
    assert.equal(refusalCode(m.device.lastResponse), null);
  });
});

describe('outdated cached state', () => {
  test('a refused target resends the cached target mode', async () => {
    const m = await oasis({ workMode: 'auto' });
    const unit = simulate(m, { mode: 'manual' });
    await m.set(THRESHOLD, 55);
    assert.deepEqual(take(m), [['target', 55], ['mode', 'auto'], ['target', 55]]);
    assert.equal(unit.mode, 'auto');
    unit.mode = 'manual';
    await m.scene([TARGET, 1], [THRESHOLD, 65]);
    assert.deepEqual(take(m), [['target', 65], ['mode', 'auto'], ['target', 65]]);
  });

  test('a refused mist level resends manual', async () => {
    const m = await open('LUH-O451S-WUS');
    simulate(m, { mode: 'auto' });
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['mist', 9], ['mode', 'manual'], ['mist', 9]]);
    m.cloud.handler = (c) => (c.op === 'setVirtualLevel' ? NO_WATER : undefined);
    await rejectsHap(m.set('RotationSpeed', 50));
    assert.deepEqual(take(m), [['mist', 5]]);
  });

  test('a unit found off is turned on and the command retried', async () => {
    const m = await oasis({ workMode: 'auto' });
    const polls = followUps(m);
    const unit = simulate(m, { on: false, mode: 'auto' });
    await m.set(THRESHOLD, 55);
    assert.deepEqual(take(m), [['target', 55], ['power', true], ['target', 55]]);
    assert.equal(polls.length, 1);
    Object.assign(unit, { on: false, mode: 'manual' });
    await m.set(THRESHOLD, 65);
    assert.deepEqual(take(m), [['target', 65], ['power', true], ['target', 65], ['mode', 'auto'], ['target', 65]]);
  });

  test('power is retried only once', async () => {
    const m = await oasis({ workMode: 'auto' });
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' ? IS_OFF : undefined);
    await rejectsHap(m.set(THRESHOLD, 55));
    assert.deepEqual(take(m), [['target', 55], ['power', true], ['target', 55]]);
    await rejectsHap(m.scene(['Active', 1], [THRESHOLD, 55]));
    assert.deepEqual(take(m), [['power', true], ['target', 55]]);
  });

  test('an advisory target refused before leaving is dropped', async () => {
    const m = await oasis({ workMode: 'auto' });
    simulate(m, { mode: 'manual' });
    await m.scene([TARGET, 0], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['target', 55], ['mode', 'manual']]);
  });

  test('a failure schedules a status read', async () => {
    const m = await classic();
    const polls = followUps(m);
    m.cloud.handler = (c) => (c.isStatus ? undefined : NO_WATER);
    await rejectsHap(m.set('RotationSpeed', 100));
    assert.deepEqual(polls, [3000]);
  });
});

describe('batches', () => {
  test('0% beside a target or a mode does not turn off', async () => {
    const m = await classic({ mode: 'auto' });
    await m.scene(['RotationSpeed', 0], [THRESHOLD, 55]);
    assert.deepEqual(take(m), [['target', 55]]);
    await m.scene(['RotationSpeed', 0], [TARGET, 0]);
    assert.deepEqual(take(m), [['mode', 'manual']]);
    assert.equal(m.cached('RotationSpeed'), 33);
  });

  test('an ignored slider value is corrected', async () => {
    const m = await classic();
    await m.scene([TARGET, 1], ['RotationSpeed', 100]);
    assert.deepEqual(take(m), [['mode', 'auto']]);
    assert.equal(m.cached('RotationSpeed'), 33);
  });

  test('overlapping writes run in order', async () => {
    const m = await classic({ enabled: false });
    m.cloud.delayMs = 15;
    const first = m.set('Active', 1);
    await tick(8);
    const second = m.set('RotationSpeed', 100);
    await Promise.all([first, second]);
    assert.deepEqual(take(m), [['power', true], ['mist', 9]]);
  });

  test('independent settings apply beside a power-off', async () => {
    const m = await superior();
    await m.scene(['Active', 0], ['LockPhysicalControls', 1]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setChildLock']);
  });
});

describe('current state', () => {
  test('trusts the device flag over a comparison', async () => {
    const m = await classic({ mode: 'auto', humidity: 70 });
    assert.equal(await m.get(STATE), 2);
    await m.report({ humidity: 40, automatic_stop_reach_target: true });
    assert.equal(await m.get(STATE), 1);
    await m.report({ mode: 'manual' });
    assert.equal(await m.get(STATE), 2);
  });

  test('a flag left over from standby is re-read', async () => {
    const m = await classic({ enabled: false, mode: 'auto', automatic_stop_reach_target: true });
    const polls = followUps(m);
    await m.set('Active', 1);
    assert.equal(m.cached(STATE), 2);
    assert.equal(polls.length, 1);
    await m.report({ enabled: true, automatic_stop_reach_target: true });
    assert.equal(m.cached(STATE), 1);
  });

  test('raising the target ends the pause at once', async () => {
    const m = await classic({ mode: 'auto', humidity: 62, automatic_stop_reach_target: true });
    const polls = followUps(m);
    assert.equal(m.cached(STATE), 1);
    await m.set(THRESHOLD, 70);
    assert.equal(m.cached(STATE), 2);
    assert.equal(polls.length, 1);
  });

  test('the estimate lasts while the status is stale', async (t) => {
    const m = await superior({ workMode: 'humidity', humidity: 62, autoStopState: 1 });
    followUps(m);
    const advance = fakeTime(t);
    await m.set(THRESHOLD, 70);
    await m.report();
    assert.equal(m.cached(THRESHOLD), 70);
    assert.equal(m.cached(STATE), 2);
    advance(120000);
    await m.report();
    assert.equal(m.cached(STATE), 2);
    await m.report({ targetHumidity: 70, autoStopState: 1 });
    assert.equal(m.cached(STATE), 1, 'the flag counts again once confirmed');
  });

  test('no pause is estimated with auto stop off', async () => {
    const m = await open('Classic300S', { enabled: false, mode: 'auto', humidity: 70 }, {}, false);
    await m.set('Active', 1);
    assert.equal(m.cached(STATE), 2);
    const on = await classic({ enabled: false, mode: 'auto', humidity: 70 });
    await on.set('Active', 1);
    assert.equal(on.cached(STATE), 1);
  });

  test('no pause is estimated where sleep ignores the target', async () => {
    const m = await oasis({ humidity: 70 }, MODES);
    await m.set('On', true, 'sleep-mode');
    assert.equal(m.cached(STATE), 2);
    const c = await classic({ humidity: 70 }, MODES);
    await c.set('On', true, 'sleep-mode');
    assert.equal(c.cached(STATE), 1);
  });

  test('follow-up reads only when needed', async () => {
    const m = await classic({ enabled: false });
    const polls = followUps(m);
    await m.set('Active', 1);
    await m.set('RotationSpeed', 100);
    await m.set('Active', 0);
    assert.equal(polls.length, 0);
    const idle = await classic({ enabled: false, mist_virtual_level: 0, mist_level: 0 });
    const more = followUps(idle);
    await idle.set('Active', 1);
    assert.equal(more.length, 1);
  });

  test('every mode change is followed by a read', async () => {
    const m = await oasis({ workMode: 'auto', virtualLevel: 9, mistLevel: 3 });
    const polls = followUps(m);
    await m.set(TARGET, 0);
    assert.deepEqual(polls, [3000]);
    await m.report({ workMode: 'manual', virtualLevel: 1, mistLevel: 1 });
    assert.equal(m.cached('RotationSpeed'), 11);
  });

  test('the scheduled read happens', async () => {
    const m = await classic();
    const later = m.link.pollLater.bind(m.link);
    m.link.pollLater = () => later(1);
    Object.assign(m.cloud.status, { mode: 'auto', mist_virtual_level: 9 });
    await m.set(TARGET, 1);
    await tick(30);
    assert.equal(m.cached('RotationSpeed'), 100);
  });
});

describe('drying cycle', () => {
  const drying = (workMode = 'manual') => superior({ workMode, dryingMode: dry(1) });

  test('shows idle', async () => {
    const m = await drying();
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get(STATE), 1);
    await m.report({ dryingMode: dry(2) });
    assert.equal(m.cached(STATE), 2);
    const sprout = await open('LEH-B381S', { workMode: 'autoPro', dryingMode: dry(1) });
    assert.equal(await sprout.get(STATE), 1);
  });

  test('any request to run ends it with a mode command', async () => {
    const cases: [string, [string, number][], unknown[][]][] = [
      ['manual', [['Active', 1]], [['power', true], ['mode', 'manual']]],
      ['manual', [[TARGET, 0]], [['mode', 'manual']]],
      ['manual', [['RotationSpeed', 100]], [['mode', 'manual'], ['mist', 9]]],
      ['autoPro', [[TARGET, 0]], [['mode', 'autoPro']]],
      ['humidity', [[THRESHOLD, 70]], [['mode', 'humidity'], ['target', 70]]],
      ['humidity', [['Active', 1], [TARGET, 1], [THRESHOLD, 70]], [['power', true], ['mode', 'humidity'], ['target', 70]]],
      ['humidity', [[TARGET, 0], [THRESHOLD, 70]], [['mode', 'manual'], ['target', 70]]],
      ['mystery', [['Active', 1]], [['power', true], ['mode', 'humidity']]],
    ];
    for (const [mode, writes, want] of cases) {
      const m = await drying(mode);
      const polls = followUps(m);
      await m.scene(...writes);
      assert.deepEqual(take(m), want, `${mode} ${JSON.stringify(writes)}`);
      assert.equal(m.cached(STATE), 2);
      assert.equal(polls.length, 1);
    }
  });

  test('stays ended through a stale read', async () => {
    const m = await drying();
    await m.set(TARGET, 0);
    await m.report();
    assert.equal(m.cached(STATE), 2);
    m.cloud.clear();
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['mist', 9]]);
  });

  test('a failed mode command leaves it running', async () => {
    const m = await drying();
    m.cloud.handler = (c) => (c.op === 'setHumidityMode' ? INVALID : undefined);
    await rejectsHap(m.set(TARGET, 0));
    assert.equal(await m.get(STATE), 1);
  });

  test('mode switches read off and ignore off', async () => {
    const m = await drying('autoPro');
    assert.equal(await m.get('On', 'auto-mode'), false);
    await m.set('On', false, 'auto-mode');
    assert.deepEqual(take(m), []);
    await m.set('On', true, 'auto-mode');
    assert.deepEqual(take(m), [['mode', 'autoPro']]);
    assert.equal(m.cached('On', 'auto-mode'), true);
  });

  test('power-off ends it', async () => {
    const m = await drying();
    const polls = followUps(m);
    await m.set('Active', 0);
    assert.equal(m.cached(STATE), 0);
    assert.equal(polls.length, 0);
    await m.report();
    await m.set('Active', 1);
    assert.deepEqual(take(m), [['power', false], ['power', true]]);
    assert.equal(m.cached(STATE), 2);
  });

  test('a cycle started by power-off shows at the next read', async () => {
    const m = await superior();
    const polls = followUps(m);
    await m.set('Active', 0);
    assert.deepEqual(polls, [3000]);
    assert.equal(m.cached('Active'), 0);
    await m.report();
    assert.equal(m.cached('Active'), 0, 'stale read');
    await m.report({ dryingMode: dry(1) });
    assert.equal(m.cached('Active'), 1);
    assert.equal(m.cached(STATE), 1);
  });

  test('turning back on before the cycle was seen ends it too', async () => {
    const m = await superior();
    await m.set('Active', 0);
    await m.set('Active', 1);
    assert.deepEqual(take(m), [['power', false], ['power', true], ['mode', 'manual']]);
  });

  test('no cycle is expected without auto dry or once the unit reports off', async () => {
    const m = await superior({ dryingMode: dry(0, 0) });
    const polls = followUps(m);
    await m.set('Active', 0);
    await m.set('Active', 1);
    assert.deepEqual(take(m), [['power', false], ['power', true]]);
    assert.equal(polls.length, 0);
    const off = await superior();
    await off.set('Active', 0);
    await off.report({ powerSwitch: 0 });
    await off.set('Active', 1);
    assert.deepEqual(take(off), [['power', false], ['power', true]]);
  });
});

describe('stale status after a command', () => {
  test('power and mode hold until the device catches up', async () => {
    const m = await open('Dual200S', { enabled: false });
    await m.set('Active', 1);
    await m.report();
    assert.equal(m.state.deviceStatus, 'off');
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get(STATE), 2);
    await m.set(TARGET, 1);
    assert.deepEqual(take(m), [['power', true], ['mode', 'auto']]);
    await m.report({ enabled: true });
    assert.equal(await m.get(TARGET), 1);
    await m.report({ mode: 'auto' });
    await m.report({ mode: 'manual' });
    assert.equal(await m.get(TARGET), 0);
  });

  test('target and mist hold', async (t) => {
    const m = await classic({ mode: 'auto' });
    const polls = followUps(m);
    const advance = fakeTime(t);
    await m.set(THRESHOLD, 70);
    await m.report();
    assert.equal(await m.get(THRESHOLD), 70);
    await m.set('RotationSpeed', 100);
    await m.report();
    assert.equal(await m.get('RotationSpeed'), 100);
    polls.length = 0;
    advance(201000);
    assert.ok(polls.length > 0 && polls.every((ms) => ms === 0));
    await m.report();
    assert.equal(m.cached(THRESHOLD), 60);
    assert.equal(m.cached('RotationSpeed'), 33);
  });

  test('turning back on after a stale "on" still sends power', async () => {
    const m = await classic();
    await m.set('Active', 0);
    await m.report();
    assert.equal(m.device.isOn, true);
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['power', false], ['power', true], ['mist', 9]]);
  });

  test('when a hold runs out the state is read again before it shows', async (t) => {
    const m = await classic();
    const polls = followUps(m);
    const advance = fakeTime(t);
    await m.scene(['Active', 1], ['RotationSpeed', 33]);
    await m.set('Active', 0);
    await m.report();
    advance(199000);
    assert.equal(m.cached('Active'), 0);
    assert.deepEqual(polls, []);
    advance(2000);
    assert.deepEqual(polls, [0]);
    assert.equal(m.cached('Active'), 0);
    assert.equal(await m.get('Active'), 0);
    await m.report();
    assert.equal(m.cached('Active'), 1);
  });

  test('a hold that nothing contradicted ends quietly', async (t) => {
    const m = await classic();
    const polls = followUps(m);
    const advance = fakeTime(t);
    await m.set('Active', 0);
    advance(201000);
    assert.deepEqual(polls, []);
    assert.equal(await m.get('Active'), 0);
    await m.report();
    assert.equal(m.cached('Active'), 1);
  });

  test('every driver holds for 200 seconds', async (t) => {
    const advance = fakeTime(t);
    for (const model of ['Classic300S', 'Classic200S', 'Dual200S', 'LUH-A602S-WUS', 'LUH-M101S-WUS', 'LEH-B381S', 'LUH-A603S-WUS']) {
      const m = await open(model, { enabled: false, powerSwitch: 0 });
      const polls = followUps(m);
      await m.set('Active', 1);
      polls.length = 0;
      advance(199000);
      await m.report();
      assert.equal(m.cached('Active'), 1, model);
      assert.deepEqual(polls, [], model);
      advance(2000);
      assert.deepEqual(polls, [0], model);
      await m.report();
      assert.equal(m.cached('Active'), 0, model);
    }
  });

  test('holds for at least 30 seconds when the driver reports no lag', async (t) => {
    class Prompt extends HumidifierAccessory {
      protected override setup() { Object.defineProperty(this.device, 'statusLagSeconds', { value: 0 }); super.setup(); }
    }
    const m = await classic({}, { using: Prompt });
    const polls = followUps(m);
    const advance = fakeTime(t);
    await m.set('Active', 0);
    await m.report();
    advance(29000);
    assert.deepEqual(polls, []);
    advance(2000);
    assert.deepEqual(polls, [0]);
  });

  test('the Superior 6000S holds for 200 seconds', async (t) => {
    const m = await superior({ powerSwitch: 0 });
    const polls = followUps(m);
    const advance = fakeTime(t);
    await m.set('Active', 1);
    advance(180000);
    await m.report();
    assert.equal(m.cached('Active'), 1);
    await m.set('RotationSpeed', 100);
    assert.deepEqual(take(m), [['power', true], ['mist', 9]]);
    advance(21000);
    assert.deepEqual(polls, [0]);
    assert.equal(m.cached('Active'), 1);
    await m.report();
    assert.equal(m.cached('Active'), 0);
  });

  test('expiry does not flash the old value', async (t) => {
    const m = await superior({ powerSwitch: 0, workMode: 'humidity', targetHumidity: 50 });
    const advance = fakeTime(t);
    await m.set(THRESHOLD, 60);
    advance(3000);
    await m.link.queue.idle();
    assert.equal(m.state.targetHumidity, 50, 'the follow-up read was stale');
    const seen: unknown[] = [];
    for (const c of ['Active', THRESHOLD]) m.char(c).on('change', (e: any) => { if (e.oldValue !== e.newValue) seen.push([c, e.newValue]); });
    Object.assign(m.cloud.status, { powerSwitch: 1, targetHumidity: 60 });
    m.cloud.delayMs = 20;
    m.cloud.clear();
    advance(200000);
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get(THRESHOLD), 60);
    await tick();
    await m.link.queue.idle();
    await tick();
    assert.equal(m.cloud.calls.filter((c) => c.isStatus).length, 1);
    assert.equal(m.state.targetHumidity, 60);
    assert.deepEqual(seen, []);
  });

  test('a failed re-read at expiry keeps the held value until the next read', async (t) => {
    const m = await superior({ workMode: 'humidity' });
    followUps(m);
    const advance = fakeTime(t);
    await m.set(THRESHOLD, 70);
    await m.report();
    advance(201000);
    m.cloud.failStatus = 'network';
    assert.equal(await m.report(), false);
    assert.equal(m.cached(THRESHOLD), 70);
    m.cloud.failStatus = null;
    await m.report();
    assert.equal(m.cached(THRESHOLD), 60);
  });

  test('a command while the re-read is due starts over', async (t) => {
    const m = await superior({ workMode: 'humidity' });
    followUps(m);
    const advance = fakeTime(t);
    await m.set(THRESHOLD, 70);
    await m.report();
    advance(201000);
    await m.set(THRESHOLD, 75);
    await m.report();
    assert.equal(m.cached(THRESHOLD), 75);
  });

  test('child lock, display and auto dry hold', async (t) => {
    const m = await superior({ workMode: 'humidity' }, { config: { extras: true } });
    const polls = followUps(m);
    const advance = fakeTime(t);
    const controls: [string, string?][] = [['LockPhysicalControls'], ['On', 'display'], ['On', 'drying-mode']];
    const shown = () => controls.map(([c, svc]) => m.cached(c, svc));
    assert.deepEqual(shown(), [0, true, true]);
    await m.scene([THRESHOLD, 70], ['LockPhysicalControls', 1], ['On', false, 'display'], ['On', false, 'drying-mode']);
    assert.deepEqual(shown(), [1, false, false]);
    advance(60000);
    await m.report();
    assert.equal(m.state.childLock, false);
    assert.deepEqual(shown(), [1, false, false]);
    polls.length = 0;
    await m.set('Active', 0);
    assert.deepEqual(polls, [], 'no drying cycle is expected with auto dry just turned off');
    await m.report({ childLockSwitch: 1, screenState: 0, dryingMode: dry(0, 0) });
    await m.report({ childLockSwitch: 0, screenState: 1, dryingMode: dry(0, 1) });
    assert.deepEqual(shown(), [0, true, true], 'released once confirmed');
  });

  test('refused settings hold nothing', async () => {
    const m = await superior({ workMode: 'sleep' }, { config: { extras: true } });
    followUps(m);
    m.cloud.handler = (c) => (c.isStatus ? undefined : IN_SLEEP);
    await rejectsHap(m.set('LockPhysicalControls', 1));
    await rejectsHap(m.set('On', false, 'drying-mode'));
    await m.set('On', false, 'display');
    assert.deepEqual([m.cached('LockPhysicalControls'), await m.get('On', 'drying-mode'), m.cached('On', 'display')], [0, true, true]);
  });

  test('a change made elsewhere ends the hold', async () => {
    const m = await superior({ targetHumidity: 50 }, MODES);
    followUps(m);
    await m.set(THRESHOLD, 60);
    await m.report();
    assert.deepEqual([m.cached(TARGET), m.cached(THRESHOLD)], [1, 60]);
    await m.report({ workMode: 'sleep', targetHumidity: 70 });
    assert.equal(m.cached(THRESHOLD), 70);
    assert.equal(m.cached('On', 'sleep-mode'), true);
    await m.report({ workMode: 'manual', targetHumidity: 50 });
    assert.deepEqual([m.cached(TARGET), m.cached(THRESHOLD)], [0, 50]);
  });

  test('a mist level chosen elsewhere ends the hold', async () => {
    const m = await superior();
    followUps(m);
    await m.set('RotationSpeed', 100);
    await m.report({ virtualLevel: 5 });
    assert.equal(m.cached('RotationSpeed'), 56);
  });

  test('values superseded by a later command count as stale', async () => {
    const m = await superior({ workMode: 'humidity', targetHumidity: 50 }, MODES);
    followUps(m);
    await m.set(THRESHOLD, 60);
    await m.report();
    await m.set(THRESHOLD, 70);
    for (const targetHumidity of [50, 60]) {
      await m.report({ targetHumidity });
      assert.equal(m.cached(THRESHOLD), 70);
    }
    await m.set('On', true, 'auto-mode');
    await m.set('On', true, 'sleep-mode');
    await m.report({ workMode: 'autoPro' });
    assert.equal(m.cached('On', 'sleep-mode'), true);
    await m.set('Active', 0);
    await m.set('Active', 1);
    await m.report({ powerSwitch: 0 });
    assert.equal(m.cached('Active'), 1);
  });

  test('an unknown reading does not end the hold', async () => {
    const m = await superior();
    followUps(m);
    await m.set(THRESHOLD, 70);
    await m.report({ workMode: 'mystery', targetHumidity: 0 });
    await m.report({ workMode: 'manual', targetHumidity: 60 });
    assert.deepEqual([m.cached(TARGET), m.cached(THRESHOLD)], [1, 70]);
  });

  test('the level a new mode starts at does not end a mist hold', async () => {
    const m = await superior({ workMode: 'humidity', virtualLevel: 9 });
    followUps(m);
    await m.set(TARGET, 0);
    await m.report();
    await m.set('RotationSpeed', 56);
    await m.set('RotationSpeed', 67);
    await m.report({ workMode: 'manual', virtualLevel: 1 });
    assert.equal(m.cached('RotationSpeed'), 67);
    await m.report({ virtualLevel: 6 });
    await m.set('RotationSpeed', 100);
    await m.report({ virtualLevel: 2 });
    assert.equal(m.cached('RotationSpeed'), 22, 'released again once the mode change is behind');
  });

  test('the LV600S keeps a held mist level between manual and its target mode', async () => {
    const cases: [string, Json, Json][] = [
      ['LUH-A602S-WUS', { mist_virtual_level: 1 }, { mode: 'humidity', mist_virtual_level: 9 }],
      ['LUH-A603S-WUS', { virtualLevel: 1 }, { workMode: 'humidity', virtualLevel: 9 }],
    ];
    for (const [model, start, fresh] of cases) {
      const m = await open(model, start, MODES);
      followUps(m);
      await m.set('RotationSpeed', 100);
      await m.set(TARGET, 1);
      await m.report();
      assert.deepEqual([m.cached(TARGET), m.cached('RotationSpeed')], [1, 100], model);
      await m.report(fresh);
      await m.set('RotationSpeed', 56);
      await m.set(TARGET, 0);
      await m.report();
      assert.deepEqual([m.cached(TARGET), m.cached('RotationSpeed')], [0, 56], model);
      // Sleep picks its own level.
      await m.set('On', true, 'sleep-mode');
      await m.report();
      assert.equal(m.cached('RotationSpeed'), 100, model);
    }
  });
});

describe('mode switches', () => {
  test('sleep on and off', async () => {
    const m = await classic({ enabled: false }, MODES);
    assert.equal(m.svc('sleep-mode').displayName, 'Sleep Mode');
    assert.equal(await m.get('On', 'sleep-mode'), false);
    await m.set('On', true, 'sleep-mode');
    assert.deepEqual(take(m), [['power', true], ['mode', 'sleep']]);
    assert.equal(m.cached('On', 'sleep-mode'), true);
    assert.equal(m.cached(TARGET), 1);
    await m.set('On', false, 'sleep-mode');
    assert.deepEqual(take(m), [['mode', 'auto']]);
    await m.set('On', false, 'sleep-mode');
    assert.deepEqual(take(m), []);
  });

  test('reads off while the device is off and ignores off then', async () => {
    const m = await classic({ enabled: false, mode: 'sleep' }, MODES);
    assert.equal(await m.get('On', 'sleep-mode'), false);
    await m.set('On', false, 'sleep-mode');
    assert.deepEqual(take(m), []);
    await m.scene(['Active', 1], ['On', false, 'sleep-mode']);
    assert.deepEqual(take(m), [['power', true], ['mode', 'auto']]);
  });

  test('wins over the primary mode and the slider', async () => {
    const m = await classic({}, MODES);
    await m.scene(['Active', 1], [TARGET, 1], ['RotationSpeed', 80], [THRESHOLD, 55], ['On', true, 'sleep-mode']);
    assert.deepEqual(take(m), [['power', true], ['mode', 'sleep'], ['target', 55]]);
    await m.scene(['RotationSpeed', 0], ['On', true, 'sleep-mode']);
    assert.deepEqual(take(m), []);
    await m.scene(['Active', 0], ['On', false, 'sleep-mode']);
    assert.deepEqual(take(m), [['power', false]]);
    assert.equal(m.cached('On', 'sleep-mode'), false);
  });

  test('follows the slider out of sleep', async () => {
    const m = await classic({ mode: 'sleep' }, MODES);
    assert.equal(m.cached('On', 'sleep-mode'), true);
    await m.set('RotationSpeed', 100);
    assert.equal(m.cached('On', 'sleep-mode'), false);
    await m.report({ mode: 'manual', mist_virtual_level: 9, mist_level: 3 });
    await m.report({ mode: 'mystery' });
    assert.equal(await m.get('On', 'sleep-mode'), false);
  });
});

describe('migration from 1.x', () => {
  function legacy(cid: string, extra: (a: PlatformAccessory, main: any) => void = () => {}) {
    const a = newAccessory('Bedroom', hap.uuid.generate(cid), hap.Categories.AIR_HUMIDIFIER);
    a.context.device = { cid, deviceType: 'x', details: { deviceStatus: 'on', targetHumidity: 45 } };
    const main = a.addService(S.HumidifierDehumidifier);
    main.updateCharacteristic(C.CurrentRelativeHumidity, 40);
    main.updateCharacteristic(C[THRESHOLD], 35);
    main.updateCharacteristic(C[STATE], 1);
    main.updateCharacteristic(C[TARGET], 1);
    main.getCharacteristic(C[THRESHOLD]).setProps({ minValue: 30, maxValue: 80, minStep: 1 });
    main.getCharacteristic(C[TARGET]).setProps({ validValues: [0, 1] });
    main.getCharacteristic(C.RotationSpeed);
    main.getCharacteristic(C.Name);
    main.addCharacteristic(C.WaterLevel);
    main.getCharacteristic(C.LockPhysicalControls);
    extra(a, main);
    return serialize(a);
  }

  test('drops the stub child lock and widens the range', async () => {
    const m = await mount('LUH-A602S-WUS', { cached: legacy('a') });
    assert.equal(m.describe(), 'HumidifierDehumidifier');
    assert.equal(m.has('LockPhysicalControls'), false);
    assert.deepEqual([m.char(THRESHOLD).props.minValue, m.char(THRESHOLD).props.maxValue], [0, 100]);
    assert.equal(m.cached(TARGET), 0);
    assert.equal(m.cached(THRESHOLD), 60);
    assert.equal(m.cached('CurrentRelativeHumidity'), 50);
    assert.ok(m.primary.isPrimaryService);
    await m.set(THRESHOLD, 35);
    assert.equal(m.state.targetHumidity, 40);
  });

  test('keeps cached readings while the device has none', async () => {
    const m = await mount('Classic300S', { cached: legacy('b'), prepare: (c) => { delete c.status.configuration; delete c.status.humidity; } });
    assert.equal(await m.get(THRESHOLD), 35);
    assert.equal(await m.get('CurrentRelativeHumidity'), 40);
  });

  test('keeps the Dual 200S slider step', async () => {
    const cached = legacy('c', (_, main) => main.getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 50 }));
    const m = await mount('Dual200S', { cached, status: { mist_virtual_level: 1 } });
    assert.equal(m.char('RotationSpeed').props.minStep, 50);
    assert.equal(m.cached('RotationSpeed'), 50);
    // 1.x already used 1 for auto on this model.
    await m.set(TARGET, 1);
    assert.deepEqual(take(m), [['mode', 'auto']]);
  });

  test('reuses a night light and removes one the model lacks', async () => {
    const light = (a: PlatformAccessory) => { a.addService(S.Lightbulb, 'Night Light', 'night-light').updateCharacteristic(C.Brightness, 50); };
    const m = await mount('Classic300S', { cached: legacy('d', light) });
    assert.equal(m.describe(), 'HumidifierDehumidifier, Lightbulb:night-light');
    assert.doesNotMatch(m.log.text(), /stale service/);
    const other = await mount('LUH-O451S-WUS', { cached: legacy('e', light) });
    assert.equal(other.describe(), 'HumidifierDehumidifier');
  });

  test('adopts untyped temperature and filter services', async () => {
    const cached = legacy('f', (a) => {
      a.addService(S.TemperatureSensor).getCharacteristic(C.CurrentTemperature).setProps({ minValue: -50, maxValue: 100, minStep: 0.1 });
      a.addService(S.FilterMaintenance).updateCharacteristic(C.FilterLifeLevel, 100);
    });
    const m = await mount('LEH-S601S', { cached });
    assert.equal(m.services.length, 4);
    assert.ok(m.find('auto-mode'));
    assert.doesNotMatch(m.log.text(), /stale service/);
    assert.equal(m.cached('FilterLifeLevel', 'FilterMaintenance'), 85);
    assert.ok(Math.abs(m.cached('CurrentTemperature', 'TemperatureSensor') - 21.1) < 0.01);
    assert.ok(m.has('LockPhysicalControls'));
  });

  test('an accessory restored before any data reports No Response', async () => {
    const m = await mount('Classic300S', { cached: legacy('g'), prepare: (c) => { c.failStatus = CODES.offline; } });
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.get(THRESHOLD));
    assert.ok(m.find('night-light'));
  });
});
