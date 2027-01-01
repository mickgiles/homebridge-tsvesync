import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { DEFAULT_UPDATE_INTERVAL, DEVICE_TYPES, EXTRAS, MAX_UPDATE_INTERVAL, MIN_UPDATE_INTERVAL, exclusionReason, parseConfig } from '../src/config';
import { PLATFORM_NAME } from '../src/settings';
import { type Json, ROOT, testLog } from './helpers/harness';

const text = readFileSync(join(ROOT, 'config.schema.json'), 'utf8');
const schema: Json = JSON.parse(text);
const props: Json = schema.schema.properties;
const source = readFileSync(join(ROOT, 'src/config.ts'), 'utf8');

const keysRead = (obj: string): string[] => [...new Set([...source.matchAll(new RegExp(`\\b${obj}\\.(\\w+)`, 'g'))].map((m) => m[1]))];
const sorted = (xs: Iterable<string>) => [...xs].sort();

function parse(raw: Json) {
  const log = testLog();
  const config = parseConfig({ username: 'u@example.com', password: 'pw', ...raw }, log);
  return { config, log };
}

function defaults(p: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries<Json>(p)) {
    if (v.default !== undefined) out[k] = v.default;
    else if (v.type === 'object') out[k] = defaults(v.properties);
  }
  return out;
}

describe('config.schema.json', () => {
  test('identifies the platform', () => {
    assert.equal(schema.pluginAlias, PLATFORM_NAME);
    assert.equal(schema.pluginType, 'platform');
    assert.equal(schema.singular, true);
  });

  test('lists exactly the settings src/config.ts reads', () => {
    assert.deepEqual(sorted(Object.keys(props)), sorted(keysRead('raw').filter((k) => k !== 'retry')));
    assert.deepEqual(sorted(Object.keys(props.exclude.properties)), sorted(keysRead('ex')));
    assert.deepEqual(sorted(Object.keys(props.quotaManagement.properties)), sorted(keysRead('q').filter((k) => k !== 'priorityMethods')));
    assert.deepEqual(sorted(Object.keys(props.extras.properties)), sorted(Object.keys(EXTRAS)));
  });

  test('drops retired settings', () => {
    assert.ok(!('retry' in props));
    assert.ok(!text.includes('priorityMethods'));
  });

  test('masks the password', () => {
    assert.equal(props.password['x-schema-form'].type, 'password');
    // Credential files are an alternative, so neither field can be mandatory.
    assert.ok(!props.username.required && !props.password.required);
  });

  test('defaults match the parser', () => {
    const { config, log } = parse(defaults(props));
    assert.deepEqual(config, parse({}).config);
    assert.equal(log.text(), '');
    assert.equal(props.name.default, config.name);
    assert.equal(props.countryCode.default, config.countryCode);
    assert.equal(props.debug.default, config.debug);
    assert.equal(props.separateAirQuality.default, config.separateAirQuality);
    assert.equal(props.removeMissingAfterDays.default, config.removeMissingAfterDays);
    assert.equal(props.quotaManagement.properties.enabled.default, config.quota.enabled);
    assert.equal(props.quotaManagement.properties.bufferPercentage.default, config.quota.percent);
  });

  test('update interval range', () => {
    const u = props.updateInterval;
    assert.deepEqual([u.type, u.default, u.minimum, u.maximum], ['integer', DEFAULT_UPDATE_INTERVAL, MIN_UPDATE_INTERVAL, MAX_UPDATE_INTERVAL]);
    assert.deepEqual([u.minimum, u.maximum], [120, 3600]);
  });

  test('numeric limits match the parser', () => {
    const cases: [Json, (n: number) => Json][] = [
      [props.updateInterval, (n) => ({ updateInterval: n })],
      [props.removeMissingAfterDays, (n) => ({ removeMissingAfterDays: n })],
      [props.quotaManagement.properties.bufferPercentage, (n) => ({ quotaManagement: { bufferPercentage: n } })],
    ];
    for (const [s, make] of cases) {
      assert.equal(s.type, 'integer');
      assert.equal(parse(make(s.minimum)).log.text(), '');
      assert.equal(parse(make(s.maximum)).log.text(), '');
      assert.notEqual(parse(make(s.minimum - 1)).log.text(), '');
      assert.notEqual(parse(make(s.maximum + 1)).log.text('warn'), '');
    }
  });

  test('types match what the parser accepts', () => {
    for (const k of ['debug', 'separateAirQuality', 'legacyHumidifierModes']) {
      assert.equal(props[k].type, 'boolean');
      assert.equal((parse({ [k]: !props[k].default }).config as Json)[k], !props[k].default);
    }
    for (const k of ['name', 'username', 'password', 'usernameFile', 'passwordFile', 'apiUrl', 'countryCode']) assert.equal(props[k].type, 'string');
    for (const [k, v] of Object.entries<Json>(props.exclude.properties)) {
      assert.equal(v.type, 'array', k);
      assert.equal(v.items.type, 'string', k);
    }
  });

  test('wide numeric ranges are typed in, not dragged on a slider', () => {
    for (const k of ['updateInterval', 'removeMissingAfterDays']) assert.equal(props[k]['x-schema-form']?.type, 'number', k);
  });

  test('contains no null, which keeps the Homebridge UI from opening the form', () => {
    const walk = (v: unknown, at: string): void => {
      assert.notEqual(v, null, `${at} is null`);
      if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
    };
    walk(schema, 'config.schema.json');
  });

  test('says where to run the login command', () => {
    assert.match(schema.headerDisplay, /homebridge-tsvesync login/);
    assert.match(schema.headerDisplay, /Homebridge UI terminal/);
    assert.match(schema.headerDisplay, /sudo hb-shell/);
  });

  test('extras offer the device default, on and off', () => {
    for (const [k, desc] of Object.entries(EXTRAS)) {
      const s = props.extras.properties[k];
      assert.equal(s.type, 'string');
      assert.equal(s.description, desc);
      assert.deepEqual(s.enum, ['default', 'on', 'off']);
      assert.equal(s.default, 'default');
      // Without this the Homebridge UI adds an empty "None" choice.
      assert.equal(s.required, true);
      assert.equal(s['x-schema-form'].type, 'select');
      assert.deepEqual(s['x-schema-form'].titleMap, [
        { value: 'default', name: 'Device default' }, { value: 'on', name: 'On' }, { value: 'off', name: 'Off' },
      ]);
      const [unset, on, off] = s.enum.map((v: string) => parse({ extras: { [k]: v } }));
      assert.deepEqual([unset.config.extras, on.config.extras, off.config.extras], [{}, { [k]: true }, { [k]: false }]);
      for (const r of [unset, on, off]) assert.equal(r.log.text(), '');
    }
  });

  test('the documentation offers no shorthand for extras, which the form would erase', () => {
    assert.equal(props.extras.type, 'object');
    for (const file of ['README.md', 'docs/DEVICES.md']) {
      assert.equal(/"?extras"?\s*[:=]\s*`?true/.exec(readFileSync(join(ROOT, file), 'utf8'))?.[0], undefined, file);
    }
  });

  test('offers every device type for exclusion', () => {
    const types: string[] = props.exclude.properties.type.items.enum;
    assert.deepEqual(sorted(types), sorted(DEVICE_TYPES));
    for (const t of types) {
      assert.ok(exclusionReason(parse({ exclude: { type: [t] } }).config.exclude, { cid: 'c', productType: t }), t);
    }
  });

  test('model examples match real devices', () => {
    const examples = [...props.exclude.properties.model.description.matchAll(/'([^']+)'/g)].map((m: RegExpMatchArray) => m[1]);
    assert.ok(examples.length > 0);
    const real = ['Core300S', 'LUH-A602S-WUS', 'LUH-A602S-WUSR'];
    for (const e of examples) {
      const ex = parse({ exclude: { model: [e] } }).config.exclude;
      assert.ok(real.some((deviceType) => exclusionReason(ex, { cid: 'c', deviceType })), e);
    }
  });

  test('keeps the country list', () => {
    const codes: string[] = props.countryCode.enum;
    assert.equal(codes.length, 77);
    assert.equal(new Set(codes).size, codes.length);
    for (const c of ['US', 'CA', 'MX', 'JP', 'GB', 'DE', 'AU', 'DZ', 'VN']) assert.ok(codes.includes(c), c);
    assert.deepEqual(sorted(props.countryCode['x-schema-form'].titleMap.map((o: Json) => o.value)), sorted(codes));
    for (const c of codes) assert.equal(parse({ countryCode: c }).config.countryCode, c);
  });
});
