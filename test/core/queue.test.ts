import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type Batch, SerialQueue, WriteBatcher } from '../../src/util/queue';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
const noop = async () => {};
const SHUT_DOWN = /shut down/;

describe('SerialQueue', () => {
  test('runs tasks one at a time in submission order', async () => {
    const q = new SerialQueue();
    const log: string[] = [];
    const gate = deferred();
    let active = 0;
    let peak = 0;
    const task = (name: string, wait?: Promise<void>) => async () => {
      peak = Math.max(peak, ++active);
      log.push(`start ${name}`);
      await wait;
      log.push(`end ${name}`);
      active--;
      return name;
    };
    const all = Promise.all([q.run(task('a', gate.promise)), q.run(task('b')), q.run(task('c'))]);
    await flush();
    assert.deepEqual(log, ['start a']);
    gate.resolve();
    assert.deepEqual(await all, ['a', 'b', 'c']);
    assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    assert.equal(peak, 1);
  });

  test('a rejected or throwing task does not block later tasks', async () => {
    const q = new SerialQueue();
    const boom = new Error('boom');
    const a = q.run(() => Promise.reject(boom));
    const b = q.run(() => { throw new Error('sync'); });
    const c = q.run(async () => 42);
    await assert.rejects(a, boom);
    await assert.rejects(b, /sync/);
    assert.equal(await c, 42);
    assert.equal(q.busy, false);
  });

  test('busy reflects queued and running work', async () => {
    const q = new SerialQueue();
    assert.equal(q.busy, false);
    const gate = deferred();
    const a = q.run(() => gate.promise);
    assert.equal(q.busy, true);
    const b = q.run(noop);
    gate.resolve();
    await a;
    assert.equal(q.busy, true);
    await b;
    assert.equal(q.busy, false);
  });

  test('idle resolves at once when empty and waits for queued work, including failures', async () => {
    const q = new SerialQueue();
    await q.idle();
    const gate = deferred();
    const done: string[] = [];
    void q.run(async () => { await gate.promise; done.push('a'); });
    q.run(async () => { done.push('b'); throw new Error('x'); }).catch(noop);
    let idle = false;
    const waiting = q.idle().then(() => { idle = true; });
    await flush();
    assert.equal(idle, false);
    // Work added while waiting is covered too.
    void q.run(async () => { done.push('c'); });
    gate.resolve();
    await waiting;
    assert.deepEqual(done, ['a', 'b', 'c']);
    assert.equal(q.busy, false);
  });
});

describe('WriteBatcher', () => {
  function recorder(windowMs: number | null = 20, queue = new SerialQueue()) {
    const batches: Record<string, unknown>[] = [];
    const raw: Batch[] = [];
    const state = { gate: null as Promise<void> | null, fail: null as Error | null, started: 0 };
    const handler = async (b: Batch) => {
      state.started++;
      raw.push(b);
      batches.push(Object.fromEntries(b.values));
      if (state.gate) await state.gate;
      for (const fn of b.commands.values()) await fn();
      if (state.fail) throw state.fail;
    };
    const batcher = windowMs === null ? new WriteBatcher(queue, handler) : new WriteBatcher(queue, handler, windowMs);
    return { batcher, batches, raw, state, queue };
  }

  test('coalesces writes inside the window into one batch', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, batches } = recorder(20);
    assert.equal(batcher.busy, false);
    const a = batcher.set('power', true);
    assert.equal(batcher.busy, true);
    t.mock.timers.tick(10);
    const b = batcher.set('speed', 3);
    t.mock.timers.tick(9);
    await flush();
    assert.deepEqual(batches, [], 'nothing runs before the window closes');
    t.mock.timers.tick(1);
    await Promise.all([a, b]);
    assert.deepEqual(batches, [{ power: true, speed: 3 }]);
    assert.equal(batcher.busy, false);
  });

  test('default window is 50 ms', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, state } = recorder(null);
    const p = batcher.set('a', 1);
    t.mock.timers.tick(49);
    await flush();
    assert.equal(state.started, 0);
    t.mock.timers.tick(1);
    await p;
    assert.equal(state.started, 1);
  });

  test('works with real timers', async () => {
    const { batcher, batches } = recorder(1);
    await Promise.all([batcher.set('a', 1), batcher.set('b', 2)]);
    assert.deepEqual(batches, [{ a: 1, b: 2 }]);
  });

  test('the latest value for a key wins', async () => {
    const { batcher, batches, raw } = recorder(1);
    await Promise.all([batcher.set('speed', 1), batcher.set('power', true), batcher.set('speed', 2), batcher.set('speed', 3), batcher.set('power', false)]);
    assert.deepEqual(batches, [{ speed: 3, power: false }]);
    assert.deepEqual([...raw[0].values.keys()], ['speed', 'power']);
  });

  test('writes after a finished batch start a new one', async () => {
    const { batcher, batches } = recorder(1);
    await batcher.set('a', 1);
    await batcher.set('a', 2);
    assert.deepEqual(batches, [{ a: 1 }, { a: 2 }]);
  });

  test('commands keep the latest per key in first-seen order', async () => {
    const { batcher, raw } = recorder(1);
    const ran: string[] = [];
    const cmd = (s: string) => async () => { ran.push(s); };
    await Promise.all([batcher.command('x', cmd('x1')), batcher.command('y', cmd('y1')), batcher.command('x', cmd('x2')), batcher.set('v', 1)]);
    assert.deepEqual(ran, ['x2', 'y1']);
    assert.equal(raw.length, 1, 'commands and values share a batch');
    assert.deepEqual(Object.fromEntries(raw[0].values), { v: 1 });
  });

  test('a `first` command moves ahead of earlier commands', async () => {
    const { batcher, raw } = recorder(1);
    await Promise.all([
      batcher.command('a', noop), batcher.command('b', noop), batcher.command('c', noop, true), batcher.command('d', noop),
    ]);
    assert.deepEqual([...raw[0].commands.keys()], ['c', 'a', 'b', 'd']);
  });

  test('repeating a `first` command replaces it in place', async () => {
    const { batcher, raw } = recorder(1);
    const ran: string[] = [];
    const cmd = (s: string) => async () => { ran.push(s); };
    await Promise.all([
      batcher.command('a', cmd('a')), batcher.command('c', cmd('c1'), true), batcher.command('d', cmd('d'), true), batcher.command('c', cmd('c2'), true),
    ]);
    assert.deepEqual([...raw[0].commands.keys()], ['d', 'c', 'a']);
    assert.deepEqual(ran, ['d', 'c2', 'a']);
  });

  test('writes during a running batch form the next batch', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, batches, state } = recorder(10);
    const gate = deferred();
    state.gate = gate.promise;
    const first = batcher.set('speed', 1);
    t.mock.timers.tick(10);
    await flush();
    assert.equal(state.started, 1);
    assert.equal(batcher.busy, true);

    const second = batcher.set('speed', 2);
    t.mock.timers.tick(10);
    await flush();
    // The second window has closed but the batch is still queued, so it keeps collecting.
    const third = batcher.set('speed', 3);
    const fourth = batcher.set('mode', 'auto');
    assert.equal(state.started, 1, 'batches never overlap');
    state.gate = null;
    gate.resolve();
    await Promise.all([first, second, third, fourth]);
    assert.deepEqual(batches, [{ speed: 1 }, { speed: 3, mode: 'auto' }]);
    assert.equal(batcher.busy, false);
  });

  test('stays busy while a later batch waits for its window', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, batches, state } = recorder(10);
    const gate = deferred();
    state.gate = gate.promise;
    const first = batcher.set('a', 1);
    t.mock.timers.tick(10);
    await flush();
    const second = batcher.set('a', 2);
    gate.resolve();
    await first;
    assert.equal(batcher.busy, true);
    t.mock.timers.tick(10);
    await second;
    assert.deepEqual(batches, [{ a: 1 }, { a: 2 }]);
    assert.equal(batcher.busy, false);
  });

  test('batches wait behind other work on the shared queue', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, batches, queue } = recorder(10);
    const gate = deferred();
    const order: string[] = [];
    void queue.run(async () => { await gate.promise; order.push('poll'); });
    const a = batcher.command('c', async () => { order.push('batch'); });
    t.mock.timers.tick(10);
    await flush();
    assert.equal(batcher.busy, true);
    const b = batcher.set('late', true);
    gate.resolve();
    await Promise.all([a, b]);
    assert.deepEqual(order, ['poll', 'batch']);
    assert.deepEqual(batches, [{ late: true }]);
  });

  test('two batchers on one queue do not overlap', async () => {
    const queue = new SerialQueue();
    let active = 0;
    let peak = 0;
    const handler = async () => { peak = Math.max(peak, ++active); await flush(); active--; };
    const one = new WriteBatcher(queue, handler, 1);
    const two = new WriteBatcher(queue, handler, 1);
    await Promise.all([one.set('a', 1), two.set('a', 1)]);
    assert.equal(peak, 1);
  });

  test('a failed batch rejects every writer and later batches still run', async () => {
    const { batcher, batches, state } = recorder(1);
    state.fail = new Error('rejected');
    const results = await Promise.allSettled([batcher.set('a', 1), batcher.command('b', noop)]);
    for (const r of results) {
      assert.equal(r.status, 'rejected');
      assert.equal((r as PromiseRejectedResult).reason, state.fail);
    }
    assert.equal(batcher.busy, false);
    state.fail = null;
    await batcher.set('a', 2);
    assert.deepEqual(batches, [{ a: 1 }, { a: 2 }]);
  });

  test('a handler that throws synchronously rejects the batch', async () => {
    const batcher = new WriteBatcher(new SerialQueue(), () => { throw new Error('sync'); }, 1);
    await assert.rejects(batcher.set('a', 1), /sync/);
    assert.equal(batcher.busy, false);
  });

  test('close cancels a batch waiting for its window', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, state } = recorder(10);
    const a = batcher.set('a', 1);
    const b = batcher.command('b', noop);
    batcher.close();
    await assert.rejects(a, SHUT_DOWN);
    await assert.rejects(b, SHUT_DOWN);
    assert.equal(batcher.busy, false);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(state.started, 0);
  });

  test('close cancels a batch queued behind other work', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, state, queue } = recorder(10);
    const gate = deferred();
    void queue.run(() => gate.promise);
    const a = batcher.set('a', 1);
    t.mock.timers.tick(10);
    await flush();
    batcher.close();
    await assert.rejects(a, SHUT_DOWN);
    gate.resolve();
    await queue.idle();
    await flush();
    assert.equal(state.started, 0);
    assert.equal(batcher.busy, false);
  });

  test('close lets a running batch finish and drops the one after it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { batcher, batches, state } = recorder(10);
    const gate = deferred();
    state.gate = gate.promise;
    const a = batcher.set('a', 1);
    t.mock.timers.tick(10);
    await flush();
    const b = batcher.set('a', 2);
    batcher.close();
    await assert.rejects(b, SHUT_DOWN);
    gate.resolve();
    await a;
    assert.deepEqual(batches, [{ a: 1 }]);
    assert.equal(batcher.busy, false);
  });

  test('writes after close are refused', async () => {
    const { batcher, state } = recorder(1);
    batcher.close();
    batcher.close();
    await assert.rejects(async () => batcher.set('a', 1), SHUT_DOWN);
    await assert.rejects(async () => batcher.command('a', noop), SHUT_DOWN);
    assert.equal(state.started, 0);
    assert.equal(batcher.busy, false);
  });
});
