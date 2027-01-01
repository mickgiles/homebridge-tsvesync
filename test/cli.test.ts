import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import type { CliIO as LoginIO } from 'tsvesync/cli';
import { type CliIO, FALLBACK_STORAGE, main, runCli } from '../src/cli';
import {
  AuthCloud, CODES, GOOD_CODE, type Json, PASSWORD, PASSWORD_HASH, PATHS, TFA, USER, readSession, reply, sessionFile,
  storedSession, tempDir, writeSession,
} from './helpers/platform';

const account = { platform: 'TSVESyncPlatform', username: USER, password: PASSWORD };

function storage(platform: Json | Json[] | string = {}, dir = tempDir()): string {
  mkdirSync(dir, { recursive: true });
  const body = typeof platform === 'string' ? platform
    : JSON.stringify({ bridge: {}, platforms: Array.isArray(platform) ? platform : [{ platform: 'Other' }, { ...account, ...platform }] });
  writeFileSync(join(dir, 'config.json'), body);
  return dir;
}

async function cli(argv: string[], opts: Partial<CliIO> & { cloud?: AuthCloud; answers?: string[] } = {}) {
  const cloud = opts.cloud ?? new AuthCloud();
  const answers = [...(opts.answers ?? [])];
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const code = await runCli(argv, {
    out: (l) => out.push(l), err: (l) => err.push(l), home: tempDir(), fallbackStorage: [], transport: cloud.http,
    ask: async (q) => {
      asked.push(q);
      const a = answers.shift();
      if (a === undefined) throw new Error('Input ended');
      return a;
    },
    ...opts,
  });
  const all = [...out, ...err, ...asked].join('\n');
  for (const s of [PASSWORD, PASSWORD_HASH, 'stored-token-secret']) assert.ok(!all.includes(s), `leaked ${s}`);
  assert.ok(!/issued-token-\d+-secret/.test(all));
  return { code, out: out.join('\n'), err: err.join('\n'), asked, cloud };
}

const noPermissions = process.platform === 'win32' || process.getuid?.() === 0;

describe('cli usage', () => {
  test('help', async () => {
    for (const argv of [['help'], ['--help'], ['-h']]) {
      const r = await cli(argv);
      assert.equal(r.code, 0);
      assert.match(r.out, /homebridge-tsvesync login \[--storage/);
      const help = r.out.replace(/\s+/g, ' ');
      assert.match(help, /If the Homebridge log asked for this command, .* without a restart\. Otherwise restart Homebridge/);
    }
  });

  test('usage errors', async () => {
    for (const argv of [[], ['nope'], ['login', 'extra'], ['login', '--bogus'], ['login', '--storage'], ['login', '--storage=']]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /Usage:/);
    }
  });
});

describe('cli configuration', () => {
  test('defaults to ~/.homebridge', async () => {
    const home = tempDir();
    const dir = storage({}, join(home, '.homebridge'));
    const r = await cli(['login'], { home });
    assert.equal(r.code, 0, r.err);
    assert.equal(readSession(dir)!.username, USER);
  });

  test('falls back to the standard install locations', async () => {
    assert.deepEqual(FALLBACK_STORAGE, ['/var/lib/homebridge', '/homebridge']);
    const home = tempDir();
    const empty = tempDir();
    const first = storage();
    const second = storage();
    const r = await cli(['login'], { home, fallbackStorage: [join(empty, 'none'), empty, first, second] });
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes(join(first, 'config.json')));
    assert.ok(readSession(first));
    assert.equal(readSession(second), null);

    const own = storage({}, join(home, '.homebridge'));
    assert.equal((await cli(['login'], { home, fallbackStorage: [second] })).code, 0);
    assert.ok(readSession(own), '~/.homebridge wins');
    assert.equal(readSession(second), null);
  });

  test('an explicit --storage never falls back', async () => {
    const r = await cli(['login', '--storage', tempDir()], { fallbackStorage: [storage()] });
    assert.equal(r.code, 1);
    assert.match(r.err, /No Homebridge configuration at/);
  });

  test('lists the places searched when nothing is found', async () => {
    const home = tempDir();
    const other = tempDir();
    const r = await cli(['login'], { home, fallbackStorage: [other] });
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(join(home, '.homebridge')) && r.err.includes(other), r.err);
    assert.match(r.err, /--storage/);
  });

  test('reports a fallback location that cannot be opened', { skip: noPermissions }, async () => {
    const dir = storage();
    chmodSync(dir, 0o000);
    try {
      const r = await cli(['login'], { fallbackStorage: [dir] });
      assert.equal(r.code, 1);
      assert.match(r.err, /Permission denied/);
    } finally { chmodSync(dir, 0o700); }
  });

  test('accepts --storage= and ~ paths', async () => {
    const home = tempDir();
    const dir = storage({}, join(home, 'hb'));
    assert.equal((await cli(['login', '--storage=~/hb'], { home })).code, 0);
    assert.ok(readSession(dir));
    storage({}, home);
    assert.equal((await cli(['login', '--storage', '~'], { home })).code, 0);
  });

  test('accepts the qualified platform name', async () => {
    const dir = storage({ platform: 'homebridge-tsvesync.TSVESyncPlatform' });
    assert.equal((await cli(['login', '--storage', dir])).code, 0);
  });

  test('passes the country code', async () => {
    const r = await cli(['login', '--storage', storage({ countryCode: 'de' })]);
    assert.equal(r.cloud.to(PATHS.auth)[0].body.userCountryCode, 'DE');
    const bad = await cli(['login', '--storage', storage({ countryCode: 'Germany', updateInterval: 1 })]);
    assert.match(bad.err, /countryCode/);
    assert.doesNotMatch(bad.err, /updateInterval/);
  });

  test('honors credential files', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'u'), `${USER}\n`);
    writeFileSync(join(dir, 'p'), `${PASSWORD}\n`);
    storage({ username: 'x@example.com', password: undefined, usernameFile: join(dir, 'u'), passwordFile: join(dir, 'p') }, dir);
    const r = await cli(['login', '--storage', dir]);
    assert.equal(r.code, 0, r.err);
    assert.equal(readSession(dir)!.username, USER);
  });

  test('reports configuration problems', async () => {
    const cases: [string, RegExp][] = [
      [tempDir(), /No Homebridge configuration.*--storage/],
      [storage(`{"password": ${PASSWORD}`), /not valid JSON/],
      [storage('null'), /No "TSVESyncPlatform" platform/],
      [storage([null as any, { platform: 'Other' }]), /No "TSVESyncPlatform" platform/],
      [storage([account, account]), /more than once/],
      [storage({ password: '' }), /username and password are required/],
      [storage({ passwordFile: 'relative' }), /credential file/],
    ];
    const isDir = tempDir();
    mkdirSync(join(isDir, 'config.json'));
    cases.push([isDir, /Could not read/]);
    for (const [dir, re] of cases) {
      const r = await cli(['login', '--storage', dir]);
      assert.equal(r.code, 1);
      assert.match(r.err, re);
      assert.equal(r.cloud.sent.length, 0);
    }
  });

  test('explains permission errors', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const dir = storage();
    chmodSync(join(dir, 'config.json'), 0o000);
    const r = await cli(['login', '--storage', dir]);
    assert.match(r.err, /Permission denied/);
  });
});

describe('cli login', () => {
  test('completes email verification, trusts the device and saves', async () => {
    const dir = storage();
    const cloud = new AuthCloud();
    cloud.twoFactor = ['email'];
    const r = await cli(['login', '--storage', dir], { cloud, answers: [GOOD_CODE] });
    assert.equal(r.code, 0, r.err);
    assert.equal(cloud.count(PATHS.email), 1);
    assert.equal(cloud.trusted, true);
    const s = readSession(dir)!;
    assert.equal(s.token, cloud.lastToken);
    assert.equal(s.username, USER);
    assert.equal(cloud.to(PATHS.trust)[0].body.deviceId, s.terminalId);
    assert.ok(r.out.includes(sessionFile(dir)));
    assert.match(r.out, /If the Homebridge log asked for this command, the plugin connects within a few seconds\./);
  });

  test('does not promise that no restart is needed', async () => {
    // No plugin is running here, as on a first install or after a rejected password.
    for (const twoFactor of [null, ['otp']]) {
      const cloud = new AuthCloud();
      cloud.twoFactor = twoFactor;
      const r = await cli(['login', '--storage', storage()], { cloud, answers: [GOOD_CODE] });
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Otherwise restart Homebridge\./);
      assert.doesNotMatch(r.out, /No restart is needed|will pick up the session/);
    }
  });

  test('lets the user choose a method and retry a wrong code', async () => {
    const cloud = new AuthCloud();
    cloud.twoFactor = ['email', 'otp'];
    const r = await cli(['login', '--storage', storage()], { cloud, answers: ['2', '000000', GOOD_CODE] });
    assert.equal(r.code, 0, r.err);
    assert.equal(cloud.count(PATHS.email), 0);
    assert.equal(cloud.to(PATHS.verify)[1].body.otpCode, GOOD_CODE);
  });

  test('shows a replacement backup code', async () => {
    const cloud = new AuthCloud();
    cloud.twoFactor = ['backupCode'];
    cloud.newBackupCode = 'NEW-BACKUP-1';
    const r = await cli(['login', '--storage', storage()], { cloud, answers: [GOOD_CODE] });
    assert.match(r.out, /NEW-BACKUP-1/);
  });

  test('replaces a stale session and keeps its terminal id', async () => {
    const dir = storage();
    const old = storedSession();
    writeSession(dir, old);
    const r = await cli(['login', '--storage', dir]);
    assert.equal(r.code, 0);
    assert.equal(readSession(dir)!.token, r.cloud.lastToken);
    assert.equal(r.cloud.to(PATHS.auth)[0].body.terminalId, old.terminalId);
  });

  test('failures exit nonzero and keep the old session', async () => {
    const dir = storage({ password: 'wrong-password' });
    writeSession(dir, storedSession());
    const r = await cli(['login', '--storage', dir]);
    assert.equal(r.code, 1);
    assert.match(r.err, /rejected/);
    assert.equal(readSession(dir)!.token, 'stored-token-secret');

    const cloud = new AuthCloud().queue(PATHS.verify, reply(TFA.challengeExpired, 'expired'));
    cloud.twoFactor = ['otp'];
    const r2 = await cli(['login', '--storage', storage()], { cloud, answers: [GOOD_CODE] });
    assert.equal(r2.code, 1);
    assert.doesNotMatch(r2.out, /restart Homebridge/);
  });

  test('a failed trust request still leaves a usable session', async () => {
    const dir = storage();
    const cloud = new AuthCloud().queue(PATHS.trust, reply(CODES.rejected, 'nope'));
    cloud.twoFactor = ['otp'];
    const r = await cli(['login', '--storage', dir], { cloud, answers: [GOOD_CODE] });
    assert.equal(r.code, 0);
    assert.match(r.err, /saved anyway/);
    assert.equal(readSession(dir)!.token, cloud.lastToken);
  });

  test('reports a session that cannot be saved before signing in', async () => {
    const blocked = storage();
    mkdirSync(sessionFile(blocked), { recursive: true });
    const notDir = storage();
    writeFileSync(dirname(sessionFile(notDir)), 'in the way');
    for (const dir of [blocked, notDir]) {
      const r = await cli(['login', '--storage', dir]);
      assert.equal(r.code, 1);
      assert.match(r.err, /Cannot save the session/);
      assert.equal(r.cloud.sent.length, 0);
    }
  });

  test('checks write permission before signing in', { skip: noPermissions }, async () => {
    const dir = storage();
    const inner = storage();
    mkdirSync(dirname(sessionFile(inner)));
    const unreadable = storage();
    writeSession(unreadable, storedSession());
    const cases: [string, string, number][] = [
      [dir, dir, 0o500], [inner, dirname(sessionFile(inner)), 0o500], [unreadable, sessionFile(unreadable), 0o000],
    ];
    for (const [root, locked, mode] of cases) {
      const cloud = new AuthCloud();
      cloud.twoFactor = ['email'];
      chmodSync(locked, mode);
      try {
        const r = await cli(['login', '--storage', root], { cloud, answers: [GOOD_CODE] });
        assert.equal(r.code, 1);
        assert.match(r.err, /Cannot save the session.*user that runs Homebridge/);
        assert.equal(cloud.sent.length, 0);
        assert.deepEqual(r.asked, []);
      } finally { chmodSync(locked, 0o700); }
    }
    assert.equal(existsSync(dirname(sessionFile(dir))), false);
  });

  test('a failed login leaves no directory behind', async () => {
    const dir = storage({ password: 'wrong-password' });
    assert.equal((await cli(['login', '--storage', dir])).code, 1);
    assert.equal(existsSync(dirname(sessionFile(dir))), false);
  });

  test('uses the custom apiUrl', async () => {
    const r = await cli(['login', '--storage', storage({ apiUrl: 'https://proxy.example.test/' })]);
    assert.equal(r.code, 0);
    assert.ok(r.cloud.sent.every((s) => s.url.startsWith('https://proxy.example.test/')));
  });

  test('reaches a custom apiUrl over HTTP', async () => {
    const cloud = new AuthCloud();
    let broken = false;
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        if (broken) { res.end('not json'); return; }
        const r = await cloud.http({ url: `http://x${req.url}`, method: 'post', headers: {}, body: JSON.parse(body), timeoutMs: 1000 });
        res.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.body));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const dir = storage({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      const r = await cli(['login', '--storage', dir], { transport: undefined });
      assert.equal(r.code, 0, r.err);
      assert.equal(readSession(dir)!.token, cloud.lastToken);
      broken = true;
      assert.equal((await cli(['login', '--storage', dir], { transport: undefined })).code, 1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('hands the session to the storage owner when run as root', { skip: process.platform === 'win32' }, async () => {
    const dir = storage();
    const { uid, gid } = statSync(dir);
    const calls: unknown[][] = [];
    await cli(['login', '--storage', dir], { uid: 0, chown: (...a) => { calls.push(a); } });
    if (uid !== 0) assert.deepEqual(calls, [[dirname(sessionFile(dir)), uid, gid], [sessionFile(dir), uid, gid]]);
    const r = await cli(['login', '--storage', dir], { uid: 0, chown: () => { throw new Error('EPERM'); } });
    assert.equal(r.code, 0);
    if (uid !== 0) assert.match(r.err, /Could not change the owner/);
  });
});

describe('cli delegation', () => {
  test('passes client settings and scrubs output', async () => {
    const dir = storage({ countryCode: 'FR', apiUrl: 'https://proxy.test' });
    let seen: string[] = [];
    let io: LoginIO | undefined;
    const delegate = async (argv: string[], given: LoginIO) => {
      seen = argv;
      io = given;
      given.out(`pw ${PASSWORD}`);
      given.err(`hash ${PASSWORD_HASH}`);
      writeSession(dir, storedSession());
      return 0;
    };
    const r = await cli(['login', '--storage', dir], { delegate, transport: undefined });
    assert.equal(r.code, 0);
    assert.deepEqual(seen, ['login', '--session', sessionFile(dir), '--trust']);
    assert.equal(io!.transport, undefined);
    assert.deepEqual(io!.clientOptions, {
      username: USER, password: PASSWORD, countryCode: 'FR', apiUrl: 'https://proxy.test', clientName: 'homebridge-tsvesync',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, redact: true,
    });
  });

  test('signs in under the same client name as the plugin', async () => {
    const r = await cli(['login', '--storage', storage()]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.cloud.to(PATHS.auth)[0].body.clientInfo, 'homebridge-tsvesync');
  });

  test('points to the plugin setting after a region conflict', async () => {
    const cloud = new AuthCloud().queue(PATHS.login, reply(-11261022, 'access region conflict error.'));
    const r = await cli(['login', '--storage', storage()], { cloud });
    assert.equal(r.code, 1);
    assert.match(r.err, /region conflict.*Set countryCode in the plugin configuration/);
    assert.doesNotMatch(r.err, /--country/);
  });

  test('fails when success left no session', async () => {
    const r = await cli(['login', '--storage', storage()], { delegate: async () => 0 });
    assert.equal(r.code, 1);
    assert.match(r.err, /was not saved/);
  });
});

describe('cli entry point', () => {
  test('main writes to the given streams', async () => {
    let out = '';
    let err = '';
    const o = { write: (s: string) => { out += s; } };
    const e = { write: (s: string) => { err += s; } };
    assert.equal(await main(['help'], new PassThrough(), o, e), 0);
    assert.match(out, /Usage:/);
    assert.equal(await main([], new PassThrough(), o, e), 2);
    assert.match(err, /Missing command/);
  });

  test('runs as an executable', () => {
    const bin = join(__dirname, '..', 'src', 'cli.js');
    const r = spawnSync(process.execPath, [bin, 'login', '--storage', tempDir()], { encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No Homebridge configuration/);
  });
});
