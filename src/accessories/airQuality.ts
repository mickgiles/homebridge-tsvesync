import type { VeSyncPurifier } from 'tsvesync';
import { isNum } from '../util/values';
import { BaseAccessory, type CharType } from './base';

/**
 * Sensor readings shown on the AirQualitySensor service, in µg/m³ as HomeKit expects. VOC and NO2 are
 * left out: VOC is a unitless 1-500 index on the models known to report it, and the NO2 unit is unknown.
 * The device's own air quality level already accounts for them.
 */
const DENSITIES = [
  ['pm25', 'PM2_5Density'],
  ['pm10', 'PM10Density'],
] as const;

/** Upper PM2.5 bounds (µg/m³) for EXCELLENT, GOOD and FAIR. Anything above is INFERIOR. */
const PM25_LIMITS = [12, 35, 55];

/** CO2 in ppm from which the level counts as abnormal. */
const CO2_ABNORMAL_PPM = 1000;

/** Whether this purifier has an air quality sensor worth exposing. */
export const hasAirQuality = (d: VeSyncPurifier): boolean => d.supports('airQuality') || DENSITIES.some(([key]) => d.supports(key));

/** A concentration reading, or null when missing or negative. */
const reading = (v: number | null | undefined): number | null => (isNum(v) && v >= 0 ? v : null);

/** HomeKit AirQuality (0 unknown .. 4 inferior) from the device's level, else from PM2.5. */
export function airQualityValue(level: number | null | undefined, pm25: number | null | undefined): number {
  if (isNum(level) && Number.isInteger(level) && level >= 1 && level <= 4) return level;
  const density = reading(pm25);
  if (density === null) return 0;
  const idx = PM25_LIMITS.findIndex((limit) => density <= limit);
  return idx < 0 ? PM25_LIMITS.length + 1 : idx + 1;
}

/** Shared air quality bindings for the separate sensor accessory and the purifier itself. */
export abstract class PurifierBaseAccessory<W extends object = Record<string, never>> extends BaseAccessory<VeSyncPurifier, W> {
  /**
   * Add the air quality service and, when `sensors` is set, temperature, humidity and CO2.
   * `embedded` adds the air quality service as a secondary service.
   */
  protected addAirQuality(embedded: boolean, sensors: boolean): void {
    const d = this.device;
    const svc = embedded ? this.service(this.S.AirQualitySensor, 'Air Quality', 'air-quality') : this.service(this.S.AirQualitySensor);
    const AQ = this.C.AirQuality;
    const hasPm25 = this.supports('pm25');
    this.bind(svc, AQ, {
      get: () => airQualityValue(d.state.airQualityLevel, hasPm25 ? d.state.pm25 : null),
      props: { validValues: [AQ.UNKNOWN, AQ.EXCELLENT, AQ.GOOD, AQ.FAIR, AQ.INFERIOR] },
    });
    for (const [key, char] of DENSITIES) {
      if (!this.supports(key)) continue;
      const type: CharType = this.C[char];
      this.bind(svc, type, { get: () => reading(d.state[key]), unknown: 'unavailable' });
    }

    if (!sensors) return;
    if (this.supports('temperature')) this.addTemperature(() => d.state.temperatureCelsius);
    if (this.supports('humidity')) this.addHumidity(() => d.state.humidity);
    if (this.supports('co2')) {
      const co2 = this.service(this.S.CarbonDioxideSensor, 'Carbon Dioxide', 'co2');
      const ppm = () => { const v = d.state.co2; return isNum(v) && v > 0 ? v : null; };
      const D = this.C.CarbonDioxideDetected;
      this.bind(co2, D, {
        get: () => { const v = ppm(); return v === null ? null : v >= CO2_ABNORMAL_PPM ? D.CO2_LEVELS_ABNORMAL : D.CO2_LEVELS_NORMAL; },
        unknown: 'unavailable',
      });
      this.bind(co2, this.C.CarbonDioxideLevel, { get: ppm, unknown: 'unavailable' });
    }
  }
}

/** A purifier's air quality sensors as their own accessory. */
export class AirQualityAccessory extends PurifierBaseAccessory {
  protected override get nameSuffix(): string { return 'Air Quality'; }

  protected setup(): void {
    this.addAirQuality(false, this.extra('sensors', true));
  }
}
