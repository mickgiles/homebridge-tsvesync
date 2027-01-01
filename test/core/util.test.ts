import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type Log, createLog, errorMessage, prefixedLog, silentLog } from '../../src/util/log';
import { bounded, clamp, isNum, levelToPercent, percentToLevel, slug, titleCase, toBool } from '../../src/util/values';
import { testLog } from '../helpers/harness';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;

/** Records raw calls, before any formatting. */
function rawLog() {
  const calls: unknown[][] = [];
  const at = (level: string) => (m: string, ...a: unknown[]) => { calls.push([level, m, ...a]); };
  const log: Log = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  return { log, calls };
}

describe('values', () => {
  test('clamp', () => {
    assert.equal(clamp(5, 0, 10), 5);
    assert.equal(clamp(-1, 0, 10), 0);
    assert.equal(clamp(11, 0, 10), 10);
    assert.equal(clamp(0, 0, 10), 0);
    assert.equal(clamp(10, 0, 10), 10);
    assert.equal(clamp(1e9, -Infinity, Infinity), 1e9);
  });

  test('isNum accepts only finite numbers', () => {
    for (const v of [0, -1, 2.5, Number.MAX_VALUE]) assert.equal(isNum(v), true);
    for (const v of [NaN, Infinity, -Infinity, '1', null, undefined, true, {}, []]) assert.equal(isNum(v), false);
  });

  test('bounded clamps known values and passes unknown through as null', () => {
    assert.equal(bounded(50, 0, 100), 50);
    assert.equal(bounded(0, 0, 100), 0);
    assert.equal(bounded(-5, 0, 100), 0);
    assert.equal(bounded(150, 0, 100), 100);
    for (const v of [null, undefined, NaN, Infinity]) assert.equal(bounded(v, 0, 100), null);
  });

  test('toBool understands HomeKit booleans', () => {
    for (const v of [true, 1, '1', 'true']) assert.equal(toBool(v), true);
    for (const v of [false, 0, '0', 'false', '', 2, -1, null, undefined, 'on', {}]) assert.equal(toBool(v), false);
  });

  test('levelToPercent maps positions to percentages', () => {
    assert.deepEqual([1, 2, 3].map((l) => levelToPercent(l, [1, 2, 3])), [33, 67, 100]);
    assert.deepEqual([1, 2, 3, 4].map((l) => levelToPercent(l, [1, 2, 3, 4])), [25, 50, 75, 100]);
    assert.deepEqual([2, 5, 9].map((l) => levelToPercent(l, [2, 5, 9])), [33, 67, 100]);
    assert.equal(levelToPercent(1, [1]), 100);
  });

  test('levelToPercent handles out-of-range and unknown levels', () => {
    assert.equal(levelToPercent(0, [1, 2, 3]), 0);
    assert.equal(levelToPercent(-1, [1, 2, 3]), 0);
    assert.equal(levelToPercent(9, [1, 2, 3]), 100);
    assert.equal(levelToPercent(4, [2, 5, 9]), 33);
    for (const v of [null, undefined, NaN, Infinity]) assert.equal(levelToPercent(v, [1, 2, 3]), null);
    assert.equal(levelToPercent(1, []), null);
  });

  test('percentToLevel picks the nearest level', () => {
    const levels = [1, 2, 3, 4];
    assert.deepEqual([1, 10, 25, 37, 38, 50, 75, 100].map((p) => percentToLevel(p, levels)), [1, 1, 1, 1, 2, 2, 3, 4]);
    assert.equal(percentToLevel(0, levels), 1);
    assert.equal(percentToLevel(-20, levels), 1);
    assert.equal(percentToLevel(250, levels), 4);
    assert.equal(percentToLevel(60, [2, 5, 9]), 5);
  });

  test('levels round-trip through percentages', () => {
    for (let n = 1; n <= 12; n++) {
      const levels = Array.from({ length: n }, (_, i) => i + 1);
      for (const l of levels) assert.equal(percentToLevel(levelToPercent(l, levels)!, levels), l, `${l} of ${n}`);
    }
  });

  test('titleCase', () => {
    const cases: [string, string][] = [
      ['quietNight', 'Quiet Night'], ['quiet_night', 'Quiet Night'], ['pet-mode', 'Pet Mode'], ['sleep', 'Sleep'],
      ['__auto__off__', 'Auto Off'], ['mode2Fast', 'Mode2 Fast'], ['Already Title', 'Already Title'], ['', ''],
    ];
    for (const [input, want] of cases) assert.equal(titleCase(input), want, input);
  });

  test('slug', () => {
    const cases: [string, string][] = [
      ['quietNight', 'quiet-night'], ['quiet_night', 'quiet-night'], ['Quiet Night', 'quiet-night'], ['sleep', 'sleep'],
      ['a / b', 'a-b'], ['mode2Fast', 'mode2-fast'], ['', ''],
    ];
    for (const [input, want] of cases) assert.equal(slug(input), want, input);
  });
});

describe('logging', () => {
  test('errorMessage', () => {
    assert.equal(errorMessage(new Error('bad')), 'bad');
    assert.equal(errorMessage(new TypeError('typed')), 'typed');
    assert.equal(errorMessage('plain'), 'plain');
    assert.equal(errorMessage(42), '42');
    assert.equal(errorMessage(null), 'null');
    assert.equal(errorMessage(undefined), 'undefined');
    assert.match(errorMessage({ code: 7 }), /code: 7/);
  });

  test('silentLog accepts every level', () => {
    for (const l of LEVELS) assert.equal(silentLog[l]('msg', 1, 2), undefined);
  });

  test('createLog forwards each level as a literal string', () => {
    const { log, calls } = rawLog();
    const out = createLog(log, false);
    for (const l of LEVELS) out[l](`hello ${l}`);
    assert.deepEqual(calls, LEVELS.map((l) => [l, '%s', `hello ${l}`]));
  });

  test('createLog promotes debug output when debug is on', () => {
    const target = testLog();
    const out = createLog(target, true);
    out.debug('detail', 5);
    out.info('i');
    out.warn('w');
    out.error('e');
    assert.deepEqual(target.lines, [
      { level: 'info', msg: '[debug] detail 5' }, { level: 'info', msg: 'i' }, { level: 'warn', msg: 'w' }, { level: 'error', msg: 'e' },
    ]);
  });

  test('createLog renders arguments', () => {
    const target = testLog();
    const out = createLog(target, false);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    out.info('args', 'text', 3, true, null, { a: [1] }, new Error('oops'));
    out.warn('loop', circular);
    assert.equal(target.text('info'), 'args text 3 true null {"a":[1]} oops');
    assert.equal(target.text('warn'), 'loop [Circular]');
  });

  test('percent signs in messages are never treated as format specifiers', () => {
    for (const debug of [false, true]) {
      const target = testLog();
      const out = createLog(target, debug);
      for (const l of LEVELS) out[l]('Fan %s 100% %d', 'x');
      for (const l of LEVELS) out[l]('Fan %s');
      assert.deepEqual(target.lines.map((l) => l.msg.replace('[debug] ', '')), [...LEVELS.map(() => 'Fan %s 100% %d x'), ...LEVELS.map(() => 'Fan %s')]);
    }
  });

  test('prefixedLog adds a live prefix and passes arguments on', () => {
    const { log, calls } = rawLog();
    let name = 'One';
    const out = prefixedLog(log, () => name);
    for (const l of LEVELS) out[l]('msg', 1);
    name = 'Two';
    out.info('again');
    assert.deepEqual(calls, [...LEVELS.map((l) => [l, '[One] msg', 1]), ['info', '[Two] again']]);
  });

  test('prefixedLog composes with createLog', () => {
    const target = testLog();
    prefixedLog(createLog(target, true), () => '50%s Fan').debug('speed', 3);
    assert.deepEqual(target.lines, [{ level: 'info', msg: '[debug] [50%s Fan] speed 3' }]);
  });
});
