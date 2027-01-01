import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Characteristic, CharacteristicProps, CharacteristicValue } from 'homebridge';
import { normalize } from '../../src/accessories/base';
import { C, hap } from '../helpers/harness';

type Props = Partial<Record<keyof CharacteristicProps, unknown>>;
const UUID = 'E863F10D-079E-48FF-8F27-9C2605A29F52';

function custom(props: Props): Characteristic {
  return new hap.Characteristic('Custom', UUID, { format: 'float', perms: ['pr', 'ev'], ...props } as CharacteristicProps);
}

/** Normalize, push the result to HAP and require that HAP takes it without complaint. */
function fit(char: Characteristic, v: CharacteristicValue): CharacteristicValue {
  const warnings: string[] = [];
  const listen = (type: string, message: string) => { if (type !== 'debug-message') warnings.push(message); };
  char.on('characteristic-warning' as any, listen);
  const out = normalize(char, v);
  char.updateValue(out);
  char.removeListener('characteristic-warning' as any, listen);
  assert.deepEqual(warnings, [], `${char.displayName} ${JSON.stringify(char.props)} <- ${String(v)}`);
  if (typeof out === 'number') assert.ok(Math.abs((char.value as number) - out) < 1e-5, `HAP changed ${out} to ${char.value}`);
  else assert.equal(char.value, out);
  return out;
}

describe('normalize', () => {
  test('booleans', () => {
    const on = new C.On();
    for (const v of [true, 1, '1', 'true']) assert.equal(fit(on, v), true);
    for (const v of [false, 0, '0', 'false']) assert.equal(fit(on, v), false);
  });

  test('strings pass through', () => {
    assert.equal(fit(new C.Name(), 'Living Room'), 'Living Room');
    assert.equal(fit(custom({ format: 'string' }), ''), '');
  });

  test('numbers are clamped to the range', () => {
    const c = new C.ColorTemperature();
    assert.equal(fit(c, 100), 140);
    assert.equal(fit(c, 140), 140);
    assert.equal(fit(c, 300), 300);
    assert.equal(fit(c, 500), 500);
    assert.equal(fit(c, 9999), 500);
    assert.equal(fit(new C.CurrentTiltAngle(), -200), -90);
  });

  test('booleans on numeric characteristics become 0 or 1', () => {
    assert.equal(fit(new C.Active(), true), 1);
    assert.equal(fit(new C.Active(), false), 0);
    assert.equal(fit(new C.RotationSpeed(), true), 1);
  });

  test('values outside validValues fall back to the first one', () => {
    const c = new C.TargetHumidifierDehumidifierState();
    c.setProps({ validValues: [2, 1] });
    assert.equal(fit(c, 1), 1);
    assert.equal(fit(c, 2), 2);
    assert.equal(fit(c, 0), 2);
    assert.equal(fit(c, 7), 2);
    assert.equal(fit(new C.AirQuality(), 9), 0);
  });

  test('integers round to whole numbers', () => {
    const c = new C.Brightness();
    assert.equal(fit(c, 41.4), 41);
    assert.equal(fit(c, 41.6), 42);
    for (const format of ['int', 'uint8', 'uint16', 'uint32']) assert.equal(fit(custom({ format }), 12.7), 13, format);
    assert.equal(fit(custom({ format: 'int' }), -12.2), -12);
  });

  test('floats without a step are left alone', () => {
    assert.equal(fit(custom({ format: 'float' }), 123.456789), 123.456789);
    assert.equal(fit(custom({ format: 'float' }), -0.25), -0.25);
    assert.equal(fit(new C.CurrentAmbientLightLevel(), 12.3456), 12.3456);
    assert.equal(fit(new C.CurrentAmbientLightLevel(), 0), 0.0001);
  });

  test('one-sided ranges', () => {
    assert.equal(fit(custom({ minValue: 10 }), 3), 10);
    assert.equal(fit(custom({ minValue: 10 }), 1e6), 1e6);
    assert.equal(fit(custom({ maxValue: 10 }), 30), 10);
    assert.equal(fit(custom({ maxValue: 10 }), -1e6), -1e6);
  });

  test('values snap to the step, counted from the minimum', () => {
    assert.equal(fit(custom({ minValue: 0, maxValue: 100, minStep: 25 }), 30), 25);
    assert.equal(fit(custom({ minValue: 0, maxValue: 100, minStep: 25 }), 40), 50);
    assert.equal(fit(custom({ format: 'int', minValue: 5, maxValue: 95, minStep: 10 }), 22), 25);
    assert.equal(fit(custom({ minStep: 0.5 }), 7.3), 7.5, 'counted from zero without a minimum');
    assert.equal(fit(custom({ minStep: 0.5 }), -7.3), -7.5);
  });

  test('fractional steps produce clean decimals', () => {
    const c = custom({ minValue: -50, maxValue: 100, minStep: 0.1 });
    assert.equal(normalize(c, 21.3), 21.3);
    assert.equal(normalize(c, 0.30000000000000004), 0.3);
    assert.equal(normalize(c, -12.34), -12.3);
    assert.equal(fit(c, 100), 100);
    assert.equal(fit(c, -50), -50);
  });

  test('snapping never goes past the maximum', () => {
    assert.equal(fit(custom({ minValue: 0, maxValue: 100, minStep: 33 }), 100), 99);
    assert.equal(fit(custom({ minValue: 0, maxValue: 100, minStep: 33.33 }), 100), 99.99);
    assert.equal(fit(custom({ format: 'int', minValue: 0, maxValue: 10, minStep: 4 }), 10), 8);
    assert.equal(fit(custom({ minValue: 0, maxValue: 100, minStep: 100 / 3 }), 100), 100);
  });

  test('HAP accepts every result for the characteristics the plugin uses', () => {
    const names = ['Active', 'RotationSpeed', 'CurrentTemperature', 'TargetTemperature', 'CurrentRelativeHumidity', 'RelativeHumidityHumidifierThreshold',
      'RelativeHumidityDehumidifierThreshold', 'TargetHumidifierDehumidifierState', 'CurrentHumidifierDehumidifierState', 'CurrentAirPurifierState',
      'TargetAirPurifierState', 'CurrentFanState', 'TargetFanState', 'SwingMode', 'RotationDirection', 'LockPhysicalControls', 'FilterChangeIndication',
      'FilterLifeLevel', 'SetDuration', 'RemainingDuration', 'Brightness', 'ColorTemperature', 'Hue', 'Saturation', 'AirQuality', 'PM2_5Density',
      'PM10Density', 'VOCDensity', 'CarbonDioxideLevel', 'WaterLevel', 'StatusFault', 'CurrentHeatingCoolingState', 'TargetHeatingCoolingState',
      'HeatingThresholdTemperature', 'CoolingThresholdTemperature', 'TemperatureDisplayUnits', 'On', 'OutletInUse'];
    for (const name of names) {
      const c: Characteristic = new C[name]();
      const { minValue = 0, maxValue = 1 } = c.props;
      const span = (maxValue ?? 1) - (minValue ?? 0);
      for (const f of [-1, -0.01, 0, 0.001, 0.123, 0.25, 0.333, 0.5, 0.777, 0.999, 1, 1.5, 10]) fit(c, (minValue ?? 0) + span * f);
      for (const v of [-5, 0, 1, 2, 3, 4, 5, 6]) fit(c, v);
    }
  });

  test('HAP accepts every result across custom ranges and steps', () => {
    for (const [minValue, maxValue] of [[0, 100], [35, 70], [-50, 100], [140, 500], [60, 43200]]) {
      for (const minStep of [1, 2, 5, 25, 33]) {
        for (const format of ['float', 'int']) {
          const c = custom({ format, minValue, maxValue, minStep });
          for (let i = -1; i <= 21; i++) fit(c, minValue + ((maxValue - minValue) * i) / 20 + 0.37 * (i % 3));
        }
      }
    }
  });

  test('implicit HAP limits apply when props omit them', () => {
    assert.equal(fit(custom({ format: 'uint8' }), 300), 255);
    assert.equal(fit(custom({ format: 'uint16' }), -1), 0);
    assert.equal(fit(custom({ format: 'uint32' }), 5e9), 4294967295);
    assert.equal(fit(custom({ format: 'string' }), 'x'.repeat(100)), 'x'.repeat(64));
    assert.equal(fit(custom({ format: 'string', maxLen: 10 }), 'x'.repeat(20)), 'x'.repeat(10));
  });
});
