// Offline test of the packaged device, rate limiter and HomeKit services.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const runtime = createRequire(process.env.HOMEBRIDGE_PACKAGE || require.resolve('homebridge/package.json'));
const homebridge = runtime('./package.json');
const hap = runtime(homebridge.dependencies['@homebridge/hap-nodejs'] ? '@homebridge/hap-nodejs' : 'hap-nodejs');
const { Characteristic: C, Service: S } = hap;
const { VeSyncDehumidifier } = require('tsvesync');
const { DeviceFactory } = require('../dist/utils/device-factory');
const { createRateLimitedVeSync } = require('../dist/utils/api-proxy');

async function main() {
  const noop = () => {};
  const log = { debug: noop, info: noop, warn: noop, error: noop };
  const platform = { Characteristic: C, Service: S, log, config: {}, api: { hap }, isReady: noop };
  const accessory = new hap.Accessory('Basement', hap.uuid.generate('offline-dehumidifier'));
  accessory.context = {};
  const warnings = [];
  accessory.on('characteristic-warning', warning => warnings.push(warning.message));
  const requests = [];
  const status = { powerSwitch: 1, workMode: 'auto', workState: 'dehumidification',
    humidity: 54, targetHumidity: 45, filterLifePercent: 77, childLockSwitch: 0, screenSwitch: 1 };
  const device = new VeSyncDehumidifier({
    deviceType: 'LDH-H251S-WUS', deviceName: 'Basement', cid: 'offline', uuid: 'offline',
    configModule: 'VS_WFON_DHM_LDH-H321S-WUS_US', connectionStatus: 'online',
  }, { accountId: 'offline', token: 'offline', timeZone: 'America/Chicago' });
  device.callApi = async (path, method, body) => {
    assert.equal(path, '/cloud/v2/deviceManaged/bypassV2');
    assert.equal(method, 'post');
    assert.equal(body.method, 'bypassV2');
    assert.equal(body.cid, device.cid);
    assert.equal(body.configModule, device.configModule);
    assert.equal(body.payload.source, 'APP');
    requests.push(body.payload);
    const result = body.payload.method === 'getDeHumidifierStatus' ? status : {};
    return [{ code: 0, result: { code: 0, result } }, 200];
  };
  const client = createRateLimitedVeSync('offline', 'offline', 'America/Chicago', false, true,
    undefined, log, undefined, { quotaManagement: { enabled: false } });
  client.fans = [device];
  const handler = DeviceFactory.createAccessory(platform, accessory, client.fans[0]);
  await handler.initialize();
  const primary = accessory.getService(S.HumidifierDehumidifier);
  const read = key => primary.getCharacteristic(key).handleGetRequest();
  const write = (key, value) => primary.getCharacteristic(key).handleSetRequest(value);
  const toggle = (key, value) => accessory.getServiceById(S.Switch, key).getCharacteristic(C.On).handleSetRequest(value);
  assert.deepEqual(warnings, []);
  assert.equal(await read(C.CurrentRelativeHumidity), 54);
  assert.equal(await read(C.TargetHumidifierDehumidifierState), C.TargetHumidifierDehumidifierState.DEHUMIDIFIER);
  assert.equal(await read(C.CurrentHumidifierDehumidifierState), C.CurrentHumidifierDehumidifierState.DEHUMIDIFYING);
  await Promise.all([0, 1, 0].map(value => write(C.Active, value)));
  assert.deepEqual(requests.filter(r => r.method === 'setSwitch').map(r => r.data.powerSwitch), [0, 1, 0]);
  await toggle('ventilation-mode', true);
  assert.equal(await read(C.Active), 1);
  assert.equal(device.mode, 'ventilation');
  assert.equal(await read(C.CurrentHumidifierDehumidifierState), C.CurrentHumidifierDehumidifierState.IDLE);
  await toggle('ventilation-mode', false);
  assert.equal(device.mode, 'auto');
  await Promise.all([50, 42, 50].map(value => write(C.RelativeHumidityDehumidifierThreshold, value)));
  assert.deepEqual(requests.filter(r => r.method === 'setTargetHumidity').map(r => r.data.targetHumidity), [50, 42, 50]);
  await write(C.LockPhysicalControls, 1);
  await toggle('display', false);
  assert.equal(device.childLock, true);
  assert.equal(device.displayEnabled, false);
  const filter = accessory.getService(S.FilterMaintenance).getCharacteristic(C.FilterChangeIndication);
  const original = { ...status };
  delete status.humidity;
  delete status.targetHumidity;
  delete status.filterLifePercent;
  await device.getDetails();
  await handler.updateDeviceSpecificStates(device);
  for (const characteristic of [filter, primary.getCharacteristic(C.CurrentRelativeHumidity),
    primary.getCharacteristic(C.RelativeHumidityDehumidifierThreshold)]) {
    assert.equal(characteristic.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await assert.rejects(characteristic.handleGetRequest(), code => code === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
  Object.assign(status, original, { filterLifePercent: 0 });
  await device.getDetails();
  await handler.updateDeviceSpecificStates(device);
  assert.equal(await filter.handleGetRequest(), C.FilterChangeIndication.CHANGE_FILTER);
  assert.equal(await read(C.CurrentRelativeHumidity), 54);
  assert.equal(await read(C.RelativeHumidityDehumidifierThreshold), 45);
  assert.deepEqual(warnings, []);
  console.log('LDH-H251S passed', process.version, 'Homebridge', homebridge.version,
    'plugin', require('../package.json').version, 'library', require('tsvesync/package.json').version,
    requests.length, 'simulated requests, no bridge published');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
