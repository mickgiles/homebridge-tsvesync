#!/usr/bin/env node
// Generate docs/DEVICES.md by building the plugin's accessories for every supported model.
// Each model runs on its real tsvesync driver, fed with the sample status in test/fixtures/devices.json.
//
// Usage: npm run build && node scripts/gen-docs.mjs [--check]
//   --check  exit with 1 if docs/DEVICES.md is out of date, without writing it
// HOMEBRIDGE_ROOT selects another Homebridge install; the default is node_modules/homebridge.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const OUTPUT = 'docs/DEVICES.md';
const target = join(root, OUTPUT);
const REGENERATE = 'npm run build && node scripts/gen-docs.mjs';

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

const flags = new Set(process.argv.slice(2));
for (const f of flags) if (f !== '--check') fail(`Unknown option ${f}\nUsage: node scripts/gen-docs.mjs [--check]`, 2);
if (!existsSync(join(root, 'dist/accessories/index.js'))) fail('The plugin is not built. Run: npm run build');

const req = createRequire(join(root, 'package.json'));
const lib = req('tsvesync');
const { accessoriesFor } = req('./dist/accessories/index.js');
const { DEVICE_TYPES, EXTRAS, parseConfig } = req('./dist/config.js');
const { DeviceLink } = req('./dist/link.js');
const { silentLog } = req('./dist/util/log.js');
const { sliderNotches, notchToPercent } = req('./dist/accessories/purifier-slider.js');
const fixtures = JSON.parse(readFileSync(join(root, 'test/fixtures/devices.json'), 'utf8'));

// Load Homebridge internals by path, as the tests do, so this works on Homebridge 1.x and 2.x.
const hbRoot = resolve(process.env.HOMEBRIDGE_ROOT ?? join(root, 'node_modules/homebridge'));
const hbDir = existsSync(join(hbRoot, 'dist/api.js')) ? join(hbRoot, 'dist') : join(hbRoot, 'lib');
if (!existsSync(join(hbDir, 'api.js'))) fail(`Homebridge not found in ${hbRoot}. Run: npm install`);
const hb = createRequire(join(hbDir, 'index.js'));
const { HomebridgeAPI } = hb(join(hbDir, 'api.js'));
const { PlatformAccessory } = hb(join(hbDir, 'platformAccessory.js'));
const hap = new HomebridgeAPI().hap;

const FAMILIES = [
  ['purifier', 'Air purifiers'], ['humidifier', 'Humidifiers'], ['dehumidifier', 'Dehumidifiers'], ['fan', 'Fans'],
  ['thermostat', 'Thermostats'], ['outlet', 'Outlets and plugs'], ['switch', 'Wall switches'], ['bulb', 'Bulbs'],
  ['air fryer', 'Air fryers'],
];
const familyTitle = (type) => FAMILIES.find(([t]) => t === type)?.[1] ?? capitalize(type);

// ---- formatting ----

function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
const title = (s) => words(s).replace(/\b\w/g, (c) => c.toUpperCase());
const sentence = (s) => capitalize(words(s).toLowerCase());
const cell = (s) => String(s).replace(/\|/g, '\\|');
const code = (s) => `\`${s}\``;
const row = (...cells) => `| ${cells.map(cell).join(' | ')} |`;
const table = (head, rows) => [row(...head), row(...head.map(() => '---')), ...rows.map((r) => row(...r)), ''];
const anchor = (s) => s.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');
const list = (items, last = 'and') => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}`);
const sorted = (levels) => [...(levels ?? [])].sort((a, b) => a - b);

function span(levels) {
  const l = sorted(levels);
  if (l.length < 2) return l.join('');
  return l.every((v, i) => i === 0 || v === l[i - 1] + 1) ? `${l[0]}–${l.at(-1)}` : l.join(', ');
}

/** Products the device map lists under another product's name. */
const GROUPED = [['LUH-O601S', 'OasisMist 600S']];

function productName(e) {
  const name = (e.deviceAlias || e.modelName || e.setupEntry).replace(/\bOasismist\b/g, 'OasisMist').replace(/ Series$/, '');
  return [name, ...GROUPED.filter(([prefix]) => e.devTypes.some((c) => c.startsWith(prefix))).map(([, n]) => n)].join(' / ');
}

// ---- building accessories ----

const isDict = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Must match signature() in test/helpers/cloud.ts. */
function signature(method, path, body, cid) {
  const b = body ?? {};
  const op = b.payload?.method ?? (isDict(b.jsonCmd) ? Object.keys(b.jsonCmd)[0] : '');
  return `${method.toLowerCase()} ${path.replaceAll(cid, '{cid}').replace('//', '/')}${op ? ` ${op}` : ''}`;
}

function createDriver(fx, raw) {
  const manager = {
    token: 'docs', accountId: 'docs', countryCode: 'US', currentRegion: 'US', timeZone: 'UTC', terminalId: 'docs',
    phoneBrand: 'homebridge-tsvesync', logger: lib.silentLogger,
    async callApi(path, method, body) {
      const sig = signature(method, path, body, raw.cid);
      const reply = sig === fx.status[0] ? fx.details : sig in fx.replies ? fx.replies[sig] : fx.success;
      return [isDict(reply) ? structuredClone(reply) : null, 200];
    },
  };
  return lib.createDevice(structuredClone(raw), manager);
}

async function connect(entry, fx, overrides = {}) {
  const raw = { ...fx.device, deviceName: 'Device', connectionStatus: 'online', ...overrides };
  const device = createDriver(fx, raw);
  if (!device) fail(`${entry.setupEntry}: tsvesync has no driver for ${raw.deviceType}`);
  const link = new DeviceLink(device, silentLog);
  if (!(await link.poll(true))) fail(`${entry.setupEntry}: the sample status in test/fixtures/devices.json was rejected. Run: npm run sync:fixtures`);
  return { device, link };
}

const config = (raw = {}) => parseConfig({ username: 'docs@example.com', password: 'docs', ...raw }, silentLog);

/** Names of the standard HAP types by UUID, which are the same on every Homebridge version. */
function namesByUuid(types) {
  const out = new Map();
  for (const name of Object.keys(types)) {
    const uuid = types[name]?.UUID;
    if (typeof uuid === 'string' && !out.has(uuid.toUpperCase())) out.set(uuid.toUpperCase(), name);
  }
  return out;
}
const SERVICE_NAMES = namesByUuid(hap.Service);
const CHAR_NAMES = namesByUuid(hap.Characteristic);
const typeName = (names, o) => names.get(o.UUID.toUpperCase()) ?? o.displayName;

/** Build every accessory of a device and describe its services. `inspect` may read values before disposal. */
async function build({ device, link }, raw = {}, inspect = null) {
  const cfg = config(raw);
  const host = { hap, config: cfg, persist() {}, writeWindowMs: 0 };
  const services = [];
  for (const spec of accessoriesFor(device, hap, cfg)) {
    const accessory = new PlatformAccessory(spec.name, spec.uuid, spec.category);
    const handler = spec.create(host, accessory, link);
    try {
      await handler.afterPoll();
      link.refresh();
      for (const svc of accessory.services) {
        if (svc.UUID === hap.Service.AccessoryInformation.UUID) continue;
        const type = typeName(SERVICE_NAMES, svc);
        const chars = svc.characteristics
          .filter((c) => c.UUID !== hap.Characteristic.Name.UUID && c.UUID !== hap.Characteristic.ConfiguredName?.UUID)
          .map((c) => ({ name: typeName(CHAR_NAMES, c), props: { ...c.props }, char: c }));
        const s = { key: `${spec.suffix}/${type}/${svc.subtype ?? ''}`, suffix: spec.suffix, type, name: svc.displayName,
          subtype: svc.subtype ?? '', primary: Boolean(svc.isPrimaryService), chars };
        if (inspect) await inspect(device, s);
        services.push(s);
      }
    } finally {
      handler.dispose();
    }
  }
  return services;
}

const find = (s, name) => s.chars.find((c) => c.name === name);

/** Read a characteristic while some driver state is temporarily changed. */
async function readWith(device, c, patch) {
  const saved = Object.fromEntries(Object.keys(patch).map((k) => [k, device.state[k]]));
  Object.assign(device.state, patch);
  try {
    return await c.char.handleGetRequest();
  } catch {
    return null;
  } finally {
    Object.assign(device.state, saved);
  }
}

/** Learn what the accessory does with values the characteristics alone do not show. */
async function inspect(device, s) {
  s.facts = {};
  const target = find(s, 'TargetHumidifierDehumidifierState');
  if (target && device.productType === 'humidifier') {
    const modes = [...new Set([...(device.targetModes ?? []), ...Object.keys(device.mistModes ?? {})])];
    const map = new Map();
    for (const mode of modes) {
      const v = await readWith(device, target, { mode, deviceStatus: 'on' });
      if (v !== null) map.set(v, [...(map.get(v) ?? []), mode]);
    }
    s.facts.modes = map;
  }
  const filter = find(s, 'FilterChangeIndication');
  if (filter) {
    const field = s.subtype === 'carbon-filter' ? 'carbonFilterLife' : 'filterLife';
    const alerts = async (life) => (await readWith(device, filter, { [field]: life })) === 1;
    for (let life = 100; life >= 0; life--) {
      if (await alerts(life)) { s.facts.filterAlert = life; break; }
    }
  }
}

// ---- describing controls ----

const HIDDEN = new Set(['CurrentAirPurifierState', 'CurrentHumidifierDehumidifierState', 'CurrentFanState', 'CurrentHeatingCoolingState',
  'OutletInUse', 'Saturation', 'CoolingThresholdTemperature', 'TemperatureDisplayUnits', 'RemainingDuration', 'FilterChangeIndication', 'CarbonDioxideDetected']);

const LABELS = {
  Active: 'Power', On: 'Power', LockPhysicalControls: 'Child lock',
  CurrentRelativeHumidity: 'Current humidity', CurrentTemperature: 'Current temperature', WaterLevel: 'Water level',
  AirQuality: 'Air quality', PM2_5Density: 'PM2.5', PM10Density: 'PM10', Brightness: 'Brightness', Hue: 'Color',
  SwingMode: 'Oscillation', RotationDirection: 'Oscillation on the legacy direction control', FilterLifeLevel: 'Filter life',
  ResetFilterIndication: 'Filter reset', CarbonDioxideLevel: 'CO2',
};

const ENERGY = { Consumption: 'power', 'Total Consumption': 'total energy', Voltage: 'voltage', 'Electric Current': 'current' };
const HUMIDIFIER_STATES = { 0: 'Auto', 1: 'Humidify', 2: 'Dehumidify' };
const THERMOSTAT_MODES = { 0: 'Off', 1: 'Heat', 2: 'Cool', 3: 'Auto' };

const kelvin = (mired) => Math.round(1e6 / mired / 100) * 100;

function purifierSlider(device) {
  const notches = sliderNotches(device.modes, device.fanLevels);
  const at = (i) => `${notchToPercent(i + 1, notches.length)}%`;
  const parts = [];
  const manual = notches.map((n, i) => ({ ...n, i })).filter((n) => n.mode === 'manual');
  notches.forEach((n, i) => {
    if (n.mode !== 'manual') parts.push(`${title(n.mode)} ${at(i)}`);
    else if (n.level === manual[0].level) {
      const end = manual.at(-1);
      parts.push(manual.length > 1 ? `levels ${span(manual.map((m) => m.level))} at ${at(i)}–${at(end.i)}` : `level ${n.level} at ${at(i)}`);
    }
  });
  return `Speed: ${parts.join(', ')}`;
}

function thermostatRange(device, props) {
  const { CELSIUS, FAHRENHEIT } = lib.TemperatureUnits;
  const saved = device.state.temperatureUnit;
  const rangeIn = (unit) => {
    device.state.temperatureUnit = unit;
    const { min, max } = device.temperatureRangeCelsius ?? { min: props.minValue, max: props.maxValue };
    return [min, max].map((c) => Math.round((unit === FAHRENHEIT ? lib.toFahrenheit(c, CELSIUS) : c) * 10) / 10).join('–');
  };
  try {
    return `${rangeIn(FAHRENHEIT)} °F or ${rangeIn(CELSIUS)} °C`;
  } finally {
    device.state.temperatureUnit = saved;
  }
}

function describeChar(device, s, c) {
  const { name, props } = c;
  if (HIDDEN.has(name)) return null;
  const type = device.productType;
  switch (name) {
    case 'TargetAirPurifierState':
      return props.validValues?.includes(1) ? 'Auto and Manual modes' : 'Manual mode only';
    case 'TargetHumidifierDehumidifierState': {
      if (!s.facts?.modes?.size) return null;
      // Some models, such as the LV600S, call their target mode "humidity" on the device.
      const label = (m) => title(m === 'auto' && device.mistModes?.[m] === 'humidity' ? 'humidity' : m);
      return [...s.facts.modes].sort(([a], [b]) => b - a)
        .map(([v, modes]) => `HomeKit ${HUMIDIFIER_STATES[v] ?? v}: ${list(modes.map(label), 'or')} mode`).join('\n');
    }
    case 'RelativeHumidityHumidifierThreshold':
    case 'RelativeHumidityDehumidifierThreshold': {
      const [min, max] = device.targetMinmax ?? [props.minValue, props.maxValue];
      return `Target humidity ${min}–${max}%`;
    }
    case 'RotationSpeed':
      if (type === 'purifier') return purifierSlider(device);
      if (type === 'humidifier') {
        const keep = device.mistAdjustableInTargetMode ? ' (adjustable while following a target)' : '';
        return `Mist levels ${span(device.mistLevels)}${keep}`;
      }
      return device.fanLevels?.length ? `Speed levels ${span(device.fanLevels)}` : 'Speed';
    case 'SwingMode':
      return device.supports('horizontalOscillation') ? 'Horizontal oscillation' : LABELS.SwingMode;
    case 'ColorTemperature':
      return props.minValue === props.maxValue ? 'Fixed white mode' : `Color temperature ${kelvin(props.maxValue)}–${kelvin(props.minValue)} K`;
    case 'TargetHeatingCoolingState':
      return `Modes: ${(props.validValues ?? [0, 1, 2, 3]).map((v) => THERMOSTAT_MODES[v] ?? v).join(', ')}`;
    case 'TargetTemperature':
      return `Target temperature ${thermostatRange(device, props)}`;
    case 'HeatingThresholdTemperature':
      return 'Heat and cool thresholds in Auto';
    default:
      return LABELS[name] ?? sentence(name);
  }
}

/** Controls for a set of characteristics, with energy readings folded into one entry. */
function describeChars(device, s, chars) {
  const out = [];
  const energy = [];
  for (const c of chars) {
    if (s.type === 'Outlet' && ENERGY[c.name]) { energy.push(ENERGY[c.name]); continue; }
    const label = describeChar(device, s, c);
    if (label) out.push(label);
  }
  if (energy.length) out.push(`Energy readings (${energy.join(', ')})`);
  return out;
}

function describeService(device, s) {
  const has = (n) => Boolean(find(s, n));
  switch (s.type) {
    case 'Switch': return s.name;
    case 'FilterMaintenance': return `${sentence(s.name)} life${has('ResetFilterIndication') ? ' and reset' : ''}`;
    case 'TemperatureSensor': return 'Temperature sensor';
    case 'HumiditySensor': return 'Humidity sensor';
    case 'CarbonDioxideSensor': return 'CO2 sensor';
    case 'Lightbulb': {
      const b = find(s, 'Brightness');
      const dim = !b ? '' : b.props.minStep === 50 ? 'dimmable in two steps' : 'dimmable';
      const traits = [has('Hue') ? 'color' : '', dim].filter(Boolean);
      return traits.length ? `${s.name} (${traits.join(', ')})` : s.name;
    }
    case 'Fanv2':
      if (s.subtype === 'warm-mist') return `${s.name} (levels ${span((device.warmMistLevels ?? []).filter((l) => l > 0))})`;
      break;
    default: break;
  }
  const inner = describeChars(device, s, s.chars);
  return inner.length ? `${s.name} (${inner.join(', ')})` : s.name;
}

/** Controls in `a` that `b` lacks. */
function added(device, a, b) {
  const out = [];
  for (const s of a) {
    const other = b.find((o) => o.key === s.key);
    if (!other) {
      out.push(...(s.primary ? describeChars(device, s, s.chars) : [describeService(device, s)]));
      continue;
    }
    const extra = s.chars.filter((c) => !find(other, c.name));
    if (extra.length) out.push(...describeChars(device, s, extra));
  }
  return out;
}

// ---- per model ----

const KEYS = Object.keys(EXTRAS);
const ALL_ON = Object.fromEntries(KEYS.map((k) => [k, true]));

async function describeModel(conn) {
  const { device } = conn;
  const base = await build(conn, {}, inspect);
  const optional = new Map(); // default control -> extras key
  const optIn = [];
  const defaults = [];
  for (const key of KEYS) {
    const off = added(device, base, await build(conn, { extras: { [key]: false } }, inspect));
    const on = added(device, await build(conn, { extras: { [key]: true } }, inspect), base);
    for (const label of off) optional.set(label, key);
    if (off.length) defaults.push(key);
    if (on.length) optIn.push({ key, labels: on });
  }
  // Controls governed by the same extras key are listed together under that key.
  const tag = (labels) => {
    const out = [];
    const groups = new Map();
    for (const label of labels) {
      const key = optional.get(label);
      if (!key) { out.push(label); continue; }
      if (!groups.has(key)) { groups.set(key, { at: out.length, labels: [] }); out.push(''); }
      groups.get(key).labels.push(label);
    }
    for (const [key, g] of groups) out[g.at] = `${g.labels.join(' + ')} [${code(key)}]`;
    return out;
  };

  const lines = [];
  const secondary = [];
  const separate = [];
  for (const s of base) {
    const labels = s.primary ? describeChars(device, s, s.chars) : [describeService(device, s)];
    (s.suffix ? separate : s.primary ? lines : secondary).push(...labels);
  }

  // What changes when air quality moves onto the purifier.
  let embedded = null;
  if (separate.length) {
    const flat = (services) => services.flatMap((s) => (s.primary || s.type === 'AirQualitySensor'
      ? describeChars(device, s, s.chars) : [describeService(device, s)]));
    const moved = flat(await build(conn, { separateAirQuality: false }, inspect));
    const movedAll = flat(await build(conn, { separateAirQuality: false, extras: ALL_ON }, inspect));
    const dropped = flat(base).filter((l) => !moved.includes(l));
    embedded = { dropped, recoverable: dropped.filter((l) => movedAll.includes(l) && optional.has(l)).map((l) => optional.get(l)) };
  }

  return {
    primary: base.find((s) => s.primary && !s.suffix)?.type,
    lines: tag(lines), secondary: tag(secondary), separate: tag(separate), optIn, defaults, embedded,
    filterAlerts: base.map((s) => s.facts.filterAlert).filter((v) => v !== undefined),
  };
}

/** A cheap summary of a device's controls, to spot variants of one entry that behave differently. */
async function fingerprint(conn) {
  const all = await build(conn, { extras: ALL_ON }, inspect);
  return JSON.stringify(all.map((s) => [s.key, s.primary ? describeChars(conn.device, s, s.chars) : describeService(conn.device, s), s.chars.map((c) => c.name)]));
}

async function survey(entry) {
  const fx = fixtures[entry.setupEntry];
  const codes = entry.devTypes.length ? entry.devTypes : entry.configModules;
  const sample = fx ?? {
    device: { deviceType: entry.devTypes[0] ?? entry.setupEntry, configModule: entry.configModules[0] ?? '', cid: 'docs', uuid: 'docs', deviceName: 'Device' },
    details: null, success: null, status: [], replies: {},
  };
  const exposed = DEVICE_TYPES.includes(entry.productType);
  let probe = null;
  try { probe = createDriver(sample, sample.device); } catch (e) { if (exposed) throw e; }
  if (!probe && exposed) fail(`${entry.setupEntry}: tsvesync has no driver for ${sample.device.deviceType}`);
  if (!probe || !accessoriesFor(probe, hap, config()).length) return { entry, unsupported: true, codes };
  if (!fx) fail(`No fixture for ${entry.setupEntry} in test/fixtures/devices.json. Run: npm run sync:fixtures`);

  const variants = new Map();
  const known = new Map();
  const groups = entry.devTypes.length ? entry.devTypes.map((c) => [c, { deviceType: c }]) : [[null, {}]];
  for (const [c, overrides] of groups) {
    const conn = await connect(entry, fx, overrides);
    try {
      const print = groups.length > 1 ? await fingerprint(conn) : '';
      let key = known.get(print);
      if (!key) {
        const model = await describeModel(conn);
        if (conn.device.subDeviceNo > 0) await markFirstSocket(entry, fx, overrides, conn, model);
        key = JSON.stringify(model);
        if (!variants.has(key)) variants.set(key, { ...model, codes: [] });
        known.set(print, key);
      }
      variants.get(key).codes.push(...(c === null ? codes : [c]));
    } finally {
      conn.link.close();
    }
  }
  // Some devices are recognized by their config module as well.
  if (entry.devTypes.length && entry.configModules.length) variants.values().next().value.codes.push(...entry.configModules);
  return { entry, unsupported: false, variants: [...variants.values()] };
}

/** On plugs with several sockets, mark what only the first socket shows. */
async function markFirstSocket(entry, fx, overrides, conn, model) {
  const other = await connect(entry, fx, { ...overrides, subDeviceNo: conn.device.subDeviceNo + 1 });
  try {
    const only = added(conn.device, await build(conn, { extras: ALL_ON }, inspect), await build(other, { extras: ALL_ON }, inspect));
    const mark = (l) => {
      const hit = only.find((o) => l === o || l.startsWith(`${o} (`));
      return hit ? `${hit} on the first socket only${l.slice(hit.length)}` : l;
    };
    model.multiSocket = true;
    model.lines = model.lines.map(mark);
    model.secondary = model.secondary.map(mark);
    for (const o of model.optIn) o.labels = o.labels.map(mark);
  } finally {
    other.link.close();
  }
}

// ---- document ----

const SERVICE_LABELS = {
  AirPurifier: 'Air Purifier', HumidifierDehumidifier: 'Humidifier/Dehumidifier', Fanv2: 'Fan', Thermostat: 'Thermostat',
  Outlet: 'Outlet', Switch: 'Switch', Lightbulb: 'Lightbulb',
};

const serviceLabel = (s) => SERVICE_LABELS[s] ?? words(s);

function familyNotes(type, models) {
  const notes = [];
  const services = [...new Set(models.map((m) => m.primary))].map(serviceLabel);
  const article = (w) => (/^[AEIOU]/.test(w) ? 'an' : 'a');
  notes.push(services.length === 1
    ? `Each device appears in HomeKit as ${article(services[0])} ${services[0]} service.`
    : 'The HomeKit service used for each device is shown under its name.');
  if (type === 'purifier') {
    notes.push('The speed slider is divided into equal steps, and 0% turns the purifier off.');
    const moved = models.filter((m) => m.embedded);
    if (moved.length) {
      notes.push('Air quality readings appear in a separate accessory named after the purifier, with "Air Quality" added. '
        + `Set ${code('separateAirQuality')} to ${code('false')} to put them on the purifier accessory.`);
      const dropped = [...new Set(moved.flatMap((m) => m.embedded.dropped))];
      const keys = [...new Set(moved.flatMap((m) => m.embedded.recoverable))];
      if (dropped.length) {
        notes.push(`In that layout the ${list(dropped.map((d) => d.replace(/^[A-Z][a-z]/, (x) => x.toLowerCase())))} ${dropped.length > 1 ? 'are' : 'is'} off by default`
          + (keys.length ? `; turn on ${list(keys.map((k) => code(`extras.${k}`)))} to keep ${dropped.length > 1 ? 'them' : 'it'}.` : '.'));
      }
    }
  }
  if (type === 'humidifier') {
    notes.push(`"HomeKit Humidify" and "HomeKit Auto" list the device modes behind each choice in HomeKit. Set ${code('legacyHumidifierModes')} to ${code('true')} to swap the two.`);
    notes.push('The humidity slider in HomeKit spans 0–100%, and the plugin limits each change to the range listed here.');
  }
  if (type === 'dehumidifier') notes.push('The humidity slider in HomeKit spans 0–100%, and the plugin limits each change to the range listed here.');
  if (type === 'thermostat') notes.push('The modes offered depend on the heating and cooling system the thermostat reports.');
  const alerts = [...new Set(models.flatMap((m) => m.filterAlerts))];
  if (alerts.length === 1) notes.push(`The change-filter alert appears when filter life is ${alerts[0]}% or lower.`);
  if (type === 'outlet') notes.push('Each outlet also reports whether it is in use.');
  if (models.some((m) => m.multiSocket)) notes.push('On plugs with more than one socket, each socket is its own accessory.');
  if (models.some((m) => m.optIn.some((o) => o.key === 'energy'))) {
    notes.push('Energy readings use Eve-compatible characteristics and appear once the outlet reports them, so the readings you see can differ from this list.');
  }
  return notes.length > 2 ? notes.map((n) => `- ${n}`).join('\n') : notes.join(' ');
}

function defaultCell(m) {
  // Short descriptions share a line; longer ones get their own.
  const all = m.lines.flatMap((l) => l.split('\n'));
  const short = all.filter((l) => !l.includes(':'));
  const out = [...(short.length ? [short.join(', ')] : []), ...all.filter((l) => l.includes(':'))];
  if (m.secondary.length) out.push(m.secondary.join(', '));
  if (m.separate.length) out.push(`Separate accessory: ${m.separate.join(', ')}`);
  return out.join('<br>');
}

const optInCell = (m) => (m.optIn.length ? m.optIn.map((o) => `${code(o.key)}: ${o.labels.join(', ')}`).join('<br>') : 'None');

function summarize(families, pick) {
  const out = [];
  for (const { title: name, models } of families) {
    const hits = models.filter(pick);
    if (!hits.length) continue;
    const names = [...new Set(hits.map((m) => m.name))];
    out.push(hits.length === models.length ? name : `${name} (${names.length <= 2 ? names.join(', ') : 'some models'})`);
  }
  return out.length ? out.join('; ') : 'None';
}

function variantNote() {
  const sample = FAMILIES.filter(([t]) => DEVICE_TYPES.includes(t))
    .flatMap(([t]) => lib.DEVICE_MAP.filter((e) => e.productType === t))
    .flatMap((e) => e.devTypes.map((c) => [e, c.split('-')]))
    .find(([e, parts]) => parts.length === 3 && lib.getDeviceConfig(`${parts[0]}-${parts[1]}-ZZZ`) === e);
  const example = sample ? `, for example ${code(`${sample[1][0]}-${sample[1][1]}-*`)}` : '';
  return `An unlisted regional variant of a listed model is also supported when its code matches up to the last dash${example}. `
    + 'Other unlisted models are skipped.';
}

async function generate() {
  const results = [];
  for (const entry of lib.DEVICE_MAP) results.push(await survey(entry));

  const types = [...new Set([...FAMILIES.map(([t]) => t), ...results.map((r) => r.entry.productType)])];
  const families = types.map((type) => ({
    type, title: familyTitle(type),
    models: results.filter((r) => !r.unsupported && r.entry.productType === type)
      .flatMap((r) => r.variants.map((v) => ({ ...v, name: productName(r.entry) }))),
  })).filter((f) => f.models.length);
  const unsupported = results.filter((r) => r.unsupported);

  const lines = [
    '# Supported devices', '',
    '<!-- Generated by scripts/gen-docs.mjs. Do not edit. -->', '',
    'This list shows the HomeKit controls that homebridge-tsvesync creates for each supported model. '
      + `It is generated from the plugin and tsvesync, which is based on pyvesync ${lib.PYVESYNC_VERSION}. `
      + 'The [README](../README.md) explains how the controls behave.', '',
    '- **Default controls** appear without any configuration. Controls followed by a key in brackets, such as '
      + `[${code('display')}], can be hidden by setting that key to ${code('"off"')} under ${code('extras')}.`,
    `- **Opt-in controls** appear when you set the given key to ${code('"on"')} under ${code('extras')}.`,
    `- ${variantNote()}`, '',
    ['Optional controls', ...families.map((f) => f.title), ...(unsupported.length ? ['Not supported in HomeKit'] : [])]
      .map((t) => `[${t}](#${anchor(t)})`).join(' · '), '',
  ];

  lines.push('## Optional controls', '',
    `Each key under ${code('extras')} applies to every device and takes ${code('"on"')}, ${code('"off"')} or ${code('"default"')}. Leaving a key out keeps the default for each device.`, '');
  lines.push(...table(['Key', 'Controls', 'On by default', 'Available as opt-in'], KEYS.map((k) => [
    code(k), EXTRAS[k], summarize(families, (m) => m.defaults.includes(k)), summarize(families, (m) => m.optIn.some((o) => o.key === k)),
  ])));

  for (const f of families) {
    lines.push(`## ${f.title}`, '', familyNotes(f.type, f.models), '');
    const mixed = new Set(f.models.map((m) => m.primary)).size > 1;
    lines.push(...table(['Model', 'Model codes', 'Default controls', 'Opt-in controls'], f.models.map((m) => [
      `**${m.name}**${mixed ? `<br>${serviceLabel(m.primary)} service` : ''}`, m.codes.map(code).join(', '), defaultCell(m), optInCell(m),
    ])));
  }

  if (unsupported.length) {
    const kinds = [...new Set(unsupported.map((r) => r.entry.productType))];
    lines.push('## Not supported in HomeKit', '',
      `tsvesync can control these devices, but the plugin has no HomeKit accessory for ${list(kinds.map((k) => familyTitle(k).toLowerCase()), 'or')}. `
        + 'They are skipped and noted in the Homebridge log.', '');
    const merged = new Map();
    for (const r of unsupported) {
      const name = r.entry.modelName || productName(r.entry);
      merged.set(name, [...(merged.get(name) ?? []), ...r.codes]);
    }
    lines.push(...table(['Model', 'Model codes'], [...merged].map(([name, codes]) => [name, codes.map(code).join(', ')])));
  }
  return lines.join('\n');
}

const text = await generate();
if (flags.has('--check')) {
  const current = existsSync(target) ? readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : null;
  if (current !== text) {
    if (current !== null) {
      const a = current.split('\n');
      const b = text.split('\n');
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      console.error(`First difference at line ${i + 1}:\n- ${a[i] ?? '(end of file)'}\n+ ${b[i] ?? '(end of file)'}`);
    }
    fail(`${OUTPUT} is ${current === null ? 'missing' : 'out of date'}. Run: ${REGENERATE}`);
  }
  console.log(`${OUTPUT} is up to date`);
} else {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  console.log(`Wrote ${OUTPUT}`);
}
process.exit(0);
