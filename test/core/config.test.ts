import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  BASE_QUOTA, DEFAULT_UPDATE_INTERVAL, DEVICE_TYPES, EXTRAS, MAX_UPDATE_INTERVAL, MIN_UPDATE_INTERVAL, QUOTA_PER_DEVICE,
  credential, dailyQuota, deviceKey, parseConfig,
} from '../../src/config';
import { type Json, testLog } from '../helpers/harness';

const CREDS = { username: 'user@example.com', password: 'secret' };
const REQUIRED = /username and password are required/;
const UNREADABLE = /Unable to read the VeSync credential file/;

function parse(raw: Json = {}) {
  const log = testLog();
  const config = parseConfig({ ...CREDS, ...raw }, log);
  return { config, log };
}

describe('parseConfig defaults', () => {
  test('fills in defaults without warnings', () => {
    const { config, log } = parse();
    assert.deepEqual(config, {
      name: 'TSVESync', ...CREDS, credentialError: null, countryCode: 'US', apiUrl: undefined, extras: {},
      updateInterval: 120, debug: false,
      exclude: { type: [], model: [], name: [], namePattern: [], id: [] },
      quota: { enabled: true, percent: 95 },
      separateAirQuality: true, legacyHumidifierModes: false, removeMissingAfterDays: 0,
    });
    assert.deepEqual(log.lines, []);
  });

  test('default interval lies within the allowed range', () => {
    assert.ok(MIN_UPDATE_INTERVAL <= DEFAULT_UPDATE_INTERVAL && DEFAULT_UPDATE_INTERVAL <= MAX_UPDATE_INTERVAL);
  });

  test('tolerates input that is not an object', () => {
    for (const input of [undefined, null, 'x', 5, [], true]) {
      const log = testLog();
      const c = parseConfig(input, log);
      assert.match(c.credentialError ?? '', REQUIRED);
      assert.equal(c.updateInterval, DEFAULT_UPDATE_INTERVAL);
      assert.deepEqual(c.exclude.type, []);
      assert.deepEqual(log.lines, []);
    }
  });

  test('reads every setting', () => {
    const { config, log } = parse({
      platform: 'TSVESyncPlatform', name: 'Home', countryCode: 'DE', updateInterval: 300, debug: true, apiUrl: 'https://example.com/api',
      exclude: { type: ['Fan'], model: ['LV600S'], name: ['Lamp'], namePattern: ['^Bed'], id: ['cid1'] },
      quotaManagement: { enabled: false, bufferPercentage: 80 },
      extras: { timer: true, display: false }, separateAirQuality: false, removeMissingAfterDays: 7,
    });
    assert.deepEqual(config, {
      name: 'Home', ...CREDS, credentialError: null, countryCode: 'DE', apiUrl: 'https://example.com/api',
      extras: { timer: true, display: false }, updateInterval: 300, debug: true,
      exclude: { type: ['fan'], model: ['LV600S'], name: ['Lamp'], namePattern: [/^Bed/], id: ['cid1'] },
      quota: { enabled: false, percent: 80 }, separateAirQuality: false, legacyHumidifierModes: false, removeMissingAfterDays: 7,
    });
    assert.deepEqual(log.lines, []);
  });

  test('accepts a full 1.x configuration', () => {
    const { config, log } = parse({
      platform: 'TSVESyncPlatform', name: 'TSVESync', countryCode: 'US', updateInterval: 30, debug: false,
      exclude: { type: ['fan', 'outlet'], model: ['Core300S', 'LV600S'], name: ['Living Room Light'], namePattern: ['Bedroom.*'], id: ['cid123456'] },
      retry: { maxRetries: 3, initialDelay: 2000, maxDelay: 10000 },
      quotaManagement: { enabled: true, bufferPercentage: 95, priorityMethods: ['turnOn', 'turnOff'] },
    });
    assert.equal(config.credentialError, null);
    assert.equal(config.updateInterval, MIN_UPDATE_INTERVAL);
    assert.deepEqual(config.exclude.type, ['fan', 'outlet']);
    assert.deepEqual(config.quota, { enabled: true, percent: 95 });
    assert.match(log.text('info'), /"retry" setting is no longer used/);
    assert.match(log.text('debug'), /priorityMethods is no longer used/);
    assert.match(log.text('info'), /updateInterval 30 is below the minimum of 120/);
    assert.equal(log.text('warn'), '');
  });

  test('name falls back when empty or not text', () => {
    for (const name of ['', 7, null, {}]) assert.equal(parse({ name }).config.name, 'TSVESync');
  });
});

describe('credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vesync-credential-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;
  const file = (content: string) => {
    const path = join(dir, `cred-${n++}`);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };

  test('inline credentials are used when no file is set', () => {
    for (const f of [undefined, null, '']) assert.equal(credential('inline', f), 'inline');
    for (const v of [undefined, null, 42, {}]) assert.equal(credential(v, undefined), '');
  });

  test('a file wins over the inline value', () => {
    assert.equal(credential('inline', file('from-file')), 'from-file');
    assert.equal(credential(undefined, file('from-file')), 'from-file');
  });

  test('only one final line ending is removed', () => {
    const path = file('value\r\n');
    assert.equal(credential('inline', path), 'value');
    assert.equal(readFileSync(path, 'utf8'), 'value\r\n');
    assert.equal(credential('', file('value\n')), 'value');
    assert.equal(credential('', file('value\n\n')), 'value\n');
    assert.equal(credential('', file(' pässwörd \n')), ' pässwörd ');
  });

  test('unreadable and relative paths throw', () => {
    assert.throws(() => credential('inline', join(dir, 'missing')));
    assert.throws(() => credential('inline', dir));
    assert.throws(() => credential('inline', 'password'), /absolute/);
    assert.throws(() => credential('inline', './password'), /absolute/);
  });

  test('parseConfig reads both credential files', () => {
    const log = testLog();
    const c = parseConfig({ usernameFile: file(' file@example.com \n'), passwordFile: file(' pw \r\n') }, log);
    assert.equal(c.username, 'file@example.com');
    assert.equal(c.password, ' pw ');
    assert.equal(c.credentialError, null);
  });

  test('files and inline values can be mixed', () => {
    const { config } = parse({ passwordFile: file('from-file\n') });
    assert.equal(config.username, CREDS.username);
    assert.equal(config.password, 'from-file');
  });

  test('username is trimmed and the password is kept verbatim', () => {
    const { config } = parse({ username: '  me@example.com ', password: '  pw  ' });
    assert.equal(config.username, 'me@example.com');
    assert.equal(config.password, '  pw  ');
  });

  test('missing credentials are reported', () => {
    for (const raw of [{ username: '' }, { username: '   ' }, { password: '' }, { username: undefined }, { password: 123 }, { passwordFile: file('\n') }]) {
      assert.match(parse(raw).config.credentialError ?? '', REQUIRED, JSON.stringify(raw));
    }
  });

  test('an unreadable file is an error and never falls back to the inline value', () => {
    for (const key of ['usernameFile', 'passwordFile']) {
      for (const path of [join(dir, 'missing'), 'relative/path', dir]) {
        const { config, log } = parse({ [key]: path, password: 'hunter2-secret' });
        assert.match(config.credentialError ?? '', UNREADABLE);
        assert.equal(config.password, '');
        assert.doesNotMatch(log.text() + config.credentialError, /hunter2/);
      }
    }
  });
});

describe('parseConfig validation', () => {
  test('countryCode is normalized', () => {
    assert.equal(parse({ countryCode: ' de ' }).config.countryCode, 'DE');
    for (const countryCode of ['', '  ', undefined, null]) {
      const { config, log } = parse({ countryCode });
      assert.equal(config.countryCode, 'US');
      assert.deepEqual(log.lines, []);
    }
  });

  test('invalid countryCode falls back to US', () => {
    for (const countryCode of ['USA', 'U', '12', 'U1', 'United States']) {
      const { config, log } = parse({ countryCode });
      assert.equal(config.countryCode, 'US');
      assert.match(log.text('warn'), /countryCode/);
    }
  });

  test('apiUrl accepts http and https', () => {
    assert.equal(parse({ apiUrl: ' https://smartapi.vesync.eu ' }).config.apiUrl, 'https://smartapi.vesync.eu');
    assert.equal(parse({ apiUrl: 'http://127.0.0.1:8080' }).config.apiUrl, 'http://127.0.0.1:8080');
    const { config, log } = parse({ apiUrl: '  ' });
    assert.equal(config.apiUrl, undefined);
    assert.deepEqual(log.lines, []);
  });

  test('invalid apiUrl is ignored', () => {
    for (const apiUrl of ['smartapi.vesync.com', 'ftp://example.com', 'https://', 'https:///path', 'file:///etc/passwd', 'javascript:alert(1)']) {
      const { config, log } = parse({ apiUrl });
      assert.equal(config.apiUrl, undefined, apiUrl);
      assert.match(log.text('warn'), /apiUrl/);
    }
  });

  const numbers: [string, (v: unknown) => Json, (c: ReturnType<typeof parseConfig>) => number, number, number, number][] = [
    ['updateInterval', (v) => ({ updateInterval: v }), (c) => c.updateInterval, 120, 120, 3600],
    ['quotaManagement.bufferPercentage', (v) => ({ quotaManagement: { bufferPercentage: v } }), (c) => c.quota.percent, 95, 50, 100],
    ['removeMissingAfterDays', (v) => ({ removeMissingAfterDays: v }), (c) => c.removeMissingAfterDays, 0, 0, 3650],
  ];
  for (const [key, raw, read, def, min, max] of numbers) {
    test(`${key} is validated and clamped`, () => {
      const quiet = (v: unknown, want: number) => {
        const { config, log } = parse(raw(v));
        assert.equal(read(config), want, `${key}=${String(v)}`);
        assert.deepEqual(log.lines, [], `${key}=${String(v)}`);
      };
      const loud = (v: unknown, want: number) => {
        const { config, log } = parse(raw(v));
        assert.equal(read(config), want, `${key}=${String(v)}`);
        assert.ok(log.text('warn').includes(key), `${key}=${String(v)} should warn`);
      };
      for (const v of [undefined, null, '']) quiet(v, def);
      quiet(min, min);
      quiet(max, max);
      quiet(String(min + 5), min + 5);
      quiet(min + 5.4, min + 5);
      quiet(min + 5.6, min + 6);
      loud(key === 'updateInterval' ? 9 : min - 1, min);
      loud(max + 1, max);
      loud(1e12, max);
      loud(String(max * 10), max);
      for (const v of ['soon', NaN, Infinity, -Infinity, true, {}, []]) loud(v, def);
    });
  }

  test('intervals allowed by 1.x are raised with an info message', () => {
    for (const v of [10, 30, '30', 60.5, 119, 119.9]) {
      const { config, log } = parse({ updateInterval: v });
      assert.equal(config.updateInterval, MIN_UPDATE_INTERVAL);
      assert.deepEqual(log.lines.map((l) => l.level), ['info'], String(v));
      assert.match(log.text('info'), /updateInterval .* Using 120/);
    }
    for (const v of [9, 9.9, 0, -30, 3601]) assert.deepEqual(parse({ updateInterval: v }).log.lines.map((l) => l.level), ['warn'], String(v));
    assert.deepEqual(parse({ quotaManagement: { bufferPercentage: 30 } }).log.lines.map((l) => l.level), ['warn']);
  });

  const flags: [string, (v: unknown) => Json, (c: ReturnType<typeof parseConfig>) => boolean, boolean][] = [
    ['debug', (v) => ({ debug: v }), (c) => c.debug, false],
    ['separateAirQuality', (v) => ({ separateAirQuality: v }), (c) => c.separateAirQuality, true],
    ['legacyHumidifierModes', (v) => ({ legacyHumidifierModes: v }), (c) => c.legacyHumidifierModes, false],
    ['quotaManagement.enabled', (v) => ({ quotaManagement: { enabled: v } }), (c) => c.quota.enabled, true],
  ];
  for (const [key, raw, read, def] of flags) {
    test(`${key} must be a boolean`, () => {
      assert.equal(read(parse(raw(true)).config), true);
      assert.equal(read(parse(raw(false)).config), false);
      for (const v of [undefined, null]) {
        const { config, log } = parse(raw(v));
        assert.equal(read(config), def);
        assert.deepEqual(log.lines, []);
      }
      for (const v of ['true', 1, {}]) {
        const { config, log } = parse(raw(v));
        assert.equal(read(config), def);
        assert.ok(log.text('warn').includes(key));
      }
    });
  }

  test('non-object sections are ignored', () => {
    for (const v of ['x', 3, ['fan'], null]) {
      const { config, log } = parse({ exclude: v, quotaManagement: v });
      assert.deepEqual(config.exclude.type, []);
      assert.deepEqual(config.quota, { enabled: true, percent: 95 });
      assert.deepEqual(log.lines, []);
    }
  });
});

describe('parseConfig exclusion lists', () => {
  for (const key of ['type', 'model', 'name', 'id'] as const) {
    test(`exclude.${key} accepts a list or a single string`, () => {
      assert.deepEqual(parse({ exclude: { [key]: ' one ' } }).config.exclude[key], ['one']);
      assert.deepEqual(parse({ exclude: { [key]: [' one ', '', '  ', 5, null, {}, 'two'] } }).config.exclude[key], ['one', 'two']);
      assert.deepEqual(parse({ exclude: { [key]: null } }).config.exclude[key], []);
      const { config, log } = parse({ exclude: { [key]: { a: 1 } } });
      assert.deepEqual(config.exclude[key], []);
      assert.ok(log.text('warn').includes(`exclude.${key}`));
    });
  }

  test('types are lowercased; other lists keep their case', () => {
    const { exclude } = parse({ exclude: { type: ['AirPurifier'], model: ['LV600S'], name: ['Lamp'], id: ['AbC'] } }).config;
    assert.deepEqual([exclude.type, exclude.model, exclude.name, exclude.id], [['airpurifier'], ['LV600S'], ['Lamp'], ['AbC']]);
  });

  test('name patterns compile and invalid ones are skipped', () => {
    const { config, log } = parse({ exclude: { namePattern: ['^Bed', '(unclosed', '.*Light$'] } });
    assert.deepEqual(config.exclude.namePattern.map((r) => r.source), ['^Bed', '.*Light$']);
    assert.match(log.text('warn'), /invalid exclude\.namePattern "\(unclosed"/);
    assert.deepEqual(parse({ exclude: { namePattern: 'Fan' } }).config.exclude.namePattern, [/Fan/]);
    const bad = parse({ exclude: { namePattern: 9 } });
    assert.deepEqual(bad.config.exclude.namePattern, []);
    assert.match(bad.log.text('warn'), /exclude\.namePattern/);
  });
});

describe('parseConfig extras', () => {
  test('extras: true enables everything except filter reset', () => {
    const { config, log } = parse({ extras: true });
    const want = Object.keys(EXTRAS).filter((k) => k !== 'resetFilter');
    assert.deepEqual(Object.keys(config.extras).sort(), want.sort());
    assert.ok(Object.values(config.extras).every((v) => v === true));
    assert.equal(config.extras.resetFilter, undefined);
    assert.deepEqual(log.lines, []);
  });

  test('each extra can be set individually', () => {
    for (const k of Object.keys(EXTRAS)) {
      assert.deepEqual(parse({ extras: { [k]: true } }).config.extras, { [k]: true });
      assert.deepEqual(parse({ extras: { [k]: false } }).config.extras, { [k]: false });
    }
  });

  test('each extra accepts the choices saved by the settings form', () => {
    for (const k of Object.keys(EXTRAS)) {
      const cases: [string, Json][] = [['on', { [k]: true }], ['off', { [k]: false }], ['default', {}], [' ON ', { [k]: true }], ['Default', {}], ['true', { [k]: true }], ['false', { [k]: false }]];
      for (const [v, want] of cases) {
        const { config, log } = parse({ extras: { [k]: v } });
        assert.deepEqual(config.extras, want, `${k}=${v}`);
        assert.deepEqual(log.lines, []);
      }
    }
    assert.deepEqual(parse({ extras: { timer: 'on', display: false, modes: 'default' } }).config.extras, { timer: true, display: false });
  });

  test('unknown and invalid extras are ignored with a warning', () => {
    const { config, log } = parse({ extras: { turbo: true, toString: true, timer: 'yes', display: null, modes: true } });
    assert.deepEqual(config.extras, { modes: true });
    const warn = log.text('warn');
    assert.match(warn, /unknown extras\.turbo/);
    assert.match(warn, /unknown extras\.toString/);
    assert.match(warn, /extras\.timer: expected "default", "on", "off", true or false/);
    for (const v of ['', 'maybe', 1, 0, {}, ['on'], 'constructor']) {
      const r = parse({ extras: { timer: v } });
      assert.deepEqual(r.config.extras, {});
      assert.match(r.log.text('warn'), /extras\.timer/);
    }
    assert.doesNotMatch(warn, /display/);
  });

  test('absent extras leave every control at its default', () => {
    for (const extras of [undefined, null, {}]) assert.deepEqual(parse({ extras }).config.extras, {});
  });
});

describe('quota and identity helpers', () => {
  test('dailyQuota scales with device count and percentage', () => {
    assert.equal(dailyQuota(0, 100), BASE_QUOTA);
    assert.equal(dailyQuota(2, 100), BASE_QUOTA + 2 * QUOTA_PER_DEVICE);
    assert.equal(dailyQuota(2, 95), 5890);
    assert.equal(dailyQuota(-3, 100), BASE_QUOTA);
    assert.equal(dailyQuota(1, 33), Math.floor((BASE_QUOTA + QUOTA_PER_DEVICE) * 0.33));
    assert.ok(Number.isInteger(dailyQuota(3, 77.7)));
  });

  test('deviceKey suffixes only real sub-devices', () => {
    assert.equal(deviceKey({ cid: 'abc' }), 'abc');
    assert.equal(deviceKey({ cid: 'abc', subDeviceNo: null }), 'abc');
    assert.equal(deviceKey({ cid: 'abc', subDeviceNo: 0 }), 'abc');
    assert.equal(deviceKey({ cid: 'abc', subDeviceNo: 2 }), 'abc_2');
  });

  test('DEVICE_TYPES lists the supported families', () => {
    for (const t of ['purifier', 'humidifier', 'dehumidifier', 'fan', 'outlet', 'switch', 'bulb', 'thermostat']) {
      assert.ok((DEVICE_TYPES as readonly string[]).includes(t), t);
    }
  });
});
