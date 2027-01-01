import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type { Characteristic, PlatformAccessory, Service } from 'homebridge';
import { BaseAccessory, type Binding, type CustomChar, guardAccessory } from '../../src/accessories/base';
import { DeviceLink } from '../../src/link';
import { C, Controller, FakeCloud, type Json, type MountOptions, S, deserialize, hap, mount, newAccessory, rejectsHap, serialize, testConfig, testLog, watchWarnings } from '../helpers/harness';

const MODEL = 'LDH-H251S';
const NAME = 'LDH-H251S-NAME';
const WATTS = 'E863F10D-079E-48FF-8F27-9C2605A29F52';

function probe(setup: (p: any) => void) {
  return class extends BaseAccessory<any, Json> {
    protected setup() { setup(this); }
  };
}
const open = (setup: (p: any) => void, opts: MountOptions = {}) => mount(MODEL, { ...opts, using: probe(setup) });
const fresh = () => newAccessory('Test', hap.uuid.generate('test'));

/** A serialized accessory shaped by `build`. */
function cache(build: (a: PlatformAccessory) => void): Json {
  const a = fresh();
  watchWarnings(a); // keep setup noise off the console
  build(a);
  return serialize(a);
}

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

/** Start a handler on a live accessory object, keeping handlers and identity. */
async function attach(accessory: PlatformAccessory, setup: (p: any) => void) {
  const link = new DeviceLink(new FakeCloud().device(MODEL).device, testLog());
  await link.poll(true);
  const warnings = watchWarnings(accessory);
  const T = probe(setup);
  const handler = new T({ hap, config: testConfig(), persist: () => {}, writeWindowMs: 2 }, accessory, link).init();
  cleanup.push(() => { handler.dispose(); link.close(); assert.deepEqual(warnings, []); });
  return { handler, link, ctl: new Controller(accessory) };
}

const limits = (c: Characteristic) => {
  const { minValue, maxValue, minStep, validValues } = c.props;
  return { minValue: minValue ?? null, maxValue: maxValue ?? null, minStep: minStep ?? null, validValues: validValues ?? null };
};
const defaults = (type: any) => limits(new type());
const chars = (s: Service) => s.characteristics.map((c) => c.constructor.name).sort();
const fail = () => { throw new hap.HapStatusError(hap.HAPStatus.RESOURCE_BUSY); };

describe('reusing cached services', () => {
  test('the same service objects are kept', async () => {
    const a = fresh();
    const main = a.addService(S.Fanv2);
    const extra = a.addService(S.Switch, 'Extra', 'extra');
    const { ctl } = await attach(a, (p) => { p.service(S.Fanv2); p.service(S.Switch, 'Extra', 'extra'); });
    assert.equal(ctl.services[0], main);
    assert.equal(ctl.services[1], extra);
    assert.equal(ctl.services.length, 2);
  });

  test('subtype wins over order and name', async () => {
    const cached = cache((a) => {
      a.addService(S.Fanv2);
      a.addService(S.Switch, 'Two', 'one').getCharacteristic(C.On).updateValue(true);
      a.addService(S.Switch, 'One', 'two').getCharacteristic(C.On).updateValue(false);
    });
    const m = await open((p) => {
      p.service(S.Fanv2);
      p.bind(p.service(S.Switch, 'One', 'one'), C.On, { get: () => null });
      p.bind(p.service(S.Switch, 'Two', 'two'), C.On, { get: () => null });
    }, { cached });
    assert.equal(await m.get('On', 'one'), true);
    assert.equal(await m.get('On', 'two'), false);
    assert.equal(m.svc('one').displayName, 'One');
    assert.equal(m.cached('Name', 'two'), 'Two');
  });

  test('a cached service without a subtype is adopted', async () => {
    const cached = cache((a) => {
      a.addService(S.HumidifierDehumidifier);
      a.addService(S.TemperatureSensor).getCharacteristic(C.CurrentTemperature).updateValue(21);
      a.addService(S.FilterMaintenance).getCharacteristic(C.FilterLifeLevel).updateValue(64);
    });
    const m = await open((p) => {
      p.service(S.HumidifierDehumidifier);
      p.bind(p.service(S.TemperatureSensor, 'Temperature', 'temperature'), C.CurrentTemperature, { get: () => null });
      p.addFilter(() => null);
    }, { cached });
    assert.equal(m.describe(), 'HumidifierDehumidifier, TemperatureSensor, FilterMaintenance');
    assert.equal(await m.get('CurrentTemperature', 'TemperatureSensor'), 21);
    assert.equal(await m.get('FilterLifeLevel', 'FilterMaintenance'), 64);
    assert.equal(m.cached('Name', 'TemperatureSensor'), 'Temperature');
    const r = await m.remount();
    assert.equal(r.describe(), m.describe());
  });

  test('an exact subtype match is preferred over an untyped service', async () => {
    const cached = cache((a) => {
      a.addService(S.Fanv2);
      a.addService(S.Switch, 'Loose');
      a.addService(S.Switch, 'Exact', 'exact');
    });
    const m = await open((p) => { p.service(S.Fanv2); p.service(S.Switch, 'Exact', 'exact'); }, { cached });
    assert.equal(m.describe(), 'Fanv2, Switch:exact');
  });

  test('a cached service with another subtype is adopted by name', async () => {
    const cached = cache((a) => {
      a.addService(S.Fanv2);
      a.addService(S.Switch, 'Pet Mode', 'legacy-pet').getCharacteristic(C.On).updateValue(true);
    });
    const m = await open((p) => {
      p.service(S.Fanv2);
      p.addSwitch('Pet Mode', 'pet', () => null, { set: async () => {} });
    }, { cached });
    assert.equal(m.describe(), 'Fanv2, Switch:legacy-pet');
    assert.equal(await m.get('On', 'legacy-pet'), true);
  });

  test('unrelated cached services of the same type are replaced', async () => {
    const cached = cache((a) => { a.addService(S.Fanv2); a.addService(S.Switch, 'Old', 'old'); a.addService(S.HumiditySensor, 'H', 'h'); });
    const m = await open((p) => { p.service(S.Fanv2); p.service(S.Switch, 'New', 'new'); }, { cached });
    assert.equal(m.describe(), 'Fanv2, Switch:new');
  });

  test('the primary flag moves to the first claimed service', async () => {
    const cached = cache((a) => {
      a.addService(S.Switch, 'Extra', 'extra').setPrimaryService(true);
      a.addService(S.Fanv2);
    });
    const m = await open((p) => { p.service(S.Fanv2); p.service(S.Switch, 'Extra', 'extra'); }, { cached });
    assert.equal(m.svc('Fanv2').isPrimaryService, true);
    assert.equal(m.svc('extra').isPrimaryService, false);
  });

  test('a stray primary flag on a secondary service is cleared', async () => {
    const a = fresh();
    a.addService(S.Fanv2);
    const extra = a.addService(S.Switch, 'Extra', 'extra') as any;
    await attach(a, (p) => {
      p.service(S.Fanv2);
      extra.isPrimaryService = true;
      p.service(S.Switch, 'Extra', 'extra');
    });
    assert.equal(extra.isPrimaryService, false);
  });

  test('a stale cached name is refreshed', async () => {
    const cached = cache((a) => {
      a.getService(S.AccessoryInformation)!.getCharacteristic(C.Name).updateValue('Old Name');
      a.addService(S.Fanv2).getCharacteristic(C.Name).updateValue('Old Name');
    });
    const m = await open((p) => p.service(S.Fanv2), { cached });
    assert.equal(m.cached('Name'), NAME);
    assert.equal(m.cached('Name', 'AccessoryInformation'), NAME);
  });
});

describe('pruning', () => {
  test('services that setup did not claim are removed', async () => {
    const cached = cache((a) => {
      const main = a.addService(S.AirPurifier);
      const gone = a.addService(S.FilterMaintenance, 'Filter', 'filter');
      main.addLinkedService(gone);
      a.addService(S.Lightbulb, 'Indicator', 'indicator');
      a.addService(S.Switch);
    });
    const m = await open((p) => p.service(S.AirPurifier), { cached });
    assert.equal(m.describe(), 'AirPurifier');
    assert.ok(m.find('AccessoryInformation'));
    assert.equal((m.primary as any).linkedServices.length, 0);
    const log = m.log.text('debug');
    assert.match(log, /Removing stale service Indicator \(indicator\)/);
    assert.match(log, /Removing stale service Switch$/m);
  });

  test('turning an extra off removes its service on restart', async () => {
    const m = await open((p) => { p.service(S.Fanv2); p.addDisplay(() => 'on', async () => true); }, { config: { extras: { display: true } } });
    assert.ok(m.find('display'));
    const r = await m.remount({ config: {} });
    assert.equal(r.find('display'), undefined);
  });

  test('unclaimed optional and foreign characteristics are removed', async () => {
    const cached = cache((a) => {
      const s = a.addService(S.AirPurifier);
      s.getCharacteristic(C.RotationSpeed);
      s.getCharacteristic(C.LockPhysicalControls);
      s.addCharacteristic(C.FilterLifeLevel);
      s.addCharacteristic(new hap.Characteristic('Custom', WATTS, { format: hap.Formats.FLOAT, perms: [hap.Perms.PAIRED_READ] }));
    });
    const m = await open((p) => p.bind(p.service(S.AirPurifier), C.LockPhysicalControls, { get: () => 0 }), { cached });
    assert.deepEqual(chars(m.primary), ['Active', 'CurrentAirPurifierState', 'LockPhysicalControls', 'Name', 'TargetAirPurifierState']);
  });

  test('a binding without handlers keeps its characteristic', async () => {
    const cached = cache((a) => a.addService(S.Outlet).getCharacteristic(C.OutletInUse).updateValue(true));
    const m = await open((p) => p.bind(p.service(S.Outlet), C.OutletInUse, {}), { cached });
    assert.equal(await m.get('OutletInUse'), true);
  });

  test('unclaimed required characteristics lose their old handlers', async () => {
    const a = fresh();
    const s = a.addService(S.AirPurifier);
    const target = s.getCharacteristic(C.TargetAirPurifierState);
    target.updateValue(1);
    target.onGet(fail);
    target.onSet(fail);
    const { ctl } = await attach(a, (p) => p.bind(p.service(S.AirPurifier), C.Active, { get: () => 1 }));
    assert.equal(await ctl.get('TargetAirPurifierState'), 1);
    assert.equal((target as any).setHandler ?? undefined, undefined);
  });

  test('rebinding replaces earlier handlers', async () => {
    const a = fresh();
    const on = a.addService(S.Switch).getCharacteristic(C.On);
    on.onGet(fail);
    on.onSet(fail);
    const { ctl } = await attach(a, (p) => p.bind(p.service(S.Switch), C.On, { get: () => true }));
    assert.equal(await ctl.get('On'), true);
    assert.equal((on as any).setHandler ?? undefined, undefined);
  });

  test('custom services restored from the cache are pruned too', async () => {
    class Generic extends (S as new (n?: string, u?: string, s?: string) => Service) {
      static UUID = 'E863F007-079E-48FF-8F27-9C2605A29F52';
      constructor(name?: string, subtype?: string) { super(name, Generic.UUID, subtype); }
    }
    let both = true;
    const m = await open((p) => {
      p.service(S.Switch);
      const s = p.service(Generic, 'Energy', 'energy');
      p.bind(s, { name: 'Watts', uuid: WATTS, format: 'float' }, { get: () => 5 });
      if (both) p.bind(s, C.OutletInUse, { get: () => true });
    });
    assert.equal(m.has('OutletInUse', 'energy'), true);
    both = false;
    const r = await m.remount();
    assert.equal(r.svc('energy').constructor, S);
    assert.equal(r.has('OutletInUse', 'energy'), false);
    assert.equal(await r.get('Watts', 'energy'), 5);
    assert.equal(r.cached('Name', 'energy'), 'Energy');
  });

  test('migrates a 1.x purifier layout', async () => {
    const cached = cache((a) => {
      a.context.device = { cid: 'old' };
      const s = a.addService(S.AirPurifier);
      s.setPrimaryService(true);
      s.addCharacteristic(C.FilterChangeIndication);
      s.addCharacteristic(C.FilterLifeLevel);
      s.getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 33.33 });
      s.getCharacteristic(C.TargetAirPurifierState).setProps({ validValues: [0] });
      s.getCharacteristic(C.Name).updateValue('Old');
      a.addService(S.Switch, 'Pet Mode', 'pet-mode');
    });
    const m = await open((p) => {
      const s = p.service(S.AirPurifier);
      p.bind(s, C.Active, { get: () => 1 });
      p.bind(s, C.TargetAirPurifierState, { get: () => 1 });
      p.bind(s, C.RotationSpeed, { get: () => 100 });
      p.addFilter(() => 50);
    }, { cached });
    assert.equal(m.describe(), 'AirPurifier, FilterMaintenance:filter');
    assert.equal(m.has('FilterLifeLevel'), false);
    assert.equal(await m.get('RotationSpeed'), 100);
    assert.equal(await m.get('TargetAirPurifierState'), 1);
    assert.deepEqual(m.accessory.context.device, { cid: 'old' });
  });
});

describe('characteristic props', () => {
  const bindWith = (svc: any, type: any, props?: Binding<Json>['props'], value: unknown = 50) =>
    (p: any) => { p.bind(p.service(svc), type, { get: () => value, props }); };

  test('applies requested limits and keeps other defaults', async () => {
    const m = await open(bindWith(S.Fanv2, C.RotationSpeed, { minValue: 20, maxValue: 80 }));
    assert.deepEqual(limits(m.char('RotationSpeed')), { minValue: 20, maxValue: 80, minStep: 1, validValues: null });
    assert.equal(m.char('RotationSpeed').props.unit, 'percentage');
    const n = await open(bindWith(S.HumidifierDehumidifier, C.TargetHumidifierDehumidifierState, { validValues: [2] }, 2));
    assert.deepEqual(limits(n.char('TargetHumidifierDehumidifierState')), { ...defaults(C.TargetHumidifierDehumidifierState), validValues: [2] });
    assert.equal(await n.get('TargetHumidifierDehumidifierState'), 2);
  });

  test('limits of zero are respected', async () => {
    const m = await open(bindWith(S.Thermostat, C.CurrentTemperature, { minValue: 0, maxValue: 0 }, 5));
    assert.deepEqual(limits(m.char('CurrentTemperature')), { minValue: 0, maxValue: 0, minStep: 0.1, validValues: null });
  });

  test('cached limits are reset to the defaults', async () => {
    const cached = cache((a) => {
      const s = a.addService(S.Lightbulb);
      s.getCharacteristic(C.Brightness).setProps({ minValue: 10, maxValue: 50, minStep: 5, validValues: [10, 20] });
      s.getCharacteristic(C.ColorTemperature).setProps({ minValue: 200, maxValue: 300 });
    });
    const m = await open((p) => {
      const s = p.service(S.Lightbulb);
      p.bind(s, C.Brightness, { get: () => 77 });
      p.bind(s, C.ColorTemperature, { get: () => 450 });
    }, { cached });
    assert.deepEqual(limits(m.char('Brightness')), defaults(C.Brightness));
    assert.deepEqual(limits(m.char('ColorTemperature')), defaults(C.ColorTemperature));
    assert.equal(await m.get('Brightness'), 77);
    assert.equal(await m.get('ColorTemperature'), 450);
  });

  test('each cached limit is reset on its own', async () => {
    for (const props of [{ minValue: 5 }, { maxValue: 60 }, { minStep: 5 }, { validValues: [10, 50] }]) {
      const cached = cache((a) => a.addService(S.Fanv2).getCharacteristic(C.RotationSpeed).setProps(props));
      const m = await open(bindWith(S.Fanv2, C.RotationSpeed), { cached });
      assert.deepEqual(limits(m.char('RotationSpeed')), defaults(C.RotationSpeed), JSON.stringify(props));
    }
  });

  test('cached limits are cleared when the default has none', async () => {
    const cached = cache((a) => {
      const s = a.addService(S.Switch);
      s.addCharacteristic(C.LockManagementAutoSecurityTimeout).setProps({ minValue: 5, maxValue: 50, minStep: 5, validValues: [5, 10] });
    });
    const m = await open(bindWith(S.Switch, C.LockManagementAutoSecurityTimeout, undefined, 100), { cached });
    assert.deepEqual(limits(m.char('LockManagementAutoSecurityTimeout')), { minValue: null, maxValue: null, minStep: null, validValues: null });
    assert.equal(await m.get('LockManagementAutoSecurityTimeout'), 100);
  });

  test('cached limits can be replaced by a disjoint range', async () => {
    const cached = cache((a) => a.addService(S.Fanv2).getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 10 }));
    const m = await open(bindWith(S.Fanv2, C.RotationSpeed, { minValue: 40, maxValue: 90 }), { cached });
    assert.equal(await m.get('RotationSpeed'), 50);
    const r = await m.remount({ using: probe(bindWith(S.Fanv2, C.RotationSpeed, { minValue: 0, maxValue: 10 }, 5)) });
    assert.equal(await r.get('RotationSpeed'), 5);
  });

  test('a kept value outside new limits is refitted', async () => {
    const cached = cache((a) => a.addService(S.Fanv2).getCharacteristic(C.RotationSpeed).updateValue(95));
    const m = await open(bindWith(S.Fanv2, C.RotationSpeed, { maxValue: 60 }, null), { cached });
    assert.equal(await m.get('RotationSpeed'), 60);
  });

  test('unchanged props are not rewritten', async () => {
    const a = fresh();
    const c = a.addService(S.AirPurifier).getCharacteristic(C.Active);
    let calls = 0;
    const orig = c.setProps.bind(c);
    c.setProps = (props) => { calls++; return orig(props); };
    await attach(a, bindWith(S.AirPurifier, C.Active, undefined, 1));
    assert.equal(calls, 0);
  });

  test('non-numeric characteristics ignore numeric props', async () => {
    const m = await open((p) => {
      const s = p.service(S.Switch);
      p.bind(s, C.On, { get: () => true, props: { minValue: 0, maxValue: 1 } });
      p.bind(s, C.ConfiguredName, { get: () => 'Name', props: { maxValue: 3 } });
      p.bind(s, C.HardwareFinish, {});
    });
    assert.equal(m.char('On').props.maxValue ?? null, null);
    assert.equal(await m.get('On'), true);
    assert.equal(await m.get('ConfiguredName'), 'Name');
  });

  test('characteristics foreign to a service are added without warnings', async () => {
    const m = await open(bindWith(S.Switch, C.SetDuration, { minValue: 0, maxValue: 7200 }, 5000));
    assert.equal(await m.get('SetDuration'), 5000);
    const r = await m.remount();
    assert.equal(await r.get('SetDuration'), 5000);
    assert.equal(r.primary.characteristics.filter((c) => c.UUID === C.SetDuration.UUID).length, 1);
  });
});

describe('custom characteristics', () => {
  const def = (over: Partial<CustomChar> = {}): CustomChar => ({ name: 'Watts', uuid: WATTS.toLowerCase(), format: 'float', ...over });
  const bindCustom = (d: CustomChar, b: Binding<Json>) => (p: any) => { p.bind(p.service(S.Outlet), d, b); };

  test('creates a read-only characteristic', async () => {
    const m = await open(bindCustom(def(), { get: () => 12.34 }));
    const c = m.char(WATTS);
    assert.equal(c.UUID, WATTS);
    assert.equal(c.displayName, 'Watts');
    assert.equal(c.props.format, 'float');
    assert.deepEqual([...c.props.perms].sort(), ['ev', 'pr']);
    assert.equal(c.props.unit ?? null, null);
    assert.deepEqual(limits(c), { minValue: null, maxValue: null, minStep: null, validValues: null });
    assert.equal(await m.get('Watts'), 12.34);
  });

  test('applies unit and limits', async () => {
    const m = await open(bindCustom(def({ unit: 'W', minValue: 0, maxValue: 100, minStep: 0.5 }), { get: () => 42.3 }));
    const c = m.char('Watts');
    assert.equal(c.props.unit, 'W');
    assert.deepEqual(limits(c), { minValue: 0, maxValue: 100, minStep: 0.5, validValues: null });
    assert.equal(await m.get('Watts'), 42.5);
  });

  test('writable characteristics accept writes', async () => {
    let v = 3;
    const m = await open(bindCustom(def({ format: 'uint8', writable: true, minValue: 0, maxValue: 10 }), { get: () => v, set: async (x) => { v = Number(x); } }));
    assert.deepEqual([...m.char('Watts').props.perms].sort(), ['ev', 'pr', 'pw']);
    await m.set('Watts', 7);
    assert.equal(v, 7);
    assert.equal(m.cached('Watts'), 7);
  });

  test('supports every format', async () => {
    const cases: [CustomChar['format'], unknown, unknown][] = [
      ['float', 1.25, 1.25], ['int', -3.2, -3], ['uint8', 200, 200], ['uint16', 60000, 60000], ['uint32', 70000, 70000], ['bool', 1, true], ['string', 'eco', 'eco'],
    ];
    const m = await open((p) => {
      const s = p.service(S.Outlet);
      cases.forEach(([format, v], i) => p.bind(s, def({ name: format, format, uuid: `E863F1${10 + i}-079E-48FF-8F27-9C2605A29F52` }), { get: () => v }));
    });
    for (const [format, , want] of cases) assert.equal(await m.get(format), want, format);
  });

  test('a cached characteristic is reused and updated', async () => {
    const cached = cache((a) => {
      const c = new hap.Characteristic('Watts', WATTS.toLowerCase(), { format: hap.Formats.FLOAT, perms: [hap.Perms.PAIRED_READ], minValue: 0, maxValue: 10 });
      c.updateValue(8);
      a.addService(S.Outlet).addCharacteristic(c);
    });
    const m = await open(bindCustom(def({ writable: true, minValue: 0, maxValue: 500 }), { get: () => null, set: async () => {} }), { cached });
    const found = m.primary.characteristics.filter((c) => c.UUID.toUpperCase() === WATTS);
    assert.equal(found.length, 1);
    assert.equal(found[0].props.maxValue, 500);
    assert.ok(found[0].props.perms.includes(hap.Perms.PAIRED_WRITE));
    assert.equal(await m.get('Watts'), 8);
  });

  test('survives a restart', async () => {
    const m = await open(bindCustom(def({ minValue: 0, maxValue: 100 }), { get: () => 33 }));
    const r = await m.remount();
    assert.equal(r.primary.characteristics.length, m.primary.characteristics.length);
    assert.equal(await r.get('Watts'), 33);
  });

  test('limits dropped from the definition are cleared from the cache', async () => {
    const m = await open(bindCustom(def({ unit: 'percentage', minValue: 0, maxValue: 50, minStep: 10 }), { get: () => 10 }));
    const r = await m.remount({ using: probe(bindCustom(def(), { get: () => 83 })) });
    assert.deepEqual(limits(r.char('Watts')), { minValue: null, maxValue: null, minStep: null, validValues: null });
    assert.equal(r.char('Watts').props.unit ?? null, null);
    assert.equal(await r.get('Watts'), 83);
  });
});

describe('guardAccessory', () => {
  function guarded() {
    const a = deserialize(cache((x) => {
      const s = x.addService(S.AirPurifier);
      s.getCharacteristic(C.Name).updateValue('Purifier');
      s.addCharacteristic(C.ConfiguredName).updateValue('Mine');
      x.addService(S.FilterMaintenance, 'Filter', 'filter').getCharacteristic(C.ResetFilterIndication);
    }));
    const warnings = watchWarnings(a);
    guardAccessory(a, hap);
    return { a, ctl: new Controller(a), warnings };
  }

  test('every control reports No Response', async () => {
    const { ctl, warnings } = guarded();
    await rejectsHap(ctl.get('Active'));
    await rejectsHap(ctl.set('Active', 1));
    await rejectsHap(ctl.get('CurrentAirPurifierState'));
    await rejectsHap(ctl.get('FilterChangeIndication', 'filter'));
    await rejectsHap(ctl.set('ResetFilterIndication', 1, 'filter'));
    assert.deepEqual(warnings, []);
  });

  test('only handlers allowed by the permissions are installed', () => {
    const { ctl } = guarded();
    const readOnly = ctl.char('CurrentAirPurifierState') as any;
    const writeOnly = ctl.char('ResetFilterIndication', 'filter') as any;
    assert.equal(typeof readOnly.getHandler, 'function');
    assert.equal(readOnly.setHandler ?? undefined, undefined);
    assert.equal(typeof writeOnly.setHandler, 'function');
    assert.equal(writeOnly.getHandler ?? undefined, undefined);
  });

  test('names and accessory information stay readable', async () => {
    const { ctl } = guarded();
    assert.equal(await ctl.get('Name'), 'Purifier');
    assert.equal(await ctl.get('ConfiguredName'), 'Mine');
    await ctl.set('ConfiguredName', 'Renamed');
    assert.equal(await ctl.get('ConfiguredName'), 'Renamed');
    assert.equal(await ctl.get('Name', 'AccessoryInformation'), 'Test');
    assert.equal(await ctl.get('Manufacturer', 'AccessoryInformation'), 'Default-Manufacturer');
    assert.equal((ctl.char('Identify', 'AccessoryInformation') as any).setHandler ?? undefined, undefined);
  });

  test('a live handler takes over from the guard', async () => {
    const { a, ctl } = guarded();
    await rejectsHap(ctl.get('Active'));
    let on = 1;
    await attach(a, (p) => {
      const s = p.service(S.AirPurifier);
      p.bind(s, C.Active, { get: () => on, set: async (v: number) => { on = v; } });
      p.bind(s, C.CurrentAirPurifierState, { get: () => 2 });
      p.bind(s, C.TargetAirPurifierState, { get: () => 0 });
      p.addFilter(() => 90);
    });
    assert.equal(await ctl.get('Active'), 1);
    await ctl.set('Active', 0);
    assert.equal(on, 0);
    assert.equal(await ctl.get('FilterLifeLevel', 'filter'), 90);
  });

  test('guarding twice is harmless', async () => {
    const { a, ctl } = guarded();
    guardAccessory(a, hap);
    await rejectsHap(ctl.get('Active'));
  });

  test('characteristics without a getter recover once a live handler takes over', async () => {
    const { a, ctl } = guarded();
    await rejectsHap(ctl.get('CurrentAirPurifierState'));
    await rejectsHap(ctl.get('TargetAirPurifierState'));
    await attach(a, (p) => {
      const s = p.service(S.AirPurifier);
      p.bind(s, C.Active, { get: () => 1 });
      p.bind(s, C.TargetAirPurifierState, { set: async () => {} });
    });
    assert.equal(await ctl.get('Active'), 1);
    assert.equal(await ctl.get('CurrentAirPurifierState'), 0);
    assert.equal(await ctl.get('TargetAirPurifierState'), 0);
  });
});
