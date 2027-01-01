#!/usr/bin/env node
// Smoke test: boot a real Homebridge with the built plugin against a local fake VeSync server
// and drive the accessories over HAP. Everything runs in a temp dir and stays on this machine.
//
// Usage: node scripts/smoke.mjs [--build] [--keep] [--verbose]
//   --build    compile a private copy even when dist/ exists (done anyway when it is missing)
//   --keep     leave the temp dir behind
//   --verbose  stream Homebridge's log
// HOMEBRIDGE_ROOT selects another Homebridge install; the default is node_modules/homebridge.
// SMOKE_TIMEOUT_MS changes how long each wait may take (default 30000).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const flags = new Set(process.argv.slice(2));
const known = ['--build', '--keep', '--verbose'];
for (const f of flags) {
  if (!known.includes(f)) {
    console.error(`Unknown option ${f}\nUsage: node scripts/smoke.mjs [${known.join('] [')}]`);
    process.exit(2);
  }
}

const TIMEOUT = Number(process.env.SMOKE_TIMEOUT_MS) || 30000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const step = (msg) => console.log(`  ok  ${msg}`);

// ---- fake VeSync cloud ----

const USER = 'smoke@example.com';
const PASSWORD = 'smoke-test-password';
const HASH = createHash('md5').update(PASSWORD).digest('hex');
const ACCOUNT = 'smoke-account';
const TOKEN = 'smoke-session-token';
const PIN = '518-26-374';

const ok = (result, code = 0, msg = 'request success') => ({ traceId: 'smoke', code, msg, result });
const v2 = (result) => ok({ traceId: 'smoke', code: 0, result });

const entry = (id, deviceType, deviceName, type = 'wifi-air') => ({
  deviceRegion: 'US', isOwner: true, authKey: null, deviceName, deviceImg: '', cid: `smoke-cid-${id}`, deviceStatus: 'on',
  connectionStatus: 'online', connectionType: 'wifi', deviceType, type, uuid: `smoke-uuid-${id}`, configModule: 'ConfigModule',
  macID: `smoke-mac-${id}`, mode: null, speed: null, currentFirmVersion: null, subDeviceNo: null, subDeviceType: null,
  subDeviceList: null, extension: null, deviceProp: null,
});

function fakeCloud() {
  const devices = {
    purifier: {
      raw: entry(1, 'Core300S', 'Smoke Purifier'),
      status: {
        enabled: true, filter_life: 64, mode: 'auto', level: 2, air_quality: 2, air_quality_value: 18, display: true, child_lock: false,
        configuration: { display: true, display_forever: true, auto_preference: { type: 'default', room_size: 0 } },
        extension: { schedule_count: 0, timer_remain: 0 }, device_error_code: 0,
      },
      read: 'getPurifierStatus',
      apply: {
        setSwitch: (s, d) => { s.enabled = d.enabled; },
        setLevel: (s, d) => { s.level = d.level; s.mode = 'manual'; },
        setPurifierMode: (s, d) => { s.mode = d.mode; },
        setChildLock: (s, d) => { s.child_lock = d.child_lock; },
      },
    },
    humidifier: {
      raw: entry(2, 'Classic300S', 'Smoke Humidifier'),
      status: {
        enabled: false, mist_virtual_level: 3, mist_level: 1, mode: 'manual', water_lacks: false, water_tank_lifted: false, humidity: 41,
        humidity_high: false, display: false, automatic_stop_reach_target: false, night_light_brightness: 0,
        configuration: { auto_target_humidity: 50, display: true, automatic_stop: true },
      },
      read: 'getHumidifierStatus',
      apply: {
        setSwitch: (s, d) => { s.enabled = d.enabled; },
        setHumidityMode: (s, d) => { s.mode = d.mode; },
        setTargetHumidity: (s, d) => { s.configuration.auto_target_humidity = d.target_humidity; },
        setVirtualLevel: (s, d) => { s.mist_virtual_level = d.level; s.mode = 'manual'; },
        setNightLightBrightness: (s, d) => { s.night_light_brightness = d.night_light_brightness; },
      },
    },
    fan: {
      raw: entry(3, 'LTF-F422S-WUS', 'Smoke Fan'),
      status: {
        powerSwitch: 1, workMode: 'normal', manualSpeedLevel: 6, fanSpeedLevel: 6, screenState: 1, screenSwitch: 1, oscillationSwitch: 0,
        oscillationState: 0, muteSwitch: 0, muteState: 0, timerRemain: 0, temperature: 716,
        sleepPreference: { sleepPreferenceType: 'default', oscillationSwitch: 0, initFanSpeedLevel: 0, fallAsleepRemain: 0, autoChangeFanLevelSwitch: 1 },
        scheduleCount: 0, displayingType: 0, errorCode: 0,
      },
      read: 'getTowerFanStatus',
      apply: {
        setSwitch: (s, d) => { s.powerSwitch = d.powerSwitch; },
        setTowerFanMode: (s, d) => { s.workMode = d.workMode; },
        setLevel: (s, d) => { s.manualSpeedLevel = s.fanSpeedLevel = d.manualSpeedLevel; s.workMode = 'normal'; },
        setOscillationSwitch: (s, d) => { s.oscillationSwitch = s.oscillationState = d.oscillationSwitch; },
        setDisplay: (s, d) => { s.screenSwitch = s.screenState = d.screenSwitch; },
      },
    },
    outlet: {
      raw: entry(4, 'ESW15-USA', 'Smoke Outlet', 'wifi-switch'),
      status: { activeTime: 100, deviceName: 'Smoke Outlet', deviceStatus: 'on', power: 42, voltage: 120, energy: 1.5, nightLightStatus: 'off', deviceImg: '', connectionStatus: 'online' },
      apply: { deviceStatus: (s, d) => { s.deviceStatus = d.status; } },
    },
    bulb: {
      raw: entry(5, 'ESL100', 'Smoke Bulb', 'wifi-light'),
      status: { deviceName: 'Smoke Bulb', name: 'Smoke Bulb', brightNess: '80', deviceStatus: 'on', activeTime: 1, timer: null, scheduleCount: 0, away: null, schedule: null, ownerShip: '1', deviceImg: '', connectionStatus: 'online' },
      apply: {
        smartBulbPowerSwitchCtl: (s, d) => { s.deviceStatus = d.status; },
        smartBulbBrightnessCtl: (s, d) => { s.brightNess = String(d.brightNess); s.deviceStatus = d.status ?? 'on'; },
      },
    },
  };
  const list = Object.values(devices);
  const cloud = { devices, requests: [], unexpected: [], logins: 0, reject: false };

  const command = (dev, op, data) => {
    if (cloud.reject) return ok(null, 11000000, 'simulated failure');
    dev.apply[op](dev.status, data);
    cloud.requests.push({ device: dev.raw.deviceName, op, data });
    return dev.read ? v2({}) : ok({});
  };

  const route = (path, b) => {
    if (path === '/globalPlatform/api/accountAuth/v1/authByPWDOrOTM') {
      if (b.email !== USER || b.password !== HASH) return ok(null, -11201000, 'Invalid credentials');
      cloud.logins++;
      return ok({ accountID: ACCOUNT, authorizeCode: 'smoke-auth-code', bizToken: null, mfaMethodList: null });
    }
    if (path === '/user/api/accountManage/v1/loginByAuthorizeCode4Vesync') {
      return ok({ acceptLanguage: 'en', currentRegion: 'US', token: TOKEN, countryCode: 'US', accountID: ACCOUNT, bizToken: null });
    }
    if (b.token !== TOKEN) return ok(null, -11001000, 'Token expired');
    if (path === '/cloud/v1/deviceManaged/devices') return ok({ total: list.length, pageSize: 100, pageNo: 1, list: list.map((d) => d.raw) });
    if (path === '/cloud/v2/deviceManaged/getFirmwareUpdateInfoList') {
      return ok({ cidFwInfoList: list.map((d) => ({ deviceCid: d.raw.cid, deviceName: d.raw.deviceName, code: 0, msg: null, firmUpdateInfos: [{ currentVersion: '1.2.3', latestVersion: '1.2.3', isMainFw: true }] })) });
    }
    const dev = list.find((d) => d.raw.cid === (b.cid ?? b.deviceId) || d.raw.uuid === b.uuid);
    if (dev && path === '/cloud/v2/deviceManaged/bypassV2') {
      const { method, data } = b.payload ?? {};
      if (method === dev.read) return v2(dev.status);
      if (method === 'getTimer') return v2({ timers: [] });
      if (dev.apply[method]) return command(dev, method, data ?? {});
    }
    if (dev && path.startsWith('/cloud/v1/deviceManaged/')) {
      const op = path.slice('/cloud/v1/deviceManaged/'.length);
      if (op === 'deviceDetail') return ok(dev.status);
      if (op === 'timer/getTimers') return ok({ timers: [] });
      if (dev.apply[op]) return command(dev, op, b);
    }
    cloud.unexpected.push(`${path} ${b.payload?.method ?? ''}`.trim());
    return ok(null, 11000000, 'not supported by the smoke server');
  };

  cloud.server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => {
      let body;
      try { body = route(new URL(req.url, 'http://localhost').pathname, text ? JSON.parse(text) : {}); } catch (e) {
        cloud.unexpected.push(`${req.url}: ${e.message}`);
        body = ok(null, 11000000, 'bad request');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  return cloud;
}

// ---- HAP client ----

// Short forms of the HAP UUIDs used here.
const SVC = { info: '3E', purifier: 'BB', airQuality: '8D', filter: 'BA', humidifier: 'BD', fan: 'B7', switch: '49', outlet: '47', light: '43', temperature: '8A' };
const CHR = {
  name: '23', manufacturer: '20', model: '21', serial: '30', on: '25', active: 'B0', speed: '29', purifierTarget: 'A8', lock: 'A7',
  airQuality: '95', pm25: 'C6', filterLife: 'AB', humidity: '10', humidityTarget: 'CA', swing: 'B6',
  inUse: '26', brightness: '8', temperature: '11',
};

function hapClient(port) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const call = (method, path, body) => new Promise((done, fail) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers = { Authorization: PIN, ...(data ? { 'Content-Type': 'application/hap+json', 'Content-Length': Buffer.byteLength(data) } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent, timeout: 15000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try { done({ status: res.statusCode, body: text ? JSON.parse(text) : null }); } catch (e) { fail(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`HAP ${method} ${path} timed out`)));
    req.on('error', fail);
    req.end(data);
  });

  return {
    close: () => agent.destroy(),
    async accessories() {
      const r = await call('GET', '/accessories');
      assert.equal(r.status, 200, `GET /accessories: ${JSON.stringify(r.body)}`);
      return r.body.accessories.filter((a) => a.aid !== 1);
    },
    /** Resolves with the value, or `{ status }` on failure. */
    async get({ aid, iid }) {
      const r = await call('GET', `/characteristics?id=${aid}.${iid}`);
      const c = r.body?.characteristics?.[0];
      assert.ok(c, `GET /characteristics: ${r.status} ${JSON.stringify(r.body)}`);
      return c.status ? { status: c.status } : c.value;
    },
    /** One PUT for all writes. Resolves with the HAP status of each. */
    async put(...writes) {
      const characteristics = writes.map(([{ aid, iid }, value]) => ({ aid, iid, value }));
      const r = await call('PUT', '/characteristics', { characteristics });
      if (r.status === 204) return writes.map(() => 0);
      assert.equal(r.status, 207, `PUT /characteristics: ${r.status} ${JSON.stringify(r.body)}`);
      return writes.map(([{ aid, iid }]) => r.body.characteristics.find((c) => c.aid === aid && c.iid === iid).status);
    },
    async set(...writes) {
      assert.deepEqual(await this.put(...writes), writes.map(() => 0), 'HAP write failed');
    },
  };
}

const valueIn = (svc, type) => svc?.characteristics.find((c) => c.type === type)?.value;
const nameOf = (a) => valueIn(a.services.find((s) => s.type === SVC.info), CHR.name);

/** Access to one accessory's characteristics by short type. */
function view(all, name) {
  const a = all.find((x) => nameOf(x) === name);
  assert.ok(a, `no accessory "${name}"; found ${all.map(nameOf).join(', ')}`);
  const service = (type, label) => {
    const s = a.services.find((x) => x.type === type && (!label || valueIn(x, CHR.name) === label));
    assert.ok(s, `"${name}" has no service ${type}${label ? ` "${label}"` : ''}`);
    return s;
  };
  const char = (type, svc, label) => {
    const c = service(svc, label).characteristics.find((x) => x.type === type);
    assert.ok(c, `"${name}" has no characteristic ${type} on service ${svc}`);
    return { aid: a.aid, iid: c.iid };
  };
  return { a, service, char, info: (type) => valueIn(service(SVC.info), type) };
}

// ---- Homebridge ----

function findHomebridge() {
  const dir = resolve(process.env.HOMEBRIDGE_ROOT || join(root, 'node_modules', 'homebridge'));
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) throw new Error(`Homebridge not found at ${dir}. Set HOMEBRIDGE_ROOT to a Homebridge package directory.`);
  const pkg = readJson(manifest);
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.homebridge;
  if (!bin) throw new Error(`${manifest} names no homebridge executable`);
  return { bin: join(dir, bin), version: pkg.version };
}

/** Stage the plugin in its own directory, sharing the repository's dependencies. */
function stagePlugin(tmp) {
  const dir = join(tmp, 'plugins', 'homebridge-tsvesync');
  mkdirSync(dir, { recursive: true });
  for (const f of ['package.json', 'config.schema.json']) if (existsSync(join(root, f))) cpSync(join(root, f), join(dir, f));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction');
  const built = join(root, 'dist');
  if (existsSync(join(built, 'index.js')) && !flags.has('--build')) {
    cpSync(built, join(dir, 'dist'), { recursive: true });
  } else {
    const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    if (!existsSync(tsc)) throw new Error('dist/ is missing and TypeScript is not installed. Run npm run build first.');
    console.log('Compiling the plugin into the temp dir');
    const r = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json'), '--outDir', join(dir, 'dist'), '--declaration', 'false', '--sourceMap', 'false'], { stdio: 'inherit', cwd: root });
    if (r.status !== 0) throw new Error('Compiling the plugin failed');
  }
  return dir;
}

// Loaded into Homebridge so that nothing can leave this machine.
const GUARD = `
const net = require('node:net');
const dns = require('node:dns');
const self = require('node:os').hostname();
const local = (h) => !h || ['localhost', '::', '::1', '0.0.0.0', self].includes(h) || /^(::ffff:)?127\\./.test(h);
const refuse = (h) => { process.stderr.write('SMOKE: blocked connection to ' + h + '\\n'); return Object.assign(new Error('blocked by smoke test: ' + h), { code: 'ENOTFOUND' }); };
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = o && typeof o === 'object' ? (o.path ? null : o.host) : typeof args[1] === 'string' ? args[1] : null;
  if (!local(host)) { process.nextTick(() => this.destroy(refuse(host))); return this; }
  return connect.apply(this, args);
};
const lookup = dns.lookup;
// Older Node versions pass the mDNS multicast address of Homebridge's advertiser through dns.lookup.
const mdns = ['224.0.0.251', 'ff02::fb'];
dns.lookup = function (host, ...rest) {
  if (local(host) || mdns.includes(host)) return lookup.call(this, host, ...rest);
  process.nextTick(() => rest[rest.length - 1](refuse(host)));
  return {};
};
`;

function freePort() {
  return new Promise((done, fail) => {
    const s = net.createServer();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });
}

let current = null;

function startHomebridge({ bin, storage, plugin, guard }) {
  const child = spawn(process.execPath, ['--require', guard, bin, '-U', storage, '-P', plugin, '--strict-plugin-resolution', '-I', '-Q', '-T'], {
    cwd: storage, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', NODE_OPTIONS: '' },
  });
  const hb = { child, log: '', exited: null };
  const take = (chunk) => {
    const text = stripVTControlCharacters(chunk.toString());
    hb.log += text;
    if (flags.has('--verbose')) process.stdout.write(text);
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  hb.done = new Promise((r) => {
    child.on('error', (e) => { hb.log += String(e); hb.exited = { code: -1 }; r(hb.exited); });
    child.on('close', (code, signal) => { hb.exited = { code, signal }; r(hb.exited); });
  });
  hb.stop = async () => {
    if (!hb.exited) {
      const t0 = Date.now();
      child.kill('SIGTERM');
      const killer = setTimeout(() => child.kill('SIGKILL'), 15000);
      await hb.done;
      clearTimeout(killer);
      hb.stopMs = Date.now() - t0;
    }
    return hb.exited;
  };
  current = hb;
  return hb;
}

async function until(what, fn, ms = TIMEOUT) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    if (current?.exited) throw new Error(`Homebridge exited (${JSON.stringify(current.exited)}) while waiting for ${what}`);
    try {
      const v = await fn();
      if (v) return v;
      last = undefined;
    } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
    await sleep(150);
  }
}

const PROBLEMS = /This plugin (generated a warning|threw an error|did not answer)|HAP-NodeJS WARNING|Error loading the platform|Unexpected error|Failed to|Could not (log in|get the device list)|SMOKE: blocked|UnhandledPromiseRejection|Uncaught/;

async function shutdown(hb, hap) {
  hap?.close();
  const { code, signal } = await hb.stop();
  // Homebridge 1.x always waits out its 5 s fallback and exits with 143.
  const killed = process.platform === 'win32' && signal === 'SIGTERM';
  assert.ok(code === 0 || code === 143 || killed, `Homebridge stopped with code ${code} ${signal ?? ''}`);
  const bad = hb.log.split('\n').filter((l) => PROBLEMS.test(l));
  assert.deepEqual(bad, [], 'problems in the Homebridge log');
  for (const secret of [PASSWORD, HASH, TOKEN]) assert.ok(!hb.log.includes(secret), 'a secret appeared in the Homebridge log');
}

// ---- the run ----

const EXPECTED = ['Smoke Bulb', 'Smoke Fan', 'Smoke Humidifier', 'Smoke Outlet', 'Smoke Purifier', 'Smoke Purifier Air Quality'];

async function ready(hb, port) {
  await until('Homebridge to listen', () => /is running on port/.test(hb.log));
  const hap = hapClient(port);
  try {
    const all = await until('accessories to appear', async () => {
      const found = await hap.accessories();
      assert.deepEqual(found.map(nameOf).sort(), EXPECTED);
      const outlet = view(found, 'Smoke Outlet');
      return typeof (await hap.get(outlet.char(CHR.on, SVC.outlet))) !== 'object' && found;
    });
    return { hap, all };
  } catch (e) {
    hap.close();
    throw e;
  }
}

const on = (v) => v === true || v === 1;
const ids = (all) => Object.fromEntries(all.map((a) => [nameOf(a), a.aid]));

async function main(tmp, cloud) {
  const homebridge = findHomebridge();
  console.log(`Smoke test with Homebridge ${homebridge.version}`);
  const plugin = stagePlugin(tmp);
  const storage = join(tmp, 'storage');
  mkdirSync(storage);
  const guard = join(tmp, 'guard.cjs');
  writeFileSync(guard, GUARD);

  await new Promise((r) => cloud.server.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const mac = ['0E', ...[...randomBytes(5)].map((b) => b.toString(16).padStart(2, '0').toUpperCase())].join(':');
  writeFileSync(join(storage, 'config.json'), JSON.stringify({
    bridge: { name: `Smoke ${mac.slice(-5).replace(':', '')}`, username: mac, port, pin: PIN, advertiser: 'ciao', bind: ['127.0.0.1'] },
    plugins: ['homebridge-tsvesync'],
    accessories: [],
    platforms: [{ platform: 'TSVESyncPlatform', name: 'TSVESync', username: USER, password: PASSWORD, apiUrl: `http://127.0.0.1:${cloud.server.address().port}` }],
  }, null, 2));
  const launch = () => startHomebridge({ bin: homebridge.bin, storage, plugin, guard });
  const { purifier, humidifier, fan, outlet, bulb } = cloud.devices;

  // First boot.
  let hb = launch();
  let { hap, all } = await ready(hb, port);
  assert.equal(cloud.logins, 1);
  step(`logged in and exposed ${all.length} accessories`);

  const P = view(all, 'Smoke Purifier');
  const Q = view(all, 'Smoke Purifier Air Quality');
  const H = view(all, 'Smoke Humidifier');
  const F = view(all, 'Smoke Fan');
  const O = view(all, 'Smoke Outlet');
  const B = view(all, 'Smoke Bulb');
  assert.equal(P.info(CHR.manufacturer), 'VeSync');
  assert.equal(P.info(CHR.model), 'Core300S');
  assert.equal(P.info(CHR.serial), purifier.raw.uuid);
  assert.equal(P.service(SVC.purifier).primary, true);
  assert.deepEqual(P.service(SVC.purifier).linked, [P.service(SVC.filter).iid]);

  const pc = (t) => P.char(t, SVC.purifier);
  const hc = (t) => H.char(t, SVC.humidifier);
  const fc = (t) => F.char(t, SVC.fan);
  const oc = O.char(CHR.on, SVC.outlet);
  const bc = (t) => B.char(t, SVC.light);
  assert.equal(await hap.get(pc(CHR.active)), 1);
  assert.equal(await hap.get(pc(CHR.purifierTarget)), 1);
  assert.equal(await hap.get(P.char(CHR.filterLife, SVC.filter)), 64);
  assert.equal(await hap.get(Q.char(CHR.airQuality, SVC.airQuality)), 2);
  assert.equal(await hap.get(Q.char(CHR.pm25, SVC.airQuality)), 18);
  assert.equal(await hap.get(hc(CHR.active)), 0);
  assert.equal(await hap.get(hc(CHR.humidity)), 41);
  assert.equal(await hap.get(hc(CHR.humidityTarget)), 50);
  assert.equal(await hap.get(fc(CHR.speed)), 50);
  assert.ok(Math.abs((await hap.get(F.char(CHR.temperature, SVC.temperature))) - 22) < 0.2);
  assert.ok(on(await hap.get(oc)) && on(await hap.get(O.char(CHR.inUse, SVC.outlet))));
  assert.equal(await hap.get(bc(CHR.brightness)), 80);
  step('characteristics report device state');

  await hap.set([oc, false]);
  assert.equal(outlet.status.deviceStatus, 'off');
  assert.ok(!on(await hap.get(oc)));
  await hap.set([pc(CHR.speed), 100]);
  assert.deepEqual([purifier.status.mode, purifier.status.level], ['manual', 3]);
  assert.equal(await hap.get(pc(CHR.purifierTarget)), 0);
  await hap.set([F.char(CHR.on, SVC.switch, 'Sleep Mode'), true]);
  assert.equal(fan.status.workMode, 'advancedSleep');
  step('writes reach the devices');

  await hap.set(
    [hc(CHR.active), 1], [hc(CHR.humidityTarget), 55],
    [bc(CHR.on), true], [bc(CHR.brightness), 35],
    [fc(CHR.swing), 1], [pc(CHR.lock), 1], [oc, true],
  );
  assert.deepEqual([humidifier.status.enabled, humidifier.status.mode, humidifier.status.configuration.auto_target_humidity], [true, 'auto', 55]);
  assert.equal(cloud.requests.find((r) => r.device === 'Smoke Humidifier').op, 'setSwitch');
  assert.equal(bulb.status.brightNess, '35');
  assert.equal(fan.status.oscillationSwitch, 1);
  assert.equal(purifier.status.child_lock, true);
  assert.equal(outlet.status.deviceStatus, 'on');
  step('a scene across devices is applied');

  cloud.reject = true;
  assert.deepEqual(await hap.put([oc, false]), [-70402]);
  cloud.reject = false;
  assert.ok(on(await hap.get(oc)));
  step('a rejected command is reported to HomeKit');
  await until('the rejection to be logged', () => /Failed to turn off/.test(hb.log), 5000).catch(() => undefined);
  hb.log = hb.log.replace(/^.*Failed to turn off.*$/gm, '');

  const before = ids(all);
  await shutdown(hb, hap);
  const cache = readJson(join(storage, 'accessories', 'cachedAccessories'));
  assert.equal(cache.length, EXPECTED.length);
  assert.ok(cache.every((a) => a.plugin === 'homebridge-tsvesync' && a.platform === 'TSVESyncPlatform'));
  assert.equal(readJson(join(storage, 'tsvesync', 'session.json')).token, TOKEN);
  step(`shut down in ${hb.stopMs} ms and saved the cache and session`);

  // Second boot, from the cache.
  outlet.status.deviceStatus = 'off';
  hb = launch();
  ({ hap, all } = await ready(hb, port));
  assert.equal(cloud.logins, 1, 'the stored session was not reused');
  assert.deepEqual(ids(all), before);
  assert.ok(!/Adding new accessory/.test(hb.log), 'accessories were added again');
  const again = view(all, 'Smoke Outlet').char(CHR.on, SVC.outlet);
  assert.deepEqual(again, oc);
  assert.ok(!on(await hap.get(again)));
  await hap.set([again, true]);
  assert.equal(outlet.status.deviceStatus, 'on');
  await shutdown(hb, hap);
  step('restart restored the same accessories and session');

  assert.deepEqual(cloud.unexpected, [], 'unexpected requests to the fake cloud');
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tsvesync-smoke-')));
const cloud = fakeCloud();
const cleanup = () => {
  if (current && !current.exited) current.child.kill('SIGKILL');
  cloud.server.closeAllConnections();
  cloud.server.close();
  if (flags.has('--keep')) console.log(`Kept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
};
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { cleanup(); process.exit(130); });

let failed = false;
try {
  await main(tmp, cloud);
  console.log('Smoke test passed');
} catch (e) {
  failed = true;
  if (current && !flags.has('--verbose')) console.error(`--- Homebridge log ---\n${current.log}--- end of log ---`);
  if (cloud.unexpected.length) console.error(`Unexpected requests: ${cloud.unexpected.join(', ')}`);
  console.error(`Smoke test failed: ${e?.stack ?? e}`);
} finally {
  if (current && !current.exited) await current.stop();
  cleanup();
}
process.exit(failed ? 1 : 0);
