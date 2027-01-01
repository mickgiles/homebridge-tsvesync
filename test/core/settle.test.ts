import assert from 'node:assert/strict';
import { type TestContext, afterEach, describe, test } from 'node:test';
import { Timer, VeSyncRateLimitError } from 'tsvesync';
import { BaseAccessory } from '../../src/accessories/base';
import { DeviceLink, type LinkMember } from '../../src/link';
import { CODES, FakeCloud, type Json, S, mount, rejectsHap, testLog } from '../helpers/harness';

const WINDOW = 10_000;
const START = 1_800_000_000_000;

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const links: DeviceLink[] = [];
afterEach(() => { for (const l of links.splice(0)) l.close(); });

/** A link whose status reads copy `cloud` into driver state, so each field is under the test's control. */
async function rig(t: TestContext, initial: Json = {}, settleMs = WINDOW) {
  const { device } = new FakeCloud().device('Core300S');
  const state = device.state as Json;
  const cloud: Json = { deviceStatus: 'on', mode: 'manual', fanLevel: 1, fanSetLevel: 1, childLock: false, filterLife: 80, ...initial };
  const log = testLog();
  const link = new DeviceLink(device, log);
  links.push(link);
  link.settleMs = settleMs;
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  const ctx = {
    device, state, cloud, log, link, advance,
    reads: 0, fail: null as null | false | Error,
    /** State seen by members after each poll and at each refresh. */
    polled: [] as Json[], shown: [] as Json[],
    /** Run a command that changes driver state. */
    command: (change: Json) => link.track(async () => { Object.assign(state, change); return true; }),
    /** Change what the cloud reports and poll. */
    read: (change: Json = {}) => { Object.assign(cloud, change); return link.poll(true); },
  };
  device.update = async () => {
    ctx.reads++;
    if (ctx.fail instanceof Error) throw ctx.fail;
    if (ctx.fail === false) return false;
    Object.assign(state, cloud);
    device.lastSuccessTs = 1;
    return true;
  };
  await ctx.link.poll(true);
  ctx.reads = 0;
  const member: LinkMember = {
    writing: false,
    refresh: () => { ctx.shown.push({ ...state }); },
    afterPoll: async () => { ctx.polled.push({ ...state }); },
  };
  ctx.link.attach(member);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  return ctx;
}

describe('settling commanded values', () => {
  test('is off by default', async (t) => {
    const { device } = new FakeCloud().device('Core300S');
    const link = new DeviceLink(device, testLog());
    assert.equal(link.settleMs, 0);
    assert.equal(link.isSettling, false);
    const r = await rig(t, {}, 0);
    assert.equal(await r.command({ fanLevel: 3 }), true);
    assert.equal(r.link.isSettling, false);
    assert.equal(r.state.fanLevel, 3);
    await r.read();
    assert.equal(r.state.fanLevel, 1);
  });

  test('keeps changed numbers, strings and booleans while reads return the old value', async (t) => {
    const r = await rig(t);
    assert.equal(await r.command({ fanLevel: 3, mode: 'auto', childLock: true, deviceStatus: 'off' }), true);
    assert.equal(r.link.isSettling, true);
    for (let i = 0; i < 3; i++) {
      await r.read({ filterLife: 70 - i });
      assert.deepEqual([r.state.fanLevel, r.state.mode, r.state.childLock, r.state.deviceStatus], [3, 'auto', true, 'off']);
      assert.equal(r.state.filterLife, 70 - i, 'fields the command left alone follow the device');
    }
    assert.equal(r.polled[0].fanLevel, 3, 'members see the kept value after a poll');
    assert.equal(r.shown[0].fanLevel, 3, 'and when refreshed');
  });

  test('handles null on either side', async (t) => {
    const r = await rig(t, { autoModeType: null, autoRoomSize: 300 });
    await r.command({ autoModeType: 'quiet', autoRoomSize: null });
    await r.read();
    assert.deepEqual([r.state.autoModeType, r.state.autoRoomSize], ['quiet', null]);
    await r.read({ autoModeType: 'quiet', autoRoomSize: null });
    assert.equal(r.link.isSettling, false);
  });

  test('ends when a read confirms the value', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.read({ fanLevel: 3 });
    assert.equal(r.link.isSettling, false);
    await r.read({ fanLevel: 1 });
    assert.equal(r.state.fanLevel, 1);
  });

  test('ends when a read returns a third value', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.read({ fanLevel: 2 });
    assert.equal(r.state.fanLevel, 2);
    assert.equal(r.link.isSettling, false);
    await r.read({ fanLevel: 1 });
    assert.equal(r.state.fanLevel, 1);
  });

  test('fields settle independently', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3, mode: 'auto' });
    await r.read({ mode: 'auto' });
    assert.equal(r.state.fanLevel, 3);
    await r.read({ mode: 'manual' });
    assert.deepEqual([r.state.mode, r.state.fanLevel], ['manual', 3]);
  });

  test('a command that changes nothing records nothing', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 1 });
    assert.equal(r.link.isSettling, false);
    await r.read({ fanLevel: 2 });
    assert.equal(r.state.fanLevel, 2);
  });

  test('ignores bookkeeping, private and non-primitive fields', async (t) => {
    const before = new Timer({ timerDuration: 600, action: 'off' });
    const r = await rig(t, { lastUpdateTs: 1, connectionStatus: 'online', activeTime: 5, _airQualityLevel: 1, timer: before, pm25: 4 });
    await r.command({ lastUpdateTs: 2, connectionStatus: 'unknown', activeTime: 9, _airQualityLevel: 3, timer: null, pm25: { odd: true } });
    assert.equal(r.link.isSettling, false);
    await r.read();
    assert.deepEqual([r.state.lastUpdateTs, r.state.connectionStatus, r.state.activeTime, r.state._airQualityLevel, r.state.pm25], [1, 'online', 5, 1, 4]);
    assert.equal(r.state.timer, before);
  });

  test('keeps what a partly failed command changed and rethrows', async (t) => {
    const r = await rig(t);
    const boom = new Error('second command failed');
    await assert.rejects(r.link.track(async () => { r.state.deviceStatus = 'off'; throw boom; }), (e) => e === boom);
    await r.read();
    assert.equal(r.state.deviceStatus, 'off');
  });

  test('a failed read changes nothing', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    r.fail = false;
    assert.equal(await r.read(), false);
    r.fail = new Error('network');
    assert.equal(await r.read(), false);
    assert.equal(r.state.fanLevel, 3);
    assert.equal(r.link.isSettling, true);
    r.fail = null;
    await r.read();
    assert.equal(r.state.fanLevel, 3);
  });
});

describe('successive commands', () => {
  test('still compare against the value from before the first', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 2 });
    await r.read();
    await r.command({ fanLevel: 3 });
    await r.read();
    assert.equal(r.state.fanLevel, 3);
    await r.read({ fanLevel: 3 });
    assert.equal(r.link.isSettling, false);
  });

  test('treat every superseded value as stale', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 2, mode: 'auto' });
    await r.command({ fanLevel: 3, mode: 'sleep' });
    await r.command({ fanLevel: 4 });
    for (const fanLevel of [1, 2, 3]) {
      await r.read({ fanLevel, mode: 'auto' });
      assert.deepEqual([r.state.fanLevel, r.state.mode], [4, 'sleep'], `read ${fanLevel}`);
    }
    await r.read({ fanLevel: 4, mode: 'sleep' });
    assert.equal(r.link.isSettling, false);
    await r.read({ fanLevel: 2 });
    assert.equal(r.state.fanLevel, 2, 'forgotten once confirmed');
  });

  test('still end on a value never commanded', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 2 });
    await r.command({ fanLevel: 3 });
    await r.read({ fanLevel: 4 });
    assert.equal(r.state.fanLevel, 4);
    assert.equal(r.link.isSettling, false);
  });

  test('returning to the original value keeps hiding the one in between', async (t) => {
    const r = await rig(t);
    await r.command({ deviceStatus: 'off' });
    await r.command({ deviceStatus: 'on' });
    assert.equal(r.link.isSettling, true);
    await r.read({ deviceStatus: 'off' });
    assert.equal(r.state.deviceStatus, 'on');
    await r.advance(WINDOW + 100);
    assert.equal(r.reads, 2, 're-read when the window closes');
    assert.equal(r.state.deviceStatus, 'off');
  });

  test('after a return, reading the original value ends settling', async (t) => {
    const r = await rig(t);
    await r.command({ deviceStatus: 'off' });
    await r.command({ deviceStatus: 'on' });
    await r.read();
    assert.equal(r.link.isSettling, false);
    await r.read({ deviceStatus: 'off' });
    assert.equal(r.state.deviceStatus, 'off');
  });

  test('going back and forth keeps the whole history', async (t) => {
    const r = await rig(t);
    for (const fanLevel of [2, 1, 3, 2]) await r.command({ fanLevel });
    for (const fanLevel of [1, 3]) {
      await r.read({ fanLevel });
      assert.equal(r.state.fanLevel, 2);
    }
    await r.read({ fanLevel: 2 });
    assert.equal(r.link.isSettling, false);
  });

  test('an expired history is dropped', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 2 });
    await r.advance(WINDOW);
    await r.command({ fanLevel: 3 });
    await r.read({ fanLevel: 1 });
    assert.equal(r.state.fanLevel, 1);
  });

  test('a new change restarts the window for that field only', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 2, childLock: true });
    await r.advance(6000);
    await r.command({ fanLevel: 3 });
    await r.advance(6000);
    await r.read();
    assert.deepEqual([r.state.fanLevel, r.state.childLock], [3, false]);
    await r.advance(4000);
    await r.read();
    assert.equal(r.state.fanLevel, 1);
  });

  test('an entry that expired unread is not carried over', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 2 });
    await r.advance(WINDOW);
    assert.equal(r.reads, 0, 'nothing was hidden, so there is nothing to re-read');
    Object.assign(r.cloud, { fanLevel: 2 });
    await r.command({ fanLevel: 3 });
    await r.read();
    assert.equal(r.state.fanLevel, 3);
  });
});

describe('expiry', () => {
  test('holds until the window closes, then accepts the read', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.advance(WINDOW - 1);
    await r.read();
    assert.equal(r.state.fanLevel, 3);
    t.mock.timers.tick(1);
    await r.read();
    assert.equal(r.state.fanLevel, 1);
    assert.equal(r.link.isSettling, false);
  });

  test('re-reads once when the window closes', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.advance(4000);
    await r.read();
    await r.read();
    assert.equal(r.reads, 2);
    await r.advance(WINDOW - 4000 - 1);
    assert.equal(r.reads, 2);
    assert.equal(r.state.fanLevel, 3, 'the kept value stays until the re-read');
    r.shown.length = 0;
    await r.advance(100);
    assert.equal(r.reads, 3);
    assert.equal(r.state.fanLevel, 1);
    assert.deepEqual(r.shown.map((s) => s.fanLevel), [1]);
    await r.advance(WINDOW * 3);
    assert.equal(r.reads, 3);
  });

  test('the re-read shows a device that caught up, without a detour', async (t) => {
    const r = await rig(t);
    await r.command({ mode: 'auto' });
    await r.read();
    r.cloud.mode = 'auto';
    await r.advance(WINDOW + 100);
    assert.equal(r.reads, 2);
    assert.deepEqual(r.shown.map((s) => s.mode), ['auto', 'auto']);
  });

  test('no re-read once everything is confirmed', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.read();
    await r.read({ fanLevel: 3 });
    await r.advance(WINDOW * 2);
    assert.equal(r.reads, 2);
  });

  test('re-reads for each deadline in turn', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.advance(5000);
    await r.command({ childLock: true });
    await r.read();
    await r.advance(5100);
    assert.equal(r.reads, 2);
    assert.deepEqual([r.state.fanLevel, r.state.childLock], [1, true]);
    await r.advance(5000);
    assert.equal(r.reads, 3);
    assert.equal(r.state.childLock, false);
  });

  test('a failed re-read keeps the commanded value until the next read', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.read();
    r.fail = false;
    await r.advance(WINDOW + 100);
    assert.equal(r.reads, 2);
    assert.equal(r.state.fanLevel, 3);
    r.fail = null;
    await r.read();
    assert.equal(r.state.fanLevel, 1);
  });

  test('a rate-limited re-read is logged', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.read();
    r.fail = new VeSyncRateLimitError();
    await r.advance(WINDOW + 100);
    assert.match(r.log.text('debug'), /Follow-up poll failed/);
  });

  test('the re-read waits for queued work', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    await r.read();
    let open!: () => void;
    void r.link.queue.run(() => new Promise<void>((res) => { open = res; }));
    await r.advance(WINDOW + 100);
    assert.equal(r.reads, 1);
    open();
    await flush();
    assert.equal(r.reads, 2);
  });

  test('closing the link cancels the re-read', async (t) => {
    const r = await rig(t);
    const spy = t.mock.method(r.link, 'poll');
    await r.command({ fanLevel: 3 });
    await r.read();
    r.link.close();
    await r.advance(WINDOW * 2);
    assert.equal(spy.mock.callCount(), 1);
  });

  test('a link closed during a read schedules nothing', async (t) => {
    const r = await rig(t);
    await r.command({ fanLevel: 3 });
    const update = r.device.update;
    r.device.update = async () => { const ok = await update(); r.link.close(); return ok; };
    const spy = t.mock.method(globalThis, 'setTimeout');
    await r.read();
    assert.equal(spy.mock.callCount(), 0);
  });

  test('the expiry timer does not keep the process alive', async (t) => {
    const { device, cloud } = new FakeCloud().device('Core300S');
    const link = new DeviceLink(device, testLog());
    links.push(link);
    link.settleMs = 60_000;
    await link.poll();
    await link.track(() => device.setFanSpeed(3));
    const spy = t.mock.method(globalThis, 'setTimeout');
    await link.poll();
    assert.equal(device.state.fanLevel, 3);
    const handle = spy.mock.calls[0].result as unknown as NodeJS.Timeout;
    assert.equal(handle.hasRef(), false);
    assert.equal(cloud.calls.length, 3);
  });
});

describe('groups of related fields', () => {
  const grouped = async (t: TestContext, initial: Json = {}) => {
    const r = await rig(t, initial);
    r.link.settleGroups = [['fanSetLevel', 'fanLevel']];
    return r;
  };

  test('are kept while every member is stale', async (t) => {
    const r = await grouped(t);
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    await r.read();
    assert.deepEqual([r.state.fanSetLevel, r.state.fanLevel], [3, 3]);
  });

  for (const [moved, value] of [['fanSetLevel', 3], ['fanLevel', 3], ['fanSetLevel', 2], ['fanLevel', 2]] as const) {
    test(`are released together when ${moved} reads ${value}`, async (t) => {
      const r = await grouped(t);
      await r.command({ fanSetLevel: 3, fanLevel: 3, childLock: true });
      await r.read({ [moved]: value });
      assert.deepEqual([r.state.fanSetLevel, r.state.fanLevel], [r.cloud.fanSetLevel, r.cloud.fanLevel]);
      assert.equal(r.state.childLock, true, 'fields outside the group are unaffected');
    });
  }

  test('a lone member settles as usual', async (t) => {
    const r = await grouped(t);
    await r.command({ fanLevel: 3 });
    await r.read({ fanSetLevel: 2 });
    assert.deepEqual([r.state.fanSetLevel, r.state.fanLevel], [2, 3]);
    await r.read({ fanLevel: 3 });
    assert.equal(r.link.isSettling, false);
  });

  test('members changed by different commands are released together', async (t) => {
    const r = await grouped(t);
    await r.command({ fanSetLevel: 3 });
    await r.command({ fanLevel: 2 });
    await r.read({ fanSetLevel: 3 });
    assert.equal(r.state.fanLevel, 1);
    assert.equal(r.link.isSettling, false);
  });

  test('are kept while members show superseded values', async (t) => {
    const r = await grouped(t);
    await r.command({ fanSetLevel: 2, fanLevel: 2 });
    await r.command({ fanSetLevel: 4, fanLevel: 4 });
    await r.read({ fanSetLevel: 2, fanLevel: 2 });
    assert.deepEqual([r.state.fanSetLevel, r.state.fanLevel], [4, 4]);
    await r.read({ fanSetLevel: 4, fanLevel: 3 });
    assert.deepEqual([r.state.fanSetLevel, r.state.fanLevel], [4, 3]);
    assert.equal(r.link.isSettling, false);
  });

  test('a member back at its original value does not release the others', async (t) => {
    const r = await grouped(t, { fanSetLevel: 3, fanLevel: 1 });
    await r.command({ fanSetLevel: 2, fanLevel: 2 });
    await r.command({ fanSetLevel: 1, fanLevel: 1 });
    await r.read();
    assert.deepEqual([r.state.fanSetLevel, r.state.fanLevel], [1, 1]);
    await r.read({ fanSetLevel: 1 });
    assert.equal(r.link.isSettling, false);
  });

  test('a released group needs no re-read', async (t) => {
    const r = await grouped(t);
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    await r.read();
    await r.read({ fanSetLevel: 3 });
    await r.advance(WINDOW * 2);
    assert.equal(r.reads, 2);
  });

  test('an expired member does not release the others', async (t) => {
    const r = await grouped(t);
    await r.command({ fanSetLevel: 3 });
    await r.advance(WINDOW);
    await r.command({ fanLevel: 2 });
    await r.read({ fanSetLevel: 3 });
    assert.equal(r.state.fanLevel, 2);
  });
});

describe('groups with rules', () => {
  const fields = ['fanSetLevel', 'fanLevel'];
  const ruled = async (t: TestContext, rules: { lead?: string; dependsOn?: string[] }, initial: Json = {}) => {
    const r = await rig(t, initial);
    r.link.settleGroups = [{ fields, ...rules }, ['autoPreferenceType', 'autoRoomSize']];
    return Object.assign(r, { levels: () => [r.state.fanSetLevel, r.state.fanLevel] });
  };
  const led = (t: TestContext, initial: Json = {}) => ruled(t, { lead: 'fanSetLevel' }, initial);
  const guarded = (t: TestContext, initial: Json = {}) => ruled(t, { dependsOn: ['mode', 'deviceStatus'] }, initial);

  test('without rules behave like a plain group', async (t) => {
    const r = await ruled(t, {});
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    await r.read();
    assert.deepEqual(r.levels(), [3, 3]);
    await r.read({ fanLevel: 2 });
    assert.deepEqual(r.levels(), [1, 2]);
  });

  test('a stale lead holds the others whatever they read', async (t) => {
    const r = await led(t);
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    for (const fanLevel of [1, 2, 3, null]) {
      await r.read({ fanLevel });
      assert.deepEqual(r.levels(), [3, 3], `read ${fanLevel}`);
    }
  });

  for (const value of [3, 2]) {
    test(`the lead releases the group when it reads ${value}`, async (t) => {
      const r = await led(t);
      await r.command({ fanSetLevel: 3, fanLevel: 3 });
      await r.read({ fanSetLevel: value });
      assert.deepEqual(r.levels(), [value, 1]);
      assert.equal(r.link.isSettling, false);
    });
  }

  test('a follower the command left unchanged is held with the lead', async (t) => {
    const r = await led(t, { fanLevel: 3 });
    await r.command({ fanSetLevel: 3 });
    await r.read({ fanLevel: 2 });
    assert.deepEqual(r.levels(), [3, 3]);
    await r.read({ fanSetLevel: 3 });
    assert.deepEqual(r.levels(), [3, 2]);
    assert.equal(r.link.isSettling, false);
  });

  test('a follower lasts as long as the lead', async (t) => {
    const r = await led(t);
    await r.command({ fanLevel: 3 });
    await r.advance(6000);
    await r.command({ fanSetLevel: 3 });
    await r.advance(6000);
    await r.read();
    assert.deepEqual(r.levels(), [3, 3]);
    await r.advance(4100);
    assert.deepEqual(r.levels(), [1, 1]);
    assert.equal(r.link.isSettling, false);
  });

  test('without a settling lead the others settle as usual', async (t) => {
    const r = await led(t, { fanSetLevel: 3 });
    await r.command({ fanLevel: 3 });
    await r.read();
    assert.deepEqual(r.levels(), [3, 3]);
    await r.read({ fanLevel: 2 });
    assert.deepEqual(r.levels(), [3, 2]);
    assert.equal(r.link.isSettling, false);
  });

  test('a lead back at its original value leaves the others to settle alone', async (t) => {
    const r = await led(t, { fanSetLevel: 3 });
    await r.command({ fanSetLevel: 2, fanLevel: 2 });
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    await r.read();
    assert.deepEqual(r.levels(), [3, 3]);
    await r.read({ fanLevel: 4 });
    assert.deepEqual(r.levels(), [3, 4]);
    assert.equal(r.link.isSettling, false);
  });

  for (const [key, old, now] of [['mode', 'auto', 'manual'], ['deviceStatus', 'off', 'on']]) {
    test(`a stale ${key} holds the group whatever it reads`, async (t) => {
      const r = await guarded(t, { [key]: old });
      await r.command({ [key]: now, fanSetLevel: 3, fanLevel: 3, childLock: true });
      for (const v of [2, 3, 4]) {
        await r.read({ fanSetLevel: v, fanLevel: v, childLock: true });
        assert.deepEqual(r.levels(), [3, 3], `read ${v}`);
        assert.equal(r.state[key], now);
      }
      await r.read({ [key]: now });
      assert.deepEqual(r.levels(), [4, 4]);
      assert.equal(r.link.isSettling, false);
    });
  }

  test('a dependency changed elsewhere does not hold the group', async (t) => {
    const r = await guarded(t, { mode: 'auto' });
    await r.command({ mode: 'manual', fanSetLevel: 3, fanLevel: 3 });
    await r.read({ mode: 'sleep', fanSetLevel: 2, fanLevel: 2 });
    assert.deepEqual(r.levels(), [2, 2]);
    assert.equal(r.link.isSettling, false);
  });

  test('a stale dependency holds only fields that were commanded', async (t) => {
    const r = await guarded(t, { mode: 'auto', autoPreferenceType: 'default', autoRoomSize: 0 });
    await r.command({ mode: 'manual', autoPreferenceType: 'quiet', autoRoomSize: 600 });
    await r.read({ fanLevel: 2, autoPreferenceType: 'quiet' });
    assert.deepEqual(r.levels(), [1, 2]);
    assert.equal(r.state.autoRoomSize, 0, 'other groups are unaffected');
  });

  test('held fields still expire on time', async (t) => {
    const r = await guarded(t, { mode: 'auto' });
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    await r.advance(5000);
    await r.command({ mode: 'manual' });
    await r.read({ fanSetLevel: 2, fanLevel: 2 });
    assert.deepEqual(r.levels(), [3, 3]);
    await r.advance(5100);
    assert.deepEqual(r.levels(), [2, 2]);
    assert.equal(r.state.mode, 'manual');
  });

  test('an expired dependency does not hold the group', async (t) => {
    const r = await guarded(t, { mode: 'auto' });
    await r.command({ mode: 'manual' });
    await r.advance(5000);
    await r.command({ fanSetLevel: 3, fanLevel: 3 });
    await r.advance(5000);
    await r.read({ fanSetLevel: 2, fanLevel: 2 });
    assert.deepEqual(r.levels(), [2, 2]);
  });

  test('a stale dependency comes before the lead', async (t) => {
    const r = await ruled(t, { lead: 'fanSetLevel', dependsOn: ['mode'] }, { mode: 'auto' });
    await r.command({ mode: 'manual', fanSetLevel: 3, fanLevel: 3 });
    await r.read({ fanSetLevel: 3, fanLevel: 2 });
    assert.deepEqual(r.levels(), [3, 3]);
    await r.read({ mode: 'manual' });
    assert.deepEqual(r.levels(), [3, 2]);
    assert.equal(r.link.isSettling, false);
  });
});

describe('BaseAccessory.settleFor', () => {
  class Probe extends BaseAccessory<any, { level: number }> {
    static ms = 60_000;
    protected setup() {
      this.settleFor(Probe.ms);
      this.settleFor(Probe.ms / 2);
      const d = this.device;
      const svc = this.service(S.AirPurifier);
      this.bind(svc, this.C.Active, { get: () => Number(d.isOn), write: () => ({ level: 3 }) });
      this.bind(svc, this.C.RotationSpeed, { get: () => d.state.fanLevel * 10 });
      this.addChildLock(svc, () => d.state.childLock, (on) => d.toggleChildLock(on));
    }
    protected override async apply(b: { level?: number }) { await this.cmd('set speed', this.device.setFanSpeed(b.level)); }
  }
  const open = async (ms = 60_000) => {
    Probe.ms = ms;
    return mount('Core300S', { using: Probe, status: { child_lock: false } });
  };

  test('covers batched and independent commands', async () => {
    const m = await open();
    assert.equal(m.link.settleMs, 60_000, 'the longest window wins');
    await m.scene(['Active', 1], ['LockPhysicalControls', 1]);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 30);
    assert.equal(m.cached('LockPhysicalControls'), 1);
    await m.report({ level: 3, child_lock: true });
    await m.report({ level: 1, child_lock: false });
    assert.equal(m.cached('RotationSpeed'), 10);
    assert.equal(m.cached('LockPhysicalControls'), 0);
  });

  test('rejected commands leave nothing to settle', async () => {
    const m = await open();
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('Active', 1));
    await rejectsHap(m.set('LockPhysicalControls', 1));
    assert.equal(m.link.isSettling, false);
  });

  test('zero disables it', async () => {
    const m = await open(0);
    await m.set('Active', 1);
    await m.report();
    assert.equal(m.cached('RotationSpeed'), 10);
  });
});
