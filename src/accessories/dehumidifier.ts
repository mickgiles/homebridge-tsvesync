import type { VeSyncDehumidifier } from 'tsvesync';
import { clamp, isNum, toBool } from '../util/values';
import { BaseAccessory } from './base';

interface Writes {
  active: boolean;
  ventilation: boolean;
  target: number;
}

const VENTILATION = 'ventilation';
const AUTO = 'auto';

const within = (v: number | null, min: number, max: number): number | null => (isNum(v) && v >= min && v <= max ? v : null);

/**
 * Levoit dehumidifiers. HomeKit has no dehumidifier-only service, so the target state is pinned
 * to DEHUMIDIFIER and ventilation (fan only) is a separate switch.
 */
export class DehumidifierAccessory extends BaseAccessory<VeSyncDehumidifier, Writes> {
  /** Mode restored when ventilation is turned off. */
  private get normalMode(): string | undefined {
    const modes = Object.keys(this.device.modes);
    return modes.includes(AUTO) ? AUTO : modes.find((m) => m !== VENTILATION);
  }

  private get range(): [number, number] {
    const [min, max] = this.device.targetMinmax;
    return [min, max];
  }

  protected setup(): void {
    const d = this.device;
    const s = d.state;
    const C = this.C;
    const svc = this.service(this.S.HumidifierDehumidifier);

    this.bind(svc, C.Active, { get: () => Number(d.isOn), write: (v) => ({ active: toBool(v) }) });
    const state = C.CurrentHumidifierDehumidifierState;
    this.bind(svc, state, { get: () => (!d.isOn ? state.INACTIVE : s.isDehumidifying ? state.DEHUMIDIFYING : state.IDLE) });
    const only = C.TargetHumidifierDehumidifierState.DEHUMIDIFIER;
    this.bind(svc, C.TargetHumidifierDehumidifierState, { get: () => only, set: async () => {}, props: { validValues: [only] } });
    this.bind(svc, C.CurrentRelativeHumidity, { get: () => within(s.humidity, 0, 100), unknown: 'unavailable' });

    const [min, max] = this.range;
    // The Home app rescales a narrower range to 0-100%, so limits are enforced on write.
    this.bind(svc, C.RelativeHumidityDehumidifierThreshold, {
      get: () => within(s.targetHumidity, min, max),
      write: (v) => ({ target: Number(v) }),
      props: { minValue: 0, maxValue: 100, minStep: 1 },
      unknown: 'unavailable',
    });
    this.addChildLock(svc, () => s.childLock, (on) => d.toggleChildLock(on));

    if (Object.hasOwn(d.modes, VENTILATION) && this.normalMode !== undefined && this.extra('modes', true)) {
      this.addSwitch('Ventilation Mode', 'ventilation-mode', () => {
        if (!d.isOn) return false;
        return s.mode === null ? null : s.mode === VENTILATION;
      }, { write: (on) => ({ ventilation: on }) });
    }
    this.addDisplay(() => s.displaySetStatus ?? s.displayStatus, (on) => d.toggleDisplay(on), true);
    // The alert is raised at 10% and below, as in 1.x; addFilter alerts below its threshold.
    if (this.supports('filterLife')) this.addFilter(() => within(s.filterLife, 0, 100), { subtype: 'filter', threshold: 11 });
  }

  protected override async apply({ active, ventilation, target }: Partial<Writes>): Promise<void> {
    const d = this.device;
    let changed = false;
    try {
      if (active !== undefined) {
        await this.power(active);
        changed = true;
      } else if (ventilation === true && !d.isOn) {
        await this.ensureOn();
        changed = true;
      }

      // A scene that switches everything off also turns this switch off; leave the mode alone then.
      const mode = ventilation === undefined ? undefined : ventilation ? VENTILATION : this.normalMode;
      if (mode !== undefined && d.isOn && d.state.mode !== mode) {
        await this.cmd(`set ${mode} mode`, d.setMode(mode));
        changed = true;
      }

      if (target !== undefined) {
        const [min, max] = this.range;
        await this.cmd('set target humidity', d.setHumidity(clamp(Math.round(target), min, max)));
      }
    } finally {
      // Power and mode changes leave the compressor state unknown until the next status read.
      if (changed) this.pollSoon();
    }
  }
}
