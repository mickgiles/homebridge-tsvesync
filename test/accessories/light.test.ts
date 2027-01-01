import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Color, hsvToRgb } from 'tsvesync';
import { LightAccessory } from '../../src/accessories/light';
import { FIXED_WHITE_MIRED, TintMemory, miredToPercent, percentToMired } from '../../src/accessories/light-color';
import {
  C, CODES, type Call, type CloudDevice, type Controller, FIXTURES, type Json, type MountOptions, type Mounted, S,
  hap, models, mount, newAccessory, rejectsHap, serialize, tick,
} from '../helpers/harness';

const V1 = '/cloud/v1/deviceManaged/';
const ALL = { extras: true };
const SETTINGS = { extras: { settings: true } };
const LIGHTS = [...models('bulb'), ...models('switch').filter((m) => FIXTURES[m].className === 'VeSyncDimmerSwitch')];

/** Set the power state the cloud reports. */
function cloudPower(cloud: CloudDevice, on: boolean): void {
  const s = cloud.status;
  const word = on ? 'on' : 'off';
  if (s.light) s.light.action = word;
  else if ('enabled' in s) s.enabled = word;
  else if ('action' in s) s.action = word;
  else s.deviceStatus = word;
}

/** The Valceno answers every command with its full status, so keep its simulated power current. */
function stateful(cloud: CloudDevice): void {
  if (!('enabled' in cloud.status)) return;
  cloud.handler = (call) => {
    if (call.op === 'setSwitch' && cloud.failCommands === null) cloudPower(cloud, call.data.enabled);
    return undefined;
  };
}

function open(model: string, opts: MountOptions & { off?: boolean } = {}): Promise<Mounted> {
  const { off, prepare, ...rest } = opts;
  return mount(model, { ...rest, prepare: (c) => { stateful(c); if (off) cloudPower(c, false); prepare?.(c); } });
}

const cw = (light: Json) => ({ light: { action: 'on', brightness: 100, colorTempe: 100, ...light } });

/** Summarize a command as 'on', 'off', 'level N' or the raw op. */
function summary(c: Call): string {
  const d = c.data ?? {};
  if (c.op === 'setSwitch') return d.enabled ? 'on' : 'off';
  if (/PowerSwitchCtl$/.test(c.op)) return d.status;
  if (c.op === 'light' && d.brightness === undefined) return d.action;
  if (/smartBulbBrightnessCtl$/.test(c.op)) return `level ${d.brightNess}`;
  if (/dimmerBrightnessCtl$/.test(c.op)) return `level ${d.brightness}`;
  if (c.op === 'light') return `level ${d.brightness}`;
  if (c.op === 'setLightStatusV2' && d.brightness !== '' && d.colorMode !== 'hsv') return `level ${d.brightness}`;
  if (c.op === 'setLightStatus') return `level ${d.colorMode === 'white' ? d.brightness : new Color({ red: d.red, green: d.green, blue: d.blue }).hsv.value}`;
  return c.op;
}
const sent = (m: Mounted) => m.cloud.commands.map(summary);

function watchPolls(m: Mounted): number[] {
  const polls: number[] = [];
  m.link.pollLater = (ms) => { polls.push(ms); };
  return polls;
}

const snapshot = (m: Mounted) => JSON.stringify({ ...m.state.toJSON(), lastUpdateTs: 0 });
const tintOf = async (m: Controller, svc?: string) => [await m.get('Hue', svc), await m.get('Saturation', svc)];
/** Hue and saturation HomeKit shows for a white temperature. */
const whiteAt = (mired: number) => { const t = hap.ColorUtils.colorTemperatureToHueAndSaturation(mired); return [t.hue, t.saturation]; };
const rgbOf = (d: Json) => ({ red: d.red, green: d.green, blue: d.blue });
const layout = (m: Controller) => m.services.map((s) => `${s.constructor.name}:${s.subtype ?? ''}[${s.characteristics.map((c) => c.UUID).sort().join()}]`).join(' ');

async function exercise(m: Mounted): Promise<void> {
  for (const svc of m.services) {
    for (const c of svc.characteristics) {
      const perms = c.props.perms as string[];
      if (perms.includes('pr')) assert.notEqual(await c.handleGetRequest(), null, c.displayName);
    }
    for (const c of svc.characteristics) {
      if (!(c.props.perms as string[]).includes('pw')) continue;
      if (c.props.format === 'bool') {
        const now = Boolean(await c.handleGetRequest());
        await m.set(c.UUID, !now, svc);
        assert.equal(await c.handleGetRequest(), !now);
        await m.set(c.UUID, true, svc);
        assert.equal(await c.handleGetRequest(), true);
      } else {
        const { minValue = 0, maxValue = 100 } = c.props;
        const v = Math.round(minValue + (maxValue - minValue) * 0.4);
        await m.set(c.UUID, v, svc);
        assert.ok(Math.abs(Number(await c.handleGetRequest()) - v) <= 2, `${c.displayName} kept ${v}`);
      }
    }
  }
}

describe('LightAccessory on every model', () => {
  test('covers bulbs and dimmers', () => assert.ok(LIGHTS.includes('ESWD16') && LIGHTS.includes('ESL100')));

  for (const model of LIGHTS) {
    for (const [label, config] of [['default', {}], ['all extras', ALL]] as const) {
      test(`${model} works with ${label} layout`, async () => {
        const m = await open(model, { config });
        const d = m.device;
        assert.ok(m.handler instanceof LightAccessory);
        assert.equal(m.primary.UUID, S.Lightbulb.UUID);
        assert.ok(m.primary.isPrimaryService);
        assert.ok(!m.primary.subtype);
        assert.equal(m.has('Brightness'), d.supports('brightness'));
        assert.equal(m.has('ColorTemperature'), d.supports('colorTemp') || d.supports('color'));
        assert.equal(m.has('Hue'), d.supports('color'));
        assert.equal(m.has('Saturation'), d.supports('color'));
        const extras = label !== 'default';
        assert.equal(!!m.find('timer'), extras && d.supports('timer'));
        assert.equal(!!m.find('indicator-light'), extras && d.supports('indicatorLight'));
        assert.equal(!!m.find('backlight'), extras && d.supports('backlightColor'));
        if (!extras) assert.equal(m.describe(), 'Lightbulb');
        await exercise(m);
        const r = await m.remount();
        assert.equal(layout(r), layout(m));
      });
    }

    test(`${model} power and brightness`, async () => {
      const m = await open(model);
      assert.equal(await m.get('On'), true);
      await m.set('On', false);
      assert.deepEqual(sent(m), ['off']);
      assert.equal(m.state.deviceStatus, 'off');

      // Brightness alone turns the light on and pushes On.
      m.cloud.clear();
      await m.set('Brightness', 40);
      assert.deepEqual(sent(m), ['on', 'level 40']);
      assert.equal(m.state.deviceStatus, 'on');
      assert.equal(m.cached('On'), true);
      assert.equal(await m.get('Brightness'), 40);

      m.cloud.clear();
      await m.set('Brightness', 1);
      await m.set('Brightness', 100);
      assert.deepEqual(sent(m), ['level 1', 'level 100']);

      // A lone 0% turns off and keeps the level.
      m.cloud.clear();
      await m.set('Brightness', 0);
      assert.deepEqual(sent(m), ['off']);
      assert.equal(m.state.deviceStatus, 'off');
      assert.equal(m.cached('On'), false);
      assert.equal(m.cached('Brightness'), 100);

      m.cloud.clear();
      await m.set('On', true);
      assert.deepEqual(sent(m), ['on']);
      assert.equal(m.state.deviceStatus, 'on');

      cloudPower(m.cloud, false);
      await m.report();
      assert.equal(m.cached('On'), false);
    });

    test(`${model} scene batches`, async () => {
      const m = await open(model);
      await m.scene(['Brightness', 30], ['On', false]);
      await m.scene(['On', false], ['Brightness', 0]);
      assert.deepEqual(sent(m), ['off', 'off'], 'off wins');

      m.cloud.clear();
      await m.scene(['Brightness', 30], ['On', true]);
      assert.deepEqual(sent(m), ['on', 'level 30']);

      m.cloud.clear();
      await m.scene(['Brightness', 50], ['Brightness', 60]);
      assert.deepEqual(sent(m), ['level 60']);

      // 0% next to an explicit on is ignored.
      m.cloud.clear();
      await m.scene(['On', true], ['Brightness', 0]);
      assert.deepEqual(sent(m), ['on']);
      assert.equal(m.cached('Brightness'), 60);
    });

    test(`${model} rejected commands leave state alone`, async () => {
      const m = await open(model);
      const before = snapshot(m);
      const level = await m.get('Brightness');
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set('On', false));
      await rejectsHap(m.set('Brightness', 33));
      await rejectsHap(m.set('Brightness', 0));
      m.cloud.failCommands = 'network';
      await rejectsHap(m.set('Brightness', 33));
      assert.equal(snapshot(m), before);
      assert.equal(await m.get('Brightness'), level);
      assert.equal(await m.get('On'), true);

      m.cloud.failCommands = null;
      await m.set('On', false);
      m.cloud.clear();
      m.cloud.failCommands = CODES.rejected;
      await rejectsHap(m.set('Brightness', 33));
      assert.deepEqual(sent(m), ['on'], 'stops when power-on fails');
      assert.equal(m.state.deviceStatus, 'off');
    });

    test(`${model} offline`, async () => {
      const m = await open(model, { config: ALL });
      m.patch({ connectionStatus: 'offline' });
      for (const svc of m.services) await rejectsHap(m.get('On', svc));
      await rejectsHap(m.get('Brightness'));
      await rejectsHap(m.set('On', false));
      assert.deepEqual(m.cloud.ops, []);
      await m.report();
      assert.equal(await m.get('On'), true);
    });
  }
});

describe('light wire commands', () => {
  const cases: [string, [string, Json], [string, Json]][] = [
    ['ESL100', [`${V1}smartBulbPowerSwitchCtl`, { status: 'off' }], [`${V1}smartBulbBrightnessCtl`, { brightNess: 25, status: 'on' }]],
    ['ESL100CW', ['light', { action: 'off' }], ['light', { colorTempe: 100, brightness: 25, action: 'on' }]],
    ['ESWD16', [`${V1}dimmerPowerSwitchCtl`, { status: 'off' }], [`${V1}dimmerBrightnessCtl`, { brightness: '25' }]],
    ['ESL100MC', ['setSwitch', { id: 0, enabled: false }], ['setLightStatus', { action: 'on', speed: 0, brightness: 100, colorMode: 'color', ...hsvToRgb(120, 100, 25) }]],
    ['XYD0001', ['setSwitch', { id: 0, enabled: false }], ['setLightStatusV2', { force: 0, brightness: 25, colorTemp: '', colorMode: '', hue: '', saturation: '', value: '' }]],
  ];
  for (const [model, off, dim] of cases) {
    test(model, async () => {
      const m = await open(model, model === 'ESL100MC' ? { status: { red: 0, green: 255, blue: 0 } } : {});
      await m.set('Brightness', 25);
      assert.deepEqual([m.cloud.last.op, m.cloud.last.data], dim);
      await m.set('On', false);
      assert.deepEqual([m.cloud.last.op, m.cloud.last.data], off);
    });
  }

  test('drivers may skip redundant writes without failing', async () => {
    for (const model of ['ESL100', 'ESL100CW', 'ESL100MC']) {
      const m = await open(model);
      await m.set('Brightness', await m.get('Brightness'));
      assert.deepEqual(m.cloud.ops, [], model);
    }
  });

  test('an explicit on in a scene is sent even when the rest is redundant', async () => {
    const m = await open('ESL100');
    await m.scene(['On', true], ['Brightness', 100]);
    assert.deepEqual(sent(m), ['on']);
  });

  test('writes that arrive during a command run afterwards, in order', async () => {
    const m = await open('ESWD16');
    m.cloud.delayMs = 15;
    const first = m.set('Brightness', 20);
    while (!m.cloud.commands.length) await tick(1);
    await Promise.all([first, m.set('Brightness', 80)]);
    assert.deepEqual(sent(m), ['level 20', 'level 80']);
    assert.equal(m.state.brightness, 80);
  });

  test('polls again when the driver still reports off after a command', async () => {
    const m = await mount('XYD0001', { status: { enabled: 'off' } });
    const polls = watchPolls(m);
    await m.set('Brightness', 50);
    assert.equal(m.state.deviceStatus, 'off');
    assert.equal(polls.length, 1);
  });
});

describe('brightness memory and unknown values', () => {
  test('turning on a light left at 0% restores the last level', async () => {
    const m = await open('ESWD16', { status: { brightness: 45 } });
    await m.set('On', false);
    await m.report({ deviceStatus: 'off', brightness: 0 });
    assert.equal(await m.get('Brightness'), 45);
    m.cloud.clear();
    await m.set('On', true);
    assert.deepEqual(sent(m), ['on', 'level 45']);
    assert.equal(m.state.brightness, 45);
  });

  test('the restored level survives a restart', async () => {
    const m = await open('ESWD16', { status: { brightness: 37 } });
    const r = await m.remount({ status: { deviceStatus: 'off', brightness: 0 } });
    await r.set('On', true);
    assert.deepEqual(sent(r), ['on', 'level 37']);
  });

  test('with no known level, 0% is shown and power-on re-reads status', async () => {
    const m = await open('ESL100', { off: true, status: { brightNess: null } });
    const polls = watchPolls(m);
    assert.equal(m.state.brightness, 0);
    assert.equal(await m.get('Brightness'), 0);
    await m.set('On', true);
    assert.deepEqual(sent(m), ['on']);
    assert.equal(polls.length, 1);
  });

  test('unknown brightness keeps the last value and triggers a poll after power-on', async () => {
    const m = await open('ESL100CW', { status: cw({ brightness: 70 }) });
    await m.report(cw({ action: 'off', brightness: null }));
    assert.equal(m.state.brightness, null);
    assert.equal(await m.get('Brightness'), 70);
    const polls = watchPolls(m);
    await m.set('On', true);
    assert.deepEqual(sent(m), ['on']);
    assert.equal(polls.length, 1);
  });

  test('out-of-range dimmer brightness is clamped', async () => {
    const m = await open('ESWD16', { status: { brightness: 140 } });
    assert.equal(await m.get('Brightness'), 100);
  });

  test('unknown power status keeps the last value', async () => {
    const m = await open('ESWD16');
    m.patch({ deviceStatus: 'unknown' });
    assert.equal(await m.get('On'), true);
  });

  test('a light without dimming only has On', async () => {
    class Plain extends LightAccessory {
      protected override supports(c: string): boolean { return c === 'brightness' ? false : super.supports(c); }
    }
    const m = await open('ESL100', { using: Plain });
    assert.equal(m.has('Brightness'), false);
    await m.set('On', true);
    assert.deepEqual(sent(m), ['on']);
  });
});

describe('color temperature', () => {
  test('maps 154-370 mireds onto 100-0 percent', () => {
    assert.equal(miredToPercent(154), 100);
    assert.equal(miredToPercent(370), 0);
    assert.equal(miredToPercent(262), 50);
    assert.equal(miredToPercent(100), 100);
    assert.equal(miredToPercent(500), 0);
    assert.equal(percentToMired(100), 154);
    assert.equal(percentToMired(0), 370);
    assert.equal(percentToMired(null), null);
    for (let p = 0; p <= 100; p++) assert.equal(miredToPercent(percentToMired(p)!), p);
  });

  test('advertises the range and reads 0% as the warmest white', async () => {
    const m = await open('ESL100CW', { status: cw({ colorTempe: 0 }) });
    const { minValue, maxValue, minStep } = m.char('ColorTemperature').props;
    assert.deepEqual([minValue, maxValue, minStep], [154, 370, 1]);
    assert.equal(await m.get('ColorTemperature'), 370);
    await m.report(cw({ colorTempe: 100 }));
    assert.equal(m.cached('ColorTemperature'), 154);
    await m.report(cw({ colorTempe: 0 }));
    assert.equal(m.cached('ColorTemperature'), 370);
  });

  test('sends whole percentages on ESL100CW', async () => {
    const m = await open('ESL100CW');
    await m.set('ColorTemperature', 370);
    assert.deepEqual(m.cloud.last.data, { colorTempe: 0, brightness: 100, action: 'on' });
    assert.equal(m.state.colorTemp, 0);
    assert.equal(await m.get('ColorTemperature'), 370);
    await m.set('ColorTemperature', 300);
    assert.equal(m.cloud.last.data.colorTempe, 32);
    await m.set('ColorTemperature', 154);
    assert.equal(m.cloud.last.data.colorTempe, 100);
  });

  test('sends whole percentages on XYD0001 and enters white mode', async () => {
    const m = await open('XYD0001');
    await m.set('ColorTemperature', 296);
    assert.deepEqual(m.cloud.last.data, { force: 1, brightness: '', colorTemp: 34, colorMode: 'white', hue: '', saturation: '', value: '' });
    assert.equal(m.state.colorMode, 'white');
    assert.equal(m.state.colorTemp, 34);
    await m.set('ColorTemperature', 370);
    assert.equal(m.cloud.last.data.colorTemp, 0);
    assert.equal(await m.get('ColorTemperature'), 370);
  });

  test('implies on', async () => {
    const m = await open('XYD0001', { off: true });
    await m.set('ColorTemperature', 262);
    assert.deepEqual(sent(m), ['on', 'setLightStatusV2']);
    assert.equal(m.cached('On'), true);
  });

  test('a scene with brightness and temperature applies both', async () => {
    const a = await open('ESL100CW');
    await a.scene(['Brightness', 40], ['ColorTemperature', 262]);
    assert.deepEqual(a.cloud.last.data, { colorTempe: 50, brightness: 40, action: 'on' });
    assert.deepEqual([a.state.brightness, a.state.colorTemp], [40, 50]);

    const b = await open('XYD0001');
    await b.scene(['Brightness', 40], ['ColorTemperature', 262]);
    assert.deepEqual(sent(b), ['setLightStatusV2', 'level 40']);
    assert.deepEqual([b.state.brightness, b.state.colorTemp, b.state.colorMode], [40, 50, 'white']);
  });

  test('off wins over temperature', async () => {
    const m = await open('ESL100CW');
    await m.scene(['ColorTemperature', 262], ['On', false]);
    assert.deepEqual(sent(m), ['off']);
    assert.equal(m.cached('ColorTemperature'), 154);
  });

  test('0% with a temperature still turns on', async () => {
    const m = await open('ESL100CW', { off: true, status: cw({ brightness: 60 }) });
    await m.scene(['Brightness', 0], ['ColorTemperature', 262]);
    assert.equal(m.state.deviceStatus, 'on');
    assert.deepEqual([m.state.brightness, m.state.colorTemp], [60, 50]);
  });

  test('rejection and unknown values', async () => {
    const m = await open('ESL100CW', { status: cw({ colorTempe: 50 }) });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('ColorTemperature', 370));
    assert.equal(m.state.colorTemp, 50);
    assert.equal(await m.get('ColorTemperature'), 262);
    m.patch({ _colorTemp: null });
    assert.equal(await m.get('ColorTemperature'), 262);
  });
});

describe('color on XYD0001 (HSV)', () => {
  const start = { colorMode: 'hsv', brightness: 60, colorTemp: 50, hue: 5000, saturation: 5000, value: 60 };
  // This bulb takes the HSV value in the `brightness` field.
  const hsvSent = (c: Call) => [Math.round((c.data.hue * 9) / 250), c.data.saturation / 100, c.data.brightness];

  test('reads the reported color and brightness', async () => {
    const m = await open('XYD0001', { status: start });
    assert.deepEqual(await tintOf(m), [180, 50]);
    assert.equal(await m.get('Brightness'), 60);
  });

  test('sends hue and saturation together with the current brightness', async () => {
    const m = await open('XYD0001', { status: start });
    await m.scene(['Hue', 90], ['Saturation', 80]);
    assert.equal(m.cloud.commands.length, 1);
    assert.deepEqual(m.cloud.last.data, { force: 1, brightness: 60, colorTemp: '', colorMode: 'hsv', hue: 2500, saturation: 8000, value: '' });
    assert.deepEqual(await tintOf(m), [90, 80]);
  });

  test('a single component keeps the other', async () => {
    const m = await open('XYD0001', { status: start });
    await m.set('Hue', 200);
    assert.deepEqual(hsvSent(m.cloud.last), [200, 50, 60]);
    assert.equal(m.state.hsv.hue, 200);
    assert.equal(await m.get('Hue'), 200);
    await m.set('Saturation', 70);
    assert.deepEqual(hsvSent(m.cloud.last), [200, 70, 60]);
    await m.report();
    assert.deepEqual(await tintOf(m), [200, 70]);
    await m.set('Hue', 360);
    assert.equal(m.cloud.last.data.hue, 10000);
    assert.equal(await m.get('Hue'), 360);
    await m.set('Hue', 0);
    await m.set('Saturation', 0);
    assert.deepEqual(hsvSent(m.cloud.last), [0, 0, 60]);
  });

  test('a scene with color and brightness applies both in one command', async () => {
    const m = await open('XYD0001', { status: start, off: true });
    await m.scene(['On', true], ['Brightness', 30], ['Hue', 270], ['Saturation', 90]);
    assert.deepEqual(sent(m), ['on', 'setLightStatusV2']);
    assert.deepEqual(hsvSent(m.cloud.commands[1]), [270, 90, 30]);
    assert.equal(await m.get('Brightness'), 30);
    assert.equal(m.state.hsv.value, 30);
    assert.equal(m.state.colorMode, 'hsv');
  });

  test('follows up with a brightness command when the bulb did not take it from the color', async () => {
    const m = await open('XYD0001', { status: start });
    m.cloud.handler = (c) => {
      if (c.op !== 'setLightStatusV2' || c.data.colorMode !== 'hsv') return undefined;
      Object.assign(m.cloud.status, { colorMode: 'hsv', hue: c.data.hue, saturation: c.data.saturation });
      return { traceId: '1', code: 0, msg: null, result: { traceId: '1', code: 0, result: m.cloud.status } };
    };
    await m.scene(['Brightness', 30], ['Hue', 270]);
    assert.deepEqual(sent(m), ['setLightStatusV2', 'level 30']);
    assert.equal(await m.get('Brightness'), 30);
    assert.equal(await m.get('Hue'), 270);
    assert.equal(m.state.colorMode, 'hsv');
  });

  test('white mode shows the hue and saturation of its temperature', async () => {
    const m = await open('XYD0001', { status: start });
    await m.scene(['Hue', 240], ['Saturation', 100]);
    await m.set('ColorTemperature', 370);
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], [27, 42]);
    assert.deepEqual(await tintOf(m), [27, 42]);
    await m.set('ColorTemperature', 154);
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], whiteAt(154));

    // Changes made elsewhere, and a restart.
    await m.report({ colorTemp: 50 });
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], whiteAt(262));
    const r = await m.remount({ status: { ...m.cloud.status } });
    assert.deepEqual(await tintOf(r), whiteAt(262));

    // Back in color mode the bulb's own color shows again.
    await r.report({ colorMode: 'hsv' });
    assert.deepEqual([r.cached('Hue'), r.cached('Saturation')], [240, 100]);
  });

  test('every white temperature has a valid hue and saturation', async () => {
    const m = await open('XYD0001', { status: { ...start, colorMode: 'white' } });
    for (let p = 0; p <= 100; p++) {
      m.patch({ colorTemp: p });
      assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], whiteAt(percentToMired(p)!), `${p}%`);
    }
  });

  test('a single component in white mode keeps the other one shown', async () => {
    const white = { ...start, colorMode: 'white', colorTemp: 0 };
    const a = await open('XYD0001', { status: white });
    await a.set('Saturation', 80);
    assert.deepEqual(hsvSent(a.cloud.last), [27, 80, 60]);
    assert.equal(a.state.colorMode, 'hsv');
    assert.deepEqual(await tintOf(a), [27, 80]);
    const b = await open('XYD0001', { status: white });
    await b.set('Hue', 120);
    assert.deepEqual(hsvSent(b.cloud.last), [120, 42, 60]);
  });

  test('unknown temperature or mode', async () => {
    const m = await open('XYD0001', { status: { ...start, colorMode: 'white', colorTemp: 0 } });
    m.patch({ _colorTemp: null });
    assert.deepEqual(await tintOf(m), [27, 42]);
    const n = await open('XYD0001', { status: { ...start, colorMode: '' } });
    assert.deepEqual(await tintOf(n), [180, 50]);
  });

  test('writing the remembered color in white mode switches back to color', async () => {
    const m = await open('XYD0001', { status: { ...start, colorMode: 'white' } });
    await m.scene(['Hue', 180], ['Saturation', 50]);
    assert.equal(m.state.colorMode, 'hsv');
  });

  test('follows external changes', async () => {
    const m = await open('XYD0001', { status: start });
    await m.set('Hue', 90);
    await m.report({ hue: 7500, saturation: 2000 });
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], [270, 20]);
    await m.set('Hue', 45);
    assert.deepEqual(hsvSent(m.cloud.last), [45, 20, 60]);
  });

  test('color and temperature in one batch: temperature wins', async () => {
    const m = await open('XYD0001', { status: start });
    // The shape of a white scene recorded from Eve: neither value changes.
    await m.scene(['On', true], ['Saturation', 50], ['Brightness', 100], ['ColorTemperature', 262]);
    assert.deepEqual(sent(m), ['on', 'setLightStatusV2', 'level 100']);
    assert.equal(m.cloud.commands[1].data.colorMode, 'white');
    assert.equal(m.state.colorMode, 'white');
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], whiteAt(262));

    const batches: [string, number][][] = [
      [['Hue', 90], ['ColorTemperature', 262]],
      [['ColorTemperature', 262], ['Hue', 90], ['Saturation', 90]],
      [['ColorTemperature', 370], ['Saturation', 10]],
      [['Hue', 45], ['ColorTemperature', 154]],
    ];
    for (const mode of ['white', 'hsv']) {
      for (const batch of batches) {
        await m.report({ ...start, colorMode: mode });
        m.cloud.clear();
        await m.scene(...batch);
        assert.deepEqual(m.cloud.commands.map((c) => c.data.colorMode), ['white'], `${mode} ${JSON.stringify(batch)}`);
        const mired = batch.find(([n]) => n === 'ColorTemperature')![1];
        assert.equal(m.state.colorTemp, miredToPercent(mired));
        assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], whiteAt(m.cached('ColorTemperature')));
      }
    }
  });

  test('off wins over color', async () => {
    const m = await open('XYD0001', { status: start });
    await m.scene(['Hue', 10], ['Saturation', 10], ['On', false]);
    assert.deepEqual(sent(m), ['off']);
    assert.equal(m.cached('Hue'), 180);
  });

  test('a rejected color is not remembered', async () => {
    const m = await open('XYD0001', { status: start });
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('Hue', 10));
    assert.equal(m.state.hsv.hue, 180);
    assert.equal(await m.get('Hue'), 180);
    m.cloud.failCommands = null;
    await m.set('Saturation', 20);
    assert.deepEqual(hsvSent(m.cloud.last), [180, 20, 60]);
  });

  test('uses the last or full brightness when the current one is 0 or unknown', async () => {
    const m = await open('XYD0001', { status: { ...start, brightness: 0 } });
    await m.set('Hue', 90);
    assert.equal(m.cloud.last.data.brightness, 100);
    const n = await open('XYD0001', { status: start });
    await n.report({ brightness: 0 });
    await n.set('Hue', 90);
    assert.equal(n.cloud.last.data.brightness, 60);
  });
});

describe('color on ESL100MC (RGB)', () => {
  const white = { colorMode: 'white', brightness: 50, red: 0, green: 0, blue: 0 };

  test('derives hue, saturation and brightness from RGB', async () => {
    const m = await open('ESL100MC');
    assert.deepEqual(await tintOf(m), [222, 77]);
    assert.equal(await m.get('Brightness'), 88);
  });

  test('a single component keeps the other', async () => {
    const m = await open('ESL100MC');
    await m.set('Hue', 120);
    assert.deepEqual(rgbOf(m.cloud.last.data), hsvToRgb(120, 77, 88));
    assert.equal(m.cloud.last.data.colorMode, 'color');
    await m.set('Saturation', 100);
    assert.deepEqual(rgbOf(m.cloud.last.data), hsvToRgb(120, 100, 88));
    assert.deepEqual(await tintOf(m), [120, 100]);
  });

  test('a scene with color and brightness is one command', async () => {
    const m = await open('ESL100MC');
    await m.scene(['Brightness', 40], ['Hue', 240], ['Saturation', 60]);
    assert.equal(m.cloud.commands.length, 1);
    assert.deepEqual(rgbOf(m.cloud.last.data), hsvToRgb(240, 60, 40));
    assert.equal(await m.get('Brightness'), 40);
    assert.deepEqual(await tintOf(m), [240, 60]);
  });

  test('dimming keeps the color and does not drift', async () => {
    const m = await open('ESL100MC');
    await m.scene(['Hue', 201], ['Saturation', 63]);
    for (const level of [3, 50, 7, 100]) {
      await m.set('Brightness', level);
      assert.equal(m.cloud.last.data.colorMode, 'color');
      assert.equal(m.state.colorMode, 'color');
      assert.equal(await m.get('Brightness'), level);
      assert.deepEqual(await tintOf(m), [201, 63]);
    }
    await m.set('Brightness', 5);
    await m.set('Saturation', 80);
    assert.deepEqual(rgbOf(m.cloud.last.data), hsvToRgb(201, 80, 5));
  });

  const whiteAtLevel = (brightness: number) => ({ action: 'on', speed: 0, brightness, red: 0, green: 0, blue: 0, colorMode: 'white' });

  test('a fixed color temperature selects white mode at the current brightness', async () => {
    const m = await open('ESL100MC');
    const { minValue, maxValue } = m.char('ColorTemperature').props;
    assert.deepEqual([minValue, maxValue], [FIXED_WHITE_MIRED, FIXED_WHITE_MIRED]);
    assert.equal(await m.get('ColorTemperature'), FIXED_WHITE_MIRED);
    await rejectsHap(m.set('ColorTemperature', FIXED_WHITE_MIRED + 1), hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    assert.deepEqual(m.cloud.ops, []);

    await m.set('ColorTemperature', FIXED_WHITE_MIRED);
    assert.equal(m.cloud.commands.length, 1);
    assert.deepEqual(m.cloud.last.data, whiteAtLevel(88));
    assert.equal(m.state.colorMode, 'white');
    assert.equal(m.cached('Saturation'), 0);
    assert.equal(await m.get('Brightness'), 88);

    // Already white: nothing to send, and dimming stays white.
    m.cloud.clear();
    await m.set('ColorTemperature', FIXED_WHITE_MIRED);
    assert.deepEqual(m.cloud.ops, []);
    await m.set('Brightness', 70);
    assert.deepEqual(m.cloud.last.data, whiteAtLevel(70));
  });

  test('saturation 0 selects white mode', async () => {
    const a = await open('ESL100MC');
    await a.set('Saturation', 0);
    assert.deepEqual(a.cloud.commands.map((c) => c.data), [whiteAtLevel(88)]);
    assert.equal(a.state.colorMode, 'white');
    assert.equal(await a.get('Saturation'), 0);

    const b = await open('ESL100MC', { off: true });
    await b.scene(['On', true], ['Hue', 150], ['Saturation', 0], ['Brightness', 40]);
    assert.deepEqual(sent(b), ['on', 'level 40']);
    assert.deepEqual(b.cloud.last.data, whiteAtLevel(40));
    assert.equal(b.cached('Saturation'), 0);
    await b.set('Saturation', 100);
    assert.deepEqual(rgbOf(b.cloud.last.data), hsvToRgb(222, 100, 40));
  });

  test('white mode implies on, yields to off and wins over color in a batch', async () => {
    const m = await open('ESL100MC');
    await m.scene(['On', false], ['ColorTemperature', FIXED_WHITE_MIRED]);
    await m.scene(['On', false], ['Saturation', 0]);
    assert.deepEqual(sent(m), ['off', 'off']);
    assert.equal(m.state.colorMode, 'color');
    assert.equal(m.cached('Saturation'), 77);
    m.cloud.clear();
    await m.scene(['ColorTemperature', FIXED_WHITE_MIRED], ['Hue', 90], ['Saturation', 90], ['Brightness', 30]);
    assert.deepEqual(sent(m), ['on', 'level 30']);
    assert.deepEqual(m.cloud.last.data, whiteAtLevel(30));
    assert.equal(m.cached('Saturation'), 0);
  });

  test('white mode falls back to the last or full brightness', async () => {
    const m = await open('ESL100MC', { status: { red: 0, green: 0, blue: 0 } });
    await m.set('Saturation', 0);
    assert.deepEqual(m.cloud.last.data, whiteAtLevel(100));
    const n = await open('ESL100MC');
    await n.report({ red: 0, green: 0, blue: 0 });
    await n.set('ColorTemperature', FIXED_WHITE_MIRED);
    assert.deepEqual(n.cloud.last.data, whiteAtLevel(88));
  });

  test('a rejected switch to white leaves the color', async () => {
    const m = await open('ESL100MC');
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('ColorTemperature', FIXED_WHITE_MIRED));
    await rejectsHap(m.set('Saturation', 0));
    assert.equal(m.state.colorMode, 'color');
    assert.deepEqual(await tintOf(m), [222, 77]);
  });

  test('a lone hue on a colorless light gives a full color', async () => {
    const m = await open('ESL100MC', { status: { red: 128, green: 128, blue: 128 } });
    assert.equal(await m.get('Saturation'), 0);
    await m.set('Hue', 240);
    assert.deepEqual(rgbOf(m.cloud.last.data), hsvToRgb(240, 100, 50));
  });

  test('dims in white mode and colors at the white brightness', async () => {
    const m = await open('ESL100MC', { status: white });
    assert.equal(await m.get('Brightness'), 50);
    await m.set('Brightness', 30);
    assert.equal(m.cloud.last.data.colorMode, 'white');
    assert.equal(m.cloud.last.data.brightness, 30);
    await m.set('Hue', 240);
    assert.deepEqual(rgbOf(m.cloud.last.data), { red: 0, green: 0, blue: 76 });
    assert.deepEqual(await tintOf(m), [240, 100]);
  });

  test('remembers the color through white mode and restarts', async () => {
    const m = await open('ESL100MC');
    await m.scene(['Hue', 300], ['Saturation', 45]);
    await m.report({ ...white, red: 255 });
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], [300, 0]);
    assert.equal(await m.get('Brightness'), 50);
    const r = await m.remount({ status: white });
    assert.deepEqual(await tintOf(r), [300, 0]);
    await r.set('Hue', 60);
    assert.deepEqual(rgbOf(r.cloud.last.data), hsvToRgb(60, 45, 50));
  });

  test('ignores malformed saved colors', async () => {
    const m = await open('ESL100MC', { status: white });
    m.accessory.context.saved = { color: { hue: 'x' } };
    const r = await m.remount();
    await r.set('Saturation', 50);
    assert.deepEqual(rgbOf(r.cloud.last.data), hsvToRgb(0, 50, 50));
  });

  test('follows external changes and accepts redundant colors', async () => {
    const m = await open('ESL100MC', { status: { red: 255, green: 0, blue: 0 } });
    await m.scene(['Hue', 0], ['Saturation', 100]);
    assert.deepEqual(m.cloud.ops, []);
    await m.report({ red: 0, green: 0, blue: 255 });
    assert.deepEqual([m.cached('Hue'), m.cached('Saturation')], [240, 100]);
  });

  test('color mode without a color falls back to plain brightness', async () => {
    const m = await open('ESL100MC', { status: { brightness: 70 } });
    m.patch({ color: null });
    assert.equal(await m.get('Brightness'), 70);
    assert.deepEqual(await tintOf(m), [222, 77]);
  });

  test('a rejected color leaves state alone', async () => {
    const m = await open('ESL100MC');
    const before = snapshot(m);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.scene(['Hue', 10], ['Saturation', 90]));
    assert.equal(snapshot(m), before);
    assert.deepEqual(await tintOf(m), [222, 77]);
  });
});

describe('TintMemory', () => {
  const seen = (h: number, s: number, v: number) => { const c = hsvToRgb(h, s, v); return new Color(c); };

  test('recognizes its own color at any brightness', () => {
    for (let h = 0; h < 360; h += 17) for (let s = 10; s <= 100; s += 15) for (const v of [2, 10, 35, 100]) {
      const mem = new TintMemory({ hue: h, saturation: s });
      assert.deepEqual(mem.resolve(seen(h, s, v)), { hue: h, saturation: s }, `${h}/${s}/${v}`);
    }
  });

  test('adopts clearly different colors', () => {
    const mem = new TintMemory({ hue: 100, saturation: 80 });
    assert.deepEqual(mem.resolve(new Color({ hue: 110, saturation: 80, value: 100 })), { hue: 110, saturation: 80 });
    assert.deepEqual(mem.resolve(new Color({ hue: 100, saturation: 70, value: 100 })), { hue: 100, saturation: 70 });
    assert.deepEqual(mem.resolve(new Color({ red: 0, green: 0, blue: 255 })), { hue: 240, saturation: 100 });
    assert.deepEqual(mem.resolve(seen(0, 0, 100)), { hue: 100, saturation: 0 });
    assert.equal(new TintMemory().resolve(seen(0, 0, 0)), null);
    assert.deepEqual(new TintMemory().resolve(seen(0, 0, 50)), { hue: 0, saturation: 0 });
  });
});

describe('dimmer settings', () => {
  test('are hidden by default', async () => {
    const m = await open('ESWD16');
    assert.equal(m.describe(), 'Lightbulb');
    assert.equal(m.has('Hue'), false);
  });

  test('indicator light', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    assert.equal(m.describe(), 'Lightbulb, Switch:indicator-light, Lightbulb:backlight');
    assert.equal(await m.get('On', 'indicator-light'), true);
    await m.set('On', false, 'indicator-light');
    assert.equal(m.cloud.last.op, `${V1}dimmerIndicatorLightCtl`);
    assert.deepEqual(m.cloud.last.data, { status: 'off' });
    assert.equal(m.state.indicatorStatus, 'off');
    await m.report({ indicatorlightStatus: 'on' });
    assert.equal(m.cached('On', 'indicator-light'), true);
    m.patch({ indicatorStatus: null });
    assert.equal(await m.get('On', 'indicator-light'), true);
    m.cloud.failCommands = CODES.rejected;
    await rejectsHap(m.set('On', false, 'indicator-light'));
  });

  test('backlight power and color', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    assert.equal(m.has('Brightness', 'backlight'), false);
    assert.deepEqual(await tintOf(m, 'backlight'), [222, 77]);
    await m.set('On', false, 'backlight');
    assert.equal(m.cloud.last.op, `${V1}dimmerRgbValueCtl`);
    assert.deepEqual(m.cloud.last.data, { status: 'off' });
    assert.equal(m.state.backlightStatus, 'off');

    await m.set('Hue', 120, 'backlight');
    assert.deepEqual(m.cloud.last.data, { status: 'on', rgbValue: hsvToRgb(120, 77, 100) });
    assert.equal(m.cached('On', 'backlight'), true);
    await m.set('Saturation', 50, 'backlight');
    assert.deepEqual(m.cloud.last.data.rgbValue, hsvToRgb(120, 50, 100));

    m.cloud.clear();
    await m.scene(['On', true, 'backlight'], ['Hue', 30, 'backlight'], ['Saturation', 90, 'backlight']);
    assert.equal(m.cloud.commands.length, 1);
    assert.deepEqual(m.cloud.last.data.rgbValue, hsvToRgb(30, 90, 100));

    await m.scene(['Hue', 200, 'backlight'], ['On', false, 'backlight']);
    assert.deepEqual(m.cloud.last.data, { status: 'off' });
    assert.equal(m.cached('Hue', 'backlight'), 30);

    await m.set('On', true, 'backlight');
    assert.deepEqual(m.cloud.last.data, { status: 'on' });
    await m.report({ rgbValue: { red: 0, green: 0, blue: 255 } });
    assert.deepEqual(await tintOf(m, 'backlight'), [240, 100]);
  });

  test('backlight color is remembered across restarts', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    await m.scene(['Hue', 77, 'backlight'], ['Saturation', 0, 'backlight']);
    const r = await m.remount({ status: { rgbValue: { red: 255, green: 255, blue: 255 } } });
    assert.deepEqual(await tintOf(r, 'backlight'), [77, 0]);
  });

  test('the load and the backlight switch together in a scene', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    await m.scene(['On', false], ['On', false, 'backlight'], ['On', false, 'indicator-light']);
    assert.deepEqual(m.cloud.ops, [`${V1}dimmerPowerSwitchCtl`, `${V1}dimmerRgbValueCtl`, `${V1}dimmerIndicatorLightCtl`]);
    assert.equal(m.state.deviceStatus, 'off');
    assert.equal(m.cached('On'), false);
  });

  test('backlight commands leave the load alone', async () => {
    const m = await open('ESWD16', { config: SETTINGS, off: true });
    const polls = watchPolls(m);
    await m.set('On', false, 'backlight');
    await m.set('Hue', 90, 'backlight');
    assert.deepEqual(m.cloud.ops, [`${V1}dimmerRgbValueCtl`, `${V1}dimmerRgbValueCtl`]);
    assert.equal(m.state.deviceStatus, 'off');
    assert.equal(m.cached('On'), false);
    assert.deepEqual(polls, []);
  });

  test('a rejected load command does not block the backlight', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    m.cloud.handler = (c) => (c.path.endsWith('dimmerPowerSwitchCtl') ? { code: CODES.rejected, msg: 'no', result: null } : undefined);
    await rejectsHap(m.scene(['On', false], ['On', false, 'backlight']));
    assert.equal(m.state.deviceStatus, 'on');
    assert.equal(m.state.backlightStatus, 'off');
  });

  test('a rejected backlight command does not block the load', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    m.cloud.handler = (c) => (c.path.endsWith('dimmerRgbValueCtl') ? { code: CODES.rejected, msg: 'no', result: null } : undefined);
    await rejectsHap(m.scene(['Hue', 10, 'backlight'], ['Brightness', 20]));
    assert.equal(m.state.brightness, 20);
    assert.deepEqual(await tintOf(m, 'backlight'), [222, 77]);
    await rejectsHap(m.set('On', false, 'backlight'));
    assert.equal(m.state.backlightStatus, 'on');
  });

  test('unknown backlight state', async () => {
    const m = await open('ESWD16', { config: SETTINGS });
    m.patch({ backlightStatus: null, backlightColor: null });
    assert.equal(await m.get('On', 'backlight'), true);
    assert.deepEqual(await tintOf(m, 'backlight'), [222, 77]);
  });
});

describe('light timer', () => {
  for (const model of ['ESL100', 'ESL100CW', 'ESWD16']) {
    test(`${model} arms a timer after turning on in a scene`, async () => {
      const m = await open(model, { config: { extras: { timer: true } }, off: true });
      await m.scene(['On', true, 'timer'], ['Brightness', 50]);
      assert.deepEqual(sent(m), ['on', 'level 50', `${V1}timer/addTimer`]);
      assert.deepEqual(m.cloud.last.data, { action: 'off', counterTime: '3600', status: '1' });
      assert.equal(await m.get('On', 'timer'), true);
      await m.report();
      assert.equal(await m.get('On', 'timer'), true);
      await m.set('On', false, 'timer');
      assert.equal(m.cloud.last.op, `${V1}timer/deleteTimer`);
      assert.equal(m.state.timer, null);
    });

    test(`${model} shows a timer set elsewhere`, async () => {
      const m = await open(model, { config: { extras: { timer: true } } });
      assert.equal(await m.get('On', 'timer'), false);
      m.cloud.timer = { id: 1, total: 900, action: 'off' };
      await m.report();
      assert.equal(m.cached('On', 'timer'), true);
      assert.equal(m.state.timer.timerDuration, 900);
      assert.ok(m.cached('RemainingDuration', 'timer') > 890);
      m.cloud.timer = null;
      await m.report();
      assert.equal(m.cached('On', 'timer'), false);
      assert.equal(m.cached('RemainingDuration', 'timer'), 0);
    });
  }

  test('ESL100 keeps a timer reported as a single object and can cancel it', async () => {
    // Responses recorded from a real ESL100.
    const ok = (result: Json | null) => ({ traceId: '1', code: 0, msg: 'request success', result });
    let running: Json | null = null;
    const m = await open('ESL100', {
      config: { extras: { timer: true } },
      prepare: (cloud) => {
        cloud.handler = (c) => {
          if (c.path === `${V1}timer/getTimers`) return ok({ timers: running });
          if (c.path === `${V1}timer/addTimer`) {
            running = { timerId: '1001', timerID: '1001', counterTimer: '3590', action: c.data.action, status: '1', uuid: 'u', resetTime: '3600' };
            return ok({ timerID: '1001', conflictAwayIds: [], conflictScheduleIds: [], conflictTimerIds: [] });
          }
          if (c.path === `${V1}timer/deleteTimer`) { running = null; return ok(null); }
          return undefined;
        };
      },
    });
    assert.equal(await m.get('On', 'timer'), false);
    await m.set('On', true, 'timer');
    m.cloud.clear();
    await m.report();
    assert.equal(m.cached('On', 'timer'), true);
    const left = await m.get('RemainingDuration', 'timer');
    assert.ok(left > 3580 && left <= 3590, `remaining ${left}`);

    await m.set('On', true, 'timer');
    assert.deepEqual(sent(m), [`${V1}timer/getTimers`], 'arming again adds no second timer');
    await m.set('On', false, 'timer');
    assert.deepEqual([m.cloud.last.op, m.cloud.last.data], [`${V1}timer/deleteTimer`, { timerId: '1001', status: '1' }]);
    assert.equal(running, null);
    await m.report();
    assert.equal(await m.get('On', 'timer'), false);
  });
});

describe('light migration from 1.x', () => {
  function legacy(model: string, build: (svc: any, a: any) => void, details: Json = {}): Json {
    const d = FIXTURES[model].device;
    const a = newAccessory(d.deviceName, hap.uuid.generate(d.cid), hap.Categories.LIGHTBULB);
    a.context.device = { cid: d.cid, deviceName: d.deviceName, deviceStatus: 'on', deviceType: d.deviceType, uuid: d.uuid, details, config: {} };
    const svc = a.addService(S.Lightbulb);
    svc.getCharacteristic(C.On).updateValue(true);
    svc.getCharacteristic(C.Brightness).updateValue(55);
    svc.getCharacteristic(C.Name).updateValue(d.deviceName);
    build(svc, a);
    return serialize(a);
  }
  const oldTemp = (svc: any, value: number) => svc.getCharacteristic(C.ColorTemperature).setProps({ minValue: 140, maxValue: 500 }).updateValue(value);
  const oldColor = (svc: any) => { svc.getCharacteristic(C.Hue).updateValue(0); svc.getCharacteristic(C.Saturation).updateValue(0); };
  const oldIndicator = (a: any) => {
    const svc = a.addService(S.Lightbulb, `${a.displayName} Indicator`, 'indicator');
    oldColor(svc);
  };

  for (const value of [140, 480]) {
    test(`narrows the old mired range from a cached ${value}`, async () => {
      const m = await open('ESL100CW', { cached: legacy('ESL100CW', (s) => oldTemp(s, value), { colorTemp: value }), status: cw({ colorTempe: 0 }) });
      const { minValue, maxValue } = m.char('ColorTemperature').props;
      assert.deepEqual([minValue, maxValue], [154, 370]);
      assert.equal(m.cached('ColorTemperature'), 370);
      assert.equal(await m.get('ColorTemperature'), 370);
    });
  }

  test('keeps an unknown temperature inside the new range', async () => {
    const m = await open('ESL100CW', { cached: legacy('ESL100CW', (s) => oldTemp(s, 140)), status: cw({ colorTempe: 500 }) });
    assert.equal(m.state.colorTemp, null);
    assert.equal(await m.get('ColorTemperature'), 154);
  });

  test('adopts color bulbs', async () => {
    const a = await open('XYD0001', { cached: legacy('XYD0001', (s) => { oldTemp(s, 140); oldColor(s); }) });
    assert.equal(a.describe(), 'Lightbulb');
    assert.equal(await a.get('ColorTemperature'), 154);
    assert.equal(await a.get('Saturation'), 77);
    const b = await open('ESL100MC', { cached: legacy('ESL100MC', (s) => { oldTemp(s, 140); oldColor(s); }) });
    const { minValue, maxValue } = b.char('ColorTemperature').props;
    assert.deepEqual([minValue, maxValue], [FIXED_WHITE_MIRED, FIXED_WHITE_MIRED]);
    assert.equal(b.cached('ColorTemperature'), FIXED_WHITE_MIRED);
    assert.deepEqual(await tintOf(b), [222, 77]);
    await b.set('ColorTemperature', FIXED_WHITE_MIRED);
    assert.equal(b.state.colorMode, 'white');
  });

  test('adds the fixed temperature to a cached ESL100MC and drops one a model lacks', async () => {
    const a = await open('ESL100MC', { cached: legacy('ESL100MC', oldColor) });
    assert.equal(await a.get('ColorTemperature'), FIXED_WHITE_MIRED);
    const b = await open('ESL100', { cached: legacy('ESL100', (s) => oldTemp(s, 200)) });
    assert.equal(b.has('ColorTemperature'), false);
  });

  test('removes the stale indicator service from dimmers', async () => {
    const cached = legacy('ESWD16', (_, a) => oldIndicator(a), { brightness: 0 });
    const m = await open('ESWD16', { cached });
    assert.equal(m.describe(), 'Lightbulb');
    const r = await open('ESWD16', { cached, config: SETTINGS });
    assert.equal(r.describe(), 'Lightbulb, Switch:indicator-light, Lightbulb:backlight');
    assert.equal(r.find('indicator'), undefined);
    assert.equal(r.has('Hue'), false);
    await r.set('Brightness', 20);
    assert.equal(r.state.brightness, 20);
  });

  test('replaces the Outlet service 1.x gave unrecognized models', async () => {
    const a = newAccessory('Old', hap.uuid.generate('ESL100-CID'));
    a.addService(S.Outlet);
    const m = await open('ESL100', { cached: serialize(a) });
    assert.equal(m.describe(), 'Lightbulb');
  });
});
