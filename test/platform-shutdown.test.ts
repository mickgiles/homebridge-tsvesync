import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import {
  AuthCloud, CODES, DEHUMIDIFIER, Harness, PATHS, addDevice, deferred, launch, legacyAccessory, polls, powerChar, probes,
  responds, until,
} from './helpers/platform';

function setup() {
  const cloud = new AuthCloud();
  return { cloud, d: addDevice(cloud) };
}

/** Hold requests matching `match` until released. */
function hold(cloud: AuthCloud, match: (path: string) => boolean) {
  const gate = deferred();
  let hit = false;
  cloud.gate = (r) => {
    if (!match(r.path)) return;
    hit = true;
    return gate.promise;
  };
  return { reached: () => until(() => hit, 'request'), release: () => gate.resolve() };
}

/** Track live timers created by the plugin or tsvesync. HAP keeps short timers of its own. */
function trackTimers() {
  const lib = dirname(require.resolve('tsvesync'));
  const mine = () => {
    const caller = (new Error().stack ?? '').split('\n')[3] ?? '';
    return caller.includes(lib) || !/node_modules|hap-nodejs|node:internal|platform-shutdown|helpers/.test(caller);
  };
  const g = globalThis as any;
  const { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci } = g;
  const live = new Set<unknown>();
  g.setTimeout = (fn: (...a: any[]) => void, ms?: number, ...args: any[]) => {
    if (!mine()) return st(fn, ms, ...args);
    const t = st(() => { live.delete(t); fn(...args); }, ms);
    live.add(t);
    return t;
  };
  g.setInterval = (fn: (...a: any[]) => void, ms?: number, ...args: any[]) => {
    const t = si(fn, ms, ...args);
    if (mine()) live.add(t);
    return t;
  };
  g.clearTimeout = (t: any) => { live.delete(t); ct(t); };
  g.clearInterval = (t: any) => { live.delete(t); ci(t); };
  return { live, restore: () => Object.assign(g, { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci }) };
}

describe('shutdown', () => {
  test('stops polling, disposes handlers and closes the client', async () => {
    const { cloud, d } = setup();
    const p = probes({ aq: true });
    const h = await launch({ cloud, options: p.options });
    const link = h.link(d)!;
    h.stop();
    assert.equal(h.state, 'stopped');
    assert.equal(h.clock.timers.length, 0);
    assert.equal(h.closed, 1);
    assert.ok(p.made.every((x) => x.gone));
    assert.equal(link.available, false);
    assert.equal(await responds(h.get(d)), false);
    p.made[0].theHost.persist(h.get(d));
    await Promise.resolve();
    assert.equal(h.hb.updates.length, 0);
    h.stop();
  });

  test('before launch prevents startup', async () => {
    const h = new Harness();
    h.stop();
    await h.start();
    assert.equal(h.cloud.sent.length, 0);
    assert.equal(h.clock.timers.length, 0);
  });

  test('while waiting for two-factor login', async () => {
    const { cloud } = setup();
    cloud.twoFactor = ['otp'];
    const h = await launch({ cloud });
    h.stop();
    assert.equal(h.clock.timers.length, 0);
  });

  for (const fail of [false, true]) {
    for (const [name, match] of [
      ['login', (p: string) => p === PATHS.auth],
      ['discovery', (p: string) => p === PATHS.devices],
      ['a device poll', (p: string) => p.includes('bypassV2')],
    ] as const) {
      test(`during ${name}${fail ? ' that fails' : ''} schedules and registers nothing`, async () => {
        const { cloud, d } = setup();
        if (fail) {
          cloud.queue(PATHS.auth, ...(name === 'login' ? [new Error('down')] : []));
          if (name === 'discovery') cloud.failList = CODES.server;
          if (name === 'a device poll') d.failStatus = CODES.rateLimit;
        }
        const gate = hold(cloud, match);
        const h = new Harness({ cloud });
        h.hb.api.signalFinished();
        await gate.reached();
        h.stop();
        gate.release();
        await h.platform.settled();
        assert.equal(h.clock.timers.length, 0);
        assert.equal(h.hb.registered.length, 0);
        assert.deepEqual(h.problems, []);
        assert.equal(h.closed, 1);
      });
    }
  }

  test('during extra reads of a new accessory', async () => {
    const { cloud } = setup();
    const gate = deferred();
    let hit = false;
    const p = probes({ aq: true, afterPoll: async () => { hit = true; await gate.promise; } });
    const h = new Harness({ cloud, options: p.options });
    h.hb.api.signalFinished();
    await until(() => hit);
    h.stop();
    gate.resolve();
    await h.platform.settled();
    assert.equal(p.made[1].afterPolls, 0);
    assert.equal(h.hb.registered.length, 0);
    assert.equal(h.clock.timers.length, 0);
  });

  test('during a later cycle drops pending cache writes', async () => {
    const { cloud, d } = setup();
    const h = await launch({ cloud, cached: [legacyAccessory(d.raw)] });
    const writes = h.hb.updates.length;
    d.raw.deviceName = 'Changed';
    const gate = hold(cloud, (p) => p.includes('bypassV2'));
    h.clock.fire();
    await gate.reached();
    h.stop();
    gate.release();
    await h.platform.settled();
    assert.equal(h.hb.updates.length, writes);
    assert.equal(polls(d), 2);
  });

  test('tolerates a client that fails to close', async () => {
    const h = await launch({ client: (c) => { c.close = () => { throw new Error('stuck'); }; } });
    h.stop();
    assert.match(h.log.text('debug'), /stuck/);
  });

  test('leaves no timers behind (I7)', async () => {
    const timers = trackTimers();
    try {
      const { cloud, d } = setup();
      const p = probes({ setup: (x) => x.later2(60000, () => {}) });
      const h = await launch({ cloud, realTimers: true, options: { ...p.options, timing: { writeWindowMs: 60000 } } });
      h.link(d)!.pollLater(60000);
      const write = powerChar(h.get(d)).handleSetRequest(false).catch(() => 'rejected');
      assert.ok(timers.live.size >= 4, `expected timers, saw ${timers.live.size}`);
      h.stop();
      assert.equal(await write, 'rejected');
      assert.equal(timers.live.size, 0);

      const retry = new AuthCloud();
      retry.always.set(PATHS.auth, new Error('down'));
      const r = await launch({ cloud: retry, realTimers: true });
      assert.equal(timers.live.size, 1);
      r.stop();
      assert.equal(timers.live.size, 0);

      const tfa = new AuthCloud();
      tfa.twoFactor = ['otp'];
      const w = await launch({ cloud: tfa, realTimers: true });
      assert.equal(timers.live.size, 1);
      w.stop();
      assert.equal(timers.live.size, 0);
    } finally {
      timers.restore();
    }
  });

  test('lets the process exit', () => {
    const helper = join(__dirname, 'helpers', 'platform.js');
    const script = `
      const t = require(${JSON.stringify(helper)});
      (async () => {
        const cloud = new t.AuthCloud();
        const d = cloud.add(${JSON.stringify(DEHUMIDIFIER)});
        const h = await t.launch({ cloud, realTimers: true, defaultLimits: true });
        h.link(d).pollLater(60000);
        // Keep the loop alive the way Homebridge would, until shutdown.
        const keep = setInterval(() => {}, 1000);
        h.stop();
        clearInterval(keep);
        require('node:fs').rmSync(h.dir, { recursive: true, force: true });
        console.log('stopped:' + process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length);
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 15000, env: process.env });
    assert.equal(r.status, 0, r.stderr || String(r.error));
    assert.match(r.stdout, /stopped:0/);
  });
});
