import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { VeSyncLoginError, VeSyncRateLimitError, VeSyncTokenError } from 'tsvesync';
import { runCli } from '../src/cli';
import { loginFailure, shellArg } from '../src/platform-client';
import {
  AuthCloud, CODES, DEHUMIDIFIER, Harness, type Json, PASSWORD, PATHS, USER, addDevice, assertNoSecrets, launch, legacyAccessory, polls,
  probes, readSession, reply, responds, sessionFile, storedSession, tempDir, writeSession,
} from './helpers/platform';

const network = () => new Error('getaddrinfo ENOTFOUND');

function withDevice() {
  const cloud = new AuthCloud();
  return { cloud, d: addDevice(cloud) };
}

describe('invalid credentials', () => {
  test('logs once and stops', async () => {
    const h = await launch({ config: { password: 'wrong-password' } });
    assert.equal(h.state, 'stopped');
    assert.equal(h.cloud.count(PATHS.auth), 1);
    assert.equal(h.clock.timers.length, 0);
    assert.equal(h.problems.length, 1);
    assert.match(h.problems[0], /rejected the username or password/);
    assertNoSecrets(h.log.text(), 'wrong-password');
  });

  test('unknown account stops too', async () => {
    const cloud = new AuthCloud().queue(PATHS.auth, reply(-11202000, 'no such account'));
    const h = await launch({ cloud });
    assert.equal(h.state, 'stopped');
    assert.equal(h.clock.timers.length, 0);
  });

  test('cached accessories stay guarded', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud, config: { password: 'wrong-password' }, cached: [legacyAccessory(d.raw)] });
    assert.equal(await responds(h.cached[0]), false);
    assert.equal(h.hb.unregistered.length, 0);
  });

  test('rejection during polling stops and marks devices unreachable', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    cloud.expired.add(cloud.lastToken);
    cloud.always.set(PATHS.auth, reply(CODES.auth, 'Invalid credentials'));
    await h.next();
    assert.equal(h.state, 'stopped');
    assert.equal(h.clock.timers.length, 0);
    assert.equal(h.link(d)!.available, false);
    assert.equal(await responds(h.get(d)), false);
    assert.equal(h.problems.length, 1, h.problems.join('\n'));
    assert.equal(h.hb.unregistered.length, 0);
  });

  test('rejection during a device poll stops', async () => {
    const cloud = new AuthCloud();
    const ds = [1, 2, 3].map((n) => addDevice(cloud, DEHUMIDIFIER, n));
    const h = await launch({ cloud });
    for (const d of ds) d.failStatus = CODES.token;
    cloud.always.set(PATHS.auth, reply(CODES.auth, 'Invalid credentials'));
    await h.next();
    assert.equal(h.state, 'stopped');
    assert.equal(cloud.count(PATHS.auth), 2);
    for (const d of ds) assert.equal(await responds(h.get(d)), false);
    assert.equal(h.lines(/rejected the username or password/).length, 1);
  });

  test('a stop caused between cycles is noticed', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    d.failCommands = CODES.token;
    cloud.always.set(PATHS.auth, reply(CODES.auth, 'Invalid credentials'));
    await assert.rejects((h.link(d)!.device as any).turnOff());
    const before = cloud.sent.length;
    await h.next();
    assert.equal(h.state, 'stopped');
    assert.equal(cloud.sent.length, before);
    assert.equal(await responds(h.get(d)), false);
  });
});

describe('two-factor authentication', () => {
  const tfaCloud = () => {
    const { cloud, d } = withDevice();
    cloud.twoFactor = ['otp', 'email'];
    return { cloud, d };
  };

  test('explains how to sign in and waits', async () => {
    const { cloud } = tfaCloud();
    const h = await launch({ cloud, config: { debug: true } });
    assert.equal(h.state, 'twoFactor');
    const msg = h.log.text('error');
    assert.ok(msg.includes(`homebridge-tsvesync login --storage ${h.dir}`), msg);
    assert.match(msg, /Homebridge UI terminal/);
    assert.match(msg, /sudo hb-shell/);
    assert.ok(msg.includes(`  ${shellArg(process.execPath)} `), 'the fallback names the Node binary in use');
    assert.match(msg, /cli\.js'? login --storage /);
    assert.doesNotMatch(msg, /(^|[^\w-])tsvesync login|--session/m);
    assert.equal(h.clock.pending, 15000);
    await h.next(5);
    assert.equal(cloud.sent.length, 1, 'waiting sends no requests');
    assert.equal(h.lines(/two-factor authentication for this account/).length, 1);
    assertNoSecrets(h.log.text());
  });

  test('quotes paths with spaces', async () => {
    const dir = join(tempDir(), "my home's");
    mkdirSync(dir);
    const h = await launch({ cloud: tfaCloud().cloud, dir });
    assert.ok(h.log.text('error').includes(`--storage '${dir.replace("'", "'\\''")}'`));
  });

  test('adopts a new session without restarting', async () => {
    const { cloud, d } = tfaCloud();
    const h = await launch({ cloud });
    writeSession(h.dir, '{not json');
    await h.next();
    writeSession(h.dir, { terminalId: '2abc' });
    await h.next();
    assert.equal(h.state, 'twoFactor');
    writeSession(h.dir, storedSession({ username: USER.toUpperCase() }));
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(cloud.to(PATHS.devices)[0].body.token, 'stored-token-secret');
    assert.equal(await responds(h.get(d)), true);
    assert.equal(h.clock.pending, 120000);
  });

  test('the login command unblocks a waiting platform', async () => {
    const { cloud, d } = tfaCloud();
    const h = await launch({ cloud });
    writeFileSync(join(h.dir, 'config.json'), JSON.stringify({ platforms: [{ platform: 'TSVESyncPlatform', username: USER, password: PASSWORD }] }));
    const answers = ['1', '123456'];
    const code = await runCli(['login', '--storage', h.dir], { out() {}, err() {}, ask: async () => answers.shift()!, transport: cloud.http });
    assert.equal(code, 0);
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(await responds(h.get(d)), true);
    // Trust carries over to later re-logins by the platform.
    cloud.expired.add(cloud.lastToken);
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(readSession(h.dir)!.token, cloud.lastToken);
  });

  test('ignores sessions of other accounts', async () => {
    const { cloud } = tfaCloud();
    const dir = tempDir();
    writeSession(dir, storedSession({ username: 'other@example.com' }));
    const h = await launch({ cloud, dir });
    await h.next(3);
    assert.equal(h.state, 'twoFactor');
    assert.equal(h.lines(/belongs to another VeSync account/, 'warn').length, 1);
    writeSession(dir, storedSession({ token: 'anonymous-token', username: undefined }));
    await h.next();
    assert.equal(h.lines(/does not name a VeSync account/, 'warn').length, 1);
    assert.equal(h.state, 'twoFactor');
  });

  test('survives an unreadable session file and a refused session', async () => {
    const { cloud } = tfaCloud();
    let refuse = true;
    const h = await launch({
      cloud,
      client: (c) => {
        const set = c.setCredentials.bind(c);
        c.setCredentials = (s) => { if (refuse) throw new VeSyncLoginError('refused'); set(s); };
      },
    });
    mkdirSync(sessionFile(h.dir), { recursive: true });
    await h.next();
    assert.equal(h.state, 'twoFactor');
    rmSync(sessionFile(h.dir), { recursive: true });
    writeSession(h.dir, storedSession());
    await h.next(2);
    assert.equal(h.lines(/refused/, 'warn').length, 1);
    refuse = false;
    writeSession(h.dir, storedSession({ token: 'another-token-value' }));
    await h.next();
    assert.equal(h.state, 'running');
  });

  test('warns once per distinct error reading the session file', async () => {
    const { cloud } = tfaCloud();
    const h = await launch({ cloud });
    const warnings = () => h.lines(/Could not read the session file/, 'warn');
    mkdirSync(sessionFile(h.dir), { recursive: true });
    await h.next(5);
    assert.equal(h.state, 'twoFactor');
    assert.equal(warnings().length, 1);
    assert.ok(warnings()[0].includes(sessionFile(h.dir)));
    assert.match(warnings()[0], /readable by the user that runs Homebridge/);
    assert.equal(h.lines(/Could not read/, 'debug').length, 4);

    rmSync(sessionFile(h.dir), { recursive: true });
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      writeSession(h.dir, storedSession());
      chmodSync(sessionFile(h.dir), 0o000);
      await h.next(3);
      assert.equal(warnings().length, 2);
      assert.match(warnings()[1], /EACCES/);
      rmSync(sessionFile(h.dir));
    }
    const before = warnings().length;
    await h.next();
    mkdirSync(sessionFile(h.dir));
    await h.next();
    assert.equal(warnings().length, before + 1, 'a recurrence is reported again');
    rmSync(sessionFile(h.dir), { recursive: true });
    writeSession(h.dir, storedSession());
    await h.next();
    assert.equal(h.state, 'running');
  });

  test('shutdown while failing to read the session file stays quiet', async () => {
    const h = await launch({ cloud: tfaCloud().cloud });
    mkdirSync(sessionFile(h.dir), { recursive: true });
    h.clock.fire();
    h.stop();
    await h.platform.settled();
    assert.equal(h.lines(/Could not read the session file/).length, 0);
  });

  test('a challenge during polling pauses devices until a new session arrives', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    const link = h.link(d);
    cloud.twoFactor = ['otp'];
    cloud.expired.add(cloud.lastToken);
    await h.next();
    assert.equal(h.state, 'twoFactor');
    assert.equal(await responds(h.get(d)), false);
    const sent = cloud.sent.length;
    await h.next(3);
    assert.equal(cloud.sent.length, sent, 'the stale session on disk is not adopted');
    writeSession(h.dir, storedSession());
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(h.link(d), link);
    assert.equal(await responds(h.get(d)), true);
    assertNoSecrets(h.log.text());
  });

  test('a challenge during a device poll is handled', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    cloud.twoFactor = ['otp'];
    d.failStatus = CODES.token;
    await h.next();
    assert.equal(h.state, 'twoFactor');
    assert.equal(await responds(h.get(d)), false);
  });

  test('a challenge raised between cycles is handled', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    cloud.twoFactor = ['otp'];
    d.failCommands = CODES.token;
    await assert.rejects((h.link(d)!.device as any).turnOff());
    await h.next();
    assert.equal(h.state, 'twoFactor');
  });

  test('a stored session that has expired leads to the same wait', async () => {
    const { cloud } = tfaCloud();
    const dir = tempDir();
    writeSession(dir, storedSession());
    cloud.expired.add('stored-token-secret');
    const h = await launch({ cloud, dir });
    assert.equal(h.state, 'twoFactor');
    await h.next(2);
    assert.equal(cloud.count(PATHS.devices), 1);
  });

  test('shutdown while checking the session file', async () => {
    const { cloud } = tfaCloud();
    const h = await launch({ cloud });
    writeSession(h.dir, storedSession());
    h.clock.fire();
    h.stop();
    await h.platform.settled();
    assert.equal(h.state, 'stopped');
    assert.equal(cloud.count(PATHS.devices), 0);
    assert.equal(h.clock.timers.length, 0);
  });
});

describe('transient login failures', () => {
  test('backs off from 10 s to 15 min forever, then recovers', async () => {
    const { cloud, d } = withDevice();
    cloud.always.set(PATHS.auth, network());
    const h = await launch({ cloud });
    assert.equal(h.state, 'connecting');
    await h.next(10);
    assert.deepEqual(h.clock.delays, [10, 20, 40, 80, 160, 320, 640, 900, 900, 900, 900].map((s) => s * 1000));
    assert.match(h.log.text('warn'), /Could not log in to VeSync.*Retrying in 10 s/);
    assert.match(h.log.text('warn'), /Retrying in 15 min/);
    cloud.always.delete(PATHS.auth);
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(await responds(h.get(d)), true);
  });

  for (const [name, answer] of [
    ['server error', reply(CODES.server, 'busy')],
    ['HTTP 503', { status: 503, body: null }],
    ['unrecognized login error', reply(-12345678, 'odd')],
    ['malformed response', { status: 200, body: null }],
  ] as const) {
    test(`retries after ${name}`, async () => {
      const cloud = new AuthCloud().queue(PATHS.auth, answer);
      const h = await launch({ cloud });
      assert.equal(h.clock.pending, 10000);
      await h.next();
      assert.equal(h.state, 'running');
    });
  }

  test('retries when connect resolves false', async () => {
    let first = true;
    const h = await launch({ client: (c) => {
      const connect = c.connect.bind(c);
      c.connect = async () => { if (first) { first = false; return false; } return connect(); };
    } });
    assert.equal(h.clock.pending, 10000);
    await h.next();
    assert.equal(h.state, 'running');
  });

  test('waits out a rate limit hit during login', async () => {
    const cloud = new AuthCloud().queue(PATHS.auth, reply(CODES.rateLimit, 'slow down'));
    const h = await launch({ cloud });
    assert.ok(h.clock.pending! > 50000 && h.clock.pending! <= 61000, String(h.clock.pending));
  });

  test('shutdown cancels the retry', async () => {
    const cloud = new AuthCloud();
    cloud.always.set(PATHS.auth, network());
    const h = await launch({ cloud });
    const fire = h.clock.timers[0].fn;
    h.stop();
    assert.equal(h.clock.timers.length, 0);
    fire();
    await h.platform.settled();
    assert.equal(cloud.sent.length, 1);
    assert.equal(h.closed, 1);
  });

  test('a transient re-login failure does not end polling (I1)', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    cloud.expired.add(cloud.lastToken);
    cloud.queue(PATHS.auth, network());
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(polls(d), 1);
    await h.next();
    assert.equal(polls(d), 2);
    assert.equal(await responds(h.get(d)), true);
  });

  test('a disabled client reconnects (I1)', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud });
    await h.client.clearCredentials();
    await h.next();
    assert.equal(h.state, 'connecting');
    assert.equal(await responds(h.get(d)), false);
    await h.next();
    assert.equal(h.state, 'running');
    assert.equal(await responds(h.get(d)), true);
  });

  test('a client that reports no session while polling reconnects', async () => {
    const { cloud, d } = withDevice();
    let fail = false;
    const h = await launch({ cloud, client: (c) => {
      const get = c.getDevices.bind(c);
      c.getDevices = async () => (fail ? false : get());
    } });
    fail = true;
    await h.next();
    assert.equal(h.state, 'connecting');
    assert.equal(await responds(h.get(d)), false);
    fail = false;
    await h.next();
    assert.equal(await responds(h.get(d)), true);
  });
});

describe('failing re-login while polling', () => {
  const AUTH_CODE_EXPIRED = reply(-11265129, 'login temporary auth code expired');
  const BACKOFF = [120, 240, 480, 900, 900].map((s) => s * 1000);

  /** Let the client's own limit on re-logins follow the test clock. */
  const followClock = (h: Harness) => h.followClock();

  async function failing(path = PATHS.login, answer: Json | Error = AUTH_CODE_EXPIRED, config: Json = {}) {
    const { cloud, d } = withDevice();
    const h = followClock(await launch({ cloud, config }));
    cloud.expired.add(cloud.lastToken);
    cloud.always.set(path, answer);
    h.clock.delays.length = 0;
    return { cloud, d, h };
  }

  for (const [name, path, answer] of [
    ['an expired authorization code', PATHS.login, AUTH_CODE_EXPIRED],
    ['an unknown error', PATHS.auth, reply(-11000129, 'illegal argument')],
    ['a network error', PATHS.auth, network()],
  ] as const) {
    test(`backs off up to 15 minutes after ${name}`, async () => {
      const { cloud, d, h } = await failing(path, answer);
      await h.next(5);
      assert.deepEqual(h.clock.delays, BACKOFF);
      assert.equal(h.state, 'running');
      assert.equal(cloud.count(PATHS.auth), 6, 'one login per attempt');
      assert.equal(await responds(h.get(d)), false);
      assert.equal(h.lines(/Could not renew the VeSync session/, 'warn').length, 2);
      cloud.always.delete(path);
      await h.next();
      assert.equal(h.clock.pending, 120000);
      assert.equal(await responds(h.get(d)), true);
      assert.equal(h.lines(/session is working again/, 'info').length, 1);

      cloud.expired.add(cloud.lastToken);
      cloud.always.set(path, answer);
      await h.next();
      assert.equal(h.clock.pending, 120000, 'backoff starts over after a success');
      assertNoSecrets(h.log.text());
    });
  }

  test('names the underlying failure', async () => {
    const { h } = await failing();
    await h.next();
    assert.match(h.log.text('warn'), /Could not renew the VeSync session: .*Re-authentication failed \(Login failed - .*auth code expired.*Retrying in 2 min/);
  });

  test('a single blip keeps devices available', async () => {
    const { cloud, d, h } = await failing();
    await h.next();
    assert.equal(await responds(h.get(d)), true);
    cloud.always.delete(PATHS.login);
    await h.next();
    assert.equal(polls(d), 2);
  });

  test('never retries sooner than the poll interval', async () => {
    const { h } = await failing(PATHS.login, AUTH_CODE_EXPIRED, { updateInterval: 3600 });
    await h.next(2);
    assert.deepEqual(h.clock.delays, [3600000, 3600000]);
  });

  test('backs off when a freshly issued token is rejected', async () => {
    const { cloud } = withDevice();
    const h = followClock(await launch({ cloud }));
    h.clock.delays.length = 0;
    cloud.expired.add('*');
    await h.next(5);
    assert.deepEqual(h.clock.delays, BACKOFF);
    assert.equal(cloud.count(PATHS.auth), 6);
  });

  test('backs off from the start when the stored session has expired', async () => {
    const { cloud, d } = withDevice();
    const dir = tempDir();
    writeSession(dir, storedSession());
    cloud.expired.add('stored-token-secret');
    cloud.always.set(PATHS.login, AUTH_CODE_EXPIRED);
    const h = followClock(new Harness({ cloud, dir }));
    await h.start();
    await h.next(7);
    assert.deepEqual(h.clock.delays, [10, 20, 40, 80, 160, 320, 640, 900].map((s) => s * 1000));
    cloud.always.delete(PATHS.login);
    await h.next();
    assert.equal(await responds(h.get(d)), true);
  });

  test('a rate limit in between does not reset the backoff', async () => {
    const { cloud } = withDevice();
    const h = followClock(await launch({ cloud, options: { rateLimit: { backoffMs: 0 } } }));
    cloud.expired.add(cloud.lastToken);
    cloud.always.set(PATHS.login, AUTH_CODE_EXPIRED);
    await h.next(2);
    cloud.queue(PATHS.login, reply(CODES.rateLimit, 'slow down'));
    await h.next();
    assert.equal(h.lines(/limiting requests/, 'warn').length, 1);
    await h.next();
    assert.equal(h.clock.pending, 480000);
  });

  test('a token error from one device slows polling without starving the others', async () => {
    const cloud = new AuthCloud();
    const ds = [1, 2, 3, 4, 5, 6].map((n) => addDevice(cloud, DEHUMIDIFIER, n));
    const h = followClock(await launch({ cloud }));
    h.clock.delays.length = 0;
    ds[0].failStatus = CODES.token;
    await h.next(5);
    assert.deepEqual(h.clock.delays, BACKOFF);
    assert.equal(cloud.count(PATHS.auth), 6);
    assert.equal(await responds(h.get(ds[0])), false);
    for (const d of ds.slice(1)) {
      assert.equal(polls(d), 6);
      assert.equal(await responds(h.get(d)), true);
    }
    ds[0].failStatus = null;
    await h.next();
    assert.equal(h.clock.pending, 120000);
    assert.equal(await responds(h.get(ds[0])), true);
  });

  test('a failed re-login during device polls backs off', async () => {
    const cloud = new AuthCloud();
    const ds = [1, 2, 3].map((n) => addDevice(cloud, DEHUMIDIFIER, n));
    const h = followClock(await launch({ cloud }));
    h.clock.delays.length = 0;
    for (const d of ds) d.failStatus = CODES.token;
    cloud.always.set(PATHS.login, AUTH_CODE_EXPIRED);
    await h.next(3);
    assert.deepEqual(h.clock.delays, BACKOFF.slice(0, 3));
    assert.equal(cloud.count(PATHS.auth), 4);
  });

  test('token errors in extra reads back off too', async () => {
    const { cloud, d } = withDevice();
    let fail = true;
    const p = probes({ afterPoll: async (x) => { if (fail) { d.failStatus = CODES.token; try { await x.device.getDetails(); } finally { d.failStatus = null; } } } });
    const h = followClock(await launch({ cloud, options: p.options }));
    await h.next(2);
    assert.deepEqual(h.clock.delays, BACKOFF.slice(0, 3));
    fail = false;
    await h.next();
    assert.equal(h.clock.pending, 120000);
  });

  test('a rate-limited re-login during a device poll counts as a rate limit', async () => {
    const { cloud, d } = withDevice();
    const h = await launch({ cloud, options: { rateLimit: { backoffMs: 0 } } });
    d.failStatus = CODES.token;
    cloud.queue(PATHS.auth, reply(CODES.rateLimit, 'slow down'));
    await h.next();
    assert.equal(h.lines(/limiting requests/, 'warn').length, 1);
    assert.equal(h.lines(/Could not renew/).length, 0);
  });

  test('a token error wins over a rate limit in the same cycle', async () => {
    const cloud = new AuthCloud();
    addDevice(cloud, DEHUMIDIFIER, 1);
    addDevice(cloud, DEHUMIDIFIER, 2);
    let armed = false;
    const p = probes({ afterPoll: async (x) => {
      if (!armed) return;
      if (x.device.cid === 'cid-1') throw new VeSyncTokenError('nope');
      throw new VeSyncRateLimitError();
    } });
    const h = await launch({ cloud, options: p.options });
    armed = true;
    await h.next(2);
    assert.equal(h.clock.pending, 240000);
    p.hooks.afterPoll = async (x) => { if (x.device.cid === 'cid-1') throw new VeSyncRateLimitError(); };
    await h.next();
    p.hooks.afterPoll = async (x) => { if (x.device.cid === 'cid-1') throw new VeSyncTokenError('nope'); };
    await h.next();
    assert.equal(h.clock.pending, 480000, 'the interrupted cycle kept the backoff');
  });
});

describe('known login refusals', () => {
  const HOUR = 3600000;
  const LOCKS: [number, string][] = [[-11247000, 'locked'], [-11248000, 'frozen'], [-11213000, 'too many attempts']];
  const STOPS: [number, string, RegExp][] = [
    [-11200000, PATHS.auth, /did not accept the username as an email address.*Not retrying/],
    [-11261022, PATHS.login, /region conflict for this account \(-11261022\)\. Not retrying\. Set countryCode/],
  ];

  for (const [code, msg] of LOCKS) {
    test(`${msg}: waits an hour between attempts`, async () => {
      const { cloud, d } = withDevice();
      cloud.always.set(PATHS.auth, reply(code, msg));
      const h = await launch({ cloud });
      assert.equal(h.state, 'connecting');
      await h.next();
      assert.deepEqual(h.clock.delays, [HOUR, HOUR]);
      assert.match(h.log.text('warn'), /refusing logins.*Retrying in 60 min/);
      cloud.always.delete(PATHS.auth);
      await h.next();
      assert.equal(h.state, 'running');
      assert.equal(await responds(h.get(d)), true);
    });
  }

  for (const [code, path, message] of STOPS) {
    test(`${code}: stops with an explanation`, async () => {
      const cloud = new AuthCloud();
      cloud.always.set(path, reply(code, 'refused'));
      const h = await launch({ cloud });
      assert.equal(h.state, 'stopped');
      assert.equal(h.clock.timers.length, 0);
      assert.equal(h.problems.length, 1, h.problems.join('\n'));
      assert.match(h.problems[0], message);
      assertNoSecrets(h.log.text());
    });

    test(`${code} during re-login stops too`, async () => {
      const { cloud, d } = withDevice();
      const h = await launch({ cloud });
      cloud.expired.add(cloud.lastToken);
      cloud.always.set(path, reply(code, 'refused'));
      await h.next();
      assert.equal(h.state, 'stopped');
      assert.match(h.log.text('error'), message);
      assert.equal(await responds(h.get(d)), false);
    });

    test(`${code} during re-login from several device polls stops`, async () => {
      const cloud = new AuthCloud();
      const ds = [1, 2, 3].map((n) => addDevice(cloud, DEHUMIDIFIER, n));
      const h = await launch({ cloud });
      for (const d of ds) d.failStatus = CODES.token;
      cloud.always.set(path, reply(code, 'refused'));
      await h.next();
      assert.equal(h.state, 'stopped');
      assert.match(h.log.text('error'), message);
    });
  }

  test('a lockout during re-login waits an hour and recovers', async () => {
    const { cloud, d } = withDevice();
    const h = (await launch({ cloud })).followClock();
    cloud.expired.add(cloud.lastToken);
    cloud.always.set(PATHS.auth, reply(-11247000, 'locked'));
    await h.next();
    assert.equal(h.clock.pending, HOUR);
    assert.equal(await responds(h.get(d)), false);
    assert.equal(h.problems.length, 1, h.problems.join('\n'));
    assert.match(h.problems[0], /refusing logins.*locked/);
    await h.next();
    assert.equal(h.clock.pending, HOUR);
    assert.equal(cloud.count(PATHS.auth), 3);
    cloud.always.delete(PATHS.auth);
    await h.next();
    assert.equal(h.clock.pending, 120000);
    assert.equal(await responds(h.get(d)), true);
  });

  test('the reason is found when another device failed first without one', async () => {
    const cloud = new AuthCloud();
    addDevice(cloud, DEHUMIDIFIER, 1);
    addDevice(cloud, DEHUMIDIFIER, 2);
    let armed = false;
    const p = probes({ afterPoll: async (x) => {
      if (!armed) return;
      if (x.device.cid === 'cid-1') throw new VeSyncTokenError('Re-authentication by another request failed');
      await new Promise((r) => setTimeout(r, 5));
      throw new VeSyncTokenError('Re-authentication failed', { cause: new VeSyncLoginError('locked', { reason: 'account_locked' }) });
    } });
    const h = await launch({ cloud, options: p.options });
    armed = true;
    await h.next();
    assert.equal(h.clock.pending, HOUR);
  });

  test('classifies reasons found anywhere in the chain of causes', () => {
    const wrapped = (reason: any) => new Error('outer', { cause: new VeSyncLoginError('x', { reason }) });
    assert.equal(loginFailure(wrapped('too_many_attempts'), null), 'locked');
    assert.equal(loginFailure(wrapped('invalid_format'), null), 'invalidFormat');
    assert.equal(loginFailure(wrapped('region_conflict'), null), 'regionConflict');
    assert.equal(loginFailure(wrapped('invalid_code'), null), 'transient');
    assert.equal(loginFailure(wrapped(null), null), 'transient');
    assert.equal(loginFailure('text', null), 'transient');
    assert.equal(loginFailure(wrapped('account_locked'), 'auth_error'), 'credentials');
  });

  test('a region conflict without a code still explains itself', async () => {
    const h = await launch({ client: (c) => { c.connect = async () => { throw new VeSyncLoginError('conflict here', { reason: 'region_conflict' }); }; } });
    assert.match(h.log.text('error'), /region conflict for this account \(conflict here\)/);
  });
});

describe('secrets', () => {
  test('never reach the log, even when echoed by errors', async () => {
    const { cloud, d } = withDevice();
    cloud.queue(PATHS.auth, new Error(`failed for ${USER} with ${PASSWORD}`));
    const h = new Harness({ cloud, config: { debug: true } });
    await h.start();
    await h.next();
    cloud.queue(PATHS.devices, new Error(`bad token ${cloud.lastToken}`));
    await h.next();
    d.handler = () => { throw new Error(`device saw ${cloud.lastToken}`); };
    await h.next();
    h.link(d)!.log.warn('object', { t: cloud.lastToken }, new Error(PASSWORD), 'plain');
    assert.match(h.log.text(), /\[redacted\]/);
    assertNoSecrets(h.log.text());
  });
});
