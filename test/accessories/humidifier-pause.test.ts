import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { estimatePause } from '../../src/accessories/humidifier-util';
import { type Json, type MountOptions, type Mounted, mount, rejectsHap } from '../helpers/harness';

const STATE = 'CurrentHumidifierDehumidifierState';
const TARGET = 'TargetHumidifierDehumidifierState';
const THRESHOLD = 'RelativeHumidityHumidifierThreshold';
const IDLE = 1, RUN = 2;
const EXTRAS = { config: { extras: { modes: true, settings: true } } };

interface Setup { on?: boolean; mode?: string; humidity?: number | null; target?: number; paused?: boolean; autoStop?: boolean }

/** Write neutral fields into whichever status format the model uses. */
function put(s: Json, v: Setup): void {
  const modern = 'powerSwitch' in s;
  const set = (classic: string, camel: string, value: unknown) => { if (value !== undefined) s[modern ? camel : classic] = value; };
  const flag = (classic: string, camel: string, value?: boolean) => set(classic, camel, value === undefined ? undefined : modern ? Number(value) : value);
  flag('enabled', 'powerSwitch', v.on);
  set('mode', 'workMode', v.mode);
  set('humidity', 'humidity', v.humidity);
  flag('automatic_stop_reach_target', 'autoStopState', v.paused);
  if (v.target !== undefined) { if (modern) s.targetHumidity = v.target; else s.configuration.auto_target_humidity = v.target; }
  if (v.autoStop !== undefined) { if (modern) s.autoStopSwitch = Number(v.autoStop); else s.configuration.automatic_stop = v.autoStop; }
}

const polls = new WeakMap<Mounted, number[]>();
const autoMode = (model: string) => (model.startsWith('LUH-A60') ? 'humidity' : 'auto');

/** Mount a unit in its target mode with auto stop on. Status reads happen only when a test asks. */
async function open(model: string, v: Setup = {}, opts: MountOptions = EXTRAS): Promise<Mounted> {
  const m = await mount(model, { ...opts, prepare: (c) => put(c.status, { on: true, mode: autoMode(model), autoStop: true, paused: false, ...v }) });
  const calls: number[] = [];
  m.link.pollLater = (ms: number) => { calls.push(ms); };
  polls.set(m, calls);
  return m;
}
const report = (m: Mounted, v: Setup = {}) => { put(m.cloud.status, v); return m.report(); };
const state = (m: Mounted): number => m.cached(STATE);

/** Commands in a neutral form, such as `on`, `mode=auto` or `target=50`. */
function take(m: Mounted): string[] {
  const out = m.cloud.commands.map(({ op, data: d }) => {
    if (op === 'setSwitch') return (d.enabled ?? d.powerSwitch) ? 'on' : 'off';
    if (op === 'setHumidityMode') return `mode=${d.mode ?? d.workMode}`;
    if (op === 'setTargetHumidity') return `target=${d.target_humidity ?? d.targetHumidity}`;
    return op;
  });
  m.cloud.clear();
  return out;
}

/** Send each target in turn, with a stale read after it, and collect the states shown. */
async function walk(m: Mounted, ...targets: number[]): Promise<number[]> {
  const seen: number[] = [];
  for (const t of targets) {
    await m.set(THRESHOLD, t);
    const now = state(m);
    await report(m);
    assert.equal(await m.get(STATE), now, `after a stale read at ${t}`);
    seen.push(now);
  }
  return seen;
}

const refusal = (code: number) => ({ traceId: '1', code: 0, msg: 'request success', module: null, stacktrace: null, result: { traceId: '1', code } });

const AROUND = { stop: 5, resume: -5 };
const BELOW = { stop: 0, resume: -5 };
const AT = { stop: 0, resume: 0 };

describe('estimatePause', () => {
  test('a unit that starts runs until the upper edge', () => {
    assert.deepEqual([44, 45, 50, 54, 55, 56].map((h) => estimatePause(AROUND, h, 50, null)), [false, false, false, false, true, true]);
    assert.deepEqual([44, 45, 49, 50, 51].map((h) => estimatePause(BELOW, h, 50, null)), [false, false, false, true, true]);
    assert.deepEqual([49, 50, 51].map((h) => estimatePause(AT, h, 50, null)), [false, true, true]);
  });

  test('a running unit stops only when the target goes down', () => {
    const from = { paused: false, target: 50 };
    assert.deepEqual([46, 45, 40].map((t) => estimatePause(AROUND, 50, t, from)), [false, true, true]);
    assert.deepEqual([50, 51, 60].map((t) => estimatePause(AROUND, 70, t, from)), [false, false, false]);
    assert.deepEqual([49, 50, 51].map((t) => estimatePause(AT, 55, t, from)), [true, false, false]);
  });

  test('a paused unit resumes only when the target goes up', () => {
    const from = { paused: true, target: 50 };
    assert.deepEqual([54, 55, 60].map((t) => estimatePause(AROUND, 50, t, from)), [true, false, false]);
    assert.deepEqual([54, 55, 60].map((t) => estimatePause(BELOW, 50, t, from)), [true, false, false]);
    assert.deepEqual([50, 49, 40].map((t) => estimatePause(AROUND, 30, t, from)), [true, true, true]);
    assert.deepEqual([49, 50, 51].map((t) => estimatePause(AT, 45, t, from)), [true, true, false]);
  });

  test('without a band the target itself still means paused', () => {
    assert.equal(estimatePause(AT, 55, 55, { paused: true, target: 50 }), true);
    assert.equal(estimatePause(AT, 55, 56, { paused: true, target: 50 }), false);
    assert.equal(estimatePause(AT, 45, 46, { paused: false, target: 50 }), false);
    assert.equal(estimatePause(AT, 45, 45, { paused: false, target: 50 }), true);
  });
});

/** Per model: the humidity at which a start at target 50 pauses, and the edges for a target change at 50% humidity. */
const MODELS: { model: string; band: typeof AT; stopAt: number; lowerTo: number; raiseTo: number }[] = [
  { model: 'Classic300S', band: AROUND, stopAt: 55, lowerTo: 45, raiseTo: 55 },
  { model: 'LUH-A602S-WUS', band: BELOW, stopAt: 50, lowerTo: 50, raiseTo: 55 },
  { model: 'LUH-M101S-WUS', band: AT, stopAt: 50, lowerTo: 50, raiseTo: 51 },
];

for (const { model, band, stopAt, lowerTo, raiseTo } of MODELS) {
  describe(`pause estimate on ${model}`, () => {
    test('uses the band the driver reports', async () => {
      const m = await open(model);
      assert.deepEqual({ ...m.device.autoStopBand }, band);
    });

    test('power-on', async () => {
      for (const [humidity, want] of [[45, RUN], [stopAt - 1, RUN], [stopAt, IDLE], [70, IDLE]]) {
        // A flag left over from standby does not count.
        const m = await open(model, { on: false, humidity, target: 50, paused: want === RUN });
        await m.set('Active', 1);
        assert.deepEqual(take(m), ['on']);
        assert.equal(state(m), want, `${humidity}%`);
        await report(m);
        assert.equal(state(m), want, `${humidity}% after a stale read`);
      }
    });

    test('entering the target mode', async () => {
      for (const [humidity, want] of [[stopAt - 1, RUN], [stopAt, IDLE]]) {
        const m = await open(model, { mode: 'manual', humidity, target: 50 });
        await m.set(TARGET, 1);
        assert.deepEqual(take(m), [`mode=${autoMode(model)}`]);
        assert.equal(state(m), want, `${humidity}%`);
      }
    });

    test('lowering the target stops a running unit at the upper edge', async () => {
      const m = await open(model, { humidity: 50, target: 60 });
      assert.deepEqual(await walk(m, lowerTo + 1, lowerTo), [RUN, IDLE]);
      assert.deepEqual(take(m), [`target=${lowerTo + 1}`, `target=${lowerTo}`]);
      assert.equal(polls.get(m)!.length, 2);
    });

    test('raising the target resumes a paused unit at the lower edge', async () => {
      const m = await open(model, { humidity: 50, target: 45, paused: true });
      assert.deepEqual(await walk(m, raiseTo - 1, raiseTo), [IDLE, RUN]);
    });

    test('a change in the other direction keeps the state', async () => {
      const running = await open(model, { humidity: 65, target: 50 });
      assert.deepEqual(await walk(running, 51, 55), [RUN, RUN]);
      const paused = await open(model, { humidity: 40, target: 60, paused: true });
      assert.deepEqual(await walk(paused, 59, 55), [IDLE, IDLE]);
    });

    test('the current target again changes nothing', async () => {
      const m = await open(model, { humidity: 40, target: 60, paused: true });
      await m.set(THRESHOLD, 60);
      await m.scene(['Active', 1], [TARGET, 1], [THRESHOLD, 60.2]);
      assert.deepEqual(take(m), ['target=60', 'on', 'target=60']);
      assert.equal(state(m), IDLE);
      assert.deepEqual(polls.get(m), []);
      // The flag still counts at once.
      m.patch({ autoStopTargetReached: false });
      assert.equal(state(m), RUN);

      const top = await open(model, { humidity: 70, target: 80, paused: true });
      await top.set(THRESHOLD, 95);
      assert.deepEqual(take(top), ['target=80']);
      assert.equal(state(top), IDLE);
      assert.deepEqual(polls.get(top), []);
    });

    test('the current target again keeps an estimate in progress', async () => {
      const m = await open(model, { humidity: 50, target: 45, paused: true });
      await m.set(THRESHOLD, 80);
      await m.set(THRESHOLD, 90);
      assert.deepEqual(take(m), ['target=80', 'target=80']);
      assert.equal(state(m), RUN);
      await report(m);
      assert.equal(state(m), RUN);
    });

    test('a refused target leaves the state alone', async () => {
      const m = await open(model, { humidity: 50, target: 60, paused: true });
      m.cloud.handler = (c) => (c.isStatus ? undefined : refusal(11000000));
      await rejectsHap(m.set(THRESHOLD, 70));
      assert.equal(await m.get(STATE), IDLE);
      m.cloud.handler = null;
      assert.deepEqual(await walk(m, 59), [IDLE]);
    });

    test('power-on followed by a target change matches both at once', async () => {
      // Starting paused and then raising the target into the band.
      const start = { on: false, humidity: 50, target: 40 };
      const one = await open(model, start);
      await one.scene(['Active', 1], [THRESHOLD, 52]);
      const two = await open(model, start);
      await two.set('Active', 1);
      assert.equal(state(two), IDLE);
      await report(two);
      assert.deepEqual(await walk(two, 52, 40, 70), [RUN, IDLE, RUN]);
      assert.equal(state(one), RUN);
      assert.deepEqual(take(two), take(one).concat(['target=40', 'target=70']));
    });

    test('a mode change followed by a target change matches both at once', async () => {
      const start = { mode: 'manual', humidity: 50, target: 40 };
      const one = await open(model, start);
      await one.set(THRESHOLD, 52);
      const two = await open(model, start);
      await two.set(TARGET, 1);
      assert.equal(state(two), IDLE);
      await report(two);
      assert.deepEqual(await walk(two, 52), [RUN]);
      assert.equal(state(one), RUN);
      assert.deepEqual(take(two), take(one));
    });

    test('several target changes end where one change to the last would', async () => {
      const m = await open(model, { humidity: 50, target: 60 });
      assert.deepEqual(await walk(m, 40, lowerTo + 1, 41, 65, 62), [IDLE, RUN, IDLE, RUN, RUN]);
      const p = await open(model, { humidity: 50, target: 45, paused: true });
      assert.deepEqual(await walk(p, 70, raiseTo - 1, 70, 42), [RUN, IDLE, RUN, IDLE]);
    });

    test('going back to the first target restores the first state', async () => {
      const m = await open(model, { humidity: 50, target: 52 });
      await m.set(THRESHOLD, 40);
      assert.equal(state(m), IDLE);
      await m.set(THRESHOLD, 52);
      assert.equal(state(m), RUN);
      await report(m);
      assert.equal(state(m), RUN);
    });

    test('a mode change after a target change starts over', async () => {
      const m = await open(model, { humidity: 50, target: 45, paused: true });
      await m.set(THRESHOLD, 44);
      assert.equal(state(m), IDLE);
      await m.set(TARGET, 0);
      assert.equal(state(m), RUN);
      await m.set(THRESHOLD, 52);
      assert.equal(state(m), RUN);
      assert.deepEqual(await walk(m, 51), [RUN]);
    });

    test('once confirmed, the reported state is the new starting point', async () => {
      const m = await open(model, { on: false, humidity: 50, target: 60 });
      await m.set('Active', 1);
      assert.equal(state(m), RUN);
      await report(m, { on: true, paused: true });
      assert.equal(state(m), IDLE);
      assert.deepEqual(await walk(m, 58), [IDLE]);
      await report(m, { target: 58, paused: false, humidity: 70 });
      assert.equal(state(m), RUN);
      assert.deepEqual(await walk(m, 59), [RUN]);
    });

    test('a unit found off starts over', async () => {
      const m = await open(model, { humidity: 50, target: 70, paused: true });
      let on = false;
      m.cloud.handler = (c) => {
        if (c.op === 'setSwitch') on = true;
        return c.op === 'setTargetHumidity' && !on ? refusal(11005000) : undefined;
      };
      await m.set(THRESHOLD, 65);
      assert.deepEqual(take(m), ['target=65', 'on', 'target=65']);
      assert.equal(state(m), RUN);
    });

    test('a mode sent again after a refusal starts over', async () => {
      const m = await open(model, { humidity: 50, target: 70, paused: true });
      let ready = false;
      m.cloud.handler = (c) => {
        if (c.op === 'setHumidityMode') ready = true;
        return c.op === 'setTargetHumidity' && !ready ? refusal(11016000) : undefined;
      };
      await m.set(THRESHOLD, 65);
      assert.deepEqual(take(m), ['target=65', `mode=${autoMode(model)}`, 'target=65']);
      assert.equal(state(m), RUN);
    });

    test('without a known earlier target the estimate starts over', async () => {
      const m = await open(model, { humidity: 50, target: 0, paused: true });
      await m.set(THRESHOLD, 70);
      assert.equal(state(m), RUN);
    });
  });
}

describe('pause estimate details', () => {
  test('follows the humidity in stale reads', async () => {
    const m = await open('LUH-M101S-WUS', { humidity: 50, target: 60 });
    await m.set(THRESHOLD, 55);
    assert.equal(state(m), RUN);
    await report(m, { humidity: 55 });
    assert.equal(state(m), IDLE);
    const s = await open('Classic300S', { on: false, humidity: 50, target: 50 });
    await s.set('Active', 1);
    await report(s, { humidity: 54 });
    assert.equal(state(s), RUN);
    await report(s, { humidity: 55 });
    assert.equal(state(s), IDLE);
  });

  test('unknown humidity', async () => {
    const m = await open('Classic300S', { on: false, humidity: null, target: 50 });
    await m.set('Active', 1);
    assert.equal(state(m), RUN);
    await report(m, { humidity: 60 });
    assert.equal(state(m), IDLE);
  });

  test('moving between auto and sleep starts over', async () => {
    const m = await open('Classic300S', { humidity: 50, target: 52, paused: true });
    await m.set('On', true, 'sleep-mode');
    assert.deepEqual(take(m), ['mode=sleep']);
    assert.equal(state(m), RUN);
  });

  test('a target kept when leaving the mode fails is judged as a target change', async () => {
    const m = await open('Classic300S', { humidity: 50, target: 60, paused: true });
    m.cloud.handler = (c) => (c.op === 'setHumidityMode' ? refusal(11000000) : undefined);
    await rejectsHap(m.scene([TARGET, 0], [THRESHOLD, 58]));
    assert.deepEqual(take(m), ['target=58', 'mode=manual']);
    assert.equal(await m.get(STATE), IDLE);
  });

  test('turning auto stop on starts over', async () => {
    for (const [humidity, want] of [[54, RUN], [55, IDLE]]) {
      const m = await open('Classic300S', { humidity, target: 50, autoStop: false });
      await m.set('On', true, 'auto-stop');
      assert.equal(state(m), want);
      assert.deepEqual(await walk(m, 52), [RUN]);
    }
  });

  test('a mist change inside the target mode leaves the estimate alone', async () => {
    const m = await open('LUH-A602S-WUS', { humidity: 50, target: 45, paused: true });
    await m.scene([THRESHOLD, 52], ['RotationSpeed', 100]);
    assert.equal(state(m), IDLE);
    await m.set('RotationSpeed', 50);
    assert.equal(state(m), IDLE);
  });

  test('both LV600S models estimate alike without an auto stop setting', async () => {
    for (const model of ['LUH-A602S-WUS', 'LUH-A603S-WUS']) {
      const m = await open(model, { humidity: 50, target: 60, autoStop: false });
      assert.equal(m.find('auto-stop'), undefined, model);
      assert.deepEqual(await walk(m, 50), [IDLE], model);
    }
  });
});
