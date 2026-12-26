// Offline test of the packaged device, rate limiter and HomeKit services.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const runtime = createRequire(process.env.HOMEBRIDGE_PACKAGE || require.resolve('homebridge/package.json'));
const homebridge = runtime('./package.json');
const hap = runtime(homebridge.dependencies['@homebridge/hap-nodejs'] ? '@homebridge/hap-nodejs' : 'hap-nodejs');
const { Characteristic: C, Service: S } = hap;
const { VeSyncAirVitalPetPro } = require('tsvesync');
const { DeviceFactory } = require('../dist/utils/device-factory');
const { createRateLimitedVeSync } = require('../dist/utils/api-proxy');
const { setLogLevel, LogLevel } = require('tsvesync/dist/lib/logger');
setLogLevel(LogLevel.NONE);

async function main() {
  const noop = () => {};
  const log = { debug: noop, info: noop, warn: noop, error: noop };
  const platform = { Characteristic: C, Service: S, log, config: {}, api: { hap, updatePlatformAccessories: noop }, isReady: noop };
  const accessory = new hap.Accessory('Pet Pro', hap.uuid.generate('offline-vital-pet-pro'));
  accessory.context = {};
  const cached = accessory.addService(S.AirPurifier);
  cached.addCharacteristic(C.FilterLifeLevel);
  cached.addCharacteristic(C.FilterChangeIndication);
  const warnings = [];
  accessory.on('characteristic-warning', w => warnings.push(w.message));
  const requests = [];
  const status = { powerSwitch: 1, workMode: 'manual', manualSpeedLevel: 1, fanSpeedLevel: 1,
    PM25: 4, AQLevel: 1, filterLifePercent: 74, childLockSwitch: 0,
    childLockPreference: { childLockAutoSwitch: 0, childLockAutoSwitchTime: 60 } };
  const device = new VeSyncAirVitalPetPro({
    deviceType: 'LAP-P501S-WUSR', deviceName: 'Pet Pro', cid: 'offline', uuid: 'offline',
    configModule: 'VS_WFON_APR_LAP-P501S-AUSR_US', connectionStatus: 'offline',
  }, { accountId: 'offline', token: 'offline', timeZone: 'America/Chicago' });
  let code = 0;
  device.callApi = async (path, method, body) => {
    assert.equal(path, '/cloud/v2/deviceManaged/bypassV2');
    assert.equal(method, 'post');
    assert.equal(body.configModule, device.configModule);
    requests.push(body.payload);
    return [{ code: 0, result: { code, result: body.payload.method === 'getPurifierStatus' ? status : {} } }, 200];
  };
  const client = createRateLimitedVeSync('offline', 'offline', 'America/Chicago', false, true,
    undefined, log, undefined, { quotaManagement: { enabled: false } });
  client.fans = [device];
  const handler = DeviceFactory.createAccessory(platform, accessory, client.fans[0]);
  await handler.initialize();
  const service = accessory.getService(S.AirPurifier);
  const read = key => service.getCharacteristic(key).handleGetRequest();
  const write = (key, value) => service.getCharacteristic(key).handleSetRequest(value);
  const payloads = method => requests.filter(r => r.method === method).map(r => r.data);
  assert.equal(await read(C.Active), 1);
  assert.equal(service.testCharacteristic(C.FilterLifeLevel), false);
  const filter = accessory.getService(S.FilterMaintenance);
  assert.ok(service.linkedServices.includes(filter));
  assert.equal(await filter.getCharacteristic(C.FilterLifeLevel).handleGetRequest(), 74);
  assert.equal(await read(C.RotationSpeed), 50);
  assert.equal(service.getCharacteristic(C.RotationSpeed).props.minStep, 25);
  assert.deepEqual(service.getCharacteristic(C.TargetAirPurifierState).props.validValues, [0, 1]);
  assert.equal(accessory.getService('Pet Mode'), undefined);
  await Promise.all([write(C.TargetAirPurifierState, 1), write(C.RotationSpeed, 75)]);
  assert.equal(await read(C.TargetAirPurifierState), 1);
  assert.deepEqual(payloads('setPurifierMode'), [{ workMode: 'odorShieldBalanced' }]);
  assert.deepEqual(payloads('setLevel'), []);
  for (const pct of [100, 75, 100, 25]) await write(C.RotationSpeed, pct);
  assert.deepEqual(payloads('setLevel').map(p => p.manualSpeedLevel), [3, 2, 3]);
  assert.equal(device.mode, 'sleep');
  await write(C.Active, 0);
  await handler.updateDeviceSpecificStates(device);
  assert.equal(service.getCharacteristic(C.Active).value, 0);
  await write(C.Active, 1);
  await write(C.TargetAirPurifierState, 0);
  assert.equal(device.mode, 'manual');
  assert.equal(device.speed, 3);
  await write(C.LockPhysicalControls, 1);
  assert.deepEqual(payloads('setChildLock'), [{ childLockAutoSwitch: 0, childLockAutoSwitchTime: 60, childLockSwitch: 1 }]);
  assert.deepEqual(warnings, []);
  code = 11003000;
  await assert.rejects(write(C.RotationSpeed, 50), result => result === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(device.speed, 3);
  code = 0;
  await write(C.RotationSpeed, 50);
  assert.equal(device.speed, 1);
  assert.deepEqual(warnings, []);
  console.log('LAP-P501S passed', process.version, 'Homebridge', homebridge.version, 'plugin', require('../package.json').version,
    'library', require('tsvesync/package.json').version, requests.length, 'simulated requests, no bridge published');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
