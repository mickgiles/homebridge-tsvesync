import { DeviceStatus, type VeSyncSwitch, isOnStatus } from 'tsvesync';
import { toBool } from '../util/values';
import { BaseAccessory } from './base';

interface Writes { on: boolean }

/** On/off wall switches. Dimmers are served by LightAccessory. */
export class SwitchAccessory extends BaseAccessory<VeSyncSwitch, Writes> {
  protected setup(): void {
    const s = this.device.state;
    const svc = this.service(this.S.Switch);
    this.bind(svc, this.C.On, {
      get: () => (isOnStatus(s.deviceStatus) ? true : s.deviceStatus === DeviceStatus.OFF ? false : null),
      write: (v) => ({ on: toBool(v) }),
    });
    this.addTimer();
  }

  protected override async apply({ on }: Partial<Writes>): Promise<void> {
    if (on !== undefined) await this.power(on);
  }
}
