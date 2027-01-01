import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory, Service } from 'homebridge';
import type { VeSyncDehumidifier } from 'tsvesync';
import { accessoriesFor } from '../../src/accessories';
import type { AccessoryHost } from '../../src/accessories/base';
import { DehumidifierAccessory } from '../../src/accessories/dehumidifier';
import type { DeviceLink } from '../../src/link';
import { C, CODES, type Json, type MountOptions, type Mounted, S, hap, models, mount, newAccessory, rejectsHap, serialize, testConfig, tick } from '../helpers/harness';

const MODEL = 'LDH-H251S';
const THRESHOLD = 'RelativeHumidityDehumidifierThreshold';
const STATE = 'CurrentHumidifierDehumidifierState';
const TARGET = 'TargetHumidifierDehumidifierState';
const VENT = 'ventilation-mode';
const OFF = { powerSwitch: 0, workState: 'onStandby' };
const VENTING = { workMode: 'ventilation', workState: 'ventilation' };

type M = Mounted<VeSyncDehumidifier>;
const open = (status: Json = {}, opts: MountOptions = {}): Promise<M> => mount<VeSyncDehumidifier>(MODEL, { status, ...opts });
const wire = (m: M) => m.cloud.commands.map((c) => [c.op, c.data]);
const power = (on: number) => ['setSwitch', { powerSwitch: on, switchIdx: 0 }];
const mode = (workMode: string) => ['setWorkMode', { workMode }];
const humidity = (targetHumidity: number) => ['setTargetHumidity', { targetHumidity }];

/** Record follow-up polls instead of waiting for them. */
function followUps(m: M): number[] {
  const calls: number[] = [];
  m.link.pollLater = (ms: number) => { calls.push(ms); };
  return calls;
}

/** Mount a dehumidifier whose driver differs from the real one. */
function variant(change: (d: any) => void, opts: MountOptions = {}): Promise<M> {
  class Variant extends DehumidifierAccessory {
    constructor(host: AccessoryHost, a: PlatformAccessory, link: DeviceLink<VeSyncDehumidifier>) {
      change(link.device);
      super(host, a, link);
    }
  }
  return open({}, { ...opts, using: Variant });
}

const layout = (m: M) => m.services.map((s) => `${s.constructor.name}:${s.subtype ?? ''}:${s.isPrimaryService}:${s.characteristics.map((c) => c.UUID).sort().join()}`);

function sample(c: Characteristic): any {
  const p = c.props;
  if (p.format === 'bool') return !c.value;
  if (p.validValues?.length) return p.validValues.find((v) => v !== c.value) ?? p.validValues[0];
  return Math.round(((p.minValue ?? 0) + (p.maxValue ?? 100)) / 2);
}

describe('dehumidifier family', () => {
  test('has models', () => assert.ok(models('dehumidifier').length > 0));
  for (const model of models('dehumidifier')) {
    for (const extras of [false, true]) {
      test(`${model} works end to end${extras ? ' with extras' : ''}`, async () => {
        const m = await mount<VeSyncDehumidifier>(model, extras ? { config: { extras: true } } : {});
        assert.ok(m.handler instanceof DehumidifierAccessory);
        assert.equal(m.primary.UUID, S.HumidifierDehumidifier.UUID);
        assert.equal(accessoriesFor(m.device, hap, testConfig())[0].category, hap.Categories.AIR_DEHUMIDIFIER);
        const all = m.services.flatMap((s: Service) => s.characteristics.map((c) => ({ s, c, perms: c.props.perms as string[] })));
        for (const { c, perms } of all) if (perms.includes('pr')) assert.notEqual(await c.handleGetRequest(), null);
        // Primary power last, so the other controls are exercised while on.
        const writable = all.filter(({ perms }) => perms.includes('pw')).reverse();
        for (const { c } of writable) {
          await c.handleSetRequest(sample(c));
          await tick();
        }
        assert.ok(m.cloud.commands.length >= writable.length - 1);
        const before = layout(m);
        const r = await m.remount();
        assert.deepEqual(layout(r), before);
      });
    }
  }
});

describe('dehumidifier', () => {
  test('keeps the 1.x layout with a linked filter', async () => {
    const m = await open();
    assert.equal(m.describe(), 'HumidifierDehumidifier, Switch:ventilation-mode, Switch:display, FilterMaintenance:filter');
    assert.ok(m.primary.isPrimaryService);
    assert.equal(m.svc(VENT).displayName, 'Ventilation Mode');
    assert.deepEqual((m.primary as any).linkedServices.map((s: Service) => s.subtype), ['filter']);
    assert.equal(m.has('RotationSpeed'), false);
  });

  test('reports power, humidity and activity', async () => {
    const m = await open();
    assert.equal(await m.get('Active'), 1);
    assert.equal(await m.get('CurrentRelativeHumidity'), 55);
    assert.equal(await m.get(THRESHOLD), 45);
    assert.equal(await m.get(STATE), C[STATE].DEHUMIDIFYING);
    assert.equal(await m.get(TARGET), C[TARGET].DEHUMIDIFIER);
    await m.report({ workState: 'onStandby' });
    assert.equal(m.cached(STATE), C[STATE].IDLE);
    await m.report({ workMode: 'ventilation', workState: 'dehumidification' });
    assert.equal(await m.get(STATE), C[STATE].IDLE);
    await m.report(OFF);
    assert.equal(await m.get('Active'), 0);
    assert.equal(m.cached(STATE), C[STATE].INACTIVE);
    assert.deepEqual(m.cloud.ops, []);
  });

  test('offers only the dehumidifier target and a full threshold range', async () => {
    const m = await open();
    assert.deepEqual(m.char(TARGET).props.validValues, [2]);
    const p = m.char(THRESHOLD).props;
    assert.deepEqual([p.minValue, p.maxValue, p.minStep], [0, 100, 1]);
    await m.set(TARGET, 2);
    assert.deepEqual(m.cloud.ops, []);
  });

  test('takes the range from the driver', async () => {
    const m = await variant((d) => { d.targetMinmax = [40, 60]; });
    await m.set(THRESHOLD, 90);
    assert.equal(m.cached(THRESHOLD), 60);
    await m.set(THRESHOLD, 10);
    assert.equal(m.cached(THRESHOLD), 40);
    assert.deepEqual(wire(m), [humidity(60), humidity(40)]);
  });

  test('switches power and follows up with a status read', async () => {
    const m = await open(OFF);
    const polls = followUps(m);
    await m.set('Active', 1);
    assert.deepEqual(wire(m), [power(1)]);
    assert.equal(m.state.deviceStatus, 'on');
    assert.equal(m.cached('Active'), 1);
    assert.equal(m.cached(STATE), C[STATE].IDLE);
    assert.equal(polls.length, 1);
    await m.report({ powerSwitch: 1, workState: 'dehumidification' });
    assert.equal(m.cached(STATE), C[STATE].DEHUMIDIFYING);
    await m.set('Active', 0);
    assert.deepEqual(wire(m), [power(1), power(0)]);
    assert.equal(m.cached(STATE), C[STATE].INACTIVE);
    assert.equal(polls.length, 2);
  });

  test('the follow-up poll really refreshes the state', async () => {
    const m = await open(OFF);
    const later = m.link.pollLater.bind(m.link);
    m.link.pollLater = () => later(1);
    Object.assign(m.cloud.status, { powerSwitch: 1, workState: 'dehumidification' });
    await m.set('Active', 1);
    await tick(20);
    assert.ok(m.cloud.calls.some((c) => c.isStatus));
    assert.equal(m.cached(STATE), C[STATE].DEHUMIDIFYING);
  });

  test('sets the target humidity at both limits without touching power', async () => {
    const m = await open(OFF);
    const polls = followUps(m);
    for (const v of [35, 70, 52]) {
      await m.set(THRESHOLD, v);
      assert.deepEqual(m.cloud.last.data, { targetHumidity: v });
      assert.equal(m.state.targetHumidity, v);
      assert.equal(m.cached(THRESHOLD), v);
    }
    assert.deepEqual(m.cloud.ops, ['setTargetHumidity', 'setTargetHumidity', 'setTargetHumidity']);
    assert.equal(polls.length, 0);
  });

  test('rounds and clamps targets that bypass HAP', async () => {
    const m = await open();
    for (const v of [20, 95, 50.6]) await (m.handler as any).apply({ target: v });
    assert.deepEqual(wire(m), [humidity(35), humidity(70), humidity(51)]);
  });

  test('ventilation switch moves between ventilation and auto', async () => {
    const m = await open();
    const polls = followUps(m);
    assert.equal(await m.get('On', VENT), false);
    await m.set('On', true, VENT);
    assert.equal(m.state.mode, 'ventilation');
    assert.equal(m.cached('On', VENT), true);
    assert.equal(m.cached(STATE), C[STATE].IDLE);
    await m.set('On', true, VENT);
    await m.set('On', false, VENT);
    assert.equal(m.state.mode, 'auto');
    assert.equal(m.cached('On', VENT), false);
    await m.set('On', false, VENT);
    assert.deepEqual(wire(m), [mode('ventilation'), mode('auto')]);
    assert.equal(polls.length, 2);
  });

  test('turning ventilation on powers the device on first', async () => {
    const m = await open(OFF);
    await m.set('On', true, VENT);
    assert.deepEqual(wire(m), [power(1), mode('ventilation')]);
    assert.equal(m.cached('Active'), 1);

    const r = await open({ ...OFF, workMode: 'ventilation' });
    const polls = followUps(r);
    assert.equal(await r.get('On', VENT), false);
    await r.set('On', true, VENT);
    assert.deepEqual(wire(r), [power(1)]);
    assert.equal(r.cached('On', VENT), true);
    assert.equal(polls.length, 1);
  });

  test('ignores ventilation off while powered off', async () => {
    const m = await open({ ...OFF, workMode: 'ventilation' });
    const polls = followUps(m);
    await m.set('On', false, VENT);
    assert.deepEqual(m.cloud.ops, []);
    assert.equal(m.state.mode, 'ventilation');
    assert.equal(polls.length, 0);
  });

  test('a scene that turns everything off only cuts power', async () => {
    for (const flip of [false, true]) {
      const m = await open(VENTING);
      const writes: [string, any, string?][] = [['Active', 0], ['On', false, VENT]];
      await m.scene(...(flip ? writes.reverse() : writes));
      assert.deepEqual(wire(m), [power(0)]);
      assert.equal(m.state.mode, 'ventilation');
      assert.equal(m.cached('On', VENT), false);
    }
    const m = await open();
    await m.scene(['On', true, VENT], ['Active', 0]);
    assert.deepEqual(wire(m), [power(0)]);
    assert.equal(m.cached('On', VENT), false);
  });

  test('a scene applies power, mode and humidity in order', async () => {
    const m = await open(OFF);
    await m.scene(['LockPhysicalControls', 1], [THRESHOLD, 50], ['On', true, VENT], ['Active', 1]);
    assert.deepEqual(wire(m), [power(1), mode('ventilation'), humidity(50), ['setChildLock', { childLockSwitch: 1 }]]);
    m.cloud.clear();
    await m.scene([THRESHOLD, 40], ['Active', 0]);
    assert.deepEqual(wire(m), [power(0), humidity(40)]);
  });

  test('controls display and child lock', async () => {
    const m = await open();
    await m.set('On', false, 'display');
    assert.deepEqual(m.cloud.last.data, { screenSwitch: 0 });
    assert.equal(m.state.displaySetStatus, 'off');
    await m.set('LockPhysicalControls', 1);
    assert.deepEqual(m.cloud.last.data, { childLockSwitch: 1 });
    assert.equal(m.state.childLock, true);
    assert.equal(await m.get('LockPhysicalControls'), 1);
    // The configured setting is shown even while the panel is dark.
    await m.report({ screenSwitch: 1, screenState: 0 });
    assert.equal(await m.get('On', 'display'), true);
    await m.report({ screenSwitch: null, screenState: 1 });
    assert.equal(await m.get('On', 'display'), true);
  });

  test('reports filter life and asks for a change at 10%', async () => {
    const m = await open();
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 80);
    assert.equal(await m.get('FilterChangeIndication', 'filter'), 0);
    for (const [life, alert] of [[11, 0], [10, 1], [0, 1], [100, 0]]) {
      await m.report({ filterLifePercent: life });
      assert.equal(m.cached('FilterLifeLevel', 'filter'), life);
      assert.equal(m.cached('FilterChangeIndication', 'filter'), alert);
    }
  });

  const writes: [string, any, string?][] = [['Active', 0], [THRESHOLD, 60], ['On', true, VENT], ['On', false, 'display'], ['LockPhysicalControls', 1]];
  for (const [name, value, svc] of writes) {
    test(`a rejected ${svc ?? name} write fails and changes nothing`, async () => {
      const m = await open();
      const polls = followUps(m);
      const before = { ...m.state.toJSON(), lastUpdateTs: 0 };
      const shown = await m.get(name, svc);
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set(name, value, svc));
      await tick();
      assert.deepEqual({ ...m.state.toJSON(), lastUpdateTs: 0 }, before);
      assert.equal(m.cached(name, svc), shown);
      assert.equal(polls.length, 0);
      m.cloud.failCommands = null;
      await m.set(name, value, svc);
      assert.equal(m.cached(name, svc), value);
    });
  }

  test('network errors fail the write', async () => {
    const m = await open();
    m.cloud.failCommands = 'network';
    await rejectsHap(m.set(THRESHOLD, 50));
    assert.equal(m.state.targetHumidity, 45);
  });

  test('still follows up when a later command in the batch fails', async () => {
    const m = await open(OFF);
    const polls = followUps(m);
    m.cloud.handler = (c) => (c.op === 'setWorkMode' ? { code: CODES.rejected, msg: 'no', result: null } : undefined);
    await rejectsHap(m.set('On', true, VENT));
    assert.equal(m.state.deviceStatus, 'on');
    assert.equal(m.state.mode, 'auto');
    assert.equal(polls.length, 1);
  });

  test('missing or impossible readings are unavailable', async () => {
    const m = await open({ humidity: null, targetHumidity: null, filterLifePercent: null, workMode: null, childLockSwitch: null });
    await rejectsHap(m.get('CurrentRelativeHumidity'));
    await rejectsHap(m.get(THRESHOLD));
    assert.equal(await m.get('FilterChangeIndication', 'filter'), 0);
    assert.equal(await m.get('On', VENT), false);
    assert.equal(await m.get('LockPhysicalControls'), 0);
    await m.report({ humidity: 0, targetHumidity: 35, filterLifePercent: 5, workMode: 'ventilation' });
    assert.equal(await m.get('CurrentRelativeHumidity'), 0);
    assert.equal(await m.get(THRESHOLD), 35);
    await m.report({ humidity: 101, targetHumidity: 20, filterLifePercent: 150, workMode: 'mystery' });
    await rejectsHap(m.get('CurrentRelativeHumidity'));
    await rejectsHap(m.get(THRESHOLD));
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 5);
    assert.equal(await m.get('On', VENT), true);
    assert.equal(m.log.text('error'), '');
  });

  test('offline devices report No Response', async () => {
    const m = await open();
    m.cloud.failStatus = CODES.offline;
    await m.report();
    await rejectsHap(m.get('Active'));
    await rejectsHap(m.get('CurrentRelativeHumidity'));
    await rejectsHap(m.set('Active', 0));
    await rejectsHap(m.set('On', true, VENT));
    assert.deepEqual(m.cloud.ops, []);
    m.cloud.failStatus = null;
    await m.report();
    assert.equal(await m.get('Active'), 1);
  });

  test('omits controls the device lacks or the user disabled', async () => {
    const bare = await variant((d) => { d.supports = () => false; d.modes = { auto: 'auto' }; });
    assert.equal(bare.describe(), 'HumidifierDehumidifier');
    assert.equal(bare.has('LockPhysicalControls'), false);
    const only = await variant((d) => { d.modes = { ventilation: 'ventilation' }; });
    assert.equal(only.find(VENT), undefined);
    const off = await open({}, { config: { extras: { display: false, modes: false } } });
    assert.equal(off.describe(), 'HumidifierDehumidifier, FilterMaintenance:filter');
  });

  test('leaves ventilation for another mode when auto is missing', async () => {
    const m = await variant((d) => { d.modes = { dry: 'dry', ventilation: 'ventilation' }; d.state.mode = 'ventilation'; });
    await m.set('On', false, VENT);
    assert.deepEqual(wire(m), [mode('dry')]);
  });

  test('adopts a 1.x accessory', async () => {
    const a = newAccessory('Basement', hap.uuid.generate('LDH-H251S-CID'), hap.Categories.AIR_DEHUMIDIFIER);
    a.context.device = { cid: 'LDH-H251S-CID', deviceType: 'LDH-H251S-WUS', details: {} };
    const main = a.addService(S.HumidifierDehumidifier);
    main.setPrimaryService();
    main.getCharacteristic(C.Name);
    main.updateCharacteristic(C.Active, 1);
    main.updateCharacteristic(C[STATE], 3);
    main.getCharacteristic(C[TARGET]).updateValue(2).setProps({ validValues: [2] });
    main.updateCharacteristic(C.CurrentRelativeHumidity, 50);
    main.getCharacteristic(C[THRESHOLD]).updateValue(60).setProps({ minValue: 35, maxValue: 70, minStep: 1 });
    main.updateCharacteristic(C.LockPhysicalControls, 0);
    for (const [name, subtype] of [['Ventilation Mode', VENT], ['Display', 'display']]) {
      a.addService(S.Switch, name, subtype).setCharacteristic(C.Name, name);
    }
    const filter = a.addService(S.FilterMaintenance, 'Filter', 'filter');
    filter.updateCharacteristic(C.FilterChangeIndication, 0);
    filter.updateCharacteristic(C.FilterLifeLevel, 70);

    const m = await open({}, { cached: serialize(a) });
    assert.equal(m.describe(), 'HumidifierDehumidifier, Switch:ventilation-mode, Switch:display, FilterMaintenance:filter');
    assert.doesNotMatch(m.log.text(), /stale/);
    assert.equal(m.cached(THRESHOLD), 45);
    assert.equal(m.char(THRESHOLD).props.maxValue, 100);
    assert.equal((m.primary as any).linkedServices.length, 1);
    await m.set('On', true, VENT);
    assert.deepEqual(wire(m), [mode('ventilation')]);
  });
});
