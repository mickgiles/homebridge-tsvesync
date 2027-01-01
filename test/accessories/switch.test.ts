import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { VeSyncSwitch } from 'tsvesync';
import { SwitchAccessory } from '../../src/accessories/switch';
import { C, CODES, FIXTURES, type Json, type Mounted, S, hap, models, mount, newAccessory, rejectsHap, serialize } from '../helpers/harness';

const V1 = '/cloud/v1/deviceManaged/';
const ALL = { extras: true };
const plain = models('switch').filter((m) => FIXTURES[m].className === 'VeSyncWallSwitch');
const open = (model = 'ESWL01', opts = {}) => mount<VeSyncSwitch>(model, opts);

async function exercise(m: Mounted<VeSyncSwitch>): Promise<void> {
  for (const svc of m.services) {
    for (const c of svc.characteristics) {
      const perms = c.props.perms as string[];
      if (perms.includes('pr')) assert.notEqual(await c.handleGetRequest(), null, c.displayName);
      if (!perms.includes('pw')) continue;
      if (c.props.format === 'bool') {
        const now = Boolean(await c.handleGetRequest());
        await m.set(c.UUID, !now, svc);
        assert.equal(await c.handleGetRequest(), !now);
        await m.set(c.UUID, now, svc);
      } else {
        await m.set(c.UUID, c.props.minValue, svc);
        assert.equal(await c.handleGetRequest(), c.props.minValue);
      }
    }
  }
}

function legacy(model: string): Json {
  const d = FIXTURES[model].device;
  const a = newAccessory(d.deviceName, hap.uuid.generate(d.cid), hap.Categories.SWITCH);
  a.context.device = { cid: d.cid, deviceName: d.deviceName, deviceStatus: 'off', deviceType: d.deviceType, uuid: d.uuid, details: {}, config: {} };
  a.addService(S.Switch).getCharacteristic(C.Name).updateValue(d.deviceName);
  return serialize(a);
}

describe('SwitchAccessory', () => {
  test('covers the wall switch models', () => assert.ok(plain.length >= 2));

  for (const model of plain) {
    for (const [label, config] of [['default', {}], ['all extras', ALL]] as const) {
      test(`${model} works with ${label} layout`, async () => {
        const m = await open(model, { config });
        assert.ok(m.handler instanceof SwitchAccessory);
        assert.equal(m.describe(), label === 'default' ? 'Switch' : 'Switch, Switch:timer');
        assert.ok(m.primary.isPrimaryService);
        assert.ok(!m.primary.subtype);
        await exercise(m);
        const r = await m.remount();
        assert.equal(r.describe(), m.describe());
        assert.equal(await r.get('On'), true);
      });
    }

    test(`${model} switches power`, async () => {
      const m = await open(model);
      assert.equal(await m.get('On'), true);
      await m.set('On', false);
      assert.deepEqual(m.cloud.ops, [`${V1}deviceStatus`]);
      assert.deepEqual(m.cloud.last.data, { status: 'off', switchNo: 0 });
      assert.equal(m.state.deviceStatus, 'off');
      assert.equal(m.cached('On'), false);
      await m.set('On', 1);
      assert.deepEqual(m.cloud.last.data, { status: 'on', switchNo: 0 });
      assert.equal(m.state.deviceStatus, 'on');
      await m.report({ deviceStatus: 'off' });
      assert.equal(m.cached('On'), false);
      assert.equal(await m.get('On'), false);
    });
  }

  test('repeated and explicit writes always reach the device', async () => {
    const m = await open();
    for (const on of [false, true, false, false]) await m.set('On', on);
    assert.deepEqual(m.cloud.commands.map((c) => c.data.status), ['off', 'on', 'off', 'off']);
  });

  test('writes in one batch collapse to the last', async () => {
    const m = await open();
    await m.scene(['On', false], ['On', true], ['On', false]);
    assert.deepEqual(m.cloud.commands.map((c) => c.data.status), ['off']);
  });

  for (const failure of [CODES.rejected, 'network'] as const) {
    test(`a failed command (${failure}) is rejected and leaves state alone`, async () => {
      const m = await open();
      m.cloud.failCommands = failure;
      await rejectsHap(m.set('On', false));
      assert.equal(m.state.deviceStatus, 'on');
      assert.equal(await m.get('On'), true);
      assert.match(m.log.text('warn'), /Failed to turn off/);
    });
  }

  test('an unknown status keeps the last known value', async () => {
    const m = await open();
    m.patch({ deviceStatus: 'unknown' });
    assert.equal(await m.get('On'), true);
    m.patch({ deviceStatus: 'off' });
    m.patch({ deviceStatus: '' });
    assert.equal(await m.get('On'), false);
  });

  test('offline switches report No Response', async () => {
    const m = await open('ESWL01', { status: { connectionStatus: 'offline' } });
    await rejectsHap(m.get('On'));
    await rejectsHap(m.set('On', false));
    assert.deepEqual(m.cloud.ops, []);
    await m.report({ connectionStatus: 'online' });
    assert.equal(await m.get('On'), true);
  });

  test('a command answered with device offline takes the switch offline', async () => {
    const m = await open();
    m.cloud.failCommands = CODES.offline;
    await rejectsHap(m.set('On', false));
    await rejectsHap(m.get('On'));
  });

  test('timer is opt-in and armed after power in a scene', async () => {
    const m = await open('ESWL01', { config: { extras: { timer: true } }, status: { deviceStatus: 'off' } });
    assert.equal(await m.get('On', 'timer'), false);
    await m.scene(['On', true, 'timer'], ['SetDuration', 900, 'timer'], ['On', true]);
    assert.deepEqual(m.cloud.ops, [`${V1}deviceStatus`, `${V1}timer/addTimer`]);
    assert.deepEqual(m.cloud.last.data, { action: 'off', counterTime: '900' });
    assert.equal(m.state.timer.timerDuration, 900);
    assert.equal(await m.get('On', 'timer'), true);
    assert.ok((await m.get('RemainingDuration', 'timer')) > 890);
    await m.set('On', false, 'timer');
    assert.equal(m.cloud.last.op, `${V1}timer/deleteTimer`);
    assert.equal(m.state.timer, null);
  });

  test('a timer set elsewhere shows up on poll, and a rejected timer fails', async () => {
    const m = await open('ESWL03', { config: ALL });
    m.cloud.timer = { id: 4, total: 600, action: 'off' };
    await m.report();
    assert.equal(m.cached('On', 'timer'), true);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, 'timer'));
    assert.ok(m.state.timer);
  });

  test('adopts a 1.x cached accessory', async () => {
    const cached = legacy('ESWL01');
    const m = await open('ESWL01', { cached });
    assert.equal(m.describe(), 'Switch');
    assert.equal(m.accessory.UUID, cached.UUID);
    assert.equal(await m.get('On'), true);
    await m.set('On', false);
    assert.equal(m.state.deviceStatus, 'off');
  });

  test('drops the timer when the extra is turned off', async () => {
    const m = await open('ESWL01', { config: ALL });
    const r = await m.remount({ config: {} });
    assert.equal(r.describe(), 'Switch');
  });
});
