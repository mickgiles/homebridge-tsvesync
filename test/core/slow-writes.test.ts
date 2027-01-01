import assert from 'node:assert/strict';
import { type TestContext, describe, test } from 'node:test';
import { BaseAccessory, WRITE_TIMEOUT_MS } from '../../src/accessories/base';
import { COMMAND_TIMEOUT_POLL_MS } from '../../src/link';
import { C, CODES, type Mounted, NO_RESPONSE, S, mount, rejectsHap, tick, writeAs } from '../helpers/harness';

const MODEL = 'LDH-H251S';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

/** An accessory whose commands wait for `gate` and then do what `outcome` says. */
class Slow extends BaseAccessory<any, { on: boolean }> {
  gate = deferred();
  outcome: 'ok' | 'ignore' | 'fail' = 'ok';
  on = false;
  other = false;
  runs = 0;

  private async run(apply: () => void) {
    this.runs++;
    await this.gate.promise;
    if (this.outcome === 'fail') throw new Error('device said no');
    if (this.outcome === 'ok') apply();
  }
  protected setup() {
    this.bind(this.service(this.S.Switch), this.C.On, { get: () => this.on, write: (v) => ({ on: Boolean(v) }) });
    this.addSwitch('Other', 'other', () => this.other, { set: (v) => this.run(() => { this.other = v; }) });
  }
  protected override async apply(b: { on?: boolean }) { await this.run(() => { this.on = b.on!; }); }
}

class Real extends BaseAccessory<any, { on: boolean }> {
  protected setup() {
    this.bind(this.service(this.S.Switch), this.C.On, { get: () => this.device.isOn, write: (v) => ({ on: Boolean(v) }) });
  }
  protected override async apply(b: { on?: boolean }) { await this.power(b.on!); }
}

async function open(t: TestContext) {
  const m = await mount(MODEL, { using: Slow });
  const h = m.handler as unknown as Slow;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  const write = (value: boolean, svc?: string) => {
    const w = { state: 'pending' as string, done: writeAs(m.char('On', svc), value).then(() => { w.state = 'ok'; }, () => { w.state = 'failed'; }) };
    return w;
  };
  const finish = async () => { h.gate.resolve(); await flush(); await advance(1); };
  t.after(() => h.gate.resolve());
  return { m, h, advance, write, finish };
}

const reads = (m: Mounted) => m.cloud.calls.filter((c) => c.isStatus).length;

describe('slow writes', () => {
  test('the deadline outlasts VeSync device timeouts and leaves room before HAP gives up after 9 seconds', () => {
    assert.ok(WRITE_TIMEOUT_MS >= 8000 && WRITE_TIMEOUT_MS <= 8500);
  });

  for (const svc of [undefined, 'other']) {
    const kind = svc ? 'independent command' : 'batched write';

    test(`a slow ${kind} is acknowledged and finishes afterwards`, async (t) => {
      const { m, h, advance, write, finish } = await open(t);
      const w = write(true, svc);
      await flush();
      await advance(WRITE_TIMEOUT_MS - 1);
      assert.equal(w.state, 'pending');
      await advance(1);
      assert.equal(w.state, 'ok');
      assert.equal(h.writing, true, 'the command carries on');
      await advance(5);
      assert.equal(m.cached('On', svc), true, 'the acknowledged value stays while waiting');
      assert.match(m.log.text('debug'), /taking long/);
      await finish();
      assert.equal(h.writing, false);
      assert.equal(await m.get('On', svc), true);
      assert.equal(m.cached('On', svc), true);
    });

    for (const outcome of ['fail', 'ignore'] as const) {
      test(`the real state is pushed after a slow ${kind} that ends in ${outcome}`, async (t) => {
        const { m, h, advance, write, finish } = await open(t);
        h.outcome = outcome;
        const changes: unknown[] = [];
        m.char('On', svc).on('change' as any, (e: any) => changes.push(e.newValue));
        const w = write(true, svc);
        await flush();
        await advance(WRITE_TIMEOUT_MS);
        assert.equal(w.state, 'ok');
        await advance(5);
        await finish();
        assert.equal(m.cached('On', svc), false);
        assert.deepEqual([changes[0], changes.at(-1)], [true, false]);
        if (outcome === 'fail') assert.match(m.log.text('warn'), /device said no/);
      });
    }
  }

  test('a write stuck behind a slow poll is acknowledged too', async (t) => {
    const { m, h, advance, write, finish } = await open(t);
    const poll = deferred();
    void m.link.queue.run(() => poll.promise);
    const w = write(true);
    await flush();
    await advance(WRITE_TIMEOUT_MS);
    assert.equal(w.state, 'ok');
    assert.equal(h.runs, 0);
    poll.resolve();
    await finish();
    assert.equal(h.on, true);
  });

  test('a batch ending together with the deadline still leaves the real state', async (t) => {
    const { m, h, advance, write } = await open(t);
    h.outcome = 'fail';
    const w = write(true);
    await flush();
    await advance(10);
    t.mock.timers.tick(WRITE_TIMEOUT_MS);
    h.gate.resolve();
    await flush();
    await advance(5);
    assert.equal(w.state, 'ok');
    assert.equal(m.cached('On'), false);
  });

  test('each write has its own deadline', async (t) => {
    const { h, advance, write, finish } = await open(t);
    const first = write(true);
    await flush();
    await advance(4000);
    const second = write(true, 'other');
    await flush();
    await advance(WRITE_TIMEOUT_MS - 4000);
    assert.deepEqual([first.state, second.state], ['ok', 'pending']);
    await advance(4000);
    assert.equal(second.state, 'ok');
    await finish();
    assert.deepEqual([h.on, h.other], [true, true]);
  });

  test('quick writes behave as before and clear their deadline', async () => {
    const m = await mount(MODEL, { using: Slow });
    const h = m.handler as any;
    h.gate.resolve();
    await m.set('On', true);
    assert.equal(h.on, true);
    h.outcome = 'fail';
    await rejectsHap(m.set('On', false));
    assert.equal(h.deadlines.size, 0);
    assert.doesNotMatch(m.log.text(), /taking long/);
  });

  test('disposing clears pending deadlines', async (t) => {
    const { h, advance, write } = await open(t);
    const w = write(true);
    await flush();
    await advance(10);
    assert.equal((h as any).deadlines.size, 1);
    h.dispose();
    assert.equal((h as any).deadlines.size, 0);
    h.outcome = 'fail';
    h.gate.resolve();
    await w.done;
    assert.equal(w.state, 'failed');
  });

  test('the deadline can be configured and does not keep the process alive', async (t) => {
    const m = await mount(MODEL, { using: Slow });
    const h = m.handler as any;
    h.host.writeTimeoutMs = 20;
    // Stands in for the open sockets of a running Homebridge. Without it Node 22 lets the process exit here.
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));
    const spy = t.mock.method(globalThis, 'setTimeout');
    await writeAs(m.char('On'), true);
    const call = spy.mock.calls.find((c) => c.arguments[1] === 20);
    assert.equal((call!.result as unknown as NodeJS.Timeout).hasRef(), false);
    h.gate.resolve();
    await m.link.queue.idle();
    await tick();
  });
});

describe('timed-out commands', () => {
  test('fail the write, keep the accessory usable and trigger a poll', async (t) => {
    const m = await mount(MODEL, { using: Real });
    m.cloud.failCommands = CODES.timeout;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = rejectsHap(writeAs(m.char('On'), false));
    await flush();
    t.mock.timers.tick(5);
    await w;
    assert.match(m.log.text('warn'), /Failed to turn off: Device timeout/);
    assert.equal(await m.get('On'), true);
    m.cloud.failCommands = null;
    t.mock.timers.tick(COMMAND_TIMEOUT_POLL_MS);
    await flush();
    assert.equal(reads(m), 1);
  });

  test('fail the write even when VeSync takes its usual 7 to 7.6 seconds to answer', async (t) => {
    const m = await mount(MODEL, { using: Real, windowMs: 50 });
    m.cloud.failCommands = CODES.timeout;
    m.cloud.delayMs = 7600;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let state = 'pending';
    const w = writeAs(m.char('On'), false).then(() => { state = 'ok'; }, (e) => { state = String(e?.hapStatus ?? e); });
    await flush();
    t.mock.timers.tick(50);
    await flush();
    assert.equal(m.cloud.commands.length, 1);
    t.mock.timers.tick(7600);
    await w;
    assert.equal(state, String(NO_RESPONSE));
    assert.match(m.log.text('warn'), /Failed to turn off: Device timeout/);
    assert.doesNotMatch(m.log.text(), /taking long/);
  });
});

describe('updateFirmware', () => {
  const fw = (m: Mounted) => m.accessory.getService(S.AccessoryInformation)!.getCharacteristic(C.FirmwareRevision).value;

  test('publishes a version learned later', async () => {
    const m = await mount(MODEL, { using: Real });
    assert.equal(m.handler.updateFirmware(), false);
    m.device.currentFirmVersion = '1.3.01';
    assert.equal(m.handler.updateFirmware(), true);
    assert.equal(fw(m), '1.3.01');
    assert.equal(m.handler.updateFirmware(), false, 'unchanged');
    for (const v of [null, 'unknown']) {
      m.device.currentFirmVersion = v;
      assert.equal(m.handler.updateFirmware(), false);
      assert.equal(fw(m), '1.3.01');
    }
    m.device.currentFirmVersion = '2.0';
    m.handler.dispose();
    assert.equal(m.handler.updateFirmware(), false);
  });
});
