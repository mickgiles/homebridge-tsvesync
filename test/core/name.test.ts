import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEFAULT_NAME, MAX_NAME_LENGTH, firmwareVersion, identifier, sanitizeName } from '../../src/util/name';
import { C, S, hap, newAccessory, watchWarnings } from '../helpers/harness';

/** The rule HAP-NodeJS 2 applies to names when an accessory is published. */
const HAP_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u;
/** The same rule, allowing combining marks. */
const VALID = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} ',.-]*[\p{L}\p{M}\p{N}])?$/u;

function check(cases: [unknown, string][]) {
  for (const [input, want] of cases) {
    const got = sanitizeName(input);
    assert.equal(got, want, `sanitizeName(${JSON.stringify(input)})`);
    assert.match(got, VALID);
    assert.equal(sanitizeName(got), got, 'sanitizing is idempotent');
  }
}

describe('sanitizeName', () => {
  test('leaves valid names unchanged', () => {
    const names = ['Core 300S Series', "Mick's Fan, No. 2 - Office", 'Büro Lüfter', '加湿器', 'Bedroom Air Purifier', 'A', '7',
      'Очиститель воздуха', '공기청정기', 'منقي الهواء', 'Καθαριστής', 'Máy lọc không khí'];
    check(names.map((n) => [n, n]));
    for (const n of names) assert.match(sanitizeName(n), HAP_NAME);
  });

  test('replaces disallowed symbols and trims punctuation', () => {
    check([
      ['OasisMist™ 4.5L', 'OasisMist 4.5L'],
      ['OasisMist® 4.5L', 'OasisMist 4.5L'],
      ['A™B', 'A B'],
      ['  - Bedroom -  ', 'Bedroom'],
      ['Fan.', 'Fan'],
      ['"Office" Purifier', 'Office Purifier'],
      ['Fan   with   spaces', 'Fan with spaces'],
      ["'Quoted'", 'Quoted'],
      ['Living_Room/Fan (2)', 'Living Room Fan 2'],
      ['Tom & Jerry!', 'Tom Jerry'],
      ['50% <b>Fan</b>', '50 b Fan b'],
      ['Line\none\ttwo\u00a0three', 'Line one two three'],
      ['zero\u200bwidth', 'zero width'],
    ]);
  });

  test('maps typographic apostrophes to a plain one', () => {
    check([['Mick’s Fan', "Mick's Fan"], ['Mick‘s Fan', "Mick's Fan"], ['Mickʼs Fan', "Mick's Fan"], ['‘Quoted’', 'Quoted'], ['Kids’', 'Kids']]);
  });

  test('keeps Thai vowel and tone marks', () => {
    check([
      ['ห้องนอน', 'ห้องนอน'],
      ['เครื่องฟอกอากาศ', 'เครื่องฟอกอากาศ'],
      ['พัดลมตั้งพื้น ชั้นที่ 2', 'พัดลมตั้งพื้น ชั้นที่ 2'],
      ['ตู้', 'ตู้'],
      ['- ที่นี่!', 'ที่นี่'],
    ]);
  });

  test('keeps Hindi vowel signs', () => {
    check([
      ['पंखा', 'पंखा'],
      ['हिन्दी कमरा', 'हिन्दी कमरा'],
      ['बैठक कक्ष', 'बैठक कक्ष'],
      ['(शुद्ध हवा)', 'शुद्ध हवा'],
    ]);
  });

  test('composes decomposed (NFD) text', () => {
    for (const n of ['Café Büro', 'Ångström', 'Tiếng Việt', '한국어', 'ガラス']) {
      const nfd = n.normalize('NFD');
      assert.notEqual(nfd, n.normalize('NFC'));
      assert.equal(sanitizeName(nfd), n.normalize('NFC'));
      assert.match(sanitizeName(nfd), HAP_NAME);
    }
    assert.equal(sanitizeName('Cafe\u0301'), 'Caf\u00e9');
  });

  test('keeps combining marks that have no composed form', () => {
    assert.equal(sanitizeName('q\u0307x'), 'q\u0307x');
    assert.equal(sanitizeName('ax\u0301'), 'ax\u0301');
    assert.equal(sanitizeName('\u0301abc'), 'abc', 'a name cannot start with a mark');
  });

  test('removes emoji', () => {
    check([
      ['Fan 💨', 'Fan'],
      ['💨Fan', 'Fan'],
      ['Living💨Room', 'Living Room'],
      ['👍🏽 Good', 'Good'],
      ['👨‍👩‍👧‍👦 Family Room', 'Family Room'],
      ['🇺🇸 Office 🇯🇵', 'Office'],
      ['Bedroom 🌙✨', 'Bedroom'],
      ['ห้องนอน 🌙', 'ห้องนอน'],
    ]);
  });

  test('removes emoji that carry a variation selector', () => {
    check([
      ['Fan ❤️', 'Fan'],
      ['Room ☀️ Fan', 'Room Fan'],
      ['Nursery ☁️', 'Nursery'],
      ['Fan ❄️', 'Fan'],
    ]);
    assert.doesNotMatch(sanitizeName('1️⃣ Fan'), /[\ufe0f\u20e3]/);
  });

  test('falls back when nothing usable remains', () => {
    for (const v of ['', '   ', '™®', '🎉🎉', '---', '...', '\u0301', undefined, null, 42, {}, ['Fan']]) {
      assert.equal(sanitizeName(v), DEFAULT_NAME, String(v));
    }
  });

  test('honours and cleans a custom fallback', () => {
    assert.equal(sanitizeName('🎉', '', 'Backup Name'), 'Backup Name');
    assert.equal(sanitizeName('', '', 'Backup™'), 'Backup');
    assert.equal(sanitizeName('', '', '™'), DEFAULT_NAME);
    assert.equal(sanitizeName('Real', '', 'Backup'), 'Real');
    assert.equal(sanitizeName('', 'Air Quality', 'Backup'), 'Backup Air Quality');
    assert.equal(sanitizeName('', '', 'x'.repeat(100)).length, MAX_NAME_LENGTH);
  });

  test('appends the suffix', () => {
    assert.equal(sanitizeName('Core 400S™', 'Air Quality'), 'Core 400S Air Quality');
    assert.equal(sanitizeName('', 'Air Quality'), `${DEFAULT_NAME} Air Quality`);
  });

  test('caps the length at 64 characters', () => {
    assert.equal(MAX_NAME_LENGTH, 64);
    assert.equal(sanitizeName('a'.repeat(64)), 'a'.repeat(64));
    assert.equal(sanitizeName('a'.repeat(65)), 'a'.repeat(64));
    assert.equal(sanitizeName('a'.repeat(500)).length, 64);
    assert.equal(sanitizeName('™'.repeat(100) + 'Short'), 'Short', 'length is measured after cleaning');
    assert.equal(sanitizeName('e\u0301'.repeat(64)), 'é'.repeat(64), 'length is measured after composing');
  });

  test('the cap includes the suffix', () => {
    const out = sanitizeName('a'.repeat(100), 'Air Quality');
    assert.equal(out.length, 64);
    assert.equal(out, `${'a'.repeat(52)} Air Quality`);
    assert.equal(sanitizeName('b'.repeat(52), 'Air Quality'), `${'b'.repeat(52)} Air Quality`);
  });

  test('truncation never leaves trailing punctuation', () => {
    assert.equal(sanitizeName(`${'a'.repeat(62)} - tail`), 'a'.repeat(62));
    assert.equal(sanitizeName(`${'a'.repeat(63)} tail`), 'a'.repeat(63));
    assert.equal(sanitizeName(`${'a'.repeat(51)}, tail`, 'Air Quality'), `${'a'.repeat(51)} Air Quality`);
  });

  test('truncation never splits a surrogate pair', () => {
    const astral = '𠀀';
    assert.equal(astral.length, 2);
    assert.equal(sanitizeName('a'.repeat(63) + astral + 'b'), 'a'.repeat(63));
    assert.equal(sanitizeName('a'.repeat(62) + astral + 'b'), 'a'.repeat(62) + astral);
    const out = sanitizeName(astral.repeat(40), 'AQ');
    assert.ok(out.length <= 64);
    assert.equal(out, `${astral.repeat(30)} AQ`);
  });

  test('long Thai and Hindi names stay within the cap', () => {
    for (const n of ['เครื่องฟอกอากาศ'.repeat(10), 'शुद्ध हवा '.repeat(10)]) {
      const out = sanitizeName(n, 'Air Quality');
      assert.ok(out.length <= 64);
      assert.match(out, VALID);
      assert.ok(out.endsWith(' Air Quality'));
    }
  });

  test('HAP accepts sanitized names unchanged', () => {
    const a = newAccessory('Test', hap.uuid.generate('names'));
    const warnings = watchWarnings(a);
    const char = a.getService(S.AccessoryInformation)!.getCharacteristic(C.Name);
    for (const n of ['OasisMist™ 4.5L', 'ห้องนอน', 'पंखा', 'Cafe\u0301', '🎉', 'x'.repeat(200), 'Mick’s Fan']) {
      const clean = sanitizeName(n, 'Air Quality');
      char.updateValue(clean);
      assert.equal(char.value, clean);
    }
    assert.deepEqual(warnings, []);
  });
});

describe('identifier', () => {
  test('returns the first usable candidate', () => {
    assert.equal(identifier('uuid-1', 'cid-1'), 'uuid-1');
    assert.equal(identifier(null, undefined, '', '  ', 'x', ' y ', 'cid-1', 'mac'), 'cid-1');
    assert.equal(identifier(' ab '), 'ab');
  });

  test('caps at 64 characters', () => {
    assert.equal(identifier('z'.repeat(80)), 'z'.repeat(64));
  });

  test('falls back to Unknown', () => {
    assert.equal(identifier(), 'Unknown');
    assert.equal(identifier(null, '', 'a'), 'Unknown');
  });

  test('HAP accepts the result as a serial number', () => {
    const a = newAccessory('Test', hap.uuid.generate('ids'));
    const warnings = watchWarnings(a);
    const char = a.getService(S.AccessoryInformation)!.getCharacteristic(C.SerialNumber);
    for (const v of [identifier(null), identifier('z'.repeat(80)), identifier('ab')]) {
      char.updateValue(v);
      assert.equal(char.value, v);
    }
    assert.deepEqual(warnings, []);
  });
});

describe('firmwareVersion', () => {
  test('extracts x[.y[.z]]', () => {
    const cases: [string, string][] = [
      ['1', '1'], ['1.2', '1.2'], ['1.0.12', '1.0.12'], ['v2.3.4', '2.3.4'], ['V10', '10'], [' 3.1 ', '3.1'],
      ['1.2.3.4', '1.2.3'], ['1.0.5-beta', '1.0.5'], ['2.1_build', '2.1'], ['1.', '1'],
    ];
    for (const [input, want] of cases) assert.equal(firmwareVersion(input), want, input);
  });

  test('returns null without a numeric prefix', () => {
    for (const v of [null, undefined, '', '  ', 'unknown', 'v', 'beta1.2', '.5', 'vv1']) assert.equal(firmwareVersion(v), null, String(v));
  });
});
