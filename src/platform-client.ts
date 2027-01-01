import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { format } from 'node:util';
import {
  type AuthStopReason, type Logger, type LoginErrorReason, type RateLimitOptions, type Session, type VeSync,
  VeSyncInvalidCredentialsError, VeSyncLoginError, type VeSyncOptions, VeSyncRateLimitError, VeSyncTokenError,
  VeSyncTwoFactorRequiredError,
} from 'tsvesync';
import { type Config, dailyQuota } from './config';
import { PLUGIN_NAME } from './settings';
import { type Log, errorMessage } from './util/log';

/** The part of the tsvesync client the platform uses. */
export type PlatformClient = Pick<VeSync,
  'devices' | 'unsupportedDevices' | 'enabled' | 'token' | 'authStopReason' | 'stats'
  | 'connect' | 'getDevices' | 'runInBackground' | 'setCredentials' | 'checkFirmware' | 'close'>;

export const MAX_CONCURRENT = 4;

export const sessionPath = (storagePath: string): string => join(storagePath, 'tsvesync', 'session.json');

export const sameUser = (a: string | undefined, b: string | undefined): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** Client settings shared by the platform and the login command. */
export function clientOptions(config: Config): VeSyncOptions {
  return {
    username: config.username,
    password: config.password,
    countryCode: config.countryCode,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    clientName: PLUGIN_NAME,
    redact: true,
    ...(config.apiUrl ? { apiUrl: config.apiUrl } : {}),
  };
}

export function rateLimitOptions(config: Config): RateLimitOptions {
  const { enabled, percent } = config.quota;
  return {
    minIntervalMs: 100,
    maxConcurrent: MAX_CONCURRENT,
    backoffMs: 60_000,
    maxBackoffMs: 900_000,
    ...(enabled ? { dailyQuota: (devices: number) => dailyQuota(devices, percent) } : {}),
  };
}

// ---- errors ----

export type LoginFailure = 'credentials' | 'twoFactor' | 'locked' | 'invalidFormat' | 'regionConflict' | 'transient';

const causeOf = (e: Error): unknown => (e as Error & { cause?: unknown }).cause;

/** First error in the chain of causes that satisfies `match`. */
function findCause<E extends Error>(e: unknown, match: (e: Error) => e is E): E | null {
  let cur = e;
  for (let depth = 0; depth < 4 && cur instanceof Error; depth++) {
    if (match(cur)) return cur;
    cur = causeOf(cur);
  }
  return null;
}

const REASONS: Record<LoginErrorReason, LoginFailure> = {
  account_locked: 'locked', too_many_attempts: 'locked', invalid_format: 'invalidFormat', region_conflict: 'regionConflict',
};

/** The login error with a known reason behind `e`. Failed re-logins arrive wrapped in a token error. */
export const knownLoginError = (e: unknown): VeSyncLoginError | null =>
  findCause(e, (c): c is VeSyncLoginError => c instanceof VeSyncLoginError && c.reason !== null && Object.hasOwn(REASONS, c.reason));

export function loginFailure(e: unknown, stopped: AuthStopReason | null): LoginFailure {
  if (e instanceof VeSyncTwoFactorRequiredError || stopped === 'two_factor_required') return 'twoFactor';
  if (e instanceof VeSyncInvalidCredentialsError || stopped === 'auth_error') return 'credentials';
  const known = knownLoginError(e);
  return known ? REASONS[known.reason as LoginErrorReason] : 'transient';
}

export const isLoginError = (e: unknown): e is VeSyncLoginError => e instanceof VeSyncLoginError;
export const isTokenError = (e: unknown): e is VeSyncTokenError => e instanceof VeSyncTokenError;

/** What went wrong, including the reason a token error hides. */
export function describeError(e: unknown): string {
  const cause = isTokenError(e) ? causeOf(e) : undefined;
  return cause instanceof Error ? `${errorMessage(e)} (${cause.message})` : errorMessage(e);
}

/** The rate limit behind an error. The client wraps limits hit during login in other errors. */
export function rateLimitOf(e: unknown): VeSyncRateLimitError | null {
  return findCause(e, (c): c is VeSyncRateLimitError => c instanceof VeSyncRateLimitError);
}

// ---- redaction ----

const MASK = '[redacted]';
const MIN_SECRET = 4;
const MAX_SECRETS = 32;

const render = (a: unknown): string => (a instanceof Error ? a.message : typeof a === 'string' ? a : format('%j', a));

/** Masks known credentials and tokens in everything the platform logs. */
export class Redactor {
  private fixed: string[] = [];
  private rotating: string[] = [];

  constructor(config?: Pick<Config, 'username' | 'password'>) {
    if (!config) return;
    const { username, password } = config;
    const hash = password ? createHash('md5').update(password, 'utf8').digest('hex') : '';
    this.fixed = [password, hash, username].filter((s) => s.length >= MIN_SECRET);
  }

  add(...values: (string | null | undefined)[]): void {
    for (const v of values) {
      if (typeof v !== 'string' || v.length < MIN_SECRET || this.rotating.includes(v) || this.fixed.includes(v)) continue;
      this.rotating.push(v);
      if (this.rotating.length > MAX_SECRETS) this.rotating.shift();
    }
  }

  addSession(s: Session | null): void {
    if (s) this.add(s.token);
  }

  addError(e: unknown): void {
    if (e instanceof VeSyncTwoFactorRequiredError) this.add(e.bizToken);
  }

  clean(text: string): string {
    let out = text;
    for (const s of [...this.fixed, ...this.rotating].sort((a, b) => b.length - a.length)) {
      if (out.includes(s)) out = out.split(s).join(MASK);
    }
    return out;
  }

  wrap(log: Log): Log {
    const at = (level: keyof Log) => (m: string, ...args: unknown[]) => log[level](this.clean([m, ...args.map(render)].join(' ')));
    return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  }
}

/** Conditions the platform reports in its own words, and complaints about the optional firmware lookup. */
const REPORTED = /^(Daily VeSync request quota reached|VeSync rate limit hit; pausing|Error in firmware update response|No (online )?devices (to check|found in firmware response))|Automatic re-login (stopped|paused for \d+ minutes)$/;

/** Logger for the tsvesync client. */
export function clientLogger(log: Log): Logger {
  const at = (level: 'info' | 'warn' | 'error') => (m: string, ...args: unknown[]) =>
    (REPORTED.test(m) ? log.debug(m, ...args) : log[level](m, ...args));
  return { debug: (m, ...a) => log.debug(m, ...a), info: at('info'), warn: at('warn'), error: at('error') };
}

// ---- time ----

export interface Scheduler {
  /** Unix ms. */
  now(): number;
  /** Run `fn` once after `ms`. Returns a function that cancels it. */
  schedule(fn: () => void, ms: number): () => void;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  schedule(fn, ms) {
    const t = setTimeout(fn, Math.min(Math.max(0, ms), 0x7fffffff));
    t.unref();
    return () => clearTimeout(t);
  },
};

export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
}

/** Quote a path for a shell command shown to the user. */
export function shellArg(s: string): string {
  if (/^[\w@%+=:,./-]+$/.test(s)) return s;
  return process.platform === 'win32' ? `"${s}"` : `'${s.replace(/'/g, `'\\''`)}'`;
}
