import { type VeSyncBaseDevice, VeSyncLoginError, VeSyncRateLimitError, VeSyncTokenError } from 'tsvesync';
import { rateLimitOf } from './platform-client';
import { type Log, errorMessage } from './util/log';
import { SerialQueue } from './util/queue';

/** Consecutive failed polls before a device shows No Response. */
export const MAX_POLL_FAILURES = 3;
/** Offline devices are probed once every this many polls. */
export const OFFLINE_PROBE_EVERY = 5;
/** Delay before re-reading a device after a command timed out. */
export const COMMAND_TIMEOUT_POLL_MS = 3000;

export interface LinkMember {
  refresh(): void;
  /** Extra reads after a successful status read. Failures here do not affect availability. */
  afterPoll(): Promise<void>;
  readonly writing: boolean;
}

type Primitive = string | number | boolean | null;
/** `from` holds every value the field had before the latest command, which may have returned to one of them. */
interface Settling { from: Set<unknown>; to: Primitive; until: number }
const UNSETTLED = new Set(['lastUpdateTs', 'connectionStatus', 'activeTime']);
const isPrimitive = (v: unknown): v is Primitive => v === null || ['string', 'number', 'boolean'].includes(typeof v);

/** A group of related fields with rules for when a status read may release it. */
export interface SettleGroup {
  /** The fields settled together. */
  readonly fields: readonly string[];
  /**
   * The one field that decides for the group while it is settling. The other fields keep their
   * commanded values for as long as this one is held, whatever a read shows for them.
   */
  readonly lead?: string;
  /**
   * Fields outside the group on which its values depend. While a read still shows an earlier value
   * for one of them, the group keeps its commanded values whatever that read shows for them.
   */
  readonly dependsOn?: readonly string[];
}

/**
 * Shared connection state for one physical device. Several accessories (a purifier and its
 * air quality sensor) can share a link, so the device is polled once and all traffic is serialized.
 */
export class DeviceLink<D extends VeSyncBaseDevice = VeSyncBaseDevice> {
  readonly queue = new SerialQueue();
  private readonly members = new Set<LinkMember>();
  private failures = 0;
  private skipped = 0;
  private listedAtSkip = '';
  /** Whether the device is taken to be offline. */
  private offline: boolean;
  /** Whether going offline was logged, so that coming back is logged too. */
  private announced = false;
  private rejected: VeSyncTokenError | null = null;
  private reachable = true;
  private loaded: boolean;
  private closed = false;
  private followUp: NodeJS.Timeout | null = null;
  /** Unix ms of the last successful write. */
  lastWriteAt = 0;
  /**
   * How long a status read may still show values from before a command. While settling, fields a
   * command changed keep their latest commanded value if a read returns an earlier one. 0 disables this.
   */
  settleMs = 0;
  /**
   * Groups of fields that describe one setting, such as a chosen and a running fan level. When a read
   * settles any field of a group, the others in that group are released too. A `SettleGroup` narrows that.
   */
  settleGroups: readonly (readonly string[] | SettleGroup)[] = [];
  private readonly settling = new Map<string, Settling>();
  private settleTimer: NodeJS.Timeout | null = null;

  constructor(readonly device: D, readonly log: Log) {
    this.loaded = device.lastSuccessTs !== null;
    this.offline = !device.isOnline;
  }

  get available(): boolean {
    return !this.closed && this.reachable && this.loaded && this.failures < MAX_POLL_FAILURES && this.device.isOnline;
  }

  /** Token error met by the latest poll: the client could not renew its session. */
  get tokenError(): VeSyncTokenError | null { return this.rejected; }

  get writing(): boolean {
    for (const m of this.members) if (m.writing) return true;
    return false;
  }

  attach(m: LinkMember): void { this.members.add(m); }
  detach(m: LinkMember): void { this.members.delete(m); }

  private get fields(): Record<string, unknown> { return this.device.state as unknown as Record<string, unknown>; }

  /** Run a command and remember which state fields it changed. */
  async track<T>(command: () => Promise<T>): Promise<T> {
    const wasOnline = this.device.isOnline;
    try {
      return await this.remembering(command);
    } finally {
      if (wasOnline && !this.device.isOnline) this.lostInCommand();
      else if (this.device.isOnline) this.offline = false;
    }
  }

  private get listedOnline(): boolean { return this.device.listedConnectionStatus === 'online'; }

  /**
   * Whether a driver that just marked itself offline may only have hit a passing glitch. Device timeouts
   * and, on some models, any failed read do that while the device list still shows the device online.
   */
  private get glitch(): boolean {
    return this.listedOnline && this.device.lastResponse?.errorType !== 'device_offline';
  }

  private get reason(): string {
    const r = this.device.lastResponse;
    return r ? `${r.message}${r.code !== null ? ` [${r.code}]` : ''}` : 'no response';
  }

  private lostInCommand(): void {
    if (this.glitch) {
      // Keep the device usable and find out shortly whether the command took effect.
      this.device.state.connectionStatus = 'online';
      this.pollLater(COMMAND_TIMEOUT_POLL_MS);
    } else this.wentOffline(this.reason);
  }

  private wentOffline(why: string): void {
    if (this.offline) return;
    this.offline = true;
    if (this.listedOnline && this.loaded) {
      this.announced = true;
      this.log.info(`Device is offline: ${why}`);
    }
  }

  private async remembering<T>(command: () => Promise<T>): Promise<T> {
    if (this.settleMs <= 0) return command();
    const before = new Map<string, Primitive>();
    for (const [k, v] of Object.entries(this.fields)) if (!k.startsWith('_') && !UNSETTLED.has(k) && isPrimitive(v)) before.set(k, v);
    try {
      return await command();
    } finally {
      this.remember(before);
    }
  }

  private remember(before: Map<string, Primitive>): void {
    const at = Date.now();
    const until = at + this.settleMs;
    for (const [k, old] of before) {
      const now = this.fields[k];
      if (now === old || !isPrimitive(now)) continue;
      const prev = this.settling.get(k);
      // An entry that ran out without a read in between says nothing about what the next read shows.
      const from = prev && at < prev.until ? prev.from : new Set<unknown>();
      // A lagging read may show the state between two commands.
      from.add(old);
      this.settling.set(k, { from, to: now, until });
    }
    // Fields that follow a lead are held along with it, even when the command left them as they were.
    for (const { fields, lead } of this.groups) {
      if (lead === undefined || !before.has(lead) || this.fields[lead] === before.get(lead)) continue;
      for (const k of fields) {
        const v = this.fields[k];
        if (k === lead || !isPrimitive(v)) continue;
        const prev = this.settling.get(k);
        this.settling.set(k, { from: prev && at < prev.until ? prev.from : new Set<unknown>(), to: v, until });
      }
    }
  }

  private get groups(): SettleGroup[] {
    return this.settleGroups.map((g) => ('fields' in g ? g : { fields: g }));
  }

  /** True while some commanded value has not been confirmed by a status read. */
  get isSettling(): boolean { return this.settling.size > 0; }

  private settle(): void {
    const now = Date.now();
    let next = Infinity;
    const open = (k: string) => { const h = this.settling.get(k); return h !== undefined && now < h.until ? h : undefined; };
    const stale = (k: string) => { const h = open(k); const v = this.fields[k]; return h !== undefined && v !== h.to && h.from.has(v); };
    // A value the field had earlier proves nothing about the others, even if it was commanded again.
    const moved = (k: string) => { const h = open(k); return h !== undefined && !h.from.has(this.fields[k]); };
    const held = new Set<string>();
    for (const { fields, lead, dependsOn = [] } of this.groups) {
      const led = lead !== undefined && open(lead) !== undefined;
      if (dependsOn.some(stale) || (led && stale(lead))) for (const k of fields) held.add(k);
      else if ((led ? [lead] : fields).some(moved)) for (const k of fields) this.settling.delete(k);
    }
    for (const [k, h] of this.settling) {
      const v = this.fields[k];
      if (now < h.until && (held.has(k) || (v !== h.to && h.from.has(v)))) {
        this.fields[k] = h.to;
        next = Math.min(next, h.until);
      } else this.settling.delete(k);
    }
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    if (next < Infinity && !this.closed) {
      // Look again when the window closes, so a genuinely unchanged value is not hidden for long.
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        this.poll(true).catch((e) => this.log.debug(`Follow-up poll failed: ${errorMessage(e)}`));
      }, next - now + 50);
      this.settleTimer.unref();
    }
  }

  /** Push current state to every attached accessory. */
  refresh(): void {
    for (const m of this.members) m.refresh();
  }

  /** Mark the whole link unreachable (device missing from the account, login stopped). */
  setReachable(reachable: boolean): void {
    if (this.reachable === reachable) return;
    this.reachable = reachable;
    this.refresh();
  }

  /** Record that a poll could not even start. */
  recordFailure(): void {
    this.failures++;
    this.refresh();
  }

  /**
   * Read device status. Resolves true on success. Rate limit and login errors are rethrown
   * so the caller can stop the cycle.
   */
  async poll(force = false): Promise<boolean> {
    if (this.closed) return false;
    const listedBack = this.listedOnline && this.listedAtSkip !== 'online';
    if (!force && !listedBack && !this.device.isOnline && this.skipped > 0 && this.skipped < OFFLINE_PROBE_EVERY) {
      this.skipped++;
      this.rejected = null;
      this.refresh();
      return false;
    }
    try {
      return await this.queue.run(() => this.read());
    } finally {
      if (!this.writing) this.refresh();
    }
  }

  private async read(): Promise<boolean> {
    if (this.closed) return false;
    let ok = false;
    this.rejected = null;
    try {
      ok = await this.device.update();
    } catch (e) {
      this.failed(e);
      this.log.debug(`Status read failed: ${errorMessage(e)}`);
    }
    this.listedAtSkip = this.device.listedConnectionStatus;
    if (ok) {
      if (this.device.isOnline) {
        this.skipped = 0;
        this.offline = false;
        if (this.failures >= MAX_POLL_FAILURES || this.announced) this.log.info('Device is responding again');
        this.announced = false;
      } else this.foundOffline('its status says so');
      this.failures = 0;
      this.loaded = true;
      if (this.settling.size) this.settle();
      for (const m of this.members) {
        try { await m.afterPoll(); } catch (e) {
          this.failed(e);
          this.log.debug(`Extra status read failed: ${errorMessage(e)}`);
        }
      }
      return ok;
    }
    const glitch = !this.device.isOnline && !this.offline && this.glitch;
    if (glitch && this.failures + 1 < MAX_POLL_FAILURES) this.device.state.connectionStatus = 'online';
    if (this.device.isOnline || glitch) {
      this.failures++;
      if (this.failures === MAX_POLL_FAILURES) this.log.warn(`Device stopped responding: ${this.reason}`);
      else this.log.debug(`Status read failed (${this.failures}): ${this.reason}`);
      this.offline = !this.device.isOnline;
      this.skipped = this.offline ? 1 : 0;
    } else this.foundOffline(this.reason);
    return ok;
  }

  /** Rethrow errors that concern the whole account and note token errors. */
  private failed(e: unknown): void {
    if (e instanceof VeSyncRateLimitError || e instanceof VeSyncLoginError) throw e;
    if (e instanceof VeSyncTokenError) {
      const limit = rateLimitOf(e);
      if (limit) throw limit;
      this.rejected ??= e;
    }
  }

  private foundOffline(why: string): void {
    // One more try on the next cycle when the device list disagrees.
    const retry = !this.offline && this.listedOnline;
    this.wentOffline(why);
    this.skipped = retry ? 0 : 1;
  }

  /** Poll once more after `ms`, replacing any earlier follow-up. */
  pollLater(ms: number): void {
    if (this.closed) return;
    if (this.followUp) clearTimeout(this.followUp);
    this.followUp = setTimeout(() => {
      this.followUp = null;
      this.poll(true).catch((e) => this.log.debug(`Follow-up poll failed: ${errorMessage(e)}`));
    }, ms);
    this.followUp.unref();
  }

  close(): void {
    this.closed = true;
    if (this.followUp) clearTimeout(this.followUp);
    this.followUp = null;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }
}
