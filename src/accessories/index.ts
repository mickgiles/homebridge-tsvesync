import type { HAP, PlatformAccessory } from 'homebridge';
import type { VeSyncBaseDevice, VeSyncBulb, VeSyncDehumidifier, VeSyncFanBase, VeSyncHumidifier, VeSyncOutlet, VeSyncPurifier, VeSyncSwitch, VeSyncThermostat } from 'tsvesync';
import { type Config, deviceKey } from '../config';
import type { DeviceLink } from '../link';
import { sanitizeName } from '../util/name';
import { AirQualityAccessory, hasAirQuality } from './airQuality';
import type { AccessoryHost, BaseAccessory } from './base';
import { DehumidifierAccessory } from './dehumidifier';
import { FanAccessory } from './fan';
import { HumidifierAccessory } from './humidifier';
import { LightAccessory } from './light';
import { OutletAccessory } from './outlet';
import { PurifierAccessory } from './purifier';
import { SwitchAccessory } from './switch';
import { ThermostatAccessory } from './thermostat';

export { BaseAccessory, guardAccessory, type AccessoryHost } from './base';

/** One HomeKit accessory backed by a device. */
export interface AccessorySpec {
  uuid: string;
  name: string;
  category: number;
  /** '' for the main accessory, '-AQ' for the separate air quality sensor. */
  suffix: string;
  create(host: AccessoryHost, accessory: PlatformAccessory, link: DeviceLink): BaseAccessory;
}

type Ctor<D extends VeSyncBaseDevice> = new (host: AccessoryHost, accessory: PlatformAccessory, link: DeviceLink<D>) => { init(): object };

function spec<D extends VeSyncBaseDevice>(hap: HAP, d: VeSyncBaseDevice, C: Ctor<D>, category: number, suffix = '', label = ''): AccessorySpec {
  return {
    uuid: hap.uuid.generate(deviceKey(d) + suffix),
    name: sanitizeName(d.deviceName, label),
    category, suffix,
    create: (host, accessory, link) => new C(host, accessory, link as DeviceLink<D>).init() as BaseAccessory,
  };
}

/** Accessories to expose for a device. Empty when the product type is not supported in HomeKit. */
export function accessoriesFor(d: VeSyncBaseDevice, hap: HAP, config: Pick<Config, 'separateAirQuality'>): AccessorySpec[] {
  const K = hap.Categories;
  switch (d.productType) {
    case 'purifier': {
      const out = [spec<VeSyncPurifier>(hap, d, PurifierAccessory, K.AIR_PURIFIER)];
      if (config.separateAirQuality && hasAirQuality(d as VeSyncPurifier)) out.push(spec<VeSyncPurifier>(hap, d, AirQualityAccessory, K.SENSOR, '-AQ', 'Air Quality'));
      return out;
    }
    case 'humidifier': return [spec<VeSyncHumidifier>(hap, d, HumidifierAccessory, K.AIR_HUMIDIFIER)];
    case 'dehumidifier': return [spec<VeSyncDehumidifier>(hap, d, DehumidifierAccessory, K.AIR_DEHUMIDIFIER)];
    case 'fan': return [spec<VeSyncFanBase>(hap, d, FanAccessory, K.FAN)];
    case 'bulb': return [spec<VeSyncBulb>(hap, d, LightAccessory, K.LIGHTBULB)];
    case 'outlet': return [spec<VeSyncOutlet>(hap, d, OutletAccessory, K.OUTLET)];
    case 'switch': return [d.supports('brightness') ? spec<VeSyncSwitch>(hap, d, LightAccessory, K.LIGHTBULB) : spec<VeSyncSwitch>(hap, d, SwitchAccessory, K.SWITCH)];
    case 'thermostat': return [spec<VeSyncThermostat>(hap, d, ThermostatAccessory, K.THERMOSTAT)];
    default: return [];
  }
}
