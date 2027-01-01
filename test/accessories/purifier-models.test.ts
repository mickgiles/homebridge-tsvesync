import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, Service } from 'homebridge';
import { accessoriesFor } from '../../src/accessories';
import { C, CODES, type Json, type Mounted, S, hap, models, mount, rejectsHap, testConfig, tick } from '../helpers/harness';

/** Slider positions as [percent, what the purifier is told to run]. */
type Notch = [number, 'sleep' | 'turbo' | number];
const FOUR: Notch[] = [[25, 'sleep'], [50, 1], [75, 2], [100, 3]];
const FIVE: Notch[] = [[20, 'sleep'], [40, 1], [60, 2], [80, 3], [100, 4]];

const PREFS = ['auto-default', 'auto-efficient', 'auto-quiet'];
const ODOR = ['auto-odor-shield-quiet', 'auto-odor-shield-balanced', 'auto-odor-shield-performance'];
const BASE = ['display', 'timer'];

interface Model {
  /** Request format: Core, LV-PUR131S, LV-RH131S or V2. */
  api: 'core' | '131' | 'rh131' | 'v2';
  notches: Notch[];
  /** Services after the primary one, by default. */
  services: string[];
  /** Services `extras: true` adds. */
  extras: string[];
  /** Filter life in the fixture. */
  filter?: number;
  lock?: boolean;
  auto?: boolean;
  airQuality?: boolean;
  reset?: boolean;
  /** Work mode sent for AUTO on V2. */
  autoWire?: string;
  /** Whether MANUAL is sent as a mode instead of a fan level. */
  manualMode?: boolean;
}

const core = (notches: Notch[], more: Partial<Model> = {}): Model => ({ api: 'core', notches, services: ['filter'], extras: [...BASE, ...PREFS], ...more });
const v2 = (notches: Notch[], extras: string[], more: Partial<Model> = {}): Model => ({ api: 'v2', notches, services: ['filter'], extras: [...BASE, ...extras], ...more });
const eleva = v2(FIVE, ['light-detection', 'quiet-period'], { services: ['filter', 'carbon-filter'], filter: 96, manualMode: true });
const pet = { autoWire: 'odorShieldBalanced' };

/** What every purifier family exposes. */
const MODELS: Record<string, Model> = {
  Core200S: core(FOUR, { extras: [...BASE, 'night-light'], auto: false, airQuality: false, reset: true }),
  Core300S: core(FOUR),
  Core400S: core(FIVE, { reset: true }),
  Core600S: core(FIVE),
  'LV-PUR131S': { api: '131', notches: FOUR, services: ['filter'], extras: ['display'], lock: false },
  'LV-RH131S': { api: 'rh131', notches: FOUR, services: ['filter'], extras: ['display'], manualMode: true },
  'LAP-V102S': v2(FIVE, [...PREFS, 'light-detection'], { services: ['filter', 'pet-mode'] }),
  'LAP-V201S': v2(FIVE, [...PREFS, 'light-detection'], { services: ['filter', 'pet-mode'] }),
  EL551S: v2([[20, 'sleep'], [40, 1], [60, 2], [80, 3], [100, 'turbo']], ['light-detection']),
  'LAP-B851S-WUS': v2([[25, 1], [50, 2], [75, 3], [100, 4]], PREFS, { filter: 72 }),
  'LAP-P501S': v2(FOUR, [...ODOR, 'buzzer', 'auto-clean'], pet),
  'LAP-P201S': v2(FOUR, [...ODOR, 'buzzer'], { ...pet, filter: 90 }),
  'LAP-C341S': eleva,
  'LAP-C511S': eleva,
};

const TYPE: Record<string, string> = { filter: 'FilterMaintenance', 'carbon-filter': 'FilterMaintenance', 'night-light': 'Lightbulb' };
const layoutOf = (subtypes: string[]) => ['AirPurifier', ...subtypes.map((s) => `${TYPE[s] ?? 'Switch'}:${s}`)].join(', ');

const perms = (c: Characteristic) => c.props.perms as string[];
const layout = (m: Mounted) => m.services.map((s) => ({
  uuid: s.UUID, subtype: s.subtype ?? '', primary: s.isPrimaryService, linked: s.linkedServices.length,
  chars: s.characteristics.map((c) => `${c.UUID}:${JSON.stringify(c.props)}`).sort(),
}));
const chars = (m: Mounted): [Service, Characteristic][] =>
  m.services.flatMap((s) => s.characteristics.filter((c) => c.UUID !== C.Name.UUID).map((c): [Service, Characteristic] => [s, c]));
const charNames = (s: Service) => s.characteristics.map((c) => c.constructor.name).filter((n) => n !== 'Name').sort();

/** The last command as [operation, the value that matters]. */
function last(m: Mounted): [string, unknown] {
  const { op, data: d } = m.cloud.last;
  const name = op.split('/').pop()!;
  return [name, d.manualSpeedLevel ?? d.level ?? d.workMode ?? d.mode ?? d.powerSwitch ?? d.enabled ?? d.status];
}
const POWER = { core: 'setSwitch', rh131: 'setSwitch', v2: 'setSwitch',  '131': 'airPurifierPowerSwitchCtl' };
const powerCmd = (spec: Model, on: boolean) => [POWER[spec.api], spec.api === 'v2' ? Number(on) : spec.api === '131' ? (on ? 'on' : 'off') : on];
const notchCmd = (spec: Model, n: Notch[1]) => typeof n === 'number'
  ? [spec.api === '131' ? 'airPurifierSpeedCtl' : 'setLevel', n]
  : [spec.api === '131' ? 'airPurifierRunModeCtl' : 'setPurifierMode', n];
const autoCmd = (spec: Model) => [spec.api === '131' ? 'airPurifierRunModeCtl' : 'setPurifierMode', spec.autoWire ?? 'auto'];

/** Status fields for power, mode and level in each wire format. */
function wire(spec: Model, on: boolean, mode: string, level: number, setLevel = level): Json {
  if (spec.api === 'v2') return { powerSwitch: Number(on), workMode: mode === 'auto' ? spec.autoWire ?? mode : mode, fanSpeedLevel: level, manualSpeedLevel: setLevel };
  if (spec.api === '131') return { deviceStatus: on ? 'on' : 'off', mode, level };
  return { enabled: on, mode, level };
}

/** A valid value to write, preferring a change. */
function sample(c: Characteristic): any {
  const p = c.props;
  if (p.format === 'bool') return !c.value;
  if (p.validValues?.length) return p.validValues.find((v) => v !== c.value) ?? p.validValues[0];
  return c.value === p.maxValue ? p.minValue : p.maxValue;
}

async function exercise(m: Mounted): Promise<void> {
  for (const [, c] of chars(m)) {
    if (perms(c).includes('pr')) assert.notEqual(await c.handleGetRequest(), null, c.displayName);
  }
  for (const [s, c] of chars(m)) {
    if (!perms(c).includes('pw')) continue;
    const where = `${s.subtype || 'primary'} ${c.displayName}`;
    // Keep the purifier running so every control has something to act on.
    if (!m.device.isOn) await m.set('Active', 1);
    const write = async (value: any) => {
      m.cloud.clear();
      await c.handleSetRequest(value).catch((e) => assert.fail(`${where} -> ${value}: ${e} ${m.log.text('warn')}`));
      await tick(2);
      // An idle timer stores its duration, and the default auto preference cannot be switched off.
      const local = c.UUID === C.SetDuration.UUID || (s.subtype === 'auto-default' && value === false);
      assert.equal(m.cloud.ops.length > 0, !local, `${where} -> ${value}: ${m.cloud.ops.join() || 'no command'}`);
      if (perms(c).includes('pr') && !(local && value === false)) assert.equal(await c.handleGetRequest(), value, `${where} -> ${value}`);
    };
    await write(sample(c));
    if (c.UUID !== C.ResetFilterIndication.UUID) await write(sample(c));
  }
  assert.equal(m.log.text('error'), '');
}

test('the table covers every purifier', () => assert.deepEqual(Object.keys(MODELS).sort(), models('purifier').sort()));

for (const [model, spec] of Object.entries(MODELS)) {
  const hasAuto = spec.auto ?? true;
  const hasLock = spec.lock ?? true;
  const levels = spec.notches.filter((n): n is [number, number] => typeof n[1] === 'number');
  const [topPct, top] = levels[levels.length - 1];
  const [midPct, mid] = levels[1];

  describe(model, () => {
    test('default layout', async () => {
      const m = await mount(model);
      assert.equal(m.describe(), layoutOf(spec.services));
      assert.deepEqual(charNames(m.primary), ['Active', 'CurrentAirPurifierState', ...(hasLock ? ['LockPhysicalControls'] : []), 'RotationSpeed', 'TargetAirPurifierState']);
      assert.deepEqual(m.primary.linkedServices.map((s) => s.subtype), spec.services.filter((s) => s.endsWith('filter')));
      assert.deepEqual(charNames(m.svc('filter')), ['FilterChangeIndication', 'FilterLifeLevel']);
      assert.equal(await m.get('FilterLifeLevel', 'filter'), spec.filter ?? 80);
      assert.deepEqual(m.char('TargetAirPurifierState').props.validValues, hasAuto ? [0, 1] : [0]);
      const { minValue, maxValue, minStep } = m.char('RotationSpeed').props;
      assert.deepEqual([minValue, maxValue, minStep], [0, 100, spec.notches[0][0]]);
      assert.deepEqual(accessoriesFor(m.device, hap, testConfig()).map((s) => s.suffix), spec.airQuality ?? true ? ['', '-AQ'] : ['']);
    });

    test('layout with extras', async () => {
      const m = await mount(model, { config: { extras: true } });
      assert.equal(m.describe(), layoutOf([...spec.services, ...spec.extras]));
      const r = await mount(model, { config: { extras: { resetFilter: true } } });
      assert.equal(r.has('ResetFilterIndication', 'filter'), spec.reset ?? false);
    });

    for (const [label, config] of [['default', {}], ['all extras', { extras: true }],
      ['embedded', { separateAirQuality: false, extras: { resetFilter: true, sensors: true, modes: true, settings: true } }]] as [string, Json][]) {
      test(`reads, writes and remounts (${label})`, async () => {
        const m = await mount(model, { config });
        assert.equal(m.primary.UUID, S.AirPurifier.UUID);
        assert.ok(m.primary.isPrimaryService);
        assert.equal(m.services.filter((s) => s.isPrimaryService).length, 1);
        const before = layout(m);
        await exercise(m);
        const r = await m.remount();
        assert.deepEqual(layout(r), before);
        for (const [, c] of chars(r)) if (perms(c).includes('pr')) await c.handleGetRequest();
      });
    }

    test('setup before the first poll gives the same layout', async () => {
      const early = await mount(model, { config: { extras: true }, prepare: (c) => { c.failStatus = CODES.offline; } });
      await rejectsHap(early.get('Active'));
      assert.equal(early.describe(), layoutOf([...spec.services, ...spec.extras]));
      early.cloud.failStatus = null;
      assert.ok(await early.report());
      assert.equal(await early.get('Active'), 1);
    });

    test('every slider notch round-trips with one command', async () => {
      const m = await mount(model);
      for (const [pct, n] of spec.notches) {
        m.cloud.clear();
        await m.set('RotationSpeed', pct);
        assert.equal(m.cloud.ops.length, 1, m.cloud.ops.join());
        assert.deepEqual(last(m), notchCmd(spec, n));
        assert.equal(await m.get('RotationSpeed'), pct);
        assert.equal(m.cached('RotationSpeed'), pct);
        assert.equal(await m.get('TargetAirPurifierState'), 0);
      }
    });

    test('every reported notch shows at its position', async () => {
      const m = await mount(model);
      for (const [pct, n] of spec.notches) {
        await m.report(typeof n === 'number' ? wire(spec, true, 'manual', n) : wire(spec, true, n, 1));
        assert.equal(m.cached('RotationSpeed'), pct, String(n));
      }
    });

    test('mode writes and power from off', async () => {
      const m = await mount(model, { status: wire(spec, false, hasAuto ? 'auto' : 'sleep', mid) });
      assert.equal(await m.get('Active'), 0);
      assert.equal(m.cached('Active'), 0);
      assert.equal(await m.get('CurrentAirPurifierState'), 0);
      assert.equal(await m.get('RotationSpeed'), 0);
      await m.set('TargetAirPurifierState', 0);
      assert.equal(m.cloud.ops.length, 2, m.cloud.ops.join());
      assert.equal(m.cloud.ops[0].split('/').pop(), POWER[spec.api]);
      assert.deepEqual(last(m), spec.manualMode ? ['setPurifierMode', 'manual'] : notchCmd(spec, mid));
      assert.equal(m.cached('Active'), 1);
      assert.equal(m.cached('CurrentAirPurifierState'), 2);
      assert.equal(m.cached('RotationSpeed'), midPct);
      if (hasAuto) {
        m.cloud.clear();
        await m.set('TargetAirPurifierState', 1);
        assert.equal(m.cloud.ops.length, 1);
        assert.deepEqual(last(m), autoCmd(spec));
        assert.equal(await m.get('TargetAirPurifierState'), 1);
        m.cloud.clear();
        await m.set('RotationSpeed', 100);
        assert.equal(m.cloud.ops.length, 1, 'no separate switch to manual');
        assert.equal(m.cached('TargetAirPurifierState'), 0);
      }
      await m.set('RotationSpeed', 0);
      assert.deepEqual(last(m), powerCmd(spec, false));
      assert.equal(m.cached('Active'), 0);
    });

    test('commanded power and speed outlast a stale read', async () => {
      const m = await mount(model, { status: wire(spec, false, 'manual', 1) });
      await m.set('RotationSpeed', topPct);
      await m.report();
      assert.equal(m.cached('Active'), 1);
      assert.equal(m.cached('RotationSpeed'), topPct);
      await m.report(wire(spec, true, 'manual', top));
      assert.equal(m.link.isSettling, false);
      await m.report(wire(spec, false, 'manual', 1));
      assert.equal(m.cached('Active'), 0);
    });

    if (spec.api === 'v2') {
      test('MANUAL from idle auto resumes the remembered level', async () => {
        const m = await mount(model, { status: wire(spec, true, 'auto', 0, top) });
        assert.equal(await m.get('TargetAirPurifierState'), 1);
        assert.equal(await m.get('RotationSpeed'), 0);
        await m.set('TargetAirPurifierState', 0);
        assert.equal(m.cloud.ops.length, 1);
        assert.deepEqual(last(m), spec.manualMode ? ['setPurifierMode', 'manual'] : ['setLevel', top]);
        assert.equal(m.cached('RotationSpeed'), topPct);
        assert.equal(m.cached('TargetAirPurifierState'), 0);
      });

      test('powering on from the idle value 255', async () => {
        const m = await mount(model, { status: wire(spec, false, 'manual', 255, top) });
        assert.equal(await m.get('RotationSpeed'), 0);
        await m.set('Active', 1);
        assert.deepEqual(last(m), powerCmd(spec, true));
        assert.equal(m.cached('RotationSpeed'), topPct);

        const a = await mount(model, { status: wire(spec, false, 'auto', 255, top) });
        await a.scene(['Active', 1], ['TargetAirPurifierState', 0], ['RotationSpeed', 0]);
        assert.equal(a.cloud.ops.length, 2);
        assert.deepEqual(last(a), spec.manualMode ? ['setPurifierMode', 'manual'] : ['setLevel', top]);
        assert.equal(a.cached('RotationSpeed'), topPct);
      });
    }

    test('rejected commands fail and change nothing', async () => {
      const m = await mount(model, { config: { extras: true } });
      const before = JSON.stringify({ ...m.state.toJSON(), lastUpdateTs: 0 });
      const speed = await m.get('RotationSpeed');
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set('Active', 0));
      await rejectsHap(m.set('RotationSpeed', 100));
      await rejectsHap(m.set('TargetAirPurifierState', hasAuto ? 1 : 0));
      if (hasLock) await rejectsHap(m.set('LockPhysicalControls', Number(!m.cached('LockPhysicalControls'))));
      for (const [s, c] of chars(m)) {
        if (s === m.primary || !perms(c).includes('pw') || c.UUID === C.SetDuration.UUID) continue;
        // Switching off the default auto preference has nothing to fall back to.
        if (c.props.format === 'bool' && s.subtype !== 'auto-default') await rejectsHap(c.handleSetRequest(!c.value));
      }
      assert.equal(JSON.stringify({ ...m.state.toJSON(), lastUpdateTs: 0 }), before);
      assert.equal(m.link.isSettling, false);
      assert.equal(await m.get('RotationSpeed'), speed);
      assert.equal(await m.get('TargetAirPurifierState'), 0);
    });
  });
}
