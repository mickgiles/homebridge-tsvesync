import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { DEFAULT_UPDATE_INTERVAL, DEVICE_TYPES, EXTRAS, LEGACY_MIN_UPDATE_INTERVAL, MAX_UPDATE_INTERVAL, MIN_UPDATE_INTERVAL, exclusionReason, parseConfig } from '../src/config';
import { PLATFORM_NAME } from '../src/settings';
import { type Json, ROOT, mount, testLog } from './helpers/harness';

const text = readFileSync(join(ROOT, 'config.schema.json'), 'utf8');
const schema: Json = JSON.parse(text);
const props: Json = schema.schema.properties;
const source = readFileSync(join(ROOT, 'src/config.ts'), 'utf8');
const DOCS = ['README.md', 'docs/DEVICES.md'];
const doc = (file: string): string => readFileSync(join(ROOT, file), 'utf8');

/** Text under a Markdown heading, up to the next heading of the same or a higher level. */
function section(file: string, heading: string): string {
  const all = doc(file);
  const m = new RegExp(`^(#+) ${heading.replace(/\./g, '\\.')}$`, 'm').exec(all);
  assert.ok(m, `${file} has no section "${heading}"`);
  const rest = all.slice(m.index + m[0].length);
  const end = rest.search(new RegExp(`^#{1,${m[1].length}} `, 'm'));
  return end < 0 ? rest : rest.slice(0, end);
}
const ticked = (s: string): string[] => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
/** Configuration fragments shown in the README. */
const examples = (): Json[] => [...doc('README.md').matchAll(/```json\n([\s\S]*?)```/g)].map((m) => {
  const body = m[1].trim();
  const parsed = JSON.parse(body.startsWith('{') ? body : `{${body}}`);
  return parsed.platforms?.[0] ?? parsed;
});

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

  test('update interval range includes the values 1.x saved', () => {
    const u = props.updateInterval;
    assert.deepEqual([u.type, u.default, u.minimum, u.maximum], ['integer', DEFAULT_UPDATE_INTERVAL, LEGACY_MIN_UPDATE_INTERVAL, MAX_UPDATE_INTERVAL]);
    assert.deepEqual([u.minimum, u.default, u.maximum], [10, 120, 3600]);
    assert.match(u.description, /120 to 3600/);
    assert.match(u.description, /count as 120/);
    // 30 was the 1.x default, and 60 and 900 were limits in early releases.
    for (const v of [u.minimum, 30, 60, 119, 120, 600, 900, u.maximum]) {
      const { config, log } = parse({ updateInterval: v });
      assert.equal(config.updateInterval, Math.max(v, MIN_UPDATE_INTERVAL), String(v));
      assert.equal(log.text('warn'), '', String(v));
    }
    for (const v of [u.minimum - 1, u.maximum + 1]) assert.notEqual(parse({ updateInterval: v }).log.text('warn'), '', String(v));
  });

  test('a configuration saved by the 1.x settings form passes validation', () => {
    const legacy = {
      platform: 'TSVESyncPlatform', name: 'TSVESync', username: 'u@example.com', password: 'pw', updateInterval: 30, debug: false,
      countryCode: 'US', exclude: { type: ['fan', 'outlet', 'switch', 'bulb', 'humidifier', 'purifier'], model: ['Core300S'] },
      retry: { maxRetries: 3, initialDelay: 2000, maxDelay: 10000 },
      quotaManagement: { enabled: true, bufferPercentage: 95, priorityMethods: ['turnOn', 'turnOff'] },
    };
    // The checks the Homebridge UI makes. It ignores settings the schema does not list.
    const check = (s: Json, v: any, at: string): void => {
      if (s.type === 'object') {
        for (const [k, sub] of Object.entries<Json>(s.properties)) if (v[k] !== undefined) check(sub, v[k], `${at}.${k}`);
      } else if (s.type === 'array') v.forEach((x: unknown, i: number) => check(s.items, x, `${at}[${i}]`));
      else if (s.type === 'integer') assert.ok(Number.isInteger(v) && v >= s.minimum && v <= s.maximum, `${at} = ${v}`);
      else assert.equal(typeof v, s.type, at);
      if (s.enum) assert.ok(s.enum.includes(v), `${at} = ${v}`);
    };
    check(schema.schema, legacy, 'config');
  });

  test('numeric limits match the parser', () => {
    const cases: [Json, (n: number) => Json][] = [
      [props.removeMissingAfterDays, (n) => ({ removeMissingAfterDays: n })],
      [props.quotaManagement.properties.bufferPercentage, (n) => ({ quotaManagement: { bufferPercentage: n } })],
    ];
    for (const [s, make] of cases) {
      assert.equal(s.type, 'integer');
      assert.equal(parse(make(s.minimum)).log.text(), '');
      assert.equal(parse(make(s.maximum)).log.text(), '');
      assert.notEqual(parse(make(s.minimum - 1)).log.text('warn'), '');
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

  test('asks for a restart before the login command', () => {
    // The plugin looks for the session only once it runs with the saved settings.
    assert.match(schema.headerDisplay, /save these settings, restart Homebridge and then run `homebridge-tsvesync login`/);
    const steps = section('README.md', 'Two-factor authentication');
    assert.match(steps, /^1\. .*restart Homebridge/m);
    assert.match(steps, /Otherwise, restart Homebridge/);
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
    for (const file of DOCS) {
      assert.equal(/"?extras"?\s*[:=]\s*`?true/.exec(doc(file))?.[0], undefined, file);
    }
  });

  test('the documentation offers no booleans under extras, which the form rejects', () => {
    const key = `(?:${Object.keys(EXTRAS).join('|')})`;
    const assigned = new RegExp(`(?:extras\\.${key}|["'\`]${key}["'\`])\`?\\s*(?:[:=]|to|as)\\s*[\`"']?(?:true|false)\\b`);
    for (const file of DOCS) {
      assert.equal(assigned.exec(doc(file))?.[0], undefined, file);
      const intro = section(file, 'Optional controls').split(/^#|^\|/m)[0];
      assert.match(intro, /"on"/, file);
      assert.equal(/true|false|boolean/i.exec(intro)?.[0], undefined, file);
    }
    assert.doesNotMatch(props.extras.description, /true|false|boolean/i);
    const shown = examples().filter((e) => e.extras);
    assert.ok(shown.length > 0);
    for (const e of shown) {
      for (const [k, v] of Object.entries(e.extras)) assert.ok(props.extras.properties[k]?.enum.includes(v), `extras.${k} = ${v}`);
    }
  });

  test('offers every device type for exclusion', () => {
    const types: string[] = props.exclude.properties.type.items.enum;
    assert.deepEqual(sorted(types), sorted(DEVICE_TYPES));
    for (const t of types) {
      assert.ok(exclusionReason(parse({ exclude: { type: [t] } }).config.exclude, { cid: 'c', productType: t }), t);
    }
  });

  test('the documentation offers only those types, because the form drops any other', () => {
    const types: string[] = props.exclude.properties.type.items.enum;
    const rules = section('README.md', 'Excluding devices');
    const row = rules.split('\n').find((l) => l.startsWith('| `type` |'));
    assert.ok(row, 'no row for exclude.type');
    assert.deepEqual(sorted(ticked(row).slice(1)), sorted(types));
    for (const s of [rules, props.exclude.properties.type.description]) assert.equal(/alias|plural/i.exec(s)?.[0], undefined);
    for (const file of DOCS) {
      for (const m of doc(file).matchAll(/"type"\s*:\s*(\[[^\]]*\])/g)) {
        for (const t of JSON.parse(m[1])) assert.ok(types.includes(t), `${file}: ${t}`);
      }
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

  test('lists every ISO 3166-1 country', () => {
    const codes: string[] = props.countryCode.enum;
    const choices: { value: string; name: string }[] = props.countryCode['x-schema-form'].titleMap;
    assert.equal(codes.length, 249);
    assert.equal(new Set(codes).size, codes.length);
    assert.equal(new Set(choices.map((o) => o.name)).size, codes.length);
    assert.deepEqual(choices.map((o) => o.value), codes);
    for (const c of codes) {
      assert.match(c, /^[A-Z]{2}$/);
      assert.equal(parse({ countryCode: c }).config.countryCode, c);
    }
    for (const c of ['CY', 'LU', 'MT', 'RS', 'CR', 'PA', 'PR', 'AF', 'ZW']) assert.ok(codes.includes(c), c);
    // Every code offered by 1.x, so that saved configurations stay valid.
    const legacy = 'DZ AR AU AT BH BY BE BO BR BG CA CL CN CO HR CZ DK EC EG EE FI FR DE GR HK HU IS IN ID IE IL IT JP JO KZ KE KW LV LB '
      + 'LT MY MX MA NL NZ NG NO OM PY PE PH PL PT QA RO RU SA SG SK SI ZA KR ES SE CH TW TH TN TR UA AE GB US UY UZ VE VN';
    for (const c of legacy.split(' ')) assert.ok(codes.includes(c), c);
    const name = (c: string) => choices.find((o) => o.value === c)?.name;
    assert.deepEqual(['CZ', 'HK', 'RU', 'KR', 'TW', 'TR', 'GB', 'US'].map(name),
      ['Czech Republic', 'Hong Kong', 'Russia', 'South Korea', 'Taiwan', 'Turkey', 'United Kingdom', 'United States']);
    const order = choices.map((o) => o.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
    assert.deepEqual(order, sorted(order));
  });

  test('the documentation names only listed countries', () => {
    const codes: string[] = props.countryCode.enum;
    const regions = section('README.md', 'Regions and country codes');
    const named = ticked(regions).filter((t) => /^[A-Z]{2}$/.test(t));
    assert.ok(named.length > 0);
    for (const c of [...named, ...examples().flatMap((e) => e.countryCode ?? [])]) assert.ok(codes.includes(c), c);
    // With the full list there is no reason to send anyone to config.json for a code the form rejects.
    assert.equal(/isn.t in the|not in the|unlisted/i.exec(regions)?.[0], undefined);
  });

  test('explains how to go back to 1.x', async () => {
    assert.match(section('README.md', 'Upgrading from 1.x'), /\(#going-back-to-1x\)/);
    const note = section('README.md', 'Going back to 1.x');
    assert.match(note, /backup/);
    assert.match(note, /Restart Homebridge once/);
    const words = ticked(note);
    const values = words.filter((w) => w.startsWith('"')).map((w) => JSON.parse(w));
    const keys = words.filter((w) => !w.startsWith('"') && w !== 'extras');
    assert.deepEqual(sorted(keys), ['modes', 'nightlight', 'sensors']);
    for (const k of keys) {
      for (const v of values) assert.ok(props.extras.properties[k].enum.includes(v), `extras.${k} = ${v}`);
    }
    // Following the advice removes the controls 1.x would leave behind.
    const config = { extras: Object.fromEntries(keys.map((k) => [k, 'off'])) };
    const classic = await mount('Classic300S');
    assert.ok(classic.find('night-light'));
    assert.equal((await classic.remount({ config })).find('night-light'), undefined);
    const superior = await mount('LEH-S601S');
    assert.ok(superior.find('temperature') && superior.find('Switch'));
    const after = await superior.remount({ config });
    assert.equal(after.find('temperature'), undefined);
    assert.equal(after.find('Switch'), undefined);
  });
});
