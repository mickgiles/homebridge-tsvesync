import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TintMemory, completeTint, flag, fromSlider, rgbToTint, tintToRgb, toSlider } from '../../src/accessories/humidifier-util';
import { CODES, type Json, type MountOptions, type Mounted, mount, rejectsHap } from '../helpers/harness';

const LIGHT = 'night-light';
const WARM = 'warm-mist';
const STATE = 'CurrentHumidifierDehumidifierState';
const only = (extra: string): MountOptions => ({ config: { extras: { [extra]: true } } });
const sent = (m: Mounted) => { const out = m.cloud.commands.map((c) => [c.op, c.data]); m.cloud.clear(); return out; };
const refusal = (code: number) => ({ traceId: '1', code: 0, msg: 'request success', module: null, stacktrace: null, result: { traceId: '1', code } });
const refuse = (m: Mounted, op: string, code = 11000000) => { m.cloud.handler = (c) => (c.op === op ? refusal(code) : undefined); };
const followUps = (m: Mounted) => { const calls: number[] = []; m.link.pollLater = (ms) => { calls.push(ms); }; return calls; };

describe('default controls', () => {
  test('child lock', async () => {
    const m = await mount('LEH-S601S');
    assert.equal(await m.get('LockPhysicalControls'), 0);
    await m.set('LockPhysicalControls', 1);
    assert.deepEqual(sent(m), [['setChildLock', { childLockSwitch: 1 }]]);
    assert.equal(m.state.childLock, true);
    assert.equal(m.cached('LockPhysicalControls'), 1);
    await m.report({ childLockSwitch: 1 });
    await m.report({ childLockSwitch: 0 });
    assert.equal(m.cached('LockPhysicalControls'), 0);
  });

  test('filter life, including 0%', async () => {
    const m = await mount('LEH-S601S');
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 85);
    assert.equal(await m.get('FilterChangeIndication', 'filter'), 0);
    await m.report({ filterLifePercent: 10 });
    assert.equal(m.cached('FilterChangeIndication', 'filter'), 0);
    await m.report({ filterLifePercent: 9 });
    assert.equal(m.cached('FilterChangeIndication', 'filter'), 1);
    await m.report({ filterLifePercent: 0 });
    assert.equal(await m.get('FilterLifeLevel', 'filter'), 0);
    assert.equal(await m.get('FilterChangeIndication', 'filter'), 1);
  });

  test('temperature in Celsius', async () => {
    const m = await mount('LEH-S601S');
    const near = (v: number, want: number) => assert.ok(Math.abs(v - want) < 0.05, `${v} != ${want}`);
    near(await m.get('CurrentTemperature', 'temperature'), 21.1);
    await m.report({ temperature: 770 });
    near(m.cached('CurrentTemperature', 'temperature'), 25);
  });

  test('can be turned off', async () => {
    const config = { extras: { sensors: false, nightlight: false, modes: false } };
    const m = await mount('LEH-B381S', { config });
    assert.equal(m.describe(), 'HumidifierDehumidifier, FilterMaintenance:filter');
    assert.equal((await mount('LEH-S601S', { config })).describe(), 'HumidifierDehumidifier, FilterMaintenance:filter');
  });

  test('each extra enables only its own controls', async () => {
    const cases: [string, string, string[]][] = [
      ['Classic300S', 'display', ['display']], ['Classic300S', 'timer', ['timer']], ['Classic300S', 'modes', ['sleep-mode']],
      ['Classic300S', 'settings', ['auto-stop']], ['LUH-O451S-WUS', 'warmMist', ['warm-mist']], ['LEH-S601S', 'settings', ['auto-stop', 'drying-mode']],
      ['LEH-S601S', 'timer', []], ['LUH-A602S-WUS', 'settings', []], ['LUH-A603S-WUS', 'settings', []],
    ];
    for (const [model, extra, want] of cases) {
      const base = (await mount(model)).services.length;
      const m = await mount(model, only(extra));
      assert.deepEqual(m.services.slice(base).map((s) => s.subtype), want, `${model} ${extra}`);
    }
  });
});

describe('night light', () => {
  const level = (n: number) => ['setNightLightBrightness', { night_light_brightness: n }];

  test('on, off and brightness', async () => {
    const m = await mount('Classic300S');
    assert.equal(await m.get('On', LIGHT), false);
    assert.equal(await m.get('Brightness', LIGHT), 0);
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [level(100)]);
    assert.equal(m.cached('Brightness', LIGHT), 100);
    await m.set('Brightness', 40, LIGHT);
    assert.deepEqual(sent(m), [level(40)]);
    await m.set('On', false, LIGHT);
    assert.deepEqual(sent(m), [level(0)]);
    assert.equal(m.cached('On', LIGHT), false);
    assert.equal(m.cached('Brightness', LIGHT), 40);
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [level(40)]);
    await m.set('Brightness', 0, LIGHT);
    assert.deepEqual(sent(m), [level(0)]);
    assert.equal(m.state.nightlightStatus, 'off');
  });

  test('coalesces on and brightness', async () => {
    const m = await mount('Classic300S');
    await m.scene(['On', true, LIGHT], ['Brightness', 60, LIGHT]);
    assert.deepEqual(sent(m), [level(60)]);
    await m.scene(['Brightness', 30, LIGHT], ['On', false, LIGHT]);
    assert.deepEqual(sent(m), [level(0)]);
    await m.scene(['On', true, LIGHT], ['Brightness', 0, LIGHT]);
    assert.deepEqual(sent(m), [level(60)]);
  });

  test('is independent of humidifier power', async () => {
    const m = await mount('Classic300S', { status: { enabled: false } });
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [level(100)]);
    await m.scene(['Active', 0], ['On', false, LIGHT]);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setNightLightBrightness']);
    m.cloud.clear();
    m.cloud.handler = (c) => (c.op === 'setSwitch' ? refusal(11000000) : undefined);
    await rejectsHap(m.scene(['Active', 1], ['On', true, LIGHT]));
    assert.equal(m.state.nightlightStatus, 'on');
    assert.equal(m.device.isOn, false);
  });

  test('follows polled state', async () => {
    const m = await mount('Classic300S');
    await m.report({ night_light_brightness: 50 });
    assert.equal(m.cached('On', LIGHT), true);
    assert.equal(m.cached('Brightness', LIGHT), 50);
    await m.report({ night_light_brightness: 0 });
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [level(50)]);
  });

  test('OasisMist 1000S uses its own commands', async () => {
    const m = await mount('LUH-M101S-WEUR', { status: { nightLight: { nightLightSwitch: 0, brightness: 70 } } });
    assert.equal(await m.get('On', LIGHT), false);
    assert.equal(await m.get('Brightness', LIGHT), 70);
    await m.set('On', true, LIGHT);
    await m.set('Brightness', 20, LIGHT);
    await m.set('On', false, LIGHT);
    assert.deepEqual(sent(m), [
      ['setNightLightStatus', { nightLightSwitch: 1 }],
      ['setLightStatus', { brightness: 20, nightLightSwitch: 1 }],
      ['setNightLightStatus', { nightLightSwitch: 0 }],
    ]);
    const zero = await mount('LUH-M101S-WEUR');
    await zero.set('On', true, LIGHT);
    assert.deepEqual(sent(zero), [['setLightStatus', { brightness: 100, nightLightSwitch: 1 }]]);
  });

  test('Sprout keeps its brightness while off', async () => {
    const m = await mount('LEH-B381S', { status: { nightLight: { nightLightSwitch: 1, brightness: 12, colorTemperature: 4000 } } });
    assert.equal(await m.get('Brightness', LIGHT), 12);
    await m.set('On', false, LIGHT);
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [
      ['setLightStatus', { brightness: 12, colorTemperature: 4000, nightLightSwitch: 0 }],
      ['setLightStatus', { brightness: 12, colorTemperature: 4000, nightLightSwitch: 1 }],
    ]);
  });

  test('unknown state', async () => {
    const m = await mount('Classic300S', { prepare: (c) => { delete c.status.night_light_brightness; } });
    assert.equal(await m.get('On', LIGHT), false);
  });

  const shown = (m: Mounted) => [m.cached('On', LIGHT), m.cached('Brightness', LIGHT)];

  test('a commanded state survives stale reads', async () => {
    const m = await mount('Classic300S');
    await m.set('Brightness', 60, LIGHT);
    await m.report();
    assert.equal(m.state.nightlightBrightness, 0);
    assert.deepEqual(shown(m), [true, 60]);
    await m.report({ night_light_brightness: 60 });
    await m.set('On', false, LIGHT);
    await m.report();
    assert.deepEqual(shown(m), [false, 60]);
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [level(60), level(0), level(60)]);
    await m.report({ night_light_brightness: 0 });
    assert.deepEqual(shown(m), [true, 60], 'the cloud caught the state between two commands');
    await m.report({ night_light_brightness: 60 });
    await m.report({ night_light_brightness: 0 });
    assert.equal(m.cached('On', LIGHT), false, 'released once confirmed');
  });

  test('a brightness chosen elsewhere ends the hold', async () => {
    const m = await mount('Classic300S', { status: { night_light_brightness: 20 } });
    await m.set('Brightness', 80, LIGHT);
    await m.report({ night_light_brightness: 50 });
    assert.deepEqual(shown(m), [true, 50]);
  });

  test('a refused command holds nothing', async () => {
    const m = await mount('Classic300S');
    refuse(m, 'setNightLightBrightness');
    await rejectsHap(m.set('On', true, LIGHT));
    await m.report();
    assert.equal(m.cached('On', LIGHT), false);
  });

  test('Sprout resumes the brightness just chosen after a stale read', async () => {
    const m = await mount('LEH-B381S', { status: { nightLight: { nightLightSwitch: 1, brightness: 12, colorTemperature: 4000 } } });
    const cmd = (brightness: number, nightLightSwitch: number) => ['setLightStatus', { brightness, colorTemperature: 4000, nightLightSwitch }];
    await m.set('Brightness', 80, LIGHT);
    await m.report();
    assert.deepEqual(shown(m), [true, 80]);
    await m.set('On', false, LIGHT);
    await m.report();
    assert.deepEqual(shown(m), [false, 80]);
    await m.set('On', true, LIGHT);
    assert.deepEqual(sent(m), [cmd(80, 1), cmd(80, 0), cmd(80, 1)]);
  });

  test('OasisMist 1000S holds power and brightness', async () => {
    const m = await mount('LUH-M101S-WEUR', { status: { nightLight: { nightLightSwitch: 0, brightness: 70 } } });
    await m.set('On', true, LIGHT);
    await m.report();
    assert.deepEqual(shown(m), [true, 70]);
    await m.set('Brightness', 30, LIGHT);
    await m.report({ nightLight: { nightLightSwitch: 1, brightness: 70 } });
    assert.deepEqual(shown(m), [true, 30]);
    await m.report({ nightLight: { nightLightSwitch: 1, brightness: 30 } });
    await m.report({ nightLight: { nightLightSwitch: 0, brightness: 30 } });
    assert.deepEqual(shown(m), [false, 30]);
  });
});

describe('RGB night light', () => {
  const rgb = (over: Json = {}) => mount('LUH-O451S-WEU', {
    status: { rgbNightLight: { action: 'on', colorMode: 'color', brightness: 100, red: 255, green: 0, blue: 0, speed: 0, colorSliderLocation: 0, ...over } },
  });
  const color = (m: Mounted) => [m.state.rgbNightlightRed, m.state.rgbNightlightGreen, m.state.rgbNightlightBlue];

  test('reads color and brightness', async () => {
    const m = await mount('LUH-D301S-WUSR');
    assert.equal(await m.get('On', LIGHT), true);
    // 78 within the device's 40-100.
    assert.equal(await m.get('Brightness', LIGHT), 64);
    assert.equal(await m.get('Hue', LIGHT), 165);
    assert.equal(await m.get('Saturation', LIGHT), 91);
  });

  test('one command carries power, brightness and color', async () => {
    const m = await rgb({ action: 'off' });
    await m.scene(['On', true, LIGHT], ['Brightness', 100, LIGHT], ['Hue', 240, LIGHT], ['Saturation', 100, LIGHT]);
    assert.deepEqual(m.cloud.ops, ['setLightStatus']);
    const d = m.cloud.last.data;
    assert.deepEqual([d.action, d.brightness, d.red, d.green, d.blue, d.colorMode], ['on', 100, 0, 0, 255, 'color']);
    assert.equal(m.cached('On', LIGHT), true);
    assert.equal(m.cached('Hue', LIGHT), 240);
  });

  test('a single component keeps the other', async () => {
    const m = await rgb({ red: 0, green: 255, blue: 0 });
    await m.set('Saturation', 50, LIGHT);
    assert.deepEqual(color(m), [128, 255, 128]);
    await m.set('Hue', 200, LIGHT);
    assert.deepEqual(color(m), [128, 212, 255]);
    assert.equal(await m.get('Hue', LIGHT), 200);
    assert.equal(await m.get('Saturation', LIGHT), 50);
  });

  test('hue survives white and a restart', async () => {
    const m = await rgb();
    await m.scene(['Hue', 300, LIGHT], ['Saturation', 0, LIGHT]);
    assert.deepEqual(color(m), [255, 255, 255]);
    assert.equal(await m.get('Hue', LIGHT), 300);
    const r = await m.remount({ status: { rgbNightLight: { action: 'on', colorMode: 'color', brightness: 100, red: 255, green: 255, blue: 255 } } });
    assert.equal(await r.get('Hue', LIGHT), 300);
    await r.set('Saturation', 100, LIGHT);
    assert.deepEqual(color(r), [255, 0, 255]);
  });

  test('power and brightness leave the color mode alone', async () => {
    const m = await rgb({ colorMode: 'marquee' });
    await m.set('Brightness', 80, LIGHT);
    assert.equal(m.cloud.last.data.colorMode, 'marquee');
    assert.equal(m.cloud.last.data.brightness, 88);
    await m.set('On', false, LIGHT);
    assert.equal(m.cloud.last.data.action, 'off');
    assert.equal(m.cached('Brightness', LIGHT), 80);
    await m.set('On', true, LIGHT);
    assert.deepEqual([m.cloud.last.data.action, m.cloud.last.data.brightness], ['on', 88]);
    await m.scene(['On', false, LIGHT], ['Hue', 90, LIGHT]);
    assert.equal(m.cloud.last.data.action, 'off');
    assert.equal(m.cached('Hue', LIGHT), 0);
  });

  test('replaying the displayed color keeps the cycling effect', async () => {
    const m = await rgb({ action: 'off', colorMode: 'marquee', brightness: 91, red: 255, green: 255, blue: 255 });
    assert.deepEqual([await m.get('Hue', LIGHT), await m.get('Saturation', LIGHT), await m.get('Brightness', LIGHT)], [0, 0, 85]);
    await m.scene(['On', true, LIGHT], ['Brightness', 85, LIGHT], ['Hue', 0, LIGHT], ['Saturation', 0, LIGHT]);
    assert.deepEqual([m.cloud.last.data.action, m.cloud.last.data.colorMode, m.cloud.last.data.brightness], ['on', 'marquee', 91]);
    assert.equal(m.persisted.length, 0);
    await m.set('Hue', 240, LIGHT);
    assert.equal(m.cloud.last.data.colorMode, 'color');
    assert.deepEqual(color(m), [0, 0, 255]);
  });

  test('replaying a rounded color is no change', async () => {
    const m = await mount('LUH-D301S-WUSR');
    await m.scene(['Hue', await m.get('Hue', LIGHT), LIGHT], ['Saturation', await m.get('Saturation', LIGHT), LIGHT]);
    assert.equal(m.persisted.length, 0);
    assert.equal(m.cloud.last.data.brightness, 78);
  });

  test('a lone hue on white gets full saturation', async () => {
    const m = await rgb({ red: 255, green: 255, blue: 255 });
    await m.set('Hue', 120, LIGHT);
    assert.deepEqual(color(m), [0, 255, 0]);
    assert.equal(m.cached('Saturation', LIGHT), 100);
  });

  test('a color turns the light on', async () => {
    const m = await rgb({ action: 'off' });
    await m.set('Hue', 120, LIGHT);
    assert.equal(m.cached('On', LIGHT), true);
    assert.deepEqual(color(m), [0, 255, 0]);
  });

  test('the slider spans the brightness the device accepts', async () => {
    const m = await rgb();
    for (const [asked, level] of [[1, 40], [10, 45], [50, 70], [100, 100]]) {
      await m.set('Brightness', asked, LIGHT);
      assert.equal(m.cloud.last.data.brightness, level);
      assert.equal(m.cached('Brightness', LIGHT), asked);
    }
    await m.scene(['Brightness', 50, LIGHT], ['Hue', 200, LIGHT]);
    assert.equal(m.cloud.last.data.brightness, 70);
    assert.equal(m.cached('Brightness', LIGHT), 50);
    for (let level = 40; level <= 100; level++) assert.equal(fromSlider(toSlider(level, 40), 40), level);
    assert.deepEqual([toSlider(20, 40), toSlider(37, 1), fromSlider(37, 1)], [1, 37, 37]);
  });

  test('a rejected color is not remembered', async () => {
    const m = await rgb();
    refuse(m, 'setLightStatus');
    await rejectsHap(m.set('Hue', 120, LIGHT));
    assert.equal(await m.get('Hue', LIGHT), 0);
    assert.equal(m.persisted.length, 0);
  });

  test('unknown color', async () => {
    const m = await mount('LUH-O451S-WEU', { prepare: (c) => { delete c.status.rgbNightLight; } });
    assert.equal(await m.get('On', LIGHT), false);
    assert.equal(await m.get('Hue', LIGHT), 0);
    await m.set('Hue', 60, LIGHT);
    assert.equal(m.state.rgbNightlightStatus, 'on');
    assert.deepEqual(color(m), [255, 255, 0]);
    assert.equal(await m.get('Hue', LIGHT), 60);
    assert.equal(await m.get('Saturation', LIGHT), 100);
  });

  test('color memory', () => {
    assert.equal(rgbToTint([0, 0, 0]), null);
    assert.deepEqual(tintToRgb({ hue: 360, saturation: 100 }), [255, 0, 0]);
    const t = new TintMemory({ hue: 'x' });
    assert.equal(t.resolve(null), null);
    assert.deepEqual(t.resolve([0, 255, 0]), { hue: 120, saturation: 100 });
    t.remember({ hue: 200, saturation: 80 });
    assert.deepEqual(t.resolve([0, 0, 0]), { hue: 200, saturation: 80 });
    assert.deepEqual(t.resolve([255, 255, 255]), { hue: 200, saturation: 0 });
    assert.deepEqual(t.resolve([255, 0, 0]), { hue: 0, saturation: 100 });
    assert.deepEqual(completeTint(null, undefined, 40), { hue: 0, saturation: 40 });
    assert.deepEqual([flag('on'), flag('off'), flag('unknown'), flag(null)], [true, false, null, null]);
  });
});

describe('warm mist', () => {
  const open = (status: Json = {}) => mount('LUH-O451S-WUS', { ...only('warmMist'), status });
  const warm = (level: number) => ['setVirtualLevel', { type: 'warm', level, id: 0 }];

  test('levels', async () => {
    const m = await open();
    assert.equal(m.svc(WARM).displayName, 'Warm Mist');
    assert.equal(await m.get('Active', WARM), 1);
    assert.equal(await m.get('RotationSpeed', WARM), 33);
    await m.set('RotationSpeed', 100, WARM);
    assert.deepEqual(sent(m), [warm(3)]);
    assert.equal(m.state.warmMistLevel, 3);
    await m.set('RotationSpeed', 0, WARM);
    assert.deepEqual(sent(m), [warm(0)]);
    assert.equal(m.cached('Active', WARM), 0);
    await m.set('Active', 1, WARM);
    assert.deepEqual(sent(m), [warm(3)]);
    await m.set('Active', 1, WARM);
    assert.deepEqual(sent(m), [warm(3)]);
  });

  test('defaults to the middle level', async () => {
    const m = await open({ warm_enabled: false, warm_level: 0 });
    assert.equal(await m.get('Active', WARM), 0);
    await m.set('Active', 0, WARM);
    assert.deepEqual(sent(m), [warm(0)], 'off is always sent while the unit runs');
    await m.set('Active', 1, WARM);
    assert.deepEqual(sent(m), [warm(2)]);
  });

  test('a commanded level survives a stale read', async () => {
    const m = await open({ warm_enabled: false, warm_level: 0 });
    await m.set('RotationSpeed', 67, WARM);
    await m.report();
    assert.equal(m.state.warmMistLevel, 0);
    assert.equal(m.cached('Active', WARM), 1);
    assert.equal(m.cached('RotationSpeed', WARM), 67);
    await m.set('Active', 0, WARM);
    assert.deepEqual(sent(m), [warm(2), warm(0)]);
  });

  test('a mode change drops the held level and re-reads', async () => {
    const m = await mount('LUH-O451S-WUS', { config: { extras: { warmMist: true, modes: true } }, status: { warm_enabled: false, warm_level: 0 } });
    const polls = followUps(m);
    await m.set('RotationSpeed', 100, WARM);
    assert.equal(polls.length, 0);
    await m.set('On', true, 'sleep-mode');
    assert.equal(polls.length, 1);
    await m.report({ mode: 'sleep' });
    assert.equal(m.cached('Active', WARM), 0);
  });

  test('the LV600S keeps a held level when it starts following a target', async () => {
    const m = await mount('LUH-A602S-WUS', { ...only('warmMist'), status: { warm_enabled: false, warm_level: 0 } });
    followUps(m);
    await m.set('RotationSpeed', 100, WARM);
    await m.set('TargetHumidifierDehumidifierState', 1);
    assert.deepEqual(m.cloud.last.data, { mode: 'humidity' });
    await m.report();
    assert.deepEqual([m.cached('Active', WARM), m.cached('RotationSpeed', WARM)], [1, 100]);
  });

  test('refusals', async () => {
    const m = await open();
    const polls = followUps(m);
    refuse(m, 'setVirtualLevel');
    await rejectsHap(m.set('Active', 0, WARM));
    assert.equal(await m.get('Active', WARM), 1);
    polls.length = 0;
    refuse(m, 'setVirtualLevel', 11005000);
    await m.set('Active', 0, WARM);
    assert.deepEqual(sent(m), [warm(0), warm(0)]);
    assert.equal(polls.length, 1);
    let on = false;
    m.cloud.handler = (c) => {
      if (c.op === 'setSwitch') on = true;
      return c.op === 'setVirtualLevel' && !on ? refusal(11005000) : undefined;
    };
    await m.set('RotationSpeed', 100, WARM);
    assert.deepEqual(sent(m), [warm(3), ['setSwitch', { enabled: true, id: 0 }], warm(3)]);
  });

  test('a disabled warmer reads off whatever level is stored', async () => {
    const m = await open({ warm_enabled: false, warm_level: 3 });
    assert.equal(await m.get('Active', WARM), 0);
    assert.equal(await m.get('RotationSpeed', WARM), 67, 'the middle level, which turning on uses');
  });

  test('while off the slider shows the level turning on resumes', async () => {
    // The Home app repeats the shown speed when a fan tile is tapped.
    const tap = async (m: Mounted) => m.scene(['Active', 1, WARM], ['RotationSpeed', await m.get('RotationSpeed', WARM), WARM]);
    const m = await mount('LUH-A602S-WUS', { ...only('warmMist'), status: { enabled: true, warm_enabled: true, warm_level: 1 } });
    await m.set('Active', 0, WARM);
    assert.equal(m.cached('Active', WARM), 0);
    assert.equal(m.cached('RotationSpeed', WARM), 33);
    sent(m);
    await tap(m);
    assert.deepEqual(sent(m), [warm(1)]);

    await m.set('RotationSpeed', 100, WARM);
    await m.report({ warm_enabled: true, warm_level: 3 });
    await m.set('RotationSpeed', 0, WARM);
    await m.report({ warm_enabled: false, warm_level: 0 });
    assert.equal(m.cached('RotationSpeed', WARM), 100);
    sent(m);
    await tap(m);
    assert.deepEqual(sent(m), [warm(3)]);

    const fresh = await open({ enabled: false, warm_enabled: false, warm_level: 0 });
    assert.equal(await fresh.get('RotationSpeed', WARM), 67);
    await tap(fresh);
    assert.deepEqual(sent(fresh), [['setSwitch', { enabled: true, id: 0 }], warm(2)]);
  });

  test('a level chosen elsewhere ends the hold', async () => {
    const m = await open();
    await m.set('RotationSpeed', 100, WARM);
    await m.report({ warm_level: 2 });
    assert.equal(m.cached('RotationSpeed', WARM), 67);
  });

  test('depends on humidifier power', async () => {
    const m = await open({ enabled: false });
    assert.equal(await m.get('Active', WARM), 0);
    assert.equal(await m.get('RotationSpeed', WARM), 33, 'the level the unit resumes at');
    await m.set('Active', 0, WARM);
    assert.deepEqual(sent(m), []);
    await m.scene(['RotationSpeed', 0], ['Active', 1, WARM], ['RotationSpeed', 67, WARM]);
    assert.deepEqual(sent(m), [['setSwitch', { enabled: true, id: 0 }], warm(2)]);
    assert.equal(m.cached('Active'), 1);
    await m.scene(['Active', 0], ['Active', 0, WARM]);
    assert.deepEqual(m.cloud.ops, ['setSwitch']);
    assert.equal(m.cached('Active', WARM), 0);
  });

  test('LV600S (LUH-A603S) command', async () => {
    const m = await mount('LUH-A603S-WUS', only('warmMist'));
    await m.set('RotationSpeed', 100, WARM);
    assert.deepEqual(m.cloud.last.data, { levelIdx: 0, levelType: 'warm', mistLevel: 0, warmLevel: 3 });
    await m.scene(['Active', 0, WARM], ['RotationSpeed', 50, WARM]);
    assert.equal(m.state.warmMistEnabled, false);
  });

  test('unknown level', async () => {
    const m = await mount('LUH-A602S-WUS', { ...only('warmMist'), prepare: (c) => { delete c.status.warm_level; } });
    assert.equal(await m.get('Active', WARM), 0);
    await m.set('Active', 1, WARM);
    assert.equal(m.cached('Active', WARM), 1);
  });
});

describe('settings', () => {
  test('display shows the configured setting', async () => {
    const m = await mount('Classic300S', { ...only('display'), status: { enabled: false, display: false } });
    assert.equal(await m.get('On', 'display'), true);
    await m.set('On', false, 'display');
    assert.deepEqual(sent(m), [['setDisplay', { state: false }]]);
    const bare = await mount('Classic300S', { ...only('display'), prepare: (c) => { delete c.status.configuration; } });
    assert.equal(await bare.get('On', 'display'), true);
  });

  test('a refusal while asleep or off is tolerated', async () => {
    const m = await mount('LEH-S601S', { config: { extras: { display: true, modes: true } } });
    m.cloud.handler = (c) => (c.op === 'setDisplay' && m.state.mode === 'sleep' ? refusal(11018000) : undefined);
    await m.scene(['On', true, 'sleep-mode'], ['On', false, 'display']);
    assert.deepEqual(m.cloud.ops, ['setHumidityMode', 'setDisplay']);
    assert.equal(m.state.mode, 'sleep');
    assert.equal(m.log.text('warn'), '');

    const off = await mount('LUH-M101S-WUS', only('display'));
    refuse(off, 'setDisplay', 11005000);
    await off.set('On', false, 'display');
    refuse(off, 'setDisplay', -1);
    await off.scene(['Active', 0], ['On', false, 'display']);
    assert.equal(off.device.isOn, false);
    off.cloud.handler = null;
    off.cloud.failCommands = CODES.rejected;
    await rejectsHap(off.set('On', false, 'display'));
  });

  test('a refusal while running is reported', async () => {
    const m = await mount('LEH-S601S', only('display'));
    refuse(m, 'setDisplay', 11018000);
    await rejectsHap(m.set('On', false, 'display'));
    assert.equal(await m.get('On', 'display'), true);
  });

  test('display reflects a change at once on every driver', async () => {
    for (const model of ['Classic200S', 'LUH-M101S-WUS', 'LEH-S601S', 'LEH-B381S', 'LUH-A603S-WUS']) {
      const m = await mount(model, only('display'));
      await m.set('On', false, 'display');
      assert.equal(m.cached('On', 'display'), false, model);
      assert.equal(m.state.displaySetStatus, 'off');
    }
  });

  test('timer is armed after power-on', async () => {
    for (const model of ['Classic300S', 'LUH-M101S-WUS', 'LUH-A603S-WUS']) {
      const m = await mount(model, { ...only('timer'), status: { enabled: false, powerSwitch: 0 } });
      await m.scene(['On', true, 'timer'], ['Active', 1]);
      assert.equal(m.cloud.ops[0], 'setSwitch');
      assert.match(m.cloud.ops[1], /^addTimer/);
      assert.equal(m.cloud.timer?.action, 'off');
      assert.equal(m.cached('On', 'timer'), true);
      await m.set('On', false, 'timer');
      assert.equal(m.cloud.timer, null);
    }
  });

  test('the timer action follows the commanded power state through a stale read', async () => {
    for (const model of ['Classic300S', 'LUH-M101S-WUS', 'LUH-A603S-WUS']) {
      const m = await mount(model, { ...only('timer'), status: { enabled: false, powerSwitch: 0 } });
      followUps(m);
      await m.set('Active', 1);
      await m.report();
      assert.equal(m.device.isOn, false, model);
      await m.set('On', true, 'timer');
      assert.equal(m.cloud.timer?.action, 'off', model);

      const off = await mount(model, only('timer'));
      followUps(off);
      await off.set('Active', 0);
      await off.report();
      await off.set('On', true, 'timer');
      assert.equal(off.cloud.timer?.action, 'on', model);
    }
  });

  test('a timer just set survives a stale countdown in the status', async () => {
    for (const model of ['LUH-M101S-WUS', 'LUH-A603S-WUS']) {
      const m = await mount(model, only('timer'));
      await m.report();
      await m.set('On', true, 'timer');
      await m.report({ timerRemain: 0 });
      assert.equal(m.cached('On', 'timer'), true, model);
      await m.set('On', false, 'timer');
      await m.report({ timerRemain: 3500 });
      assert.equal(m.cached('On', 'timer'), false, model);
    }
  });

  test('auto stop', async () => {
    const m = await mount('Classic300S', only('settings'));
    assert.equal(m.svc('auto-stop').displayName, 'Auto Stop');
    const polls = followUps(m);
    await m.set('On', true, 'auto-stop');
    assert.deepEqual(sent(m), [['setAutomaticStop', { enabled: true }]]);
    assert.equal(m.state.automaticStopConfig, true);
    assert.equal(polls.length, 0);
    await m.report({ mode: 'auto', humidity: 70, automatic_stop_reach_target: true, configuration: { ...m.cloud.status.configuration, automatic_stop: true } });
    assert.equal(m.cached(STATE), 1);
    await m.set('On', false, 'auto-stop');
    assert.equal(polls.length, 1);
    assert.equal(m.cached(STATE), 2);
    await m.report();
    assert.equal(m.cached('On', 'auto-stop'), false, 'held through a stale read');
    assert.equal(m.cached(STATE), 2);

    const s = await mount('LEH-S601S', only('settings'));
    await s.set('On', true, 'auto-stop');
    assert.deepEqual(sent(s), [['setAutoStopSwitch', { autoStopSwitch: 1 }]]);
  });

  test('auto dry controls the automatic drying setting', async () => {
    const m = await mount('LEH-S601S', { ...only('settings'), status: { powerSwitch: 0 } });
    assert.equal(m.svc('drying-mode').displayName, 'Auto Dry');
    assert.equal(await m.get('On', 'drying-mode'), true);
    await m.set('On', false, 'drying-mode');
    assert.deepEqual(sent(m), [['setDryingMode', { autoDryingSwitch: 0 }]]);
    assert.equal(m.state.dryingModeAutoSwitch, 'off');
    await m.report({ powerSwitch: 1, dryingMode: { dryingLevel: 1, autoDryingSwitch: 0, dryingState: 1, dryingRemain: 100 } });
    assert.equal(m.cached(STATE), 1);
    assert.equal(await m.get('On', 'drying-mode'), false);
    const none = await mount('LEH-S601S', { ...only('settings'), prepare: (c) => { delete c.status.dryingMode; } });
    assert.equal(await none.get('On', 'drying-mode'), false);
  });
});
