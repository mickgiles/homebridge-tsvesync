import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIXTURES, FakeCloud, SUPPORTED, rememberPower } from './shared';

test('simulated devices remember power commands', async () => {
  for (const model of SUPPORTED) {
    if (FIXTURES[model].family === 'thermostat') continue;
    const { device, cloud } = new FakeCloud().device(model);
    assert.ok(await device.update(), model);
    rememberPower(cloud);
    for (const on of [false, true]) {
      assert.ok(await device.toggleSwitch(on), model);
      assert.ok(await device.update(), model);
      assert.equal(device.isOn, on, `${model}: ${cloud.ops}`);
    }
  }
});
