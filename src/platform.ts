import { join, resolve } from 'node:path';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import {
  FileSessionStore, type RateLimitOptions, type Session, type SessionStore, type Transport, VeSync, VeSyncLoginError,
  type VeSyncOptions, type VeSyncRateLimitError, type VeSyncTokenError,
} from 'tsvesync';
import { accessoriesFor } from './accessories';
import { type Config, parseConfig } from './config';
import { type DeviceLink, MAX_POLL_FAILURES } from './link';
import {
  type PlatformClient, type Scheduler, MAX_CONCURRENT, Redactor, clientLogger, clientOptions, describeError, duration,
  isLoginError, isTokenError, knownLoginError, localDay, loginFailure, rateLimitOf, rateLimitOptions, realScheduler,
  sameUser, sessionPath, shellArg,
} from './platform-client';
import { type AccessoryFactory, AccessoryRegistry, type Tracked } from './platform-registry';
import { PLUGIN_NAME } from './settings';
import { type Log, createLog, errorMessage } from './util/log';

export interface PlatformTiming {
  /** Delay between poll cycles. Defaults to `updateInterval`. */
  pollIntervalMs: number;
  /** First delay before retrying a failed login. Doubles on each failure. */
  retryInitialMs: number;
  retryMaxMs: number;
  /** How often to look for a new session while waiting for two-factor login. */
  sessionCheckMs: number;
  /** Coalescing window for HomeKit writes. */
  writeWindowMs?: number;
}

/** Overrides for tests. Homebridge never passes these. */
export interface PlatformOptions {
  transport?: Transport;
  createClient?: (options: VeSyncOptions) => PlatformClient;
  /** Alias of `createClient`. */
  clientFactory?: (options: VeSyncOptions) => PlatformClient;
  timing?: Partial<PlatformTiming>;
  scheduler?: Scheduler;
  rateLimit?: RateLimitOptions;
  accessoriesFor?: AccessoryFactory;
}

export type PlatformState = 'idle' | 'connecting' | 'running' | 'twoFactor' | 'stopped';

const DEFAULT_TIMING = { retryInitialMs: 10_000, retryMaxMs: 900_000, sessionCheckMs: 15_000 };
const LOCKOUT_MS = 3_600_000;

export class TSVESyncPlatform implements DynamicPlatformPlugin {
  private readonly config: Config;
  private readonly log: Log;
  private readonly redactor: Redactor;
  private readonly registry: AccessoryRegistry;
  private readonly timing: PlatformTiming;
  private readonly scheduler: Scheduler;
  private readonly storagePath: string;
  private readonly sessionFile: string;
  private readonly store: SessionStore;
  private client: PlatformClient | null = null;

  private phase: PlatformState = 'idle';
  private cancel: (() => void) | null = null;
  private current: Promise<void> = Promise.resolve();
  private retryMs: number;
  private discovered = false;
  private failures = 0;
  private quotaDay = '';
  /** Tokens this client has used. A session file holding one of them is not new. */
  private readonly usedTokens = new Set<string>();
  private rejectedToken = '';
  private readError = '';
  private renewals = 0;
  private firmwareChecked = false;

  constructor(logger: Logging, rawConfig: PlatformConfig, api: API, options: PlatformOptions = {}) {
    // Hold config messages until the credentials to mask are known.
    const early: [keyof Log, string, unknown[]][] = [];
    const hold = (level: keyof Log) => (m: string, ...a: unknown[]) => { early.push([level, m, a]); };
    this.config = parseConfig(rawConfig, { debug: hold('debug'), info: hold('info'), warn: hold('warn'), error: hold('error') });
    this.redactor = new Redactor(this.config);
    this.log = this.redactor.wrap(createLog(logger, this.config.debug));
    for (const [level, m, a] of early) this.log[level](m, ...a);

    this.scheduler = options.scheduler ?? realScheduler;
    this.timing = { pollIntervalMs: this.config.updateInterval * 1000, ...DEFAULT_TIMING, ...options.timing };
    this.retryMs = this.timing.retryInitialMs;
    this.storagePath = resolve(api.user.storagePath());
    this.sessionFile = sessionPath(this.storagePath);
    this.store = new FileSessionStore(this.sessionFile);
    this.registry = new AccessoryRegistry(api, this.config, this.log, options.accessoriesFor ?? accessoriesFor,
      () => this.scheduler.now(), this.timing.writeWindowMs);

    api.on('shutdown', () => this.shutdown());

    if (this.config.credentialError) {
      this.log.error(this.config.credentialError);
      this.phase = 'stopped';
      return;
    }
    try {
      const create = options.createClient ?? options.clientFactory ?? ((o: VeSyncOptions) => new VeSync(o));
      this.client = create({
        ...clientOptions(this.config),
        logger: clientLogger(this.log),
        debug: this.config.debug,
        sessionStore: this.store,
        onSessionChange: (s) => this.remember(s?.token),
        rateLimit: { ...rateLimitOptions(this.config), ...options.rateLimit },
        ...(options.transport ? { transport: options.transport } : {}),
      });
    } catch (e) {
      this.log.error(`Failed to create the VeSync client: ${errorMessage(e)}`);
      this.phase = 'stopped';
      return;
    }
    this.log.debug(`Polling every ${duration(this.timing.pollIntervalMs)}; session file ${this.sessionFile}`);
    this.log.info(`Finished initializing platform: ${this.config.name}`);
    api.on('didFinishLaunching', () => this.start());
  }

  get state(): PlatformState { return this.phase; }

  /** Link of a discovered device, by cid (or `cid_subDeviceNo`). */
  link(key: string): DeviceLink | undefined { return this.registry.find(key)?.link; }

  /** Resolves once the connection or poll cycle in progress has finished. */
  async settled(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.current;
      await seen;
    } while (seen !== this.current);
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.registry.restore(accessory);
  }

  // ---- loop ----

  private get stopped(): boolean { return this.phase === 'stopped'; }

  private start(): void {
    if (this.phase !== 'idle') return;
    this.phase = 'connecting';
    this.registry.removeExcluded();
    this.registry.flush();
    this.run();
  }

  private run(): void {
    this.cancel = null;
    const client = this.client;
    if (this.stopped || !client) return;
    this.current = this.step(client).then((delay) => {
      if (delay !== null && !this.stopped) this.cancel = this.scheduler.schedule(() => this.run(), delay);
    });
  }

  /** Do the next piece of work. Resolves with the delay before the following step, or null to stop. */
  private async step(client: PlatformClient): Promise<number | null> {
    try {
      if (this.phase === 'twoFactor') {
        if (!(await this.adoptSession(client))) return this.timing.sessionCheckMs;
      }
      if (this.phase === 'connecting') {
        const delay = await this.connect(client);
        if (delay !== undefined) return delay;
      }
      return await this.cycle(client);
    } catch (e) {
      if (this.stopped) return null;
      this.log.error(`Unexpected error: ${errorMessage(e)}`);
      return this.timing.pollIntervalMs;
    }
  }

  private shutdown(): void {
    this.phase = 'stopped';
    this.cancel?.();
    this.cancel = null;
    this.registry.close();
    try { this.client?.close(); } catch (e) { this.log.debug(`Failed to close the VeSync client: ${errorMessage(e)}`); }
  }

  // ---- login ----

  private remember(token: string | undefined): void {
    if (!token) return;
    this.usedTokens.add(token);
    this.redactor.add(token);
  }

  /** Resolves undefined when connected, otherwise the delay before the next step. */
  private async connect(client: PlatformClient): Promise<number | null | undefined> {
    try {
      if (!(await client.connect())) throw new Error('VeSync did not accept the login');
    } catch (e) {
      return this.stopped ? null : this.loginFailed(client, e);
    }
    if (this.stopped) return null;
    this.remember(client.token);
    this.phase = 'running';
    this.log.info('Connected to VeSync');
    return undefined;
  }

  private backoff(): number {
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, this.timing.retryMaxMs);
    return delay;
  }

  /** Time left in the client's pause after a rate limit. */
  private pauseLeft(client: PlatformClient): number {
    const until = client.stats.backoffUntil;
    return until ? Math.max(0, until - this.scheduler.now()) : 0;
  }

  private loginFailed(client: PlatformClient, e: unknown): number | null {
    this.remember(client.token);
    this.redactor.addError(e);
    this.registry.markUnreachable();
    const known = knownLoginError(e);
    const why = errorMessage(known ?? e);
    switch (loginFailure(e, client.authStopReason)) {
      case 'credentials':
        this.phase = 'stopped';
        this.log.error(`VeSync rejected the username or password (${errorMessage(e)}). Not retrying. `
          + 'Check the credentials in the plugin configuration and restart Homebridge.');
        return null;
      case 'invalidFormat':
        this.phase = 'stopped';
        this.log.error(`VeSync did not accept the username as an email address (${why}). Not retrying. `
          + 'Check the username in the plugin configuration and restart Homebridge.');
        return null;
      case 'regionConflict':
        this.phase = 'stopped';
        this.log.error(`VeSync reported a region conflict for this account (${known?.code ?? why}). Not retrying. `
          + `Set countryCode in the plugin configuration to the country of your VeSync account (now ${this.config.countryCode}) and restart Homebridge.`);
        return null;
      case 'locked': {
        // A client that still holds its old token renews it on the next cycle.
        if (this.phase !== 'running' || !isTokenError(e)) this.phase = 'connecting';
        const delay = Math.max(LOCKOUT_MS, this.timing.pollIntervalMs, this.backoff(), this.pauseLeft(client));
        this.log.warn(`VeSync is refusing logins for this account for now (${why}). Retrying in ${duration(delay)}.`);
        return delay;
      }
      case 'twoFactor':
        this.phase = 'twoFactor';
        this.readError = '';
        this.logTwoFactorHelp();
        return this.timing.sessionCheckMs;
      default: {
        this.phase = 'connecting';
        const delay = Math.max(this.backoff(), this.pauseLeft(client));
        this.log.warn(`Could not log in to VeSync: ${errorMessage(e)}. Retrying in ${duration(delay)}.`);
        return delay;
      }
    }
  }

  private logTwoFactorHelp(): void {
    const args = `login --storage ${shellArg(this.storagePath)}`;
    const lines = [
      'VeSync requires two-factor authentication for this account. To sign in, run this command in the Homebridge UI terminal',
      '(or in a shell on the machine running Homebridge; on apt installs, run "sudo hb-shell" first):',
      `  ${PLUGIN_NAME} ${args}`,
      'If that command is not found, run:',
      `  ${shellArg(process.execPath)} ${shellArg(join(__dirname, 'cli.js'))} ${args}`,
      'The plugin will pick up the new session automatically. No restart is needed.',
    ];
    for (const line of lines) this.log.error(line);
  }

  /** Look for a session written by the login command. */
  private async adoptSession(client: PlatformClient): Promise<boolean> {
    let s: Session | null;
    try {
      s = await this.store.load();
    } catch (e) {
      if (this.stopped) return false;
      const why = errorMessage(e);
      if (why === this.readError) this.log.debug(`Could not read ${this.sessionFile}: ${why}`);
      else {
        this.readError = why;
        this.log.warn(`Could not read the session file ${this.sessionFile}: ${why}. `
          + 'The file and its directory must be readable by the user that runs Homebridge.');
      }
      return false;
    }
    this.readError = '';
    if (this.stopped || !s || this.usedTokens.has(s.token) || s.token === client.token) return false;
    this.redactor.addSession(s);
    if (!sameUser(s.username, this.config.username)) {
      if (this.rejectedToken !== s.token) {
        this.rejectedToken = s.token;
        this.log.warn(`Ignoring the session in ${this.sessionFile}: it ${s.username ? 'belongs to another VeSync account' : 'does not name a VeSync account'}.`);
      }
      return false;
    }
    try {
      client.setCredentials(s);
    } catch (e) {
      this.usedTokens.add(s.token);
      this.log.warn(`Ignoring the session in ${this.sessionFile}: ${errorMessage(e)}`);
      return false;
    }
    this.remember(s.token);
    this.phase = 'running';
    this.retryMs = this.timing.retryInitialMs;
    this.renewals = 0;
    this.log.info('Found a new VeSync session. Connected to VeSync');
    return true;
  }

  // ---- polling ----

  private async cycle(client: PlatformClient): Promise<number | null> {
    this.remember(client.token);
    // A command or follow-up poll between cycles may have ended the session.
    if (client.authStopReason) return this.loginFailed(client, new VeSyncLoginError('Automatic re-login stopped'));
    if (!client.enabled) return this.loginFailed(client, new VeSyncLoginError('Not logged in to VeSync'));

    try {
      if (!(await client.runInBackground(() => client.getDevices()))) throw new VeSyncLoginError('Not logged in to VeSync');
    } catch (e) {
      return this.stopped ? null : this.discoveryFailed(client, e);
    }
    if (this.stopped) return null;
    this.remember(client.token);
    if (this.failures > 0) this.log.info('VeSync device list is available again');
    this.failures = 0;
    this.discovered = true;

    let stop: unknown;
    let rejected: VeSyncTokenError | null;
    this.registry.begin();
    try {
      const targets = this.registry.reconcile(client.devices, client.unsupportedDevices);
      ({ stop, rejected } = await this.pollAll(client, targets));
    } finally {
      this.registry.flush();
    }
    if (this.stopped) return null;
    if (isLoginError(stop)) return this.loginFailed(client, stop);
    const limit = rateLimitOf(stop);
    if (rejected) return this.renewalFailed(client, rejected);
    if (limit) {
      // A cycle cut short says nothing about whether re-login works again.
      if (this.renewals === 0) this.retryMs = this.timing.retryInitialMs;
      return this.limited(client, limit);
    }
    if (this.renewals > 0) this.log.info('VeSync session is working again');
    this.renewals = 0;
    this.retryMs = this.timing.retryInitialMs;
    await this.loadFirmware(client);
    return this.stopped ? null : this.timing.pollIntervalMs;
  }

  /** Look up firmware versions once, since the device list rarely includes them. Optional, so failures are ignored. */
  private async loadFirmware(client: PlatformClient): Promise<void> {
    if (this.firmwareChecked || !this.registry.active.some((t) => t.link.device.isOnline)) return;
    this.firmwareChecked = true;
    try {
      await client.runInBackground(() => client.checkFirmware());
    } catch (e) {
      this.log.debug(`Could not get firmware versions: ${errorMessage(e)}`);
      return;
    }
    if (!this.stopped) this.registry.updateFirmware();
  }

  /** The token was rejected and could not be renewed. Slow down so that a lasting failure does not flood VeSync with logins. */
  private renewalFailed(client: PlatformClient, e: VeSyncTokenError): number | null {
    if (loginFailure(e, client.authStopReason) !== 'transient') return this.loginFailed(client, e);
    const { pollIntervalMs, retryMaxMs } = this.timing;
    if (this.discovered) this.retryMs = Math.max(this.retryMs, Math.min(pollIntervalMs, retryMaxMs));
    const delay = Math.max(this.backoff(), this.discovered ? pollIntervalMs : 0, this.pauseLeft(client));
    this.renewals++;
    const msg = `Could not renew the VeSync session: ${describeError(e)}. Retrying in ${duration(delay)}.`;
    if (this.renewals === 1 || this.renewals === MAX_POLL_FAILURES) this.log.warn(msg);
    else this.log.debug(msg);
    return delay;
  }

  private discoveryFailed(client: PlatformClient, e: unknown): number | null {
    if (isLoginError(e)) return this.loginFailed(client, e);
    const limit = rateLimitOf(e);
    if (limit) return this.limited(client, limit);
    if (isTokenError(e)) {
      if (loginFailure(e, client.authStopReason) === 'transient') this.registry.recordFailure();
      return this.renewalFailed(client, e);
    }
    this.registry.recordFailure();
    const delay = this.discovered ? this.timing.pollIntervalMs : Math.min(this.backoff(), this.timing.pollIntervalMs);
    this.failures++;
    const msg = `Could not get the device list from VeSync: ${errorMessage(e)}. Retrying in ${duration(delay)}.`;
    if (this.failures === 1 || this.failures === MAX_POLL_FAILURES) this.log.warn(msg);
    else this.log.debug(msg);
    return delay;
  }

  private limited(client: PlatformClient, e: VeSyncRateLimitError): number {
    if (e.reason === 'quota') {
      const day = localDay(this.scheduler.now());
      if (day !== this.quotaDay) {
        this.quotaDay = day;
        const { today, quota } = client.stats;
        this.log.warn(`Daily VeSync request quota reached${quota === null ? '' : ` (${today}/${quota})`}. `
          + 'Background polling is paused until tomorrow and devices keep their last state. Commands still work.');
      }
      return this.timing.pollIntervalMs;
    }
    const delay = Math.max(this.timing.pollIntervalMs, this.pauseLeft(client));
    this.log.warn(`VeSync is limiting requests. Pausing polling for ${duration(delay)}.`);
    return delay;
  }

  /**
   * Poll devices concurrently. Resolves with the error that ended the cycle early, and with a token
   * error met on the way. Token errors do not end the cycle, so one device cannot hold up the others.
   */
  private async pollAll(client: PlatformClient, targets: Tracked[]): Promise<{ stop: unknown; rejected: VeSyncTokenError | null }> {
    let stop: unknown = null;
    let rejected: VeSyncTokenError | null = null;
    let next = 0;
    const note = (e: unknown): boolean => {
      if (!isTokenError(e)) return false;
      // Of several requests failing together, only one carries the reason.
      if (!rejected || (!knownLoginError(rejected) && knownLoginError(e))) rejected = e;
      return true;
    };
    const interrupt = (e: unknown): boolean => {
      if (isLoginError(e)) {
        if (!isLoginError(stop)) stop = e;
        return true;
      }
      if (rateLimitOf(e)) {
        stop ??= e;
        return true;
      }
      return false;
    };
    const worker = async () => {
      while (stop === null && !this.stopped && next < targets.length) {
        const t = targets[next++];
        await client.runInBackground(async () => {
          let polled = false;
          try {
            polled = await t.link.poll();
          } catch (e) {
            if (interrupt(e)) return;
            t.link.log.error(`Failed to poll device: ${errorMessage(e)}`);
          }
          note(t.link.tokenError);
          if (this.stopped) return;
          const e = await this.registry.build(t, polled);
          if (e !== null && !note(e)) interrupt(e);
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, targets.length) }, worker));
    return { stop, rejected };
  }
}
