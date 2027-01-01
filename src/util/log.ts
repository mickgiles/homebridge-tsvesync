import { format } from 'node:util';

export interface Log {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export const silentLog: Log = { debug() {}, info() {}, warn() {}, error() {} };

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : format('%o', e));

/** Render arguments up front so a stray `%` in a device name is never treated as a format string. */
const line = (message: string, args: unknown[]): string =>
  args.length ? `${message} ${args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : format('%j', a))).join(' ')}` : message;

/**
 * Adapt Homebridge's logger. With `debug` on, debug lines are promoted to info so they show
 * without starting Homebridge in debug mode (1.x behavior).
 */
export function createLog(target: Log, debug: boolean): Log {
  return {
    debug: (m, ...a) => (debug ? target.info('[debug] %s', line(m, a)) : target.debug('%s', line(m, a))),
    info: (m, ...a) => target.info('%s', line(m, a)),
    warn: (m, ...a) => target.warn('%s', line(m, a)),
    error: (m, ...a) => target.error('%s', line(m, a)),
  };
}

export function prefixedLog(target: Log, prefix: () => string): Log {
  const wrap = (level: keyof Log) => (m: string, ...a: unknown[]) => target[level](`[${prefix()}] ${m}`, ...a);
  return { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}
