// Replays of status responses and refusals published by owners of real humidifiers.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type Json, type Mounted, mount } from '../helpers/harness';

const STATE = 'CurrentHumidifierDehumidifierState';
const TARGET = 'TargetHumidifierDehumidifierState';
const THRESHOLD = 'RelativeHumidityHumidifierThreshold';
const INACTIVE = 0, IDLE = 1, HUMIDIFYING = 2;

/** Mount with `status` replacing the fixture's status entirely. */
const replay = (model: string, status: Json, deviceType?: string): Promise<Mounted> => mount(model, {
  config: { extras: true },
  raw: deviceType ? { deviceType } : {},
  prepare: (c) => { c.details!.result.result = structuredClone(status); },
});

async function expect(m: Mounted, values: Record<string, unknown>): Promise<void> {
  for (const [key, want] of Object.entries(values)) {
    const [ref, name] = key.includes('/') ? key.split('/') : [undefined, key];
    const got = await m.get(name, ref);
    assert.equal(typeof got === 'number' ? Number(got.toFixed(1)) : got, want, key);
  }
}
const main = (active: number, state: number, target: number, humidity: number, threshold: number, mist: number) => ({
  Active: active, [STATE]: state, [TARGET]: target, CurrentRelativeHumidity: humidity, [THRESHOLD]: threshold, RotationSpeed: mist,
});
const ops = (m: Mounted) => m.cloud.commands.map((c) => [c.op, c.data]);

describe('captured status', () => {
  test('Superior 6000S drying its filters (pyvesync #420)', async () => {
    const m = await replay('LEH-S601S', {
      powerSwitch: 1, humidity: 41, targetHumidity: 40, virtualLevel: 5, mistLevel: 2, workMode: 'humidity', waterLacksState: 0,
      waterTankLifted: 0, autoStopSwitch: 1, autoStopState: 1, screenSwitch: 0, screenState: 0, scheduleCount: 0, timerRemain: 0,
      errorCode: 0, autoPreference: 1, childLockSwitch: 1, filterLifePercent: 77, temperature: 631, maxLevelNotify: 0,
      waterShortageDryingSwitch: 1, humidityPreference: 1, dryingMode: { dryingLevel: 1, autoDryingSwitch: 1, dryingState: 1, dryingRemain: 2557 },
      isSupportSensor: 1, sensorContent: { sensorStatus: 'noDevices' }, waterPump: { cleanStatus: 0, remainTime: 0, totalTime: 65 },
      lastDryingCompletedTime: 1761418799, afterDryLastHumidityTime: 1761365101,
    });
    await expect(m, {
      ...main(1, IDLE, 1, 41, 40, 56), LockPhysicalControls: 1, 'filter/FilterLifeLevel': 77, 'temperature/CurrentTemperature': 17.3,
      'drying-mode/On': true, 'auto-stop/On': true, 'display/On': false,
    });
    await m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 50]);
    assert.deepEqual(ops(m), [
      ['setSwitch', { powerSwitch: 1, switchIdx: 0 }], ['setHumidityMode', { workMode: 'humidity' }], ['setTargetHumidity', { targetHumidity: 50 }],
    ]);
    await expect(m, { [STATE]: HUMIDIFYING });
  });

  test('Superior 6000S humidifying after a paused cycle (pyvesync #256)', async () => {
    const m = await replay('LEH-S601S', {
      powerSwitch: 1, humidity: 42, targetHumidity: 48, virtualLevel: 5, mistLevel: 2, workMode: 'humidity', waterLacksState: 0,
      waterTankLifted: 0, autoStopSwitch: 1, autoStopState: 0, screenSwitch: 1, screenState: 1, scheduleCount: 0, timerRemain: 0,
      errorCode: 0, autoPreference: 1, childLockSwitch: 0, filterLifePercent: 90, temperature: 662, maxLevelNotify: 0,
      waterShortageDryingSwitch: 1, humidityPreference: 1, dryingMode: { dryingLevel: 1, autoDryingSwitch: 1, dryingState: 2, dryingRemain: 7200 },
      isSupportSensor: 1, sensorContent: { sensorStatus: 'noDevices' }, waterPump: { cleanStatus: 0, remainTime: 0, totalTime: 65 },
    });
    await expect(m, { ...main(1, HUMIDIFYING, 1, 42, 48, 56), 'temperature/CurrentTemperature': 19, 'display/On': true });
    await m.set(TARGET, 1);
    assert.deepEqual(ops(m), []);
  });

  test('Superior 6000S off in sleep (pyvesync #522)', async () => {
    const m = await replay('LEH-S601S', {
      powerSwitch: 0, humidity: 38, targetHumidity: 30, virtualLevel: 0, mistLevel: 0, workMode: 'sleep', waterLacksState: 0,
      waterTankLifted: 0, autoStopSwitch: 1, autoStopState: 0, screenSwitch: 1, screenState: 0, scheduleCount: 0, timerRemain: 0,
      errorCode: 0, totalWorkTime: 9485700, supportCalibrationSensors: ['humidity'], autoPreference: 1, childLockSwitch: 0,
      filterLifePercent: 100, temperature: 708, maxLevelNotify: 0, waterShortageDryingSwitch: 0, humidityPreference: 1,
      dryingMode: { dryingLevel: 2, autoDryingSwitch: 1, dryingState: 2, dryingRemain: 1635 },
      isSupportSensor: 1, sensorContent: { sensorStatus: 'noDevices' }, waterPump: { cleanStatus: 0, remainTime: 0, totalTime: 65 },
      lastDryingCompletedTime: 1780867576, afterDryLastHumidityTime: 0,
    });
    await expect(m, { ...main(0, INACTIVE, 0, 38, 30, 0), 'sleep-mode/On': false, 'display/On': false });
    await m.set(THRESHOLD, 45);
    assert.deepEqual(m.cloud.ops, ['setSwitch', 'setHumidityMode', 'setTargetHumidity']);
    assert.deepEqual(m.cloud.commands[1].data, { workMode: 'humidity' });
  });

  test('Classic 300S with the stop flag set in manual (home-assistant/core #100786)', async () => {
    const m = await replay('Classic300S', {
      enabled: true, humidity: 62, mist_virtual_level: 2, mist_level: 1, mode: 'manual', water_lacks: false, humidity_high: false,
      water_tank_lifted: false, display: false, automatic_stop_reach_target: true, night_light_brightness: 0,
      configuration: { auto_target_humidity: 64, display: false, automatic_stop: true },
    }, 'LUH-A601S-WUSB');
    await expect(m, { ...main(1, HUMIDIFYING, 0, 62, 64, 22), 'night-light/On': false, 'display/On': false });
  });

  test('Classic 300S off above its target (#13)', async () => {
    const m = await replay('Classic300S', {
      enabled: false, mist_virtual_level: 5, mist_level: 2, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 58,
      humidity_high: false, display: false, automatic_stop_reach_target: true, night_light_brightness: 0,
      configuration: { auto_target_humidity: 45, display: true, automatic_stop: true },
    });
    await expect(m, { ...main(0, INACTIVE, 1, 58, 45, 0), 'display/On': true });
    await m.set('Active', 1);
    await expect(m, main(1, IDLE, 1, 58, 45, 56));
  });

  test('Classic 200S paused at its target (pyvesync #114)', async () => {
    const m = await replay('Classic200S', {
      enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 42,
      humidity_high: false, indicator_light_switch: true, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 40, indicator_light_switch: true, automatic_stop: true },
    });
    await expect(m, { ...main(1, IDLE, 1, 42, 40, 11), 'display/On': true });
  });

  test('Dual 200S with a cycling night light (homebridge-levoit-humidifiers #43)', async () => {
    const m = await replay('LUH-D301S-WUSR', {
      enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 35,
      humidity_high: false, display: true, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 40, display: true, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 0 },
      rgbNightLight: { action: 'off', colorMode: 'marquee', speed: 0, brightness: 91, red: 255, green: 255, blue: 255, colorSliderLocation: 61 },
    });
    const L = 'night-light';
    await expect(m, { ...main(1, IDLE, 1, 35, 40, 50), [`${L}/On`]: false, [`${L}/Brightness`]: 85, [`${L}/Hue`]: 0, [`${L}/Saturation`]: 0 });
    await m.scene(['On', true, L], ['Brightness', 85, L], ['Hue', 0, L], ['Saturation', 0, L]);
    assert.equal(m.cloud.last.data.colorMode, 'marquee');
    assert.equal(m.cloud.last.data.brightness, 91);
  });

  test('OasisMist 4.5L with a dim night light (pyvesync #487)', async () => {
    const m = await replay('LUH-O451S-WEU', {
      enabled: false, mist_virtual_level: 9, mist_level: 3, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 38,
      humidity_high: false, display: false, warm_enabled: false, warm_level: 0, automatic_stop_reach_target: false,
      configuration: { auto_target_humidity: 50, display: false, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 0 },
      rgbNightLight: { action: 'off', colorMode: 'color', speed: 0, brightness: 40, red: 18, green: 102, blue: 1, colorSliderLocation: 42 },
    });
    await expect(m, {
      ...main(0, INACTIVE, 1, 38, 50, 0), 'night-light/Brightness': 1, 'night-light/Hue': 109, 'night-light/Saturation': 99, 'warm-mist/Active': 0,
    });
  });
});

describe('captured sequences', () => {
  const envelope = (code: number, msg?: string) => ({
    traceId: '1763230959', code: 0, msg: 'request success', module: null, stacktrace: null,
    result: { traceId: '1763230959', code, ...(msg ? { result: { msg } } : {}) },
  });

  test('OasisMist 1000S refuses targets in manual (home-assistant/core #153976)', async () => {
    const status = {
      powerSwitch: 1, humidity: 51, targetHumidity: 70, virtualLevel: 4, mistLevel: 2, workMode: 'manual', waterLacksState: 0,
      waterTankLifted: 0, autoStopSwitch: 1, autoStopState: 0, screenSwitch: 0, screenState: 0, scheduleCount: 0, timerRemain: 0, errorCode: 0,
    };
    const m = await replay('LUH-M101S-WUS', status);
    await expect(m, main(1, HUMIDIFYING, 0, 51, 70, 44));
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' && m.state.mode === 'manual' ? envelope(11016000) : undefined);
    await m.scene([TARGET, 0], [THRESHOLD, 63], ['RotationSpeed', 100]);
    assert.deepEqual(ops(m), [
      ['setTargetHumidity', { targetHumidity: 63 }], ['setVirtualLevel', { levelIdx: 0, virtualLevel: 9, levelType: 'mist' }],
    ]);
    m.cloud.clear();
    await m.set(THRESHOLD, 59);
    assert.deepEqual(ops(m), [['setHumidityMode', { workMode: 'auto' }], ['setTargetHumidity', { targetHumidity: 59 }]]);
    // The read right after the mode change still showed manual.
    await m.report();
    await expect(m, { [TARGET]: 1, [THRESHOLD]: 59 });
    await m.report({ workMode: 'auto', virtualLevel: 9, mistLevel: 3, targetHumidity: 59 });
    await expect(m, main(1, HUMIDIFYING, 1, 51, 59, 100));
  });

  test('OasisMist 600S refuses mist changes in auto (homebridge-levoit-humidifiers #67)', async () => {
    const m = await replay('LUH-O451S-WUS', {
      enabled: true, mist_virtual_level: 9, mist_level: 3, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 34,
      humidity_high: false, display: true, warm_enabled: true, warm_level: 2, automatic_stop_reach_target: false,
      configuration: { auto_target_humidity: 50, display: true, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 0 },
    }, 'LUH-O601S-KUS');
    await expect(m, { ...main(1, HUMIDIFYING, 1, 34, 50, 100), 'warm-mist/Active': 1, 'warm-mist/RotationSpeed': 67 });
    m.cloud.handler = (c) => (c.op === 'setVirtualLevel' && c.data.type === 'mist' && m.state.mode === 'auto'
      ? envelope(11022000, 'Humidifier auto mode,can not adjust mist level') : undefined);
    await m.set('RotationSpeed', 22);
    assert.deepEqual(ops(m), [['setHumidityMode', { mode: 'manual' }], ['setVirtualLevel', { id: 0, level: 2, type: 'mist' }]]);
  });

  test('OasisMist 4.5L out of water in sleep (pyvesync a81423a)', async () => {
    const m = await replay('LUH-O451S-WUS', {
      enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'sleep', water_lacks: true, water_tank_lifted: false, humidity: 31,
      humidity_high: false, display: false, warm_enabled: false, warm_level: 0, automatic_stop_reach_target: false,
      configuration: { auto_target_humidity: 50, display: true, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 3598 },
    });
    await expect(m, { ...main(1, IDLE, 0, 31, 50, 11), WaterLevel: 0, 'sleep-mode/On': true, 'display/On': true });
    m.cloud.handler = (c) => (c.op === 'setTargetHumidity' && m.state.mode === 'sleep'
      ? envelope(11018000, 'sleep mode cannot set target humidity!') : undefined);
    await m.set(THRESHOLD, 55);
    assert.deepEqual(ops(m), [['setHumidityMode', { mode: 'auto' }], ['setTargetHumidity', { target_humidity: 55 }]]);
  });
});

describe('pause estimate from captured readings', () => {
  const open = (model: string, status: Json, deviceType?: string): Promise<Mounted> => mount(model, {
    config: { extras: { settings: true } },
    raw: deviceType ? { deviceType } : {},
    prepare: (c) => { c.details!.result.result = structuredClone(status); },
  });
  /** The state shown right after `act` and again after a status read that predates it. */
  async function after(m: Mounted, act: () => Promise<void>): Promise<number> {
    m.link.pollLater = () => {};
    await act();
    const now = m.cached(STATE);
    await m.report();
    assert.equal(await m.get(STATE), now, 'after a stale read');
    return now;
  }
  const target = (t: number) => ['setTargetHumidity', { target_humidity: t }];
  const classic = (v: Json, t: number): Json => ({
    enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity_high: false,
    display: true, automatic_stop_reach_target: false, night_light_brightness: 0, ...v,
    configuration: { auto_target_humidity: t, display: true, automatic_stop: true },
  });

  // These two come from the unit's serial link and are written in the shape of a cloud status.
  test('Classic 300S switched on inside its band mists (tuct/levoit session3)', async () => {
    const m = await open('Classic300S', classic({ enabled: false, humidity: 48, mist_virtual_level: 0, mist_level: 0 }, 45));
    assert.equal(await after(m, () => m.set('Active', 1)), HUMIDIFYING);
    assert.deepEqual(ops(m), [['setSwitch', { enabled: true, id: 0 }]]);
    await m.report({ enabled: true });
    await expect(m, { [STATE]: HUMIDIFYING });
  });

  test('Classic 300S stops and resumes across its band (tuct/levoit session5)', async () => {
    const m = await open('Classic300S', classic({ mode: 'manual', humidity: 55, mist_virtual_level: 9, mist_level: 3 }, 45));
    assert.equal(await after(m, () => m.set(TARGET, 1)), IDLE);
    await m.report({ mode: 'auto', humidity: 58, automatic_stop_reach_target: true, mist_virtual_level: 0, mist_level: 0 });
    assert.equal(await after(m, () => m.set(THRESHOLD, 66)), HUMIDIFYING);
    assert.deepEqual(ops(m), [['setHumidityMode', { mode: 'auto' }], target(66)]);
  });

  test('Dual 200S misting above its target keeps on when asked for more (homebridge-levoit-humidifiers #44)', async () => {
    const m = await open('LUH-D301S-WUSR', {
      enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 42,
      humidity_high: false, display: true, automatic_stop_reach_target: false,
      configuration: { auto_target_humidity: 40, display: true, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 0 },
      rgbNightLight: { action: 'on', colorMode: 'color', speed: 0, brightness: 91, red: 20, green: 232, blue: 181, colorSliderLocation: 89 },
    });
    await expect(m, main(1, HUMIDIFYING, 1, 42, 40, 50));
    assert.equal(await after(m, () => m.set(THRESHOLD, 41)), HUMIDIFYING);
    assert.deepEqual(ops(m), [target(41)]);
  });

  test('Dual 200S paused below its target stays paused when asked for less (pyvesync #95)', async () => {
    const m = await open('Dual200S', {
      enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 54,
      humidity_high: false, display: false, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 58, display: false, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 0 },
    });
    await expect(m, main(1, IDLE, 1, 54, 58, 50));
    assert.equal(await after(m, () => m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 58])), IDLE);
    assert.equal(await after(m, () => m.set(THRESHOLD, 57)), IDLE);
    assert.deepEqual(ops(m), [['setSwitch', { enabled: true, id: 0 }], target(58), target(57)]);
    assert.equal(await after(m, () => m.set(THRESHOLD, 60)), HUMIDIFYING);
  });

  test('Dual 200S paused at the lower edge of its band (homebridge-levoit-humidifiers #43)', async () => {
    const m = await open('LUH-D301S-WUSR', {
      enabled: true, mist_virtual_level: 1, mist_level: 1, mode: 'auto', water_lacks: false, water_tank_lifted: false, humidity: 35,
      humidity_high: false, display: true, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 40, display: true, automatic_stop: true }, extension: { schedule_count: 0, timer_remain: 0 },
      rgbNightLight: { action: 'off', colorMode: 'marquee', speed: 0, brightness: 91, red: 255, green: 255, blue: 255, colorSliderLocation: 61 },
    });
    assert.equal(await after(m, () => m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 40])), IDLE);
    assert.equal(await after(m, () => m.set(THRESHOLD, 39)), IDLE);
    assert.equal(await after(m, () => m.set(THRESHOLD, 45)), HUMIDIFYING);
  });

  test('LV600S paused just below its target (home-assistant/core #157210)', async () => {
    // Recorded as pyvesync state. The unit reports no auto stop setting.
    const status = {
      enabled: true, mist_virtual_level: 9, mist_level: 3, mode: 'humidity', water_lacks: false, water_tank_lifted: false, humidity: 68,
      humidity_high: false, display: false, warm_enabled: false, warm_level: 0, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 70, display: false },
    };
    const m = await open('LUH-A602S-WUS', status, 'LUH-A602S-WEUR');
    await expect(m, main(1, IDLE, 1, 68, 70, 100));
    assert.equal(m.find('auto-stop'), undefined);
    assert.equal(await after(m, () => m.set(THRESHOLD, 60)), IDLE);
    assert.deepEqual(ops(m), [target(60)]);
    assert.equal(await after(m, () => m.set(THRESHOLD, 75)), HUMIDIFYING);

    const other = await mount('LUH-A603S-WUS', { status: { workMode: 'humidity', humidity: 68, targetHumidity: 70, autoStopState: 1 } });
    assert.equal(await after(other, () => other.set(THRESHOLD, 69)), IDLE);
  });
});
