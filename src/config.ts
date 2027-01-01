import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DEVICE_MAP, type DeviceMapEntry, getDeviceConfig } from 'tsvesync';
import type { Log } from './util/log';

export const MIN_UPDATE_INTERVAL = 120;
export const MAX_UPDATE_INTERVAL = 3600;
export const DEFAULT_UPDATE_INTERVAL = 120;
/**
 * Shortest interval 1.x offered. Values from here up to the minimum are expected in upgraded configs,
 * so `config.schema.json` accepts them too. Otherwise the Homebridge UI reports those configs as invalid.
 */
export const LEGACY_MIN_UPDATE_INTERVAL = 10;
export const BASE_QUOTA = 3200;
export const QUOTA_PER_DEVICE = 1500;

/** Optional controls. `undefined` in the resolved config means "use the accessory's default". */
export const EXTRAS = {
  display: 'Display on/off switch',
  timer: 'Countdown timer switch',
  nightlight: 'Night light control',
  energy: 'Eve-compatible power and energy readings and load sensing on outlets',
  autoPreference: 'Switches for air purifier auto preferences',
  warmMist: 'Warm mist control on humidifiers',
  modes: 'Extra mode switches (sleep, eco, ...)',
  settings: 'Other device settings (mute, buzzer, light detection, auto stop, drying, indicator light, ...)',
  sensors: 'Additional sensors (temperature, humidity, CO2, ...)',
  resetFilter: 'Filter reset button',
} as const;
export type Extra = keyof typeof EXTRAS;

export const DEVICE_TYPES = ['purifier', 'humidifier', 'dehumidifier', 'fan', 'outlet', 'switch', 'bulb', 'thermostat'] as const;

export interface ExcludeConfig {
  type: string[];
  model: string[];
  name: string[];
  namePattern: RegExp[];
  id: string[];
}

export interface Config {
  name: string;
  username: string;
  password: string;
  /** Set when credentials could not be read. */
  credentialError: string | null;
  countryCode: string;
  /** Seconds. */
  updateInterval: number;
  debug: boolean;
  apiUrl: string | undefined;
  exclude: ExcludeConfig;
  quota: { enabled: boolean; percent: number };
  extras: Partial<Record<Extra, boolean>>;
  /** Expose air quality as its own accessory (1.x layout) instead of a service on the purifier. */
  separateAirQuality: boolean;
  /** Map HomeKit "Auto" to the humidifier's auto mode, as 1.x did on most models. */
  legacyHumidifierModes: boolean;
  /** Remove accessories missing from the account for this many days. 0 keeps them forever. */
  removeMissingAfterDays: number;
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function list(v: unknown, key: string, log: Log): string[] {
  if (v === undefined || v === null) return [];
  const arr = typeof v === 'string' ? [v] : v;
  if (!Array.isArray(arr)) {
    log.warn(`Ignoring ${key}: expected a list`);
    return [];
  }
  return arr.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
}

function num(v: unknown, key: string, def: number, min: number, max: number, log: Log): number {
  if (v === undefined || v === null || v === '') return def;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) {
    log.warn(`Ignoring ${key}: expected a number. Using ${def}.`);
    return def;
  }
  const c = Math.min(max, Math.max(min, Math.round(n)));
  if (n < min || n > max) log.warn(`${key} must be between ${min} and ${max}. Using ${c}.`);
  return c;
}

function updateInterval(v: unknown, log: Log): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : NaN;
  if (n >= LEGACY_MIN_UPDATE_INTERVAL && n < MIN_UPDATE_INTERVAL) {
    log.info(`updateInterval ${n} is below the minimum of ${MIN_UPDATE_INTERVAL} seconds. Using ${MIN_UPDATE_INTERVAL}.`);
    return MIN_UPDATE_INTERVAL;
  }
  return num(v, 'updateInterval', DEFAULT_UPDATE_INTERVAL, MIN_UPDATE_INTERVAL, MAX_UPDATE_INTERVAL, log);
}

/**
 * An optional control: a boolean, or one of the choices the settings form saves.
 * The form rewrites a hand-written boolean as the text "true" or "false".
 * Leave booleans undocumented: the form reports them as invalid.
 */
function extra(v: unknown, key: string, log: Log): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'boolean') return v;
  const choice = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (choice === 'default') return undefined;
  if (choice === 'on' || choice === 'true') return true;
  if (choice === 'off' || choice === 'false') return false;
  log.warn(`Ignoring ${key}: expected "default", "on" or "off"`);
  return undefined;
}

function bool(v: unknown, key: string, log: Log): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'boolean') return v;
  log.warn(`Ignoring ${key}: expected true or false`);
  return undefined;
}

/** Read a credential. A file path wins over the inline value. */
export function credential(inline: unknown, file: unknown): string {
  const path = text(file);
  if (!path) return text(inline);
  if (!isAbsolute(path)) throw new Error('Credential file path must be absolute');
  return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
}

export function parseConfig(input: unknown, log: Log): Config {
  const raw = obj(input);
  let username = '';
  let password = '';
  let credentialError: string | null = null;
  try {
    username = credential(raw.username, raw.usernameFile).trim();
    password = credential(raw.password, raw.passwordFile);
    if (!username || !password) credentialError = 'VeSync username and password are required in the plugin configuration';
  } catch {
    credentialError = 'Unable to read the VeSync credential file';
  }

  let countryCode = text(raw.countryCode).trim().toUpperCase() || 'US';
  if (!/^[A-Z]{2}$/.test(countryCode)) {
    log.warn(`Ignoring countryCode "${countryCode}": expected a two-letter code. Using US.`);
    countryCode = 'US';
  }

  let apiUrl: string | undefined = text(raw.apiUrl).trim() || undefined;
  if (apiUrl && !/^https?:\/\/[^\s/]+/.test(apiUrl)) {
    log.warn('Ignoring apiUrl: expected an http(s) URL');
    apiUrl = undefined;
  }

  const ex = obj(raw.exclude);
  const namePattern: RegExp[] = [];
  for (const p of list(ex.namePattern, 'exclude.namePattern', log)) {
    try { namePattern.push(new RegExp(p)); } catch { log.warn(`Ignoring invalid exclude.namePattern "${p}"`); }
  }

  const q = obj(raw.quotaManagement);
  if (raw.retry !== undefined) log.info('The "retry" setting is no longer used and can be removed.');
  if (q.priorityMethods !== undefined) log.debug('quotaManagement.priorityMethods is no longer used: commands are always allowed.');

  const extras: Config['extras'] = {};
  // `extras: true` is a shorthand for tests. Leave it undocumented: the settings form erases it.
  const rawExtras = raw.extras === true ? Object.fromEntries(Object.keys(EXTRAS).filter((k) => k !== 'resetFilter').map((k) => [k, true])) : obj(raw.extras);
  for (const [k, v] of Object.entries(rawExtras)) {
    if (!Object.hasOwn(EXTRAS, k)) { log.warn(`Ignoring unknown extras.${k}`); continue; }
    const b = extra(v, `extras.${k}`, log);
    if (b !== undefined) extras[k as Extra] = b;
  }

  return {
    name: text(raw.name) || 'TSVESync',
    username, password, credentialError, countryCode, apiUrl, extras,
    updateInterval: updateInterval(raw.updateInterval, log),
    debug: bool(raw.debug, 'debug', log) ?? false,
    exclude: {
      type: list(ex.type, 'exclude.type', log).map((t) => t.toLowerCase()),
      model: list(ex.model, 'exclude.model', log),
      name: list(ex.name, 'exclude.name', log),
      namePattern,
      id: list(ex.id, 'exclude.id', log),
    },
    quota: {
      enabled: bool(q.enabled, 'quotaManagement.enabled', log) ?? true,
      percent: num(q.bufferPercentage, 'quotaManagement.bufferPercentage', 95, 50, 100, log),
    },
    separateAirQuality: bool(raw.separateAirQuality, 'separateAirQuality', log) ?? true,
    legacyHumidifierModes: bool(raw.legacyHumidifierModes, 'legacyHumidifierModes', log) ?? false,
    removeMissingAfterDays: num(raw.removeMissingAfterDays, 'removeMissingAfterDays', 0, 0, 3650, log),
  };
}

/** Daily request budget used to pace background polling. */
export const dailyQuota = (deviceCount: number, percent: number): number =>
  Math.floor(((BASE_QUOTA + QUOTA_PER_DEVICE * Math.max(0, deviceCount)) * percent) / 100);

export interface DeviceIdentity {
  cid: string;
  uuid?: string | null;
  subDeviceNo?: number | null;
  deviceName?: string;
  deviceType?: string;
  configModule?: string | null;
  productType?: string;
}

/** Seed for the accessory UUID. Matches 1.x, which only suffixed real sub-devices. */
export const deviceKey = (d: { cid: string; subDeviceNo?: number | null }): string =>
  d.subDeviceNo ? `${d.cid}_${d.subDeviceNo}` : d.cid;

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
// Aliases and plurals are tolerated. Leave them undocumented: the settings form rejects them and drops them on the next change.
const TYPE_ALIASES: Record<string, string> = { airpurifier: 'purifier', light: 'bulb', plug: 'outlet', towerfan: 'fan' };

function typeMatches(wanted: string, type: string | undefined, deviceType: string): boolean {
  if (wanted === deviceType.toLowerCase()) return true;
  if (!type) return false;
  const w = squash(wanted).replace(/e?s$/, '');
  const w2 = squash(wanted).replace(/s$/, '');
  return [w, w2, TYPE_ALIASES[w], TYPE_ALIASES[w2]].includes(squash(type));
}

const MODEL_CODES = DEVICE_MAP.flatMap((e) => e.devTypes.map(squash));
/** Product names that are also model codes, such as Core300S. Newer units of the same product use other codes. */
const NAMED_CODES = new Set(DEVICE_MAP.flatMap((e) =>
  [e.modelName, e.deviceAlias].map(squash).filter((n) => e.devTypes.some((t) => squash(t) === n))));
/** Products grouped in the device map under the name of another one. */
const OWN_NAMES: [prefix: string, name: string][] = [['luho601s', 'oasismist600s']];

function modelNames(code: string, entry: DeviceMapEntry): string[] {
  const own = OWN_NAMES.find(([prefix]) => code.startsWith(prefix));
  return own ? [own[1]] : [entry.setupEntry, entry.modelName, entry.modelDisplay, entry.deviceAlias].map(squash);
}

/** Part of a known model code. Plain words found inside one, such as "plug", do not count. */
const isModelCode = (w: string): boolean => MODEL_CODES.some((c) => (/\d/.test(w) ? c.includes(w) : c.startsWith(w)));

/**
 * A model code matches the device's own code only, because the device map groups different products
 * and regions. A product name matches every model sold under it.
 */
function modelMatches(wanted: string, deviceType: string, entry: DeviceMapEntry | null): boolean {
  if (deviceType.toLowerCase().includes(wanted.toLowerCase())) return true;
  const w = squash(wanted);
  if (w.length < 3) return false;
  const code = squash(deviceType);
  if (code.includes(w)) return true;
  if (!entry) return false;
  const names = modelNames(code, entry);
  if (isModelCode(w)) {
    // "Core 300S" names one product, not also "Core 300S MaxAQ".
    if (NAMED_CODES.has(w)) return names.includes(w);
    // Likewise "Classic" names the Classic humidifiers, not also the "Classic 42-Inch Tower Fan".
    return names.some((n) => NAMED_CODES.has(n) && n.startsWith(w));
  }
  return names.some((n) => n.includes(w));
}

/** Why a device is excluded, or null. */
export function exclusionReason(ex: ExcludeConfig, d: DeviceIdentity): string | null {
  const deviceType = d.deviceType ?? '';
  const name = (d.deviceName ?? '').trim();
  const entry = deviceType ? getDeviceConfig(deviceType, d.configModule) : null;
  const type = d.productType ?? entry?.productType;
  const t = ex.type.find((x) => typeMatches(x, type, deviceType));
  if (t) return `type ${t}`;
  const m = ex.model.find((x) => modelMatches(x, deviceType, entry));
  if (m) return `model ${m}`;
  if (name && ex.name.includes(name)) return 'name';
  const p = ex.namePattern.find((r) => r.test(name));
  if (p) return `namePattern ${p.source}`;
  if (ex.id.some((id) => id === d.cid || id === d.uuid || id === deviceKey(d))) return 'id';
  return null;
}
