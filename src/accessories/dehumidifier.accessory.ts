import { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import { BaseAccessory } from './base.accessory';
import { TSVESyncPlatform } from '../platform';
import { DeviceCapabilities, VeSyncDehumidifier } from '../types/device.types';

const DEFAULT_HUMIDITY_RANGE = { min: 35, max: 70 };
/** Filter life (percent) at or below which HomeKit is told to change the filter. */
const FILTER_CHANGE_THRESHOLD = 10;

/**
 * Levoit dehumidifiers (LDH series).
 *
 * HomeKit has no dehumidifier-only service, so this uses HumidifierDehumidifier
 * with the target state pinned to DEHUMIDIFIER. Ventilation (fan only) is a
 * separate switch because HomeKit has no matching target state.
 */
export class DehumidifierAccessory extends BaseAccessory {
  protected readonly device: VeSyncDehumidifier;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(platform: TSVESyncPlatform, accessory: PlatformAccessory, device: VeSyncDehumidifier) {
    super(platform, accessory, device);
    this.device = device;
  }

  private get humidityRange(): { min: number; max: number } {
    return this.device.humidityRange ?? DEFAULT_HUMIDITY_RANGE;
  }

  private get isOn(): boolean {
    return this.device.deviceStatus === 'on';
  }

  private get currentState(): number {
    const states = this.platform.Characteristic.CurrentHumidifierDehumidifierState;
    if (!this.isOn) return states.INACTIVE;
    return this.device.isDehumidifying ? states.DEHUMIDIFYING : states.IDLE;
  }

  private get targetHumidity(): number {
    const { min, max } = this.humidityRange;
    return Math.max(min, Math.min(max, this.device.targetHumidity || min));
  }

  private get currentHumidity(): number {
    return Math.max(0, Math.min(100, this.device.humidity ?? 0));
  }

  private get filterLife(): number {
    return Math.max(0, Math.min(100, this.device.filterLife ?? 0));
  }

  private supports(feature: string): boolean {
    return this.device.hasFeature?.(feature) ?? true;
  }

  private findSwitch(subtype: string): Service | undefined {
    return this.accessory.getServiceById(this.platform.Service.Switch, subtype);
  }

  private setupSwitch(name: string, subtype: string, get: () => Promise<CharacteristicValue>, set: (value: CharacteristicValue) => Promise<void>): Service {
    const service = this.findSwitch(subtype) || this.accessory.addService(this.platform.Service.Switch, name, subtype);
    service.displayName = name;
    service.setCharacteristic(this.platform.Characteristic.Name, name);
    this.setupCharacteristic(this.platform.Characteristic.On, get, set, undefined, service);
    return service;
  }

  protected setupService(): void {
    const c = this.platform.Characteristic;
    this.service = this.accessory.getService(this.platform.Service.HumidifierDehumidifier) ||
      this.accessory.addService(this.platform.Service.HumidifierDehumidifier);

    this.setupCharacteristic(c.Name, async () => this.sanitizedDeviceName);
    this.setupCharacteristic(c.Active, async () => this.isOn ? 1 : 0, value => this.enqueue(async () => {
      const on = Number(value) === 1;
      if (on === this.isOn) return;
      this.requireSuccess(on ? await this.device.turnOn() : await this.device.turnOff(), on ? 'turn on' : 'turn off');
    }));
    this.setupCharacteristic(c.CurrentHumidifierDehumidifierState, async () => this.currentState);
    // Dehumidify is the only target state this device has.
    this.setupCharacteristic(c.TargetHumidifierDehumidifierState,
      async () => c.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
      async () => undefined,
      { validValues: [c.TargetHumidifierDehumidifierState.DEHUMIDIFIER] });
    this.setupCharacteristic(c.CurrentRelativeHumidity, async () => this.currentHumidity);

    const { min, max } = this.humidityRange;
    this.setupCharacteristic(c.RelativeHumidityDehumidifierThreshold, async () => this.targetHumidity,
      value => this.enqueue(async () => {
        const target = Math.max(min, Math.min(max, Math.round(Number(value))));
        this.requireSuccess(await this.device.setHumidity(target), 'set target humidity');
      }), { minValue: min, maxValue: max, minStep: 1 });

    if (this.supports('child_lock') && this.device.setChildLock) {
      this.setupCharacteristic(c.LockPhysicalControls, async () => this.device.childLock ? 1 : 0, value => this.enqueue(async () => {
        this.requireSuccess(await this.device.setChildLock!(Number(value) === 1), 'set child lock');
      }));
    }

    if (this.device.getSupportedModes?.().includes('ventilation') ?? true) {
      this.setupSwitch('Ventilation Mode', 'ventilation-mode', async () => this.isOn && this.device.mode === 'ventilation',
        value => this.enqueue(async () => {
          if (value && !this.isOn) this.requireSuccess(await this.device.turnOn(), 'turn on');
          const mode = value ? 'ventilation' : 'auto';
          if (this.device.mode !== mode) this.requireSuccess(await this.device.setMode(mode), `set ${mode} mode`);
        }));
    }

    if (this.supports('display') && this.device.setDisplay) {
      this.setupSwitch('Display', 'display', async () => Boolean(this.device.displayEnabled), value => this.enqueue(async () => {
        this.requireSuccess(await this.device.setDisplay!(Boolean(value)), 'set display');
      }));
    }

    if (this.supports('filter_life')) {
      const filter = this.accessory.getService(this.platform.Service.FilterMaintenance) ||
        this.accessory.addService(this.platform.Service.FilterMaintenance, 'Filter', 'filter');
      this.setupCharacteristic(c.FilterChangeIndication, async () => this.filterChangeIndication, undefined, undefined, filter);
      this.setupCharacteristic(c.FilterLifeLevel, async () => this.filterLife, undefined, undefined, filter);
    }
  }

  private get filterChangeIndication(): number {
    const indication = this.platform.Characteristic.FilterChangeIndication;
    return this.filterLife <= FILTER_CHANGE_THRESHOLD ? indication.CHANGE_FILTER : indication.FILTER_OK;
  }

  protected async updateDeviceSpecificStates(_details: any): Promise<void> {
    const c = this.platform.Characteristic;
    this.updateCharacteristicValue(c.Active, this.isOn ? 1 : 0);
    this.updateCharacteristicValue(c.CurrentHumidifierDehumidifierState, this.currentState);
    this.updateCharacteristicValue(c.TargetHumidifierDehumidifierState, c.TargetHumidifierDehumidifierState.DEHUMIDIFIER);
    this.updateCharacteristicValue(c.CurrentRelativeHumidity, this.currentHumidity);
    this.updateCharacteristicValue(c.RelativeHumidityDehumidifierThreshold, this.targetHumidity);
    if (this.supports('child_lock') && this.device.setChildLock) {
      this.updateCharacteristicValue(c.LockPhysicalControls, this.device.childLock ? 1 : 0);
    }
    this.findSwitch('ventilation-mode')?.updateCharacteristic(c.On, this.isOn && this.device.mode === 'ventilation');
    this.findSwitch('display')?.updateCharacteristic(c.On, Boolean(this.device.displayEnabled));
    const filter = this.accessory.getService(this.platform.Service.FilterMaintenance);
    filter?.updateCharacteristic(c.FilterChangeIndication, this.filterChangeIndication);
    filter?.updateCharacteristic(c.FilterLifeLevel, this.filterLife);
  }

  protected getDeviceCapabilities(): DeviceCapabilities {
    return { hasBrightness: false, hasColorTemp: false, hasColor: false, hasSpeed: false, hasHumidity: true,
      hasAirQuality: false, hasWaterLevel: false, hasChildLock: this.supports('child_lock'), hasSwingMode: false };
  }

  private requireSuccess(success: boolean, action: string): void {
    if (!success) throw new Error(`Failed to ${action}`);
  }

  /** Serialize writes so a scene cannot interleave power, mode and humidity commands. */
  private enqueue(action: () => Promise<void>): Promise<void> {
    const write = this.writeChain.catch(() => undefined).then(async () => {
      try {
        await action();
        await this.updateDeviceSpecificStates(this.device);
        this.cacheDeviceDetails(this.device);
      } catch (error) {
        await this.handleDeviceError('set dehumidifier state', error);
        throw error;
      }
    });
    this.writeChain = write;
    return write;
  }
}
