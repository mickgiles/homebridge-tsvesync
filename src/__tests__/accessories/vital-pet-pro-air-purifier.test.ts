import { API, Logger } from 'homebridge';
import { AirPurifierAccessory } from '../../accessories/air-purifier.accessory';
import { TSVESyncPlatform } from '../../platform';
import { createMockLogger, createMockVeSync } from '../utils/test-helpers';

/** Resolves any HomeKit service or characteristic name to itself. */
const names = () => new Proxy({}, { get: (_target, key) => String(key) }) as any;

const createService = () => {
  const characteristic: any = {
    onGet: jest.fn().mockReturnThis(),
    onSet: jest.fn().mockReturnThis(),
    setProps: jest.fn().mockReturnThis(),
    updateValue: jest.fn().mockReturnThis(),
  };
  return {
    getCharacteristic: jest.fn().mockReturnValue(characteristic),
    addCharacteristic: jest.fn().mockReturnValue(characteristic),
    setCharacteristic: jest.fn().mockReturnThis(),
    updateCharacteristic: jest.fn().mockReturnThis(),
    removeCharacteristic: jest.fn(),
    testCharacteristic: jest.fn().mockReturnValue(false),
  };
};

describe('Vital Pet Pro purifier (LAP-P501S)', () => {
  let platform: TSVESyncPlatform;
  let logger: jest.Mocked<Logger>;
  let device: any;

  const build = (overrides: Record<string, any> = {}): any => {
    device = {
      deviceName: 'Pet Pro',
      deviceType: 'LAP-P501S-WUSR',
      cid: 'cid',
      uuid: 'uuid',
      deviceStatus: 'on',
      speed: 1,
      mode: 'manual',
      filterLife: 74,
      details: { mode: 'manual', speed: 1, manualSpeedLevel: 1, filter_life: 74 },
      hasFeature: jest.fn((feature: string) => ['fan_speed', 'sleep_mode', 'auto_mode', 'air_quality', 'filter_life'].includes(feature)),
      getSupportedModes: jest.fn().mockReturnValue(['sleep', 'manual', 'auto']),
      getSupportedAutoPreferences: jest.fn().mockReturnValue(['odorShieldQuiet', 'odorShieldBalanced', 'odorShieldPerformance']),
      getMaxFanSpeed: jest.fn().mockReturnValue(3),
      getDetails: jest.fn().mockResolvedValue(true),
      turnOn: jest.fn().mockResolvedValue(true),
      turnOff: jest.fn().mockResolvedValue(true),
      changeFanSpeed: jest.fn().mockResolvedValue(true),
      setMode: jest.fn().mockResolvedValue(true),
      ...overrides,
    };
    const accessory = {
      context: {},
      services: [],
      getService: jest.fn(() => createService()),
      getServiceById: jest.fn(() => undefined),
      addService: jest.fn(() => createService()),
      removeService: jest.fn(),
    };
    return new AirPurifierAccessory(platform, accessory as any, device);
  };

  beforeEach(() => {
    logger = createMockLogger();
    const mockAPI = {
      hap: { Service: names(), Characteristic: names(), uuid: { generate: jest.fn() } },
      platformAccessory: jest.fn(),
    } as unknown as jest.Mocked<API>;
    platform = new TSVESyncPlatform(logger, {} as any, mockAPI);
    (platform as any).api = createMockVeSync();
  });

  it('is classified as a bypassV2 purifier and no longer warned about', () => {
    const purifier = build();
    expect(purifier.isAirBaseV2Device).toBe(true);
    expect(purifier.isAirBypassDevice).toBe(false);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Unknown device class'));
  });

  it('recognizes the model regardless of case', () => {
    expect(build({ deviceType: 'lap-p501s-ausr' }).isAirBaseV2Device).toBe(true);
  });

  it('falls back to three speed levels when the device gives no hint', () => {
    const purifier = build({ getMaxFanSpeed: undefined });
    expect(purifier.getMaxFanSpeed()).toBe(3);
  });

  it('keeps polling details while offline like other bypassV2 purifiers', () => {
    const purifier = build();
    expect(purifier.shouldRefreshDetailsWhenOffline({ deviceType: 'LAP-P501S-WUSR' })).toBe(true);
  });

  it('leaves other LAP models on their existing classification', () => {
    const core = build({ deviceType: 'LAP-C601S-WUS' });
    expect(core.isAirBypassDevice).toBe(true);
    expect(core.isAirBaseV2Device).toBe(false);
  });
});
