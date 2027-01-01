import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, Service } from 'homebridge';
import { HumidifierAccessory } from '../../src/accessories/humidifier';
import { C, CODES, type Call, type CloudDevice, FIXTURES, type Json, type MountOptions, type Mounted, S, models, mount, rejectsHap, tick, writeAs } from '../helpers/harness';

const ALL = models('humidifier');
const STATE = 'CurrentHumidifierDehumidifierState';
const TARGET = 'TargetHumidifierDehumidifierState';
const THRESHOLD = 'RelativeHumidityHumidifierThreshold';

interface Setup { on?: boolean; mode?: string; mist?: number; humidity?: number; target?: number; empty?: boolean; lifted?: boolean; paused?: boolean; autoStop?: boolean }

/** What each model is expected to offer. Modes are the values on the wire. */
interface Spec {
  /** Mode that follows the target. */
  auto: string;
  /** Other modes in which the target applies. */
  alsoTargets?: string[];
  /** Modes in which the target does not apply, besides manual. */
  others?: string[];
  levels: 2 | 9;
  min: 30 | 40;
  /** The mist level can be chosen inside the target mode. */
  mistInAuto?: boolean;
  lock?: boolean;
  light?: 'dim' | 'rgb';
  /** Services shown by default after the humidifier. */
  shown?: string[];
  /** Services added by turning every extra on, in order. */
  extras: string[];
}

const MAIN = 'HumidifierDehumidifier';
const LIGHT = 'Lightbulb:night-light';
const SENSORS = ['FilterMaintenance:filter', 'TemperatureSensor:temperature'];
const SLEEP = 'Switch:sleep-mode';
const WARM = 'Fanv2:warm-mist';
const DISPLAY = 'Switch:display';
const TIMER = 'Switch:timer';
const STOP = 'Switch:auto-stop';
const DRY = 'Switch:drying-mode';
const BASIC = [DISPLAY, TIMER, STOP];

const SPECS: Record<string, Spec> = {
  Classic300S: { auto: 'auto', alsoTargets: ['sleep'], levels: 9, min: 30, light: 'dim', shown: [LIGHT], extras: [SLEEP, ...BASIC] },
  Classic200S: { auto: 'auto', levels: 9, min: 30, extras: BASIC },
  Dual200S: { auto: 'auto', levels: 2, min: 30, extras: BASIC },
  'LUH-D301S-WUSR': { auto: 'auto', levels: 2, min: 30, light: 'rgb', shown: [LIGHT], extras: BASIC },
  'LUH-A602S-WUS': { auto: 'humidity', others: ['sleep'], levels: 9, min: 40, mistInAuto: true, extras: [SLEEP, WARM, DISPLAY, TIMER] },
  'LUH-A603S-WUS': { auto: 'humidity', others: ['sleep'], levels: 9, min: 40, mistInAuto: true, extras: [SLEEP, WARM, DISPLAY, TIMER] },
  'LUH-O451S-WEU': { auto: 'auto', levels: 9, min: 40, light: 'rgb', shown: [LIGHT], extras: [WARM, ...BASIC] },
  'LUH-O451S-WUS': { auto: 'auto', others: ['sleep'], levels: 9, min: 40, extras: [SLEEP, WARM, ...BASIC] },
  'LUH-O451S-WUSR': { auto: 'auto', levels: 9, min: 40, extras: [WARM, ...BASIC] },
  'LUH-M101S-WUS': { auto: 'auto', others: ['sleep'], levels: 9, min: 40, extras: [SLEEP, ...BASIC] },
  'LUH-M101S-WEUR': { auto: 'auto', others: ['sleep'], levels: 9, min: 40, light: 'dim', shown: [LIGHT], extras: [SLEEP, ...BASIC] },
  'LEH-S601S': {
    auto: 'humidity', others: ['autoPro', 'sleep'], levels: 9, min: 30, lock: true,
    shown: [...SENSORS, 'Switch:auto-mode'], extras: [SLEEP, DISPLAY, STOP, DRY],
  },
  'LEH-B381S': {
    auto: 'autoPro', others: ['sleep'], levels: 2, min: 30, lock: true, light: 'dim',
    shown: [...SENSORS, LIGHT], extras: [SLEEP, DISPLAY, STOP, DRY],
  },
};
const PERCENT = { 2: [50, 100], 9: [11, 22, 33, 44, 56, 67, 78, 89, 100] };
const NAMES: Record<string, string> = {
  'night-light': 'Night Light', 'sleep-mode': 'Sleep Mode', 'auto-mode': 'Auto Mode', 'warm-mist': 'Warm Mist',
  display: 'Display', timer: 'Timer', 'auto-stop': 'Auto Stop', 'drying-mode': 'Auto Dry', filter: 'Filter', temperature: 'Temperature',
};

/** Write neutral fields into whichever status format the model uses. */
function put(model: string, s: Json, v: Setup): void {
  const modern = 'powerSwitch' in s;
  const bit = (b: boolean) => (modern ? Number(b) : b);
  const set = (classic: string, camel: string, value: unknown) => { if (value !== undefined) s[modern ? camel : classic] = value; };
  const flag = (classic: string, camel: string, value?: boolean) => set(classic, camel, value === undefined ? undefined : bit(value));
  flag('enabled', 'powerSwitch', v.on);
  set('mode', 'workMode', v.mode);
  set('mist_virtual_level', 'virtualLevel', v.mist);
  set('mist_level', 'mistLevel', v.mist === undefined ? undefined : SPECS[model].levels === 9 ? Math.ceil(v.mist / 3) : v.mist);
  set('humidity', 'humidity', v.humidity);
  if (v.target !== undefined) { if (modern) s.targetHumidity = v.target; else s.configuration.auto_target_humidity = v.target; }
  flag('water_lacks', 'waterLacksState', v.empty);
  flag('water_tank_lifted', 'waterTankLifted', v.lifted);
  flag('automatic_stop_reach_target', 'autoStopState', v.paused);
  if (v.autoStop !== undefined) { if (modern) s.autoStopSwitch = Number(v.autoStop); else s.configuration.automatic_stop = v.autoStop; }
}

const open = (model: string, v: Setup = {}, opts: MountOptions = {}) =>
  mount(model, { ...opts, prepare: (c: CloudDevice) => put(model, c.status, { mist: 1, autoStop: true, ...v }) });
const report = (m: Mounted, v: Setup) => { put(m.cloud.model, m.cloud.status, v); return m.report(); };

/** Commands in a neutral form. */
function wire(m: Mounted): unknown[][] {
  return m.cloud.commands.map((c: Call) => {
    const d = c.data;
    switch (c.op) {
      case 'setSwitch': return ['power', Boolean(d.enabled ?? d.powerSwitch)];
      case 'setHumidityMode': return ['mode', d.mode ?? d.workMode];
      case 'setVirtualLevel': return d.type === 'warm' ? ['warm', d.level] : ['mist', d.level ?? d.virtualLevel];
      case 'setLevel': return ['warm', d.warmLevel];
      case 'setTargetHumidity': return ['target', d.target_humidity ?? d.targetHumidity];
      default: return [c.op, d];
    }
  });
}

const perms = (c: Characteristic) => c.props.perms as string[];
const chars = (m: Mounted): [Service, Characteristic][] =>
  m.services.flatMap((s) => s.characteristics.filter((c) => c.UUID !== C.Name.UUID).map((c): [Service, Characteristic] => [s, c]));
const layout = (m: Mounted) => m.services.map((s) => ({
  uuid: s.UUID, subtype: s.subtype ?? '', primary: s.isPrimaryService, linked: s.linkedServices.length,
  chars: s.characteristics.map((c) => `${c.UUID}:${JSON.stringify(c.props)}`).sort(),
}));

function sample(c: Characteristic): any {
  const p = c.props;
  if (p.format === 'bool') return !c.value;
  if (p.validValues?.length) return p.validValues.find((v) => v !== c.value) ?? p.validValues[0];
  return c.value === p.maxValue ? p.minValue : p.maxValue;
}

const wireMode = (m: Mounted): string | null => (m.state.mode === null ? null : m.device.mistModes[m.state.mode]);
/** How a device refuses a command. */
const refusal = (code: number) => ({ traceId: '1', code: 0, msg: 'request success', module: null, stacktrace: null, result: { traceId: '1', code } });

test('every humidifier has an expected layout', () => {
  assert.deepEqual([...ALL].sort(), Object.keys(SPECS).sort());
});

test('every humidifier driver has a fixture', () => {
  const classes = new Set(ALL.map((m) => FIXTURES[m].className));
  for (const c of ['VeSyncHumid200300S', 'VeSyncHumid200S', 'VeSyncHumid1000S', 'VeSyncSuperior6000S', 'VeSyncSproutHumid', 'VeSyncLV600S']) {
    assert.ok(classes.has(c), c);
  }
});

for (const [model, spec] of Object.entries(SPECS)) {
  const { auto, min, levels: top, alsoTargets = [], others = [] } = spec;
  const max = 80;
  const toAuto = ['mode', auto];
  const toManual = ['mode', 'manual'];
  const targets = [auto, ...alsoTargets];
  const rest = ['manual', ...others];

  describe(model, () => {
    for (const [label, config] of [['default', {}], ['all extras', { extras: true }]] as [string, Json][]) {
      test(`reads, writes and remounts (${label})`, async () => {
        // The untouched fixture, which reports an out-of-range level on two-level models.
        const m = await mount(model, { config });
        assert.ok(m.handler instanceof HumidifierAccessory);
        assert.equal(m.primary.UUID, S.HumidifierDehumidifier.UUID);
        assert.equal(m.services.filter((s) => s.isPrimaryService).length, 1);
        assert.ok(m.primary.isPrimaryService);
        const before = layout(m);
        for (const [, c] of chars(m)) if (perms(c).includes('pr')) assert.notEqual(await c.handleGetRequest(), null, c.displayName);
        for (const [s, c] of chars(m)) {
          if (!perms(c).includes('pw')) continue;
          if (!m.device.isOn) await m.set('Active', 1);
          for (let i = 0; i < 2; i++) {
            const v = sample(c);
            await writeAs(c, v).catch((e) => assert.fail(`${s.subtype || 'primary'} ${c.displayName} -> ${v}: ${e} ${m.log.text('warn')}`));
            await tick(1);
          }
        }
        assert.equal(m.log.text('error'), '');
        const r = await m.remount();
        assert.deepEqual(layout(r), before);
        for (const [, c] of chars(r)) if (perms(c).includes('pr')) await c.handleGetRequest();
      });
    }

    test('layout', async () => {
      const m = await open(model);
      const base = [MAIN, ...(spec.shown ?? [])];
      assert.equal(m.describe(), base.join(', '));
      const expected = ['Active', STATE, TARGET, 'CurrentRelativeHumidity', THRESHOLD, 'RotationSpeed', 'WaterLevel', ...(spec.lock ? ['LockPhysicalControls'] : [])];
      assert.deepEqual(chars(m).filter(([s]) => s === m.primary).map(([, c]) => c.UUID).sort(), expected.map((c) => C[c].UUID).sort());
      assert.deepEqual(m.char(TARGET).props.validValues, [0, 1]);
      if (spec.light) {
        const light = ['On', 'Brightness', ...(spec.light === 'rgb' ? ['Hue', 'Saturation'] : [])];
        assert.deepEqual(chars(m).filter(([s]) => s.subtype === 'night-light').map(([, c]) => c.UUID).sort(), light.map((c) => C[c].UUID).sort());
      }
      assert.deepEqual(m.primary.linkedServices.map((s) => s.subtype), base.includes(SENSORS[0]) ? ['filter'] : []);

      const all = await open(model, {}, { config: { extras: true } });
      assert.equal(all.describe(), [...base, ...spec.extras].join(', '));
      for (const s of all.services.slice(1)) assert.equal(s.displayName, NAMES[s.subtype!], s.subtype);
    });

    test('reads come from cached state', async () => {
      const m = await open(model, { humidity: 42, target: 55, mist: top });
      assert.equal(await m.get('Active'), 1);
      assert.equal(await m.get(STATE), 2);
      assert.equal(await m.get(TARGET), 0);
      assert.equal(await m.get('CurrentRelativeHumidity'), 42);
      assert.equal(await m.get(THRESHOLD), 55);
      assert.equal(await m.get('RotationSpeed'), 100);
      assert.equal(await m.get('WaterLevel'), 100);
      assert.equal(m.cloud.calls.length, 0);

      await report(m, { paused: true });
      assert.equal(m.cached(STATE), 2, 'the stop flag means nothing in manual');
      await report(m, { mode: auto });
      assert.equal(m.cached(STATE), 1);
      await report(m, { paused: false, empty: true });
      assert.equal(m.cached(STATE), 1);
      assert.equal(m.cached('WaterLevel'), 0);
      await report(m, { empty: false, lifted: true });
      assert.equal(m.cached(STATE), 1);
      assert.equal(m.cached('WaterLevel'), 0);
      await report(m, { lifted: false, mode: 'something-new' });
      assert.equal(m.state.mode, null);
      assert.equal(m.cached(STATE), 2);
      await report(m, { on: false, mode: auto });
      assert.equal(m.cached('Active'), 0);
      assert.equal(m.cached(STATE), 0);
      assert.equal(m.cached('RotationSpeed'), 0);
      assert.equal(m.cached(TARGET), 1);
      assert.equal(m.cached(THRESHOLD), 55);
    });

    test('target state mapping', async () => {
      for (const [legacy, on, off] of [[false, 1, 0], [true, 0, 1]] as const) {
        const m = await open(model, {}, { config: { legacyHumidifierModes: legacy } });
        assert.deepEqual(m.char(TARGET).props.validValues, [0, 1]);
        for (const mode of targets) {
          await report(m, { mode });
          assert.equal(await m.get(TARGET), on, mode);
          await m.set(TARGET, on);
          assert.deepEqual(wire(m), [], `${mode} is kept`);
        }
        for (const mode of rest) {
          await report(m, { mode });
          assert.equal(await m.get(TARGET), off, mode);
        }
        await report(m, { mode: 'manual' });
        await m.set(TARGET, on);
        assert.deepEqual(wire(m), [toAuto]);
        assert.equal(m.cached(TARGET), on);
        m.cloud.clear();
        await m.set(TARGET, off);
        assert.deepEqual(wire(m), [toManual]);
        assert.equal(m.cached(TARGET), off);
      }
    });

    test('power on keeps the mode the device resumes in', async () => {
      for (const mode of [...targets, ...rest]) {
        const m = await open(model, { on: false, mode });
        await m.set('Active', 1);
        assert.deepEqual(wire(m), [['power', true]]);
        assert.equal(wireMode(m), mode);
        assert.equal(m.cached('Active'), 1);
        assert.equal(m.cached(STATE), 2);
        await m.set('Active', 0);
        assert.deepEqual(wire(m), [['power', true], ['power', false]]);
        assert.equal(m.cached(STATE), 0);
        assert.equal(m.cached('RotationSpeed'), 0);
      }
    });

    test('every mist level round-trips', async () => {
      const m = await open(model);
      assert.equal(m.char('RotationSpeed').props.minStep, top === 2 ? 50 : 1);
      for (const [i, pct] of PERCENT[top].entries()) {
        m.cloud.clear();
        await m.set('RotationSpeed', pct);
        assert.deepEqual(wire(m), [['mist', i + 1]]);
        assert.equal(m.state.mistVirtualLevel, i + 1);
        assert.equal(await m.get('RotationSpeed'), pct);
        assert.equal(m.cached('RotationSpeed'), pct);
      }
    });

    test('mode and mist from off', async () => {
      const m = await open(model, { on: false });
      await m.set(TARGET, 1);
      assert.deepEqual(wire(m), [['power', true], toAuto]);
      assert.equal(wireMode(m), auto);
      assert.equal(m.cached(TARGET), 1);
      m.cloud.clear();
      await m.set(TARGET, 1);
      assert.deepEqual(wire(m), []);
      await m.set('RotationSpeed', 100);
      assert.deepEqual(wire(m), spec.mistInAuto ? [['mist', top]] : [toManual, ['mist', top]]);
      assert.equal(wireMode(m), spec.mistInAuto ? auto : 'manual');
      assert.equal(m.cached(TARGET), spec.mistInAuto ? 1 : 0);
      m.cloud.clear();
      await m.set(TARGET, 0);
      m.cloud.clear();
      await m.set('Active', 0);
      await m.set('RotationSpeed', 100);
      // With auto dry on, the power-off may have started a cycle that only a mode command ends.
      assert.deepEqual(wire(m), [['power', false], ['power', true], ...(spec.extras.includes(DRY) ? [toManual] : []), ['mist', top]]);
    });

    test('target humidity range and power-on', async () => {
      const m = await open(model, { on: false, mode: auto });
      const p = m.char(THRESHOLD).props;
      assert.deepEqual([p.minValue, p.maxValue, p.minStep], [0, 100, 1]);
      await m.set(THRESHOLD, 10);
      assert.deepEqual(wire(m), [['power', true], ['target', min]]);
      assert.equal(m.state.targetHumidity, min);
      assert.equal(m.cached(THRESHOLD), min);
      assert.equal(m.cached('Active'), 1);
      // 50% in the room is above the lowest target.
      assert.equal(m.cached(STATE), 1);
      await m.set(THRESHOLD, 100);
      assert.deepEqual(wire(m)[2], ['target', max]);
      assert.equal(m.cached(THRESHOLD), max);
      assert.equal(m.cached(STATE), 2);
    });

    test('the pause estimate respects the auto stop setting', async () => {
      const m = await open(model, { mode: auto, autoStop: false });
      await m.set(THRESHOLD, 45);
      assert.equal(m.cached(STATE), spec.extras.includes(STOP) ? 2 : 1);
    });

    test('the pause estimate follows the band around the target', async () => {
      const { stop, resume } = (await open(model)).device.autoStopBand;
      // The lowest target at which a paused unit resumes in a room at 60%.
      const resumes = Math.max(60 - resume, 61 - stop);
      const stops = 60 - stop;
      const quiet = async (v: Setup) => { const m = await open(model, { mode: auto, humidity: 60, ...v }); m.link.pollLater = () => {}; return m; };

      for (const [target, want] of [[stops + 1, 2], [stops, 1]]) {
        const m = await quiet({ on: false, target });
        await m.set('Active', 1);
        assert.equal(m.cached(STATE), want, `on at ${target}`);
      }
      const running = await quiet({ target: 75 });
      await running.set(THRESHOLD, stops + 1);
      assert.equal(running.cached(STATE), 2);
      await running.set(THRESHOLD, stops);
      assert.equal(running.cached(STATE), 1);
      const paused = await quiet({ target: 45, paused: true });
      await paused.set(THRESHOLD, resumes - 1);
      assert.equal(paused.cached(STATE), 1);
      await paused.set(THRESHOLD, resumes);
      assert.equal(paused.cached(STATE), 2);

      const high = await quiet({ humidity: 75, target: 55 });
      await high.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 55]);
      assert.equal(high.cached(STATE), 2);
      await high.set(THRESHOLD, 56);
      assert.equal(high.cached(STATE), 2, 'asking for more does not stop it');
      const low = await quiet({ humidity: 40, target: 65, paused: true });
      await low.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 65]);
      assert.equal(low.cached(STATE), 1);
      await low.set(THRESHOLD, 64);
      assert.equal(low.cached(STATE), 1, 'asking for less does not start it');
    });

    test('a target on its own enters a mode that takes it', async () => {
      for (const mode of rest) {
        const m = await open(model, { mode });
        await m.set(THRESHOLD, 65);
        assert.deepEqual(wire(m), [toAuto, ['target', 65]], mode);
        assert.equal(wireMode(m), auto);
        assert.equal(m.cached(TARGET), 1);
      }
      for (const mode of targets) {
        const m = await open(model, { mode });
        await m.set(THRESHOLD, 65);
        assert.deepEqual(wire(m), [['target', 65]], mode);
      }
    });

    test('scene batches', async () => {
      const m = await open(model, { on: false });
      await m.scene(['RotationSpeed', 0], [THRESHOLD, 70], [TARGET, 1], ['Active', 1]);
      assert.deepEqual(wire(m), [['power', true], toAuto, ['target', 70]]);
      m.cloud.clear();
      await m.scene(['RotationSpeed', 100], [TARGET, 1], ['Active', 1]);
      assert.deepEqual(wire(m), spec.mistInAuto ? [['power', true], ['mist', top]] : [['power', true]]);
      assert.equal(wireMode(m), auto);
      m.cloud.clear();
      await m.scene(['RotationSpeed', 100], [TARGET, 0]);
      assert.deepEqual(wire(m), [toManual, ['mist', top]]);
      m.cloud.clear();
      await m.scene(['RotationSpeed', 100], [THRESHOLD, 50], [TARGET, 1], ['Active', 0]);
      assert.deepEqual(wire(m), [['power', false]]);
      m.cloud.clear();
      await report(m, { on: false, mode: 'manual' });
      await m.scene(['Active', 1], ['RotationSpeed', 0]);
      assert.deepEqual(wire(m), [['power', true]]);
      m.cloud.clear();
      await m.set('RotationSpeed', 0);
      assert.deepEqual(wire(m), [['power', false]]);
    });

    test('rejected commands leave state unchanged', async () => {
      const m = await open(model, { mode: auto }, { config: { extras: true } });
      const snapshot = () => JSON.stringify({ ...m.state.toJSON(), lastUpdateTs: 0, timer: null });
      const before = snapshot();
      m.cloud.handler = (c) => (c.isStatus ? undefined : refusal(11000000));
      await rejectsHap(m.set('Active', 0));
      await rejectsHap(m.set(TARGET, 0));
      await rejectsHap(m.set('RotationSpeed', 100));
      await rejectsHap(m.set(THRESHOLD, 70));
      for (const [s, c] of chars(m)) {
        if (s === m.primary && c.UUID !== C.LockPhysicalControls.UUID) continue;
        if (!perms(c).includes('pw') || c.UUID === C.SetDuration.UUID) continue;
        const v = c.props.format === 'bool' ? !c.value : c.UUID === C.Active.UUID ? Number(!c.value) : sample(c);
        await rejectsHap(writeAs(c, v));
      }
      assert.equal(snapshot(), before);
      await tick();
      assert.equal(m.cached('Active'), 1);
      assert.equal(m.cached(TARGET), 1);
      assert.equal(m.cached(THRESHOLD), 60);
    });

    test('offline', async () => {
      const m = await open(model, {}, { config: { extras: true } });
      m.cloud.failStatus = CODES.offline;
      await m.report();
      for (const [, c] of chars(m)) if (perms(c).includes('pr')) await rejectsHap(c.handleGetRequest());
      await rejectsHap(m.set('Active', 0));
      assert.deepEqual(m.cloud.ops, []);
      m.cloud.failStatus = null;
      await m.report();
      assert.equal(await m.get('Active'), 1);
    });
  });
}
