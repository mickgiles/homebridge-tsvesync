import assert from 'node:assert/strict';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { FileSessionStore, VeSync } from 'tsvesync';
import { dailyQuota } from '../src/config';
import register from '../src/index';
import { TSVESyncPlatform } from '../src/platform';
import {
  AuthCloud, C, DEHUMIDIFIER, Harness, OUTLET, PASSWORD, PASSWORD_HASH, PATHS, S, SWITCH, USER, addDevice, assertNoSecrets, deserialize,
  fakeApi, hap, isOn, launch, legacyAccessory, polls, powerChar, readSession, rejectsHap, responds, sessionFile, storedSession, tempDir,
  testLog, until, writeSession,
} from './helpers/platform';

describe('startup', () => {
  test('index registers the platform', () => {
    const { api } = fakeApi();
    const seen: unknown[][] = [];
    (api as any).on('registerPlatform', (...args: unknown[]) => seen.push(args));
    register(api);
    assert.deepEqual(seen, [['TSVESyncPlatform', TSVESyncPlatform, 'homebridge-tsvesync']]);
  });

  test('is a dynamic platform only', () => {
    const h = new Harness();
    assert.ok('configureAccessory' in h.platform);
    assert.ok(!('accessories' in h.platform));
  });

  test('waits for didFinishLaunching and starts once', async () => {
    const h = new Harness();
    addDevice(h.cloud);
    assert.equal(h.state, 'idle');
    await h.platform.settled();
    assert.equal(h.cloud.sent.length, 0);
    h.hb.api.signalFinished();
    h.hb.api.signalFinished();
    await h.platform.settled();
    assert.equal(h.state, 'running');
    assert.equal(h.cloud.count(PATHS.auth), 1);
    assert.equal(h.cloud.count(PATHS.devices), 1);
  });

  test('builds the client with the expected settings', async () => {
    const h = await launch({ config: { countryCode: 'de', quotaManagement: { bufferPercentage: 80 } }, defaultLimits: true });
    const o = h.clientOptions;
    assert.equal(o.username, USER);
    assert.equal(o.password, PASSWORD);
    assert.equal(o.countryCode, 'DE');
    assert.equal(o.clientName, 'homebridge-tsvesync');
    assert.equal(o.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(o.redact, true);
    assert.equal(o.apiUrl, undefined);
    assert.ok(o.sessionStore instanceof FileSessionStore);
    assert.equal((o.sessionStore as FileSessionStore).path, join(h.dir, 'tsvesync', 'session.json'));
    const r = o.rateLimit!;
    assert.deepEqual([r.minIntervalMs, r.maxConcurrent, r.backoffMs, r.maxBackoffMs], [100, 4, 60000, 900000]);
    assert.equal(typeof r.dailyQuota, 'function');
    assert.equal((r.dailyQuota as (n: number) => number)(3), dailyQuota(3, 80));
    assert.equal(h.cloud.to(PATHS.auth)[0].body.clientInfo, 'homebridge-tsvesync');
    assert.equal(h.cloud.to(PATHS.auth)[0].body.userCountryCode, 'DE');
    assert.equal(h.cloud.to(PATHS.devices)[0].body.timeZone, o.timeZone);
  });

  test('quota can be disabled', async () => {
    const h = await launch({ config: { quotaManagement: { enabled: false } } });
    assert.equal(h.clientOptions.rateLimit!.dailyQuota, undefined);
    assert.equal(h.client.stats.quota, null);
  });

  test('quota follows the number of devices', async () => {
    const cloud = new AuthCloud();
    addDevice(cloud, DEHUMIDIFIER, 1);
    addDevice(cloud, DEHUMIDIFIER, 2);
    const h = await launch({ cloud });
    assert.equal(h.client.stats.quota, dailyQuota(2, 95));
    assert.equal(h.client.stats.today, cloud.sent.length);
  });

  test('works with only a transport injected', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud);
    const h = await launch({ cloud, bare: true });
    assert.ok(await responds(h.get(d)));
  });

  test('accepts the clientFactory alias', async () => {
    let made = 0;
    const h = await launch({ bare: true, options: { clientFactory: (o) => { made++; return new VeSync(o); } } });
    assert.equal(made, 1);
    assert.equal(h.state, 'running');
  });

  test('uses a custom apiUrl', async () => {
    const h = await launch({ config: { apiUrl: 'https://proxy.example.test' } });
    assert.ok(h.cloud.sent.length > 0);
    assert.ok(h.cloud.sent.every((s) => s.host === 'proxy.example.test'));
  });

  test('missing credentials stop before any request', async () => {
    const h = await launch({ config: { password: '' } });
    assert.equal(h.state, 'stopped');
    assert.match(h.log.text('error'), /username and password are required/);
    assert.equal(h.client, undefined);
    assert.equal(h.cloud.sent.length, 0);
  });

  test('reads credentials from files', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'u'), `${USER}\n`);
    writeFileSync(join(dir, 'p'), `${PASSWORD}\n`);
    const h = await launch({ dir, config: { username: 'stale@example.com', password: 'stale', usernameFile: join(dir, 'u'), passwordFile: join(dir, 'p'), debug: true } });
    assert.equal(h.state, 'running');
    assert.equal(h.cloud.to(PATHS.auth)[0].body.password, PASSWORD_HASH);
    assert.equal(readSession(dir)!.username, USER);
    assertNoSecrets(h.log.text());
  });

  test('an unreadable credential file stops startup', async () => {
    const h = await launch({ config: { passwordFile: '/nonexistent/secret-file' } });
    assert.equal(h.state, 'stopped');
    assert.match(h.log.text('error'), /credential file/);
    assert.equal(h.client, undefined);
  });

  test('config warnings are logged', () => {
    const h = new Harness({ config: { updateInterval: 5, retry: {} } });
    assert.match(h.log.text('warn'), /updateInterval must be between 120 and 3600/);
    assert.match(h.log.text('info'), /retry/);
  });

  test('a failing client factory is reported', async () => {
    const h = await launch({ options: { createClient: () => { throw new Error(`boom ${PASSWORD}`); } } });
    assert.equal(h.state, 'stopped');
    assert.match(h.log.text('error'), /Failed to create the VeSync client: boom/);
    assertNoSecrets(h.log.text());
  });

  test('debug promotes debug output', async () => {
    const h = await launch({ config: { debug: true } });
    assert.equal(h.log.text('debug'), '');
    assert.match(h.log.text('info'), /\[debug\]/);
  });
});

describe('sessions', () => {
  test('saves the session privately after login', async () => {
    const h = await launch();
    const s = readSession(h.dir)!;
    assert.equal(s.token, h.cloud.lastToken);
    assert.equal(s.username, USER);
    if (process.platform !== 'win32') assert.equal(statSync(sessionFile(h.dir)).mode & 0o777, 0o600);
  });

  test('reuses a stored session', async () => {
    const dir = tempDir();
    writeSession(dir, storedSession());
    const h = await launch({ dir });
    assert.equal(h.cloud.count(PATHS.auth), 0);
    assert.equal(h.cloud.to(PATHS.devices)[0].body.token, 'stored-token-secret');
  });

  test('ignores a session of another account', async () => {
    const dir = tempDir();
    writeSession(dir, storedSession({ username: 'other@example.com' }));
    const h = await launch({ dir });
    assert.equal(h.cloud.count(PATHS.auth), 1);
    assert.equal(readSession(dir)!.username, USER);
  });

  test('a custom URL in a 1.x session is not reused (I5)', async () => {
    const dir = tempDir();
    writeSession(dir, { token: 'stored-token-secret', accountId: 'account-4711', region: 'US', apiBaseUrl: 'https://old-proxy.example.test', username: USER, terminalId: '2legacyterminal000000000000000000' });
    const h = await launch({ dir });
    assert.equal(h.state, 'running');
    assert.ok(h.cloud.sent.every((s) => s.host === 'smartapi.vesync.com'));
  });

  test('an expired session keeps its identity on disk until re-login works (I6)', async () => {
    const dir = tempDir();
    const old = storedSession({ expiresAt: 1000 });
    writeSession(dir, old);
    const cloud = new AuthCloud();
    cloud.expired.add(old.token);
    cloud.queue(PATHS.auth, new Error('offline'));
    const h = await launch({ dir, cloud });
    assert.equal(readSession(dir)!.terminalId, old.terminalId);
    await h.next();
    assert.equal(readSession(dir)!.token, cloud.lastToken);
    assert.equal(readSession(dir)!.terminalId, old.terminalId);
    assert.ok(cloud.to(PATHS.auth).every((s) => s.body.terminalId === old.terminalId));
  });
});

describe('cached accessories', () => {
  const raw = { cid: 'LDH-H251S-CID', uuid: 'LDH-H251S-UUID', deviceName: 'LDH-H251S-NAME', deviceType: 'LDH-H251S-WUS', configModule: 'ConfigModule' };

  test('are guarded immediately', async () => {
    const h = new Harness({ cached: [legacyAccessory(raw)] });
    const c = powerChar(h.cached[0]);
    await rejectsHap(c.handleGetRequest());
    await rejectsHap(c.handleSetRequest(true));
  });

  test('stay guarded when credentials are missing', async () => {
    const h = await launch({ cached: [legacyAccessory(raw)], config: { username: '' } });
    await rejectsHap(powerChar(h.cached[0]).handleSetRequest(true));
  });

  test('invalid names are repaired in one write', async () => {
    const a = legacyAccessory(raw);
    const b = legacyAccessory({ ...raw, cid: 'other' });
    const [x, y] = [deserialize(a), deserialize(b)];
    x.displayName = 'OasisMist™ 4.5L';
    y.displayName = 'Fan ✨ One';
    const h = new Harness({ cached: [x, y] });
    assert.equal(x.displayName, 'OasisMist 4.5L');
    assert.equal(x.getService(S.AccessoryInformation)!.getCharacteristic(C.Name).value, 'OasisMist 4.5L');
    assert.equal(h.hb.updates.length, 0);
    await h.start();
    assert.equal(h.hb.updates.length, 1);
    assert.equal(h.hb.updates[0].length, 2);
  });

  test('valid names cause no write', async () => {
    const h = await launch({ cached: [legacyAccessory(raw, { name: 'Bedroom' })] });
    assert.equal(h.cached[0].displayName, 'Bedroom');
    assert.equal(h.hb.updates.length, 0);
  });
});

describe('discovery', () => {
  test('registers devices with identity in context', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DEHUMIDIFIER);
    const o = addDevice(cloud, OUTLET);
    const s = addDevice(cloud, SWITCH);
    const h = await launch({ cloud });
    assert.equal(h.hb.registered.length, 3);
    const a = h.get(d);
    assert.equal(a.UUID, hap.uuid.generate(d.cid));
    assert.equal((a as any)._associatedPlugin, 'homebridge-tsvesync');
    assert.equal((a as any)._associatedPlatform, 'TSVESyncPlatform');
    assert.equal(a.category, hap.Categories.AIR_DEHUMIDIFIER);
    assert.deepEqual(a.context.device, {
      cid: d.cid, uuid: d.raw.uuid, subDeviceNo: null, deviceName: d.raw.deviceName, deviceType: d.raw.deviceType,
      configModule: d.raw.configModule, productType: 'dehumidifier',
    });
    assert.equal(a.context.isAQSensor, undefined);
    assert.equal(h.get(o).context.device.productType, 'outlet');
    assert.equal(h.get(s).context.device.productType, 'switch');
    for (const x of [d, o, s]) {
      assert.equal(polls(x), 1);
      assert.ok(h.link(x)!.available);
      assert.equal(await isOn(h.get(x)), true);
    }
    assert.deepEqual(h.problems, []);
    assert.equal(h.hb.updates.length, 0);
  });

  test('registers all new accessories in one call', async () => {
    const cloud = new AuthCloud();
    addDevice(cloud, DEHUMIDIFIER, 1);
    addDevice(cloud, DEHUMIDIFIER, 2);
    const h = new Harness({ cloud });
    let calls = 0;
    (h.hb.api as any).on('registerPlatformAccessories', () => calls++);
    await h.start();
    assert.equal(calls, 1);
  });

  test('sanitizes names of new accessories', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud, DEHUMIDIFIER, 1, { deviceName: 'Basement™ 50%' });
    const h = await launch({ cloud });
    assert.equal(h.get(d).displayName, 'Basement 50');
  });

  test('an empty account is fine', async () => {
    const h = await launch();
    assert.equal(h.state, 'running');
    assert.deepEqual(h.problems, []);
    assert.equal(h.clock.pending, 120000);
  });

  test('picks up devices added later', async () => {
    const h = await launch();
    const d = addDevice(h.cloud);
    await h.next();
    assert.ok(h.find(d));
  });

  test('real timers drive the loop', async () => {
    const cloud = new AuthCloud();
    const d = addDevice(cloud);
    const h = await launch({ cloud, realTimers: true, options: { timing: { pollIntervalMs: 5 } } });
    await until(() => polls(d) >= 3, 'polls');
    h.stop();
    await h.platform.settled();
    const n = polls(d);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(polls(d), n);
  });

  test('constructs with three arguments', () => {
    const { api } = fakeApi(tempDir());
    const p = new TSVESyncPlatform(testLog() as any, { platform: 'TSVESyncPlatform', username: USER, password: PASSWORD }, api);
    assert.equal(p.state, 'idle');
    api.signalShutdown();
    assert.equal(p.state, 'stopped');
  });
});
