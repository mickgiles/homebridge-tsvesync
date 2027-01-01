// Rebuild test/fixtures/devices.json from tsvesync's recorded pyvesync traffic.
// Usage: node scripts/sync-fixtures.mjs [path/to/tsvesync]
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const src = join(resolve(process.argv[2] ?? join(root, '../tsvesync')), 'test/fixtures/pyvesync');
const load = (f) => JSON.parse(readFileSync(join(src, f), 'utf8'));

// Must match signature() in test/helpers/cloud.ts.
const signature = (c, cid) => {
  const b = c.body ?? {};
  const op = b.payload?.method ?? (b.jsonCmd && typeof b.jsonCmd === 'object' ? Object.keys(b.jsonCmd)[0] : '');
  return `${c.method.toLowerCase()} ${c.path.replaceAll(cid, '{cid}').replace('//', '/')}${op ? ` ${op}` : ''}`;
};

const devices = load('devices.json');
const out = {};
for (const [name, d] of Object.entries(devices)) {
  out[name] = { family: d.family, className: d.className, device: d.device, details: d.details, success: d.success, status: [], replies: {} };
}

for (const family of ['purifier', 'humidifier', 'fan', 'bulb', 'outlet', 'switch', 'thermostat']) {
  const traces = load(`${family}.json`).traces.filter((t) => t.id.startsWith('synthetic::') && !/::(errors|unsupported)$/.test(t.id));
  for (const t of traces) {
    const f = out[t.setupEntry];
    if (!f) continue;
    for (const s of t.steps) {
      if (s.error || s.result === false) continue;
      for (const c of s.calls) {
        const sig = signature(c, t.device.cid);
        if (s.method === 'getDetails' || s.method === 'update') {
          if (!f.status.includes(sig)) f.status.push(sig);
          if (f.status[0] !== sig && !(sig in f.replies)) f.replies[sig] = c.response;
        } else if (!f.status.includes(sig) && !(sig in f.replies) && JSON.stringify(c.response) !== JSON.stringify(f.success)) {
          f.replies[sig] = c.response;
        }
      }
    }
  }
}

// Status fields real devices report that pyvesync's fixtures omit or misname.
const EXTRA_STATUS = {
  'LAP-B851S-WUS': { filterLifePercent: 72 },
  'LUH-A602S-WUS': { warm_level: 1, warm_enabled: true },
};
for (const [name, extra] of Object.entries(EXTRA_STATUS)) {
  const inner = out[name]?.details?.result?.result;
  if (inner) Object.assign(inner, extra);
}

// Devices tsvesync supports beyond pyvesync.
const v2 = (result) => ({ traceId: '1', code: 0, msg: null, result: { traceId: '1', code: 0, result } });
out['LDH-H251S'] = {
  family: 'dehumidifier', className: 'VeSyncDehumidifierH251S',
  device: { isOwner: true, deviceStatus: 'on', connectionStatus: 'online', connectionType: 'wifi', configModule: 'ConfigModule', deviceRegion: 'US',
    deviceName: 'LDH-H251S-NAME', type: 'wifi-air', cid: 'LDH-H251S-CID', uuid: 'LDH-H251S-UUID', macID: 'LDH-H251S-MACID', deviceType: 'LDH-H251S-WUS' },
  details: v2({ powerSwitch: 1, humidity: 55, targetHumidity: 45, workState: 'dehumidification', workMode: 'auto', fanSpeedLevel: 2,
    manualSpeedLevel: 1, tankInPlace: 1, screenSwitch: 1, screenState: 1, errorCodes: [], filterLifePercent: 80, childLockSwitch: 0 }),
  success: v2({}),
  status: ['post /cloud/v2/deviceManaged/bypassV2 getDeHumidifierStatus'],
  replies: {},
};

const body = Object.entries(out).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',\n');
writeFileSync(join(root, 'test/fixtures/devices.json'), `{\n${body}\n}\n`);
console.log(`Wrote ${Object.keys(out).length} device fixtures`);
