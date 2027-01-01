import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { DEVICE_MAP } from 'tsvesync';
import { DEVICE_TYPES, type DeviceIdentity, exclusionReason, parseConfig } from '../../src/config';
import { FIXTURES, FakeCloud, type Json, ROOT, models, testLog } from '../helpers/harness';

const rules = (exclude: Json) => parseConfig({ username: 'u', password: 'p', exclude }, testLog()).exclude;
const why = (exclude: Json, d: Partial<DeviceIdentity>) => exclusionReason(rules(exclude), { cid: 'cid-1', ...d });

/** Identity of a fixture device, as the device list reports it. */
function fixture(model: string): DeviceIdentity {
  const d = FIXTURES[model].device;
  return { cid: d.cid, uuid: d.uuid, subDeviceNo: d.subDeviceNo, deviceName: d.deviceName, deviceType: d.deviceType, configModule: d.configModule };
}

/** Every known deviceType of a family in the device map. */
function variants(setupEntry: string): DeviceIdentity[] {
  const e = DEVICE_MAP.find((x) => x.setupEntry === setupEntry);
  assert.ok(e, `no device map entry ${setupEntry}`);
  return e.devTypes.map((deviceType) => ({ cid: 'c', deviceType }));
}

const SAMPLE: Record<string, string> = {
  purifier: 'Core300S', humidifier: 'Classic300S', dehumidifier: 'LDH-H251S', fan: 'LTF-F422S',
  outlet: 'ESW15-USA', switch: 'ESWL01', bulb: 'ESL100', thermostat: 'LTM-A401S-WUS',
};

describe('exclude.type', () => {
  for (const type of DEVICE_TYPES) {
    test(`"${type}" excludes only ${type} devices`, () => {
      const ex = rules({ type: [type] });
      for (const model of models()) {
        const family = FIXTURES[model].family;
        assert.equal(exclusionReason(ex, fixture(model)), family === type ? `type ${type}` : null, model);
      }
    });
  }

  const spellings: [string, string[]][] = [
    ['purifier', ['Purifier', 'PURIFIERS', 'purifiers', 'airpurifier', 'air purifier', 'Air Purifiers', 'air-purifier', 'air_purifier', 'AirPurifier']],
    ['humidifier', ['humidifiers', 'Humidifier']],
    ['dehumidifier', ['dehumidifiers']],
    ['fan', ['fans', 'tower fan', 'TowerFans', 'tower-fan']],
    ['outlet', ['outlets', 'plug', 'plugs', 'Plug']],
    ['switch', ['switches', 'SWITCHES']],
    ['bulb', ['bulbs', 'light', 'lights']],
    ['thermostat', ['thermostats']],
  ];
  for (const [type, names] of spellings) {
    test(`accepts alternate spellings of ${type}`, () => {
      for (const name of names) {
        for (const [other, model] of Object.entries(SAMPLE)) {
          assert.equal(why({ type: [name] }, fixture(model)), other === type ? `type ${name.toLowerCase()}` : null, `${name} vs ${model}`);
        }
      }
    });
  }

  test('an exact deviceType still works, as in 1.x', () => {
    assert.equal(why({ type: ['Core300S'] }, fixture('Core300S')), 'type core300s');
    assert.equal(why({ type: ['Core300S'] }, fixture('Core400S')), null);
    assert.equal(why({ type: ['core'] }, fixture('Core300S')), null);
    assert.equal(why({ type: ['MYSTERY-1'] }, { deviceType: 'mystery-1' }), 'type mystery-1');
  });

  test('an explicit productType wins over the device map', () => {
    assert.equal(why({ type: 'fan' }, { deviceType: 'UNKNOWN', productType: 'fan' }), 'type fan');
    assert.equal(why({ type: 'bulb' }, { productType: 'bulb' }), 'type bulb');
    assert.equal(why({ type: 'purifier' }, { deviceType: 'Core300S', productType: 'fan' }), null);
  });

  test('configModule resolves devices the model code does not', () => {
    assert.equal(why({ type: 'outlet' }, fixture('WHOGPLUG_S')), 'type outlet');
  });

  test('unknown devices and nonsense types do not match', () => {
    assert.equal(why({ type: 'fan' }, { deviceType: 'UNKNOWN' }), null);
    assert.equal(why({ type: 'fan' }, {}), null);
    for (const t of ['toaster', 's', 'es', '---', 'constructor', 'toString', '__proto__']) assert.equal(why({ type: t }, fixture('Core300S')), null, t);
  });
});

describe('exclude.model', () => {
  const marketing: [string[], string[]][] = [
    [['LV600S', 'lv600s', 'LV 600S', 'LV-600S'], ['LUH-A602S-WUS', 'LUH-A603S-WUS']],
    [['EverestAir', 'Everest Air', 'everest-air', 'Everest'], ['EL551S']],
    [['Vital 200S', 'Vital200S', 'vital 200s'], ['LAP-V201S']],
    [['Vital 100S'], ['LAP-V102S']],
    [['Vital'], ['LAP-V102S', 'LAP-V201S', 'LAP-P201S', 'LAP-P501S']],
    [['OasisMist'], ['LUH-O451S-WUS', 'LUH-O451S-WEU', 'LUH-M101S-WUS']],
    [['OasisMist 1000S', 'oasismist1000s'], ['LUH-M101S-WUS', 'LUH-M101S-WEUR']],
    [['Superior6000S', 'Superior 6000S'], ['LEH-S601S']],
    [['Core300S', 'Core 300S'], ['Core300S']],
    [['Classic 300S', 'Classic300S'], ['Classic300S']],
    [['Dual 200S'], ['Dual200S', 'LUH-D301S-WUSR']],
    [['Eleva 300X'], ['LAP-C341S']],
    [['Tower Fan'], ['LTF-F422S']],
  ];
  for (const [names, entries] of marketing) {
    test(`marketing name ${names[0]} matches every variant`, () => {
      for (const name of names) {
        const ex = rules({ model: [name] });
        for (const entry of entries) {
          for (const d of variants(entry)) assert.equal(exclusionReason(ex, d), `model ${name}`, `${name} vs ${d.deviceType}`);
        }
        assert.equal(exclusionReason(ex, fixture('LDH-H251S')), null);
        assert.equal(exclusionReason(ex, fixture('ESL100')), null);
      }
    });
  }

  test('marketing names do not spill into sibling models', () => {
    assert.equal(why({ model: 'Vital 200S' }, fixture('LAP-V102S')), null);
    assert.equal(why({ model: 'Core 400S' }, fixture('Core300S')), null);
    assert.equal(why({ model: 'LV600S' }, fixture('Classic300S')), null);
    assert.equal(why({ model: 'OasisMist 1000S' }, fixture('LUH-O451S-WUS')), null);
  });

  test('model codes match by substring, ignoring case', () => {
    assert.equal(why({ model: 'core300s' }, { deviceType: 'Core300S' }), 'model core300s');
    assert.equal(why({ model: 'LAP-V' }, { deviceType: 'LAP-V201S-WUS' }), 'model LAP-V');
    assert.equal(why({ model: 'ESL100' }, { deviceType: 'ESL100CW' }), 'model ESL100');
    assert.equal(why({ model: 'LV' }, { deviceType: 'LV-PUR131S' }), 'model LV');
    assert.equal(why({ model: 'xyz' }, { deviceType: 'ABC-XYZ-1' }), 'model xyz');
  });

  test('punctuation in model codes is optional', () => {
    assert.equal(why({ model: 'LAPV201S' }, { deviceType: 'LAP-V201S-WUS' }), 'model LAPV201S');
    assert.equal(why({ model: 'LVPUR131S' }, { deviceType: 'LV-PUR131S' }), 'model LVPUR131S');
  });

  test('a model code does not exclude other products or regions grouped with it', () => {
    const cases: [string, string, string[]][] = [
      ['LUH-O451S', 'LUH-O451S-WUS', ['LUH-O601S-WUS', 'LUH-O601S-KUS']],
      ['LUHO451S', 'LUH-O451S-WUSR', ['LUH-O601S-WUS']],
      ['ESW03', 'ESW03-USA', ['ESW01-USA', 'ESW01-EU']],
      ['ESW10-USA', 'ESW10-USA', ['ESW10-EU']],
      ['LUH-A602S-WUS', 'LUH-A602S-WUSR', ['LUH-A602S-WEU', 'LUH-A602S-WJP']],
      ['LUH-A601S', 'LUH-A601S-WUSB', ['Classic300S']],
      ['LAP-C301S', 'LAP-C301S-WJP', ['Core300S', 'LAP-C302S-WUSB']],
      ['LEH-S601S', 'LEH-S601S-WUS', ['LEH-S602S-WUS']],
      ['LUH', 'LUH-D301S-WEU', ['Classic300S', 'Dual200S']],
    ];
    for (const [model, hit, misses] of cases) {
      assert.equal(why({ model }, { deviceType: hit }), `model ${model}`, `${model} vs ${hit}`);
      for (const deviceType of misses) assert.equal(why({ model }, { deviceType }), null, `${model} vs ${deviceType}`);
    }
  });

  test('plain words that occur inside a model code still search product names', () => {
    assert.ok(why({ model: 'plug' }, { deviceType: 'ESO15-TB' }));
    assert.ok(why({ model: 'switch' }, { deviceType: 'ESWL01' }));
    assert.ok(why({ model: 'A60' }, { deviceType: 'LUH-A601S-WUSB' }));
    assert.equal(why({ model: 'A60' }, { deviceType: 'Classic300S' }), null);
  });

  test('every full model code matches itself', () => {
    for (const e of DEVICE_MAP) {
      for (const deviceType of e.devTypes) assert.equal(why({ model: deviceType }, { deviceType }), `model ${deviceType}`);
    }
  });

  test('a product name that is also a code covers that product only', () => {
    for (const model of ['Core300S', 'Core 300S', 'core-300s']) {
      for (const d of variants('Core300S')) assert.ok(why({ model }, d), `${model} vs ${d.deviceType}`);
      for (const d of variants('LAP-C341S')) assert.equal(why({ model }, d), null, `${model} vs ${d.deviceType}`);
    }
    assert.ok(why({ model: 'Core 300S MaxAQ' }, { deviceType: 'LAP-C341S-WUS' }));
    assert.equal(why({ model: 'Core 300S MaxAQ' }, { deviceType: 'Core300S' }), null);
    assert.ok(why({ model: 'Classic300S' }, { deviceType: 'LUH-A601S-WUSB' }));
    // Part of such a name still searches product names.
    assert.ok(why({ model: 'Core' }, { deviceType: 'LAP-C601S-WUS' }));
    assert.ok(why({ model: 'Classic' }, { deviceType: 'LUH-A601S-WUSB' }));
  });

  test('the beginning of such a name stays within that family', () => {
    const families: [string, string[]][] = [
      ['Core', ['Core200S', 'Core300S', 'Core400S', 'Core600S']],
      ['Cor', ['Core200S', 'Core300S', 'Core400S', 'Core600S']],
      ['Core300', ['Core300S']],
      ['Core 300', ['Core300S']],
      ['Classic', ['Classic200S', 'Classic300S']],
      ['classic 300', ['Classic300S']],
      ['Dual', ['Dual200S', 'LUH-D301S-WUSR']],
      ['Dual 200', ['Dual200S', 'LUH-D301S-WUSR']],
    ];
    for (const [model, entries] of families) {
      const ex = rules({ model: [model] });
      for (const e of DEVICE_MAP) {
        for (const deviceType of e.devTypes) {
          // Not the Eleva 300X ("Core 300S MaxAQ"), the tower fan ("Classic 42-Inch Tower Fan") or Dual air fryers.
          assert.equal(exclusionReason(ex, { cid: 'c', deviceType }), entries.includes(e.setupEntry) ? `model ${model}` : null, `${model} vs ${deviceType}`);
        }
      }
    }
    // Longer names that only share that beginning still work.
    assert.ok(why({ model: 'Classic 42-Inch Tower Fan' }, { deviceType: 'LTF-F422S-WUS' }));
    assert.ok(why({ model: 'Dual Blaze' }, { deviceType: 'CAF-P583S-KUS' }));
  });

  test('every product name in docs/DEVICES.md matches its own models', () => {
    const docs = readFileSync(join(ROOT, 'docs/DEVICES.md'), 'utf8');
    const rows = [...docs.matchAll(/^\| \*\*([^*]+)\*\*[^|]*\|([^|]+)\|/gm)];
    assert.ok(rows.length > 30, 'no models found in docs/DEVICES.md');
    for (const [, title, codes] of rows) {
      const names = title.split(' / ');
      const exs = names.map((model) => rules({ model }));
      for (const [, deviceType] of codes.matchAll(/`([^`]+)`/g)) {
        // Some plugs are listed by their config module.
        const d = { cid: 'c', deviceType, configModule: deviceType };
        const hits = exs.filter((ex) => exclusionReason(ex, d)).length;
        assert.equal(hits, 1, `${title} vs ${deviceType}`);
      }
    }
  });

  test('the upgrade notes name every 1.x model rule that now matches more devices', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const note = readme.split('\n').find((l) => l.startsWith('- **Exclusion rules.**'));
    assert.ok(note, 'no upgrade note on exclusion rules');
    const named = [...note.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    assert.ok(named.includes('exclude.id'));
    const codes = DEVICE_MAP.filter((e) => (DEVICE_TYPES as readonly string[]).includes(e.productType)).flatMap((e) => e.devTypes);
    const widened = codes.filter((model) => {
      const ex = rules({ model });
      return codes.some((deviceType) => !deviceType.toUpperCase().includes(model.toUpperCase()) && exclusionReason(ex, { cid: 'c', deviceType }));
    });
    assert.ok(widened.includes('Core300S'));
    for (const model of widened) assert.ok(named.includes(model), `${model} is missing from the upgrade notes`);
    // The examples given there hold.
    assert.ok(named.includes('Core') && named.includes('LAP-C301S'));
    assert.ok(why({ model: 'Core300S' }, { deviceType: 'LAP-C301S-WAAA' }));
    assert.ok(why({ model: 'Core' }, { deviceType: 'LAP-C301S-WAAA' }));
  });

  test('a family code that no device reports still matches its family', () => {
    assert.ok(why({ model: 'LPF-R423S' }, { deviceType: 'LPF-R432S-AUS' }));
  });

  test('the OasisMist 600S has its own name', () => {
    for (const deviceType of ['LUH-O601S-WUS', 'LUH-O601S-KUS']) {
      for (const model of ['OasisMist 600S', 'oasismist600s', 'OasisMist', 'LUH-O601S']) assert.ok(why({ model }, { deviceType }), model);
      for (const model of ['OasisMist 450S', 'OasisMist 4.5L']) assert.equal(why({ model }, { deviceType }), null, model);
    }
    assert.equal(why({ model: 'OasisMist 600S' }, { deviceType: 'LUH-O451S-WUS' }), null);
    assert.ok(why({ model: 'OasisMist 450S' }, { deviceType: 'LUH-O451S-WUS' }));
  });

  test('very short or empty-after-cleanup names only match the raw code', () => {
    assert.equal(why({ model: 'LV' }, { deviceType: 'LUH-A602S-WUS' }), null);
    assert.equal(why({ model: '---' }, { deviceType: 'LUH-A602S-WUS' }), null);
    assert.equal(why({ model: 'EverestAir' }, { deviceType: 'UNKNOWN' }), null);
    assert.equal(why({ model: 'EverestAir' }, {}), null);
  });
});

describe('exclude by name and id', () => {
  test('name is an exact, case-sensitive match', () => {
    const ex = { name: ['Living Room Light'] };
    assert.equal(why(ex, { deviceName: 'Living Room Light' }), 'name');
    assert.equal(why(ex, { deviceName: '  Living Room Light ' }), 'name');
    assert.equal(why(ex, { deviceName: 'living room light' }), null);
    assert.equal(why(ex, { deviceName: 'Living Room Light 2' }), null);
    assert.equal(why(ex, {}), null);
  });

  test('namePattern uses regular expressions', () => {
    const ex = { namePattern: ['^Bedroom.*', '(Kitchen|Office) Fan$'] };
    assert.equal(why(ex, { deviceName: 'Bedroom Lamp' }), 'namePattern ^Bedroom.*');
    assert.equal(why(ex, { deviceName: ' Office Fan ' }), 'namePattern (Kitchen|Office) Fan$');
    assert.equal(why(ex, { deviceName: 'My Bedroom' }), null);
    assert.equal(why(ex, { deviceName: 'bedroom lamp' }), null);
    assert.equal(why(ex, {}), null);
  });

  test('namePattern results are repeatable', () => {
    const ex = rules({ namePattern: ['Fan'] });
    for (let i = 0; i < 3; i++) assert.equal(exclusionReason(ex, { cid: 'c', deviceName: 'Fan' }), 'namePattern Fan');
  });

  test('id matches cid, uuid or the sub-device key', () => {
    const d = { cid: 'CID', uuid: 'UUID', subDeviceNo: 2 };
    for (const id of ['CID', 'UUID', 'CID_2']) assert.equal(why({ id: ['other', id] }, d), 'id');
    for (const id of ['cid', 'CI', 'CID_1', 'UUID_2']) assert.equal(why({ id }, d), null);
    assert.equal(why({ id: 'x' }, { cid: 'CID', uuid: null }), null);
  });
});

describe('exclusionReason', () => {
  test('nothing is excluded without rules', () => {
    const ex = rules({});
    for (const model of models()) assert.equal(exclusionReason(ex, fixture(model)), null);
  });

  test('works on a live driver', () => {
    const { device } = new FakeCloud().device('ESO15-TB');
    assert.equal(exclusionReason(rules({ type: 'outlets' }), device), 'type outlets');
    assert.equal(exclusionReason(rules({ id: `${device.cid}_${device.subDeviceNo}` }), device), 'id');
    assert.equal(exclusionReason(rules({ name: device.deviceName }), device), 'name');
    assert.equal(exclusionReason(rules({ type: 'fan' }), device), null);
  });

  test('any matching rule excludes, and the first one is reported', () => {
    const d = { cid: 'c1', deviceType: 'LUH-A602S-WUS', deviceName: 'Nursery' };
    const all = { type: ['humidifier'], model: ['LV600S'], name: ['Nursery'], namePattern: ['Nurs'], id: ['c1'] };
    assert.equal(why(all, d), 'type humidifier');
    assert.equal(why({ ...all, type: ['fan'] }, d), 'model LV600S');
    assert.equal(why({ ...all, type: [], model: ['nope'] }, d), 'name');
    assert.equal(why({ name: ['x'], namePattern: ['Nurs'], id: ['c1'] }, d), 'namePattern Nurs');
    assert.equal(why({ type: ['fan'], model: ['nope'], name: ['x'], namePattern: ['^z'], id: ['c1'] }, d), 'id');
    assert.equal(why({ type: ['fan', 'bulb', 'humidifier'] }, d), 'type humidifier');
  });
});
