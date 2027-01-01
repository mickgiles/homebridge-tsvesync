import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncRateLimitError, VeSyncServerError, VeSyncTokenError } from 'tsvesync';
import { COMMAND_TIMEOUT_POLL_MS, DeviceLink, type LinkMember, MAX_POLL_FAILURES, OFFLINE_PROBE_EVERY } from '../../src/link';
import { CODES, FakeCloud, type Json, testLog } from '../helpers/harness';

class Member implements LinkMember {
  refreshes = 0;
  polls = 0;
  writing = false;
  onPoll: () => Promise<void> = async () => {};
  /** Availability seen at each refresh. */
  seen: boolean[] = [];
  constructor(private readonly link?: DeviceLink) {}
  refresh() { this.refreshes++; if (this.link) this.seen.push(this.link.available); }
  async afterPoll() { this.polls++; await this.onPoll(); }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const links: DeviceLink[] = [];
afterEach(() => { for (const l of links.splice(0)) l.close(); });

function make(raw: Json = {}, model = 'LDH-H251S') {
  const fake = new FakeCloud();
  const { device, cloud } = fake.device(model, raw);
  const log = testLog();
  const link = new DeviceLink(device, log);
  links.push(link);
  const member = new Member(link);
  link.attach(member);
  const reads = () => cloud.calls.filter((c) => c.isStatus).length;
  return { link, device, cloud, log, member, reads };
}

async function loaded(raw: Json = {}, model?: string) {
  const ctx = make(raw, model);
  assert.equal(await ctx.link.poll(), true);
  ctx.cloud.clear();
  ctx.log.lines.length = 0;
  ctx.member.refreshes = ctx.member.polls = 0;
  ctx.member.seen = [];
  return ctx;
}

/** Poll `n` times and report how many status reads each poll made, e.g. '10000'. */
async function pattern(ctx: ReturnType<typeof make>, n: number): Promise<string> {
  let out = '';
  for (let i = 0; i < n; i++) {
    const before = ctx.reads();
    await ctx.link.poll();
    out += String(ctx.reads() - before);
  }
  return out;
}

describe('DeviceLink availability', () => {
  test('unavailable until the first successful poll', async () => {
    const { link, device, cloud, member } = make();
    assert.equal(link.available, false);
    assert.equal(link.lastWriteAt, 0);
    cloud.failStatus = CODES.rejected;
    assert.equal(await link.poll(), false);
    assert.equal(link.available, false);
    assert.equal(member.polls, 0);
    cloud.failStatus = null;
    assert.equal(await link.poll(), true);
    assert.equal(link.available, true);
    assert.equal(device.state.humidity, 55);
    assert.equal(member.polls, 1);
    assert.deepEqual(member.seen, [false, true]);
  });

  test('available at once for a device that was already read', async () => {
    const { device } = new FakeCloud().device('LDH-H251S');
    assert.equal(await device.update(), true);
    assert.equal(new DeviceLink(device, testLog()).available, true);
  });

  test('follows the connection status of the device', async () => {
    const { link, device } = await loaded();
    device.state.connectionStatus = 'offline';
    assert.equal(link.available, false);
    device.state.connectionStatus = 'online';
    assert.equal(link.available, true);
  });

  test('setReachable toggles availability and refreshes only on change', async () => {
    const { link, member } = await loaded();
    link.setReachable(true);
    assert.equal(member.refreshes, 0);
    link.setReachable(false);
    assert.equal(link.available, false);
    link.setReachable(false);
    assert.deepEqual(member.seen, [false]);
    assert.equal(await link.poll(), true);
    assert.equal(link.available, false, 'a successful poll does not override setReachable');
    link.setReachable(true);
    assert.equal(link.available, true);
    assert.equal(member.seen.at(-1), true);
  });

  test('recordFailure counts toward the threshold', async () => {
    const { link, member, log } = await loaded();
    for (let i = 1; i < MAX_POLL_FAILURES; i++) {
      link.recordFailure();
      assert.equal(link.available, true);
    }
    link.recordFailure();
    assert.equal(link.available, false);
    assert.equal(member.refreshes, MAX_POLL_FAILURES);
    assert.equal(await link.poll(), true);
    assert.equal(link.available, true);
    assert.match(log.text('info'), /responding again/);
  });
});

describe('DeviceLink failures', () => {
  test('becomes unavailable after consecutive failures and recovers', async () => {
    const { link, cloud, device, log, member } = await loaded();
    cloud.failStatus = CODES.rejected;
    for (let i = 1; i < MAX_POLL_FAILURES; i++) {
      assert.equal(await link.poll(), false);
      assert.equal(link.available, true);
      assert.match(log.text('debug'), new RegExp(`Status read failed \\(${i}\\)`));
    }
    assert.equal(log.text('warn'), '');
    assert.equal(await link.poll(), false);
    assert.equal(link.available, false);
    assert.match(log.text('warn'), /stopped responding: .*\[11000000\]/);
    assert.equal(await link.poll(), false);
    assert.equal(log.lines.filter((l) => l.level === 'warn').length, 1, 'warns once');
    assert.equal(member.polls, 0, 'no extra reads after a failed poll');
    assert.equal(device.state.humidity, 55, 'last known state is kept');
    assert.deepEqual(member.seen.slice(-2), [false, false]);

    cloud.failStatus = null;
    assert.equal(await link.poll(), true);
    assert.equal(link.available, true);
    assert.match(log.text('info'), /responding again/);
  });

  test('a success resets the failure count without a recovery message', async () => {
    const { link, cloud, log } = await loaded();
    for (let round = 0; round < 2; round++) {
      cloud.failStatus = CODES.rejected;
      for (let i = 1; i < MAX_POLL_FAILURES; i++) await link.poll();
      assert.equal(link.available, true);
      cloud.failStatus = null;
      assert.equal(await link.poll(), true);
    }
    assert.equal(log.text('info'), '');
    assert.equal(log.text('warn'), '');
  });

  for (const [label, code] of [['network error', 'network'], ['server error', CODES.server], ['token error', CODES.token]] as const) {
    test(`a thrown ${label} counts as a failed poll`, async () => {
      const { link, cloud, log } = await loaded();
      cloud.failStatus = code;
      for (let i = 0; i < MAX_POLL_FAILURES; i++) assert.equal(await link.poll(), false);
      assert.equal(link.available, false);
      assert.match(log.text('debug'), /Status read failed: /);
      assert.match(log.text('warn'), /stopped responding: no response/);
    });
  }

  test('remembers a token error from the latest poll', async () => {
    const { link, cloud, member } = await loaded();
    const seen = (): unknown => link.tokenError;
    assert.equal(seen(), null);
    cloud.failStatus = CODES.token;
    await link.poll();
    assert.ok(seen() instanceof VeSyncTokenError);
    cloud.failStatus = CODES.server;
    await link.poll();
    assert.equal(link.tokenError, null);
    cloud.failStatus = null;
    const err = new VeSyncTokenError('extra');
    member.onPoll = async () => { throw err; };
    assert.equal(await link.poll(), true);
    assert.equal(link.tokenError, err);
    member.onPoll = async () => {};
    await link.poll();
    assert.equal(link.tokenError, null);
  });

  test('a skipped poll forgets an earlier token error', async () => {
    const { link, cloud } = make({ connectionStatus: 'offline' });
    cloud.failStatus = CODES.token;
    await link.poll();
    assert.ok(link.tokenError);
    await link.poll();
    assert.equal(link.tokenError, null);
  });

  test('a rate limit behind a token error propagates', async () => {
    const { link, device } = await loaded();
    const limit = new VeSyncRateLimitError();
    device.update = async () => { throw new VeSyncTokenError('Re-authentication failed', { cause: new VeSyncServerError('x', { cause: limit }) }); };
    for (let i = 0; i <= MAX_POLL_FAILURES; i++) await assert.rejects(link.poll(), limit);
    assert.equal(link.available, true);
  });

  test('a malformed response is reported without a code', async () => {
    const { link, cloud, log } = await loaded();
    cloud.handler = () => null;
    assert.equal(await link.poll(), false);
    assert.match(log.text('debug'), /Status read failed \(1\): No response from API/);
    assert.doesNotMatch(log.text('debug'), /\[null\]/);
  });

  for (const [label, code, type] of [['rate limit', CODES.rateLimit, VeSyncRateLimitError], ['login', CODES.auth, VeSyncLoginError]] as const) {
    test(`${label} errors propagate and do not count as failures`, async () => {
      const { link, cloud, member } = await loaded();
      cloud.failStatus = code;
      for (let i = 0; i <= MAX_POLL_FAILURES; i++) await assert.rejects(link.poll(), type);
      assert.equal(link.available, true);
      assert.equal(member.refreshes, MAX_POLL_FAILURES + 1);
      assert.equal(link.queue.busy, false);
      cloud.failStatus = null;
      assert.equal(await link.poll(), true);
    });
  }

  test('rate limit and login errors from extra reads propagate', async () => {
    const { link, member } = await loaded();
    for (const err of [new VeSyncRateLimitError('slow down', 'quota'), new VeSyncInvalidCredentialsError('nope')]) {
      member.onPoll = async () => { throw err; };
      await assert.rejects(link.poll(), err);
      assert.equal(link.available, true);
    }
  });

  test('other errors from extra reads are logged and ignored', async () => {
    const { link, member, log } = await loaded();
    const other = new Member();
    link.attach(other);
    member.onPoll = async () => { throw new Error('extra broke'); };
    for (let i = 0; i <= MAX_POLL_FAILURES; i++) assert.equal(await link.poll(), true);
    assert.equal(link.available, true);
    assert.match(log.text('debug'), /Extra status read failed: extra broke/);
    assert.equal(other.polls, MAX_POLL_FAILURES + 1, 'later members still run');
  });
});

describe('DeviceLink offline probing', () => {
  const cycle = '1' + '0'.repeat(OFFLINE_PROBE_EVERY - 1);

  test('an offline device is probed once every few polls', async () => {
    const ctx = make({ connectionStatus: 'offline' });
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY * 2 + 1), cycle + cycle + '1');
    assert.equal(ctx.link.available, false);
    assert.equal(ctx.member.refreshes, OFFLINE_PROBE_EVERY * 2 + 1, 'skipped polls still refresh');
    assert.equal(ctx.log.text('warn'), '');
  });

  test('a device that drops offline is throttled the same way', async () => {
    const ctx = await loaded();
    ctx.device.listedConnectionStatus = 'offline';
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY + 1), cycle + '1');
    assert.equal(ctx.link.available, false);
    assert.equal(ctx.log.text('info'), '');
  });

  test('a device listed online that answers offline is tried once more before throttling', async () => {
    const ctx = await loaded();
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, 1), '1');
    assert.equal(ctx.link.available, false);
    assert.match(ctx.log.text('info'), /Device is offline: Device offline.*\[-11300000\]/);
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY * 2 + 1), cycle + cycle + '1');
    assert.equal(ctx.log.lines.filter((l) => l.level === 'info').length, 1, 'logged once');
    assert.equal(ctx.log.text('warn'), '');
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(true), true);
    assert.equal(ctx.link.available, true);
    assert.match(ctx.log.text('info'), /responding again/);
    // The next outage gets its own retry.
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, 3), '110');
  });

  test('a single offline answer on a device listed online recovers on the next poll', async () => {
    const ctx = await loaded();
    ctx.cloud.failStatus = CODES.offline;
    await ctx.link.poll();
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(), true);
    assert.equal(ctx.link.available, true);
  });

  test('a device listed online but offline from the start is also retried once, quietly', async () => {
    const ctx = make();
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY + 2), '1' + cycle + '1');
    assert.equal(ctx.log.text('info'), '');
  });

  test('a status that reports offline counts as offline', async () => {
    const ctx = await loaded({}, 'ESWL01');
    ctx.cloud.status.connectionStatus = 'offline';
    assert.equal(await pattern(ctx, 3), '110');
    assert.equal(ctx.link.available, false);
    assert.match(ctx.log.text('info'), /Device is offline/);
  });

  test('offline probes do not count as failures', async () => {
    const ctx = await loaded();
    ctx.cloud.failStatus = CODES.offline;
    for (let i = 0; i <= MAX_POLL_FAILURES; i++) await ctx.link.poll(true);
    assert.equal(ctx.log.text('warn'), '');
    ctx.cloud.failStatus = CODES.rejected;
    await ctx.link.poll(true);
    assert.equal(ctx.link.available, true, 'failure count starts from zero');
  });

  test('a successful probe restores normal polling', async () => {
    const ctx = make({ connectionStatus: 'offline' });
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY), cycle);
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(), true);
    assert.equal(ctx.link.available, true);
    assert.equal(await pattern(ctx, 3), '111');
  });

  test('a device listed offline is probed immediately the first time', async () => {
    const ctx = make({ connectionStatus: 'offline' });
    assert.equal(await ctx.link.poll(), true);
    assert.equal(ctx.link.available, true);
  });

  test('force bypasses throttling', async () => {
    const ctx = make({ connectionStatus: 'offline' });
    ctx.cloud.failStatus = CODES.offline;
    await ctx.link.poll();
    assert.equal(await pattern(ctx, 1), '0');
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(true), true);
    assert.equal(ctx.link.available, true);
  });

  test('probes at once when the device list shows the device back online', async () => {
    const ctx = make({ connectionStatus: 'offline' });
    ctx.cloud.failStatus = CODES.offline;
    assert.equal(await pattern(ctx, 2), '10');
    ctx.device.listedConnectionStatus = 'online';
    // Still unreachable: one immediate probe, then throttling resumes.
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY), cycle);
    ctx.device.listedConnectionStatus = 'offline';
    await ctx.link.poll();
    ctx.device.listedConnectionStatus = 'online';
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(), true);
    assert.equal(ctx.link.available, true);
  });

  test('a network error during a probe keeps throttling', async () => {
    const ctx = make({ connectionStatus: 'offline' });
    ctx.cloud.failStatus = 'network';
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY + 1), cycle + '1');
  });
});

describe('DeviceLink passing failures on a device listed online', () => {
  const cycle = '1' + '0'.repeat(OFFLINE_PROBE_EVERY - 1);

  test('one device timeout keeps the last state and the next poll goes ahead', async () => {
    const { link, cloud, device, log } = await loaded();
    cloud.failStatus = CODES.timeout;
    assert.equal(await link.poll(), false);
    assert.equal(link.available, true);
    assert.equal(device.state.humidity, 55);
    assert.match(log.text('debug'), /Status read failed \(1\): Device timeout.*\[-11302030\]/);
    cloud.failStatus = null;
    assert.equal(await link.poll(), true);
    assert.equal(log.text('info') + log.text('warn'), '');
  });

  test('repeated timeouts make the device unavailable and then throttle', async () => {
    const ctx = await loaded();
    ctx.cloud.failStatus = CODES.timeout;
    assert.equal(await pattern(ctx, MAX_POLL_FAILURES - 1), '1'.repeat(MAX_POLL_FAILURES - 1));
    assert.equal(ctx.link.available, true);
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY + 1), cycle + '1');
    assert.equal(ctx.link.available, false);
    assert.equal(ctx.log.lines.filter((l) => l.level === 'warn').length, 1);
    assert.match(ctx.log.text('warn'), /stopped responding: Device timeout/);
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(true), true);
    assert.equal(ctx.link.available, true);
    assert.match(ctx.log.text('info'), /responding again/);
    assert.equal(await pattern(ctx, 2), '11');
  });

  for (const model of ['ESW10-USA', 'ESL100', 'ESL100CW', 'WHOGPLUG', 'BSDOG01', 'WYLDR16A1081']) {
    test(`${model}: any failed read is treated as an ordinary failure`, async () => {
      const ctx = await loaded({}, model);
      for (const fail of [() => { ctx.cloud.failStatus = CODES.rejected; }, () => { ctx.cloud.handler = () => null; }]) {
        fail();
        assert.equal(await ctx.link.poll(), false);
        assert.equal(ctx.link.available, true);
        ctx.cloud.failStatus = null;
        ctx.cloud.handler = null;
        assert.equal(await ctx.link.poll(), true);
      }
      ctx.cloud.failStatus = CODES.rejected;
      assert.equal(await pattern(ctx, MAX_POLL_FAILURES + 1), '1'.repeat(MAX_POLL_FAILURES) + '0');
      assert.equal(ctx.link.available, false);
    });
  }

  test('a timeout on the first poll is retried on the next one', async () => {
    const ctx = make();
    ctx.cloud.failStatus = CODES.timeout;
    assert.equal(await ctx.link.poll(), false);
    assert.equal(ctx.link.available, false, 'nothing is known yet');
    ctx.cloud.failStatus = null;
    assert.equal(await ctx.link.poll(), true);
  });

  test('a timeout after an outage throttles at once', async () => {
    const ctx = await loaded();
    for (let i = 0; i < MAX_POLL_FAILURES; i++) ctx.link.recordFailure();
    ctx.cloud.failStatus = CODES.timeout;
    assert.equal(await pattern(ctx, 2), '10');
    assert.equal(ctx.link.available, false);
  });

  test('a timeout on a device listed offline is throttled', async () => {
    const ctx = await loaded();
    ctx.device.listedConnectionStatus = 'offline';
    ctx.cloud.failStatus = CODES.timeout;
    assert.equal(await pattern(ctx, OFFLINE_PROBE_EVERY), cycle);
    assert.equal(ctx.link.available, false);
  });

  test('a timeout while probing an offline device keeps it offline', async () => {
    const ctx = await loaded();
    ctx.cloud.failStatus = CODES.offline;
    await ctx.link.poll();
    ctx.cloud.failStatus = CODES.timeout;
    assert.equal(await pattern(ctx, 2), '10');
    assert.equal(ctx.link.available, false);
  });

  for (const settleMs of [0, 5000]) {
    test(`a timed-out command keeps the device available and polls soon after (settle ${settleMs})`, async (t) => {
      const { link, cloud, device, reads } = await loaded();
      link.settleMs = settleMs;
      cloud.failCommands = CODES.timeout;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      assert.equal(await link.track(() => device.turnOff()), false);
      assert.equal(link.available, true);
      cloud.failCommands = null;
      assert.equal(await link.track(() => device.turnOff()), true, 'an immediate retry goes through');
      t.mock.timers.tick(COMMAND_TIMEOUT_POLL_MS - 1);
      await flush();
      assert.equal(reads(), 0);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(reads(), 1);
    });
  }

  test('a command answered with offline takes the device offline until the next poll', async (t) => {
    const ctx = await loaded();
    ctx.cloud.failCommands = CODES.offline;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await assert.rejects(ctx.link.track(async () => { await ctx.device.turnOff(); throw new Error('failed'); }));
    assert.equal(ctx.link.available, false);
    assert.match(ctx.log.text('info'), /Device is offline/);
    t.mock.timers.tick(COMMAND_TIMEOUT_POLL_MS * 2);
    await flush();
    assert.equal(ctx.reads(), 0);
    assert.equal(await ctx.link.poll(), true);
    assert.equal(ctx.link.available, true);
    assert.match(ctx.log.text('info'), /responding again/);
  });

  test('a later command that succeeds brings the device back', async () => {
    const ctx = await loaded();
    ctx.cloud.failCommands = CODES.offline;
    await ctx.link.track(() => ctx.device.turnOff());
    ctx.cloud.failCommands = null;
    await ctx.link.track(() => ctx.device.turnOff());
    assert.equal(ctx.link.available, true);
    ctx.cloud.failStatus = CODES.timeout;
    await ctx.link.poll();
    assert.equal(ctx.link.available, true, 'timeouts are tolerated again');
  });
});

describe('DeviceLink members', () => {
  test('one status read serves every member', async () => {
    const { link, member, reads } = await loaded();
    const other = new Member(link);
    link.attach(other);
    link.attach(other);
    assert.equal(await link.poll(), true);
    assert.equal(reads(), 1);
    assert.deepEqual([member.polls, other.polls], [1, 1]);
    assert.deepEqual([member.refreshes, other.refreshes], [1, 1]);
    link.refresh();
    assert.deepEqual([member.refreshes, other.refreshes], [2, 2]);
  });

  test('extra reads finish before members refresh', async () => {
    const { link, member } = await loaded();
    let seen = -1;
    member.onPoll = async () => { await flush(); seen = member.refreshes; };
    await link.poll();
    assert.equal(seen, 0);
    assert.equal(member.refreshes, 1);
  });

  test('detached members are left alone', async () => {
    const { link, member } = await loaded();
    const other = new Member();
    link.attach(other);
    link.detach(member);
    link.detach(new Member());
    await link.poll();
    assert.deepEqual([member.polls, member.refreshes], [0, 0]);
    assert.deepEqual([other.polls, other.refreshes], [1, 1]);
  });

  test('writing reflects any member and suppresses the post-poll refresh', async () => {
    const { link, member } = await loaded();
    const other = new Member();
    link.attach(other);
    assert.equal(link.writing, false);
    other.writing = true;
    assert.equal(link.writing, true);
    assert.equal(await link.poll(), true);
    assert.equal(member.polls, 1);
    assert.equal(member.refreshes, 0);
    link.detach(other);
    assert.equal(link.writing, false);
    await link.poll();
    assert.equal(member.refreshes, 1);
  });

  test('polls are serialized with other queued traffic', async () => {
    const { link, reads } = await loaded();
    const gate = deferred();
    void link.queue.run(() => gate.promise);
    const p = link.poll();
    await flush();
    assert.equal(reads(), 0);
    gate.resolve();
    assert.equal(await p, true);
    assert.equal(reads(), 1);
  });
});

describe('DeviceLink follow-up polls and shutdown', () => {
  test('pollLater polls once after the delay', async (t) => {
    const { link, reads, member } = await loaded();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    link.pollLater(1000);
    t.mock.timers.tick(999);
    await flush();
    assert.equal(reads(), 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(reads(), 1);
    assert.equal(member.refreshes, 1);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(reads(), 1);
  });

  test('a new follow-up replaces the earlier one', async (t) => {
    const { link, reads } = await loaded();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    link.pollLater(1000);
    t.mock.timers.tick(500);
    link.pollLater(1000);
    t.mock.timers.tick(600);
    await flush();
    assert.equal(reads(), 0);
    t.mock.timers.tick(400);
    await flush();
    assert.equal(reads(), 1);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(reads(), 1);
  });

  test('a follow-up ignores offline throttling', async (t) => {
    const ctx = make({ connectionStatus: 'offline' });
    ctx.cloud.failStatus = CODES.offline;
    await ctx.link.poll();
    ctx.cloud.failStatus = null;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    ctx.link.pollLater(100);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(ctx.link.available, true);
  });

  test('a rate-limited follow-up is logged, not thrown', async (t) => {
    const { link, cloud, log } = await loaded();
    cloud.failStatus = CODES.rateLimit;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    link.pollLater(100);
    t.mock.timers.tick(100);
    await flush();
    assert.match(log.text('debug'), /Follow-up poll failed: .*rate limit/i);
  });

  test('follow-up timers do not keep the process alive', async (t) => {
    const { link } = await loaded();
    const spy = t.mock.method(globalThis, 'setTimeout');
    link.pollLater(60_000);
    const handle = spy.mock.calls[0].result as unknown as NodeJS.Timeout;
    assert.equal(handle.hasRef(), false);
  });

  test('close cancels follow-ups and stops polling', async (t) => {
    const { link, reads } = await loaded();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    link.pollLater(100);
    link.close();
    assert.equal(link.available, false);
    link.pollLater(100);
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(await link.poll(), false);
    assert.equal(await link.poll(true), false);
    assert.equal(reads(), 0);
    link.close();
  });

  test('a poll queued before close does not run', async () => {
    const { link, reads } = await loaded();
    const gate = deferred();
    void link.queue.run(() => gate.promise);
    const p = link.poll();
    link.close();
    gate.resolve();
    assert.equal(await p, false);
    assert.equal(reads(), 0);
  });
});
