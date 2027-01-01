/** Runs tasks one at a time, in order. A failed task does not block later ones. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  get busy(): boolean { return this.pending > 0; }

  run<T>(task: () => Promise<T>): Promise<T> {
    this.pending++;
    const result = this.tail.then(task).finally(() => { this.pending--; });
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** Resolves once everything queued so far has settled. */
  async idle(): Promise<void> {
    while (this.pending > 0) await this.tail;
  }
}

export interface Batch {
  values: Map<string, unknown>;
  /** Independent commands, latest per key, in first-seen order. */
  commands: Map<string, () => Promise<void>>;
}

interface Pending extends Batch {
  done: Promise<void>;
  timer: NodeJS.Timeout | null;
  start: () => void;
  cancel: (e: Error) => void;
}

/**
 * Collects writes that arrive close together (a HomeKit scene) into one batch and runs
 * batches through a serial queue. Writes arriving during a batch form the next one,
 * and the latest value for each key wins.
 */
export class WriteBatcher {
  private pending: Pending | null = null;
  private running = 0;
  private closed = false;

  constructor(
    private readonly queue: SerialQueue,
    private readonly handler: (batch: Batch) => Promise<void>,
    private readonly windowMs = 50,
  ) {}

  get busy(): boolean { return this.pending !== null || this.running > 0; }

  set(key: string, value: unknown): Promise<void> {
    const b = this.open();
    b.values.set(key, value);
    return b.done;
  }

  command(key: string, fn: () => Promise<void>, first = false): Promise<void> {
    const b = this.open();
    if (first && !b.commands.has(key)) b.commands = new Map([[key, fn], ...b.commands]);
    else b.commands.set(key, fn);
    return b.done;
  }

  close(): void {
    this.closed = true;
    this.pending?.cancel(new Error('Accessory was shut down'));
  }

  private open(): Pending {
    if (this.closed) throw new Error('Accessory was shut down');
    if (this.pending) return this.pending;
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const done = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    const b: Pending = {
      values: new Map(), commands: new Map(), done, timer: null,
      start: () => {
        b.timer = null;
        this.running++;
        this.queue.run(async () => {
          // Keep collecting until the batch actually starts.
          if (this.pending === b) this.pending = null;
          if (this.closed) throw new Error('Accessory was shut down');
          await this.handler(b);
        }).finally(() => { this.running--; }).then(resolve, reject);
      },
      cancel: (e) => {
        if (b.timer) clearTimeout(b.timer);
        b.timer = null;
        if (this.pending === b) this.pending = null;
        reject(e);
      },
    };
    this.pending = b;
    b.timer = setTimeout(b.start, this.windowMs);
    return b;
  }
}
