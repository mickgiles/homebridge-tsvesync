import { API, Categories, Logger } from 'homebridge';
import { DehumidifierAccessory } from '../../accessories/dehumidifier.accessory';
import { TSVESyncPlatform } from '../../platform';
import { DeviceFactory } from '../../utils/device-factory';
import { createMockLogger, createMockVeSync } from '../utils/test-helpers';

type Handler = (value?: any) => Promise<any>;

/** Minimal HomeKit service double that records handlers, props and pushed values per characteristic. */
const createService = () => {
  const characteristics = new Map<any, { get?: Handler; set?: Handler; props?: any }>();
  const entry = (key: any) => {
    if (!characteristics.has(key)) characteristics.set(key, {});
    return characteristics.get(key)!;
  };
  const service: any = {
    values: new Map<any, any>(),
    displayName: '',
    getCharacteristic: jest.fn((key: any) => {
      const stub: any = {
        onGet: (fn: Handler) => { entry(key).get = fn; return stub; },
        onSet: (fn: Handler) => { entry(key).set = fn; return stub; },
        setProps: (props: any) => { entry(key).props = props; return stub; },
        updateValue: jest.fn(value => { service.values.set(key, value); return stub; }),
      };
      return stub;
    }),
    setCharacteristic: jest.fn().mockReturnThis(),
    updateCharacteristic: jest.fn((key: any, value: any) => { service.values.set(key, value); return service; }),
    read: (key: any) => entry(key).get!(),
    write: (key: any, value: any) => entry(key).set!(value),
    props: (key: any) => entry(key).props,
    has: (key: any) => characteristics.has(key),
  };
  return service;
};

describe('Dehumidifier accessory (LDH-H251S)', () => {
  let platform: TSVESyncPlatform;
  let logger: jest.Mocked<Logger>;
  let main: ReturnType<typeof createService>;
  let filter: ReturnType<typeof createService>;
  let switches: Record<string, ReturnType<typeof createService>>;
  let device: any;
  let accessory: any;

  const Characteristic = {
    Name: 'Name',
    Manufacturer: 'Manufacturer',
    Model: 'Model',
    SerialNumber: 'SerialNumber',
    Active: 'Active',
    On: 'On',
    CurrentRelativeHumidity: 'CurrentRelativeHumidity',
    RelativeHumidityDehumidifierThreshold: 'RelativeHumidityDehumidifierThreshold',
    LockPhysicalControls: 'LockPhysicalControls',
    FilterLifeLevel: 'FilterLifeLevel',
    CurrentHumidifierDehumidifierState: { INACTIVE: 0, IDLE: 1, HUMIDIFYING: 2, DEHUMIDIFYING: 3 },
    TargetHumidifierDehumidifierState: { HUMIDIFIER_OR_DEHUMIDIFIER: 0, HUMIDIFIER: 1, DEHUMIDIFIER: 2 },
    FilterChangeIndication: { FILTER_OK: 0, CHANGE_FILTER: 1 },
  } as any;

  const Service = {
    HumidifierDehumidifier: 'HumidifierDehumidifier',
    FilterMaintenance: 'FilterMaintenance',
    Switch: 'Switch',
    AccessoryInformation: 'AccessoryInformation',
  } as any;

  const build = (overrides: Record<string, any> = {}) => {
    device = {
      deviceName: 'Basement',
      deviceType: 'LDH-H251S-WUS',
      cid: 'cid',
      uuid: 'uuid',
      deviceStatus: 'on',
      connectionStatus: 'online',
      mode: 'auto',
      humidity: 52,
      targetHumidity: 45,
      isDehumidifying: true,
      humidityRange: { min: 35, max: 70 },
      filterLife: 80,
      childLock: false,
      displayEnabled: true,
      details: {},
      hasFeature: jest.fn(() => true),
      getSupportedModes: jest.fn().mockReturnValue(['auto', 'ventilation']),
      getDetails: jest.fn().mockResolvedValue(true),
      turnOn: jest.fn(async () => { device.deviceStatus = 'on'; return true; }),
      turnOff: jest.fn(async () => { device.deviceStatus = 'off'; return true; }),
      setHumidity: jest.fn(async (value: number) => { device.targetHumidity = value; return true; }),
      setMode: jest.fn(async (mode: string) => { device.mode = mode; return true; }),
      setChildLock: jest.fn(async (enabled: boolean) => { device.childLock = enabled; return true; }),
      setDisplay: jest.fn(async (enabled: boolean) => { device.displayEnabled = enabled; return true; }),
      ...overrides,
    };

    main = createService();
    filter = createService();
    switches = {};
    const info = { setCharacteristic: jest.fn().mockReturnThis() };
    accessory = {
      context: {},
      services: [],
      getService: jest.fn((svc: any) => {
        if (svc === Service.AccessoryInformation) return info;
        return null;
      }),
      getServiceById: jest.fn((_svc: any, subtype: string) => switches[subtype]),
      addService: jest.fn((svc: any, _name?: string, subtype?: string) => {
        if (svc === Service.HumidifierDehumidifier) return main;
        if (svc === Service.FilterMaintenance) return filter;
        switches[subtype!] = createService();
        return switches[subtype!];
      }),
      removeService: jest.fn(),
    };
    return new DehumidifierAccessory(platform, accessory, device);
  };

  beforeEach(() => {
    logger = createMockLogger();
    const mockAPI = {
      hap: { Service, Characteristic, uuid: { generate: jest.fn() } },
      platformAccessory: jest.fn(),
    } as unknown as jest.Mocked<API>;
    platform = new TSVESyncPlatform(logger, {} as any, mockAPI);
    (platform as any).api = createMockVeSync();
  });

  it('routes LDH devices to the dehumidifier accessory and category', () => {
    expect(DeviceFactory.getAccessoryCategory('LDH-H251S-WUS')).toBe(Categories.AIR_DEHUMIDIFIER);
    main = createService();
    const routed = DeviceFactory.createAccessory(platform, {
      context: {},
      services: [],
      getService: jest.fn(() => null),
      getServiceById: jest.fn(() => undefined),
      addService: jest.fn(() => createService()),
      removeService: jest.fn(),
    } as any, { deviceName: 'Basement', deviceType: 'LDH-H251S-WUS', uuid: 'uuid', deviceStatus: 'off' } as any);
    expect(routed).toBeInstanceOf(DehumidifierAccessory);
  });

  it('reports power, humidity and dehumidifying state', async () => {
    build();
    expect(await main.read(Characteristic.Active)).toBe(1);
    expect(await main.read(Characteristic.CurrentRelativeHumidity)).toBe(52);
    expect(await main.read(Characteristic.RelativeHumidityDehumidifierThreshold)).toBe(45);
    expect(await main.read(Characteristic.CurrentHumidifierDehumidifierState)).toBe(3);
    expect(await main.read(Characteristic.TargetHumidifierDehumidifierState)).toBe(2);
  });

  it('reports idle when on standby and inactive when off', async () => {
    build({ isDehumidifying: false });
    expect(await main.read(Characteristic.CurrentHumidifierDehumidifierState)).toBe(1);
    build({ deviceStatus: 'off', isDehumidifying: false });
    expect(await main.read(Characteristic.Active)).toBe(0);
    expect(await main.read(Characteristic.CurrentHumidifierDehumidifierState)).toBe(0);
  });

  it('only offers the dehumidifier target state and the device humidity range', () => {
    build();
    expect(main.props(Characteristic.TargetHumidifierDehumidifierState)).toEqual({ validValues: [2] });
    expect(main.props(Characteristic.RelativeHumidityDehumidifierThreshold)).toEqual({ minValue: 35, maxValue: 70, minStep: 1 });
  });

  it('turns the device on and off, skipping redundant commands', async () => {
    build();
    await main.write(Characteristic.Active, 1);
    expect(device.turnOn).not.toHaveBeenCalled();
    await main.write(Characteristic.Active, 0);
    expect(device.turnOff).toHaveBeenCalledTimes(1);
    expect(main.values.get(Characteristic.Active)).toBe(0);
    await main.write(Characteristic.Active, 1);
    expect(device.turnOn).toHaveBeenCalledTimes(1);
  });

  it('sets target humidity, clamped to the supported range', async () => {
    build();
    await main.write(Characteristic.RelativeHumidityDehumidifierThreshold, 55);
    expect(device.setHumidity).toHaveBeenLastCalledWith(55);
    await main.write(Characteristic.RelativeHumidityDehumidifierThreshold, 20);
    expect(device.setHumidity).toHaveBeenLastCalledWith(35);
    await main.write(Characteristic.RelativeHumidityDehumidifierThreshold, 95);
    expect(device.setHumidity).toHaveBeenLastCalledWith(70);
    expect(main.values.get(Characteristic.RelativeHumidityDehumidifierThreshold)).toBe(70);
  });

  it('surfaces a rejected command as an error', async () => {
    build({ setHumidity: jest.fn().mockResolvedValue(false) });
    await expect(main.write(Characteristic.RelativeHumidityDehumidifierThreshold, 50)).rejects.toThrow('Failed to set target humidity');
  });

  it('maps the ventilation switch to ventilation and auto modes', async () => {
    build();
    const ventilation = switches['ventilation-mode'];
    expect(await ventilation.read(Characteristic.On)).toBe(false);
    await ventilation.write(Characteristic.On, true);
    expect(device.setMode).toHaveBeenLastCalledWith('ventilation');
    expect(await ventilation.read(Characteristic.On)).toBe(true);
    await ventilation.write(Characteristic.On, false);
    expect(device.setMode).toHaveBeenLastCalledWith('auto');
  });

  it('powers the device on before entering ventilation mode', async () => {
    build({ deviceStatus: 'off', isDehumidifying: false });
    await switches['ventilation-mode'].write(Characteristic.On, true);
    expect(device.turnOn).toHaveBeenCalledTimes(1);
    expect(device.setMode).toHaveBeenCalledWith('ventilation');
  });

  it('controls display and child lock', async () => {
    build();
    await switches.display.write(Characteristic.On, false);
    expect(device.setDisplay).toHaveBeenLastCalledWith(false);
    await main.write(Characteristic.LockPhysicalControls, 1);
    expect(device.setChildLock).toHaveBeenLastCalledWith(true);
    expect(await main.read(Characteristic.LockPhysicalControls)).toBe(1);
  });

  it('reports filter life and asks for a change when it runs low', async () => {
    build();
    expect(await filter.read(Characteristic.FilterLifeLevel)).toBe(80);
    expect(await filter.read(Characteristic.FilterChangeIndication)).toBe(0);
    build({ filterLife: 8 });
    expect(await filter.read(Characteristic.FilterChangeIndication)).toBe(1);
  });

  it('omits optional controls the device does not support', () => {
    build({ hasFeature: jest.fn(() => false), getSupportedModes: jest.fn().mockReturnValue(['auto']) });
    expect(switches['ventilation-mode']).toBeUndefined();
    expect(switches.display).toBeUndefined();
    expect(main.has(Characteristic.LockPhysicalControls)).toBe(false);
    expect(accessory.addService).not.toHaveBeenCalledWith(Service.FilterMaintenance, 'Filter', 'filter');
  });
});
