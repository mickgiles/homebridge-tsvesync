import { API, Logger } from 'homebridge';
import { AirPurifierAccessory } from '../../accessories/air-purifier.accessory';
import { TSVESyncPlatform } from '../../platform';
import { createMockLogger, createMockVeSync } from '../utils/test-helpers';

describe('Eleva 300X purifier', () => {
  let platform: TSVESyncPlatform;
  let logger: jest.Mocked<Logger>;
  let api: ReturnType<typeof createMockVeSync>;
  let mockAccessory: any;
  let service: any;
  let airQualityService: any;
  let filterService: any;
  let accessoryInfoService: any;
  let mockDevice: any;
  let accessory: AirPurifierAccessory;

  beforeEach(() => {
    logger = createMockLogger();
    api = createMockVeSync();

    const Characteristic = {
      RotationSpeed: 'RotationSpeed',
      TargetAirPurifierState: 'TargetAirPurifierState',
      CurrentAirPurifierState: 'CurrentAirPurifierState',
      Active: 'Active',
      FilterChangeIndication: 'FilterChangeIndication',
      FilterLifeLevel: 'FilterLifeLevel',
      AirQuality: 'AirQuality',
      PM2_5Density: 'PM2_5Density',
      Name: 'Name',
    } as any;

    const Service = {
      AirPurifier: 'AirPurifier',
      AirQualitySensor: 'AirQualitySensor',
      FilterMaintenance: 'FilterMaintenance',
      AccessoryInformation: 'AccessoryInformation',
    } as any;

    const mockAPI = {
      hap: {
        Service,
        Characteristic,
        uuid: {
          generate: jest.fn(),
        },
      },
      platformAccessory: jest.fn(),
    } as unknown as jest.Mocked<API>;

    platform = new TSVESyncPlatform(logger, {} as any, mockAPI);
    (platform as any).api = api;

    const characteristicStub = {
      onSet: jest.fn().mockReturnThis(),
      onGet: jest.fn().mockReturnThis(),
      updateValue: jest.fn().mockReturnThis(),
      setProps: jest.fn().mockReturnThis(),
    };

    const createService = () => ({
      getCharacteristic: jest.fn().mockReturnValue(characteristicStub),
      setCharacteristic: jest.fn().mockReturnThis(),
      updateCharacteristic: jest.fn().mockReturnThis(),
      addCharacteristic: jest.fn().mockReturnValue(characteristicStub),
      removeCharacteristic: jest.fn(),
      testCharacteristic: jest.fn().mockReturnValue(false),
    });

    service = createService();
    airQualityService = createService();
    filterService = createService();
    accessoryInfoService = {
      setCharacteristic: jest.fn().mockReturnThis(),
    };

    mockAccessory = {
      getService: jest.fn((svc: any) => {
        if (svc === platform.Service.AirPurifier) return service;
        if (svc === platform.Service.AirQualitySensor) return null;
        if (svc === platform.Service.FilterMaintenance) return null;
        if (svc === platform.Service.AccessoryInformation) return accessoryInfoService;
        return null;
      }),
      addService: jest.fn((svc: any) => {
        if (svc === platform.Service.AirPurifier) return service;
        if (svc === platform.Service.AirQualitySensor) return airQualityService;
        if (svc === platform.Service.FilterMaintenance) return filterService;
        return service;
      }),
      removeService: jest.fn(),
    };

    mockDevice = {
      deviceName: 'Eleva Test',
      deviceType: 'LAP-C341S-WUSZ',
      cid: 'cid',
      uuid: 'uuid',
      deviceStatus: 'on',
      speed: 2,
      mode: 'manual',
      airQualityValue: 12,
      filterLife: 90,
      details: {
        mode: 'manual',
        speed: 2,
        manualSpeedLevel: 2,
        air_quality_value: 12,
        air_quality: 3,
        filter_life: 90,
      },
      hasFeature: jest.fn((feature: string) => [
        'sleep_mode',
        'fan_speed',
        'auto_mode',
        'air_quality',
        'filter_life',
      ].includes(feature)),
      getSupportedModes: jest.fn().mockReturnValue(['sleep', 'manual', 'auto']),
      getSupportedAutoPreferences: jest.fn().mockReturnValue(['default', 'efficient', 'quiet']),
      getMaxFanSpeed: jest.fn().mockReturnValue(4),
      getDetails: jest.fn().mockResolvedValue(true),
      turnOn: jest.fn().mockResolvedValue(true),
      turnOff: jest.fn().mockResolvedValue(true),
      changeFanSpeed: jest.fn().mockImplementation(async (value: number) => {
        mockDevice.speed = value;
        mockDevice.mode = 'manual';
        mockDevice.details.speed = value;
        mockDevice.details.manualSpeedLevel = value;
        return true;
      }),
      sleepMode: jest.fn().mockImplementation(async () => {
        mockDevice.mode = 'sleep';
        mockDevice.speed = 0;
        mockDevice.details.mode = 'sleep';
        mockDevice.details.speed = 0;
        return true;
      }),
      turboMode: jest.fn().mockImplementation(async () => {
        mockDevice.mode = 'turbo';
        mockDevice.speed = 3;
        mockDevice.details.mode = 'turbo';
        mockDevice.details.speed = 3;
        return true;
      }),
      manualMode: jest.fn().mockImplementation(async () => {
        mockDevice.mode = 'manual';
        mockDevice.details.mode = 'manual';
        return true;
      }),
      autoMode: jest.fn().mockResolvedValue(true),
      setMode: jest.fn().mockImplementation(async (mode: string) => {
        mockDevice.mode = mode;
        mockDevice.details.mode = mode;
        return true;
      }),
      getNormalizedAirQuality: jest.fn().mockReturnValue({ level: 2, label: 'good' }),
    };

    accessory = new AirPurifierAccessory(platform, mockAccessory, mockDevice);
    service.updateCharacteristic.mockClear();
    mockDevice.changeFanSpeed.mockClear();
  });

  // Builds an accessory whose device has no max-speed hint, so the speed
  // comes from the accessory's own per-model fallback.
  const buildWithoutSpeedHint = (deviceType: string): any => {
    const device = { ...mockDevice, deviceType, getMaxFanSpeed: undefined };
    return new AirPurifierAccessory(platform, mockAccessory, device as any) as any;
  };

  it('is driven as a bypassV2 purifier, not a Core one', () => {
    expect((accessory as any).isAirBaseV2Device).toBe(true);
    expect((accessory as any).isAirBypassDevice).toBe(false);
  });

  // The two tests below deliberately use a device with no max-speed hint, so the
  // accessory's own per-model routing decides the level count. A mock that
  // reports getMaxFanSpeed() = 4 would pass even if the Eleva fell back to the
  // Core-style three levels.
  it('sends the top notch as manual level 4 without a device hint', async () => {
    const eleva = buildWithoutSpeedHint('LAP-C341S-WUSZ');
    mockDevice.changeFanSpeed.mockClear();
    await eleva.setRotationSpeed(100);
    expect(mockDevice.changeFanSpeed).toHaveBeenCalledWith(4);
  });

  it('keeps polling details while offline like other bypassV2 purifiers', () => {
    expect((accessory as any).shouldRefreshDetailsWhenOffline({ deviceType: 'LAP-C341S-WUSZ' })).toBe(true);
  });

  it('falls back to four speed levels when the device gives no hint', () => {
    const eleva = buildWithoutSpeedHint('LAP-C341S-WUSZ');
    expect(eleva.isAirBypassDevice).toBe(false);
    expect(eleva.getMaxFanSpeed()).toBe(4);
  });

  it('recognizes the model regardless of case', () => {
    const eleva = buildWithoutSpeedHint('lap-c341s-wusz');
    expect(eleva.isAirBaseV2Device).toBe(true);
    expect(eleva.isAirBypassDevice).toBe(false);
  });

  it.each(['LAP-C201S-WUSR', 'LAP-C301S-WJP', 'LAP-C401S-WUSR', 'LAP-C601S-WUS'])(
    'leaves %s on the AirBypass path with three speed levels',
    (deviceType) => {
      const other = buildWithoutSpeedHint(deviceType);
      expect(other.isAirBypassDevice).toBe(true);
      expect(other.isAirBaseV2Device).toBe(false);
      expect(other.getMaxFanSpeed()).toBe(3);
      expect(other.shouldRefreshDetailsWhenOffline({ deviceType })).toBe(false);
    },
  );

  describe('rotation speed slider with the sleep notch', () => {
    const steps: Array<[number, number]> = [[1, 40], [2, 60], [3, 80], [4, 100]];

    it('maps manual speeds 1-4 to 40/60/80/100% when reading', async () => {
      const eleva = buildWithoutSpeedHint('LAP-C341S-WUSZ');
      for (const [speed, percent] of steps) {
        eleva.device.mode = 'manual';
        eleva.device.speed = speed;
        eleva.lastSetPercentage = 0;
        await expect(eleva.getRotationSpeed()).resolves.toBe(percent);
      }
    });

    it('reads sleep mode as the lowest step (20%)', async () => {
      const eleva = buildWithoutSpeedHint('LAP-C341S-WUSZ');
      eleva.device.mode = 'sleep';
      eleva.device.speed = 0;
      eleva.lastSetPercentage = 0;
      await expect(eleva.getRotationSpeed()).resolves.toBe(20);
    });

    it('sends 20% as sleep mode', async () => {
      const eleva = buildWithoutSpeedHint('LAP-C341S-WUSZ');
      mockDevice.changeFanSpeed.mockClear();
      mockDevice.sleepMode.mockClear();
      await eleva.setRotationSpeed(20);
      expect(mockDevice.sleepMode).toHaveBeenCalledTimes(1);
      expect(mockDevice.changeFanSpeed).not.toHaveBeenCalled();
    });

    it.each(steps)('sends manual level %i for %i%%', async (speed, percent) => {
      const eleva = buildWithoutSpeedHint('LAP-C341S-WUSZ');
      mockDevice.changeFanSpeed.mockClear();
      mockDevice.sleepMode.mockClear();
      await eleva.setRotationSpeed(percent);
      expect(mockDevice.changeFanSpeed).toHaveBeenCalledWith(speed);
      expect(mockDevice.sleepMode).not.toHaveBeenCalled();
    });
  });
});
