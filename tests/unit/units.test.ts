import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import * as format from '../../src/format.ts';
import { flopText, formatFlop, parseAmount, parseFlop } from '../../src/units.ts';

const ONE = 10n ** 18n;

/** Expect `fn` to throw an Error whose message matches `message`. */
function rejects(fn: () => unknown, message: RegExp): void {
  assert.throws(fn, { name: 'Error', message });
}

describe('parseFlop', () => {
  it('converts decimal FLOP to planck', () => {
    assert.equal(parseFlop('3.5'), 3_500_000_000_000_000_000n);
    assert.equal(parseFlop('0.4'), 400_000_000_000_000_000n);
    assert.equal(parseFlop('3'), 3n * ONE);
  });

  it('accepts exactly 18 decimals', () => {
    assert.equal(parseFlop('0.000000000000000001'), 1n);
  });

  it('rejects more than 18 decimals', () => {
    rejects(() => parseFlop('1.0000000000000000001'), /Not a FLOP amount.*"1\.0000000000000000001"/);
  });

  it('rejects empty text', () => {
    rejects(() => parseFlop(''), /Not a FLOP amount.*""/);
    rejects(() => parseFlop('   '), /Not a FLOP amount.*"   "/);
  });

  it('rejects non-numeric text', () => {
    rejects(() => parseFlop('abc'), /Not a FLOP amount.*"abc"/);
    rejects(() => parseFlop('1.2.3'), /Not a FLOP amount.*"1\.2\.3"/);
    rejects(() => parseFlop('1e3'), /Not a FLOP amount.*"1e3"/);
    rejects(() => parseFlop('-1'), /Not a FLOP amount.*"-1"/);
    rejects(() => parseFlop('.5'), /Not a FLOP amount.*"\.5"/);
    rejects(() => parseFlop('5.'), /Not a FLOP amount.*"5\."/);
  });
});

describe('formatFlop', () => {
  it('formats planck as FLOP with 3 decimals by default', () => {
    assert.equal(formatFlop(3_121_128_000_000_000_000_000n), '3121.128');
  });

  it('always outputs exactly dp decimals', () => {
    assert.equal(formatFlop(ONE), '1.000');
    assert.equal(formatFlop(0n), '0.000');
    assert.equal(formatFlop(ONE, 0), '1');
    assert.equal(formatFlop(ONE, 2), '1.00');
    assert.equal(formatFlop(1n, 18), '0.000000000000000001');
  });

  it('truncates toward zero and never overstates', () => {
    assert.equal(formatFlop(1_999_999_999_999_999_999n), '1.999');
    assert.equal(formatFlop(ONE - 1n), '0.999');
    assert.equal(formatFlop(-1_999_999_999_999_999_999n), '-1.999');
  });

  it('prefixes negatives with a minus sign', () => {
    assert.equal(formatFlop(-1_500_000_000_000_000_000n), '-1.500');
  });

  it('never prints negative zero', () => {
    assert.equal(formatFlop(-1n), '0.000');
    assert.equal(formatFlop(-1n, 0), '0');
  });

  it('uses no thousands separators', () => {
    assert.equal(formatFlop(1_234_567n * ONE), '1234567.000');
  });

  it('rejects a decimal-places count outside 0 to 18', () => {
    const message = /dp must be an integer from 0 to 18/;
    assert.throws(() => formatFlop(ONE, -1), { name: 'RangeError', message });
    assert.throws(() => formatFlop(ONE, 19), { name: 'RangeError', message });
    assert.throws(() => formatFlop(ONE, 1.5), { name: 'RangeError', message });
  });
});

describe('flopText', () => {
  it('writes one decimal with thousands separators, truncating', () => {
    assert.equal(flopText(parseFlop('3121.1')), '3,121.1');
    assert.equal(flopText(parseFlop('2891')), '2,891.0');
    assert.equal(flopText(parseFlop('1500.29')), '1,500.2');
    assert.equal(flopText(parseFlop('12345678.5')), '12,345,678.5');
    assert.equal(flopText(parseFlop('0.4')), '0.4');
  });

  it('writes none as 0', () => {
    assert.equal(flopText(0n), '0');
  });

  it('does not show a small amount as zero', () => {
    assert.equal(flopText(parseFlop('0.04')), '0.040');
    assert.equal(flopText(parseFlop('0.0019')), '0.001');
    assert.equal(flopText(parseFlop('0.0004')), '<0.001');
    assert.equal(flopText(1n), '<0.001');
  });

  it('keeps the sign of a negative amount', () => {
    assert.equal(flopText(-parseFlop('1234.5')), '-1,234.5');
  });
});

describe('src/format.ts', () => {
  it('is where the formatters live: units.ts re-exports the same functions', () => {
    assert.equal(formatFlop, format.formatFlop);
    assert.equal(flopText, format.flopText);
  });

  it('is a leaf module, so browser code can use it without the address codec', () => {
    const source = readFileSync(new URL('../../src/format.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /^\s*import\s/m);
  });

  it('flopAmount adds thousands separators to formatFlop, and nothing else', () => {
    assert.equal(format.flopAmount(3_121_128_000_000_000_000_000n), '3,121.128');
    assert.equal(format.flopAmount(1_234_567n * ONE, 0), '1,234,567');
    assert.equal(format.flopAmount(999n * ONE), '999.000');
    assert.equal(format.flopAmount(-1_999_999_999_999_999_999n), '-1.999');
    assert.equal(format.flopAmount(-1n), '0.000');
  });

  it('groupThousands groups the whole part only', () => {
    assert.equal(format.groupThousands('1234567.1234'), '1,234,567.1234');
    assert.equal(format.groupThousands('-1234'), '-1,234');
    assert.equal(format.groupThousands('123'), '123');
  });
});

describe('parseAmount', () => {
  it('parses comma-grouped decimal strings', () => {
    assert.equal(parseAmount('3,212,000,000,000,000,000,000'), 3_212_000_000_000_000_000_000n);
  });

  it('parses plain decimal strings, numbers and bigints', () => {
    assert.equal(parseAmount('1000'), 1000n);
    assert.equal(parseAmount(1000), 1000n);
    assert.equal(parseAmount(0), 0n);
    assert.equal(parseAmount(7n), 7n);
  });

  it('trims surrounding whitespace', () => {
    assert.equal(parseAmount(' 1 '), 1n);
  });

  it('parses hex strings, with either case of prefix and digits', () => {
    assert.equal(parseAmount('0x0de0b6b3a7640000'), 1_000_000_000_000_000_000n);
    assert.equal(parseAmount('0X1F'), 31n);
    assert.equal(parseAmount('0x1f'), 31n);
  });

  it('accepts the largest safe integer number', () => {
    assert.equal(parseAmount(2 ** 53 - 1), 9_007_199_254_740_991n);
  });

  it('rejects text that is not an integer amount', () => {
    rejects(() => parseAmount('abc'), /Cannot parse amount.*"abc"/);
    rejects(() => parseAmount(''), /Cannot parse amount.*""/);
    rejects(() => parseAmount('1.5'), /Cannot parse amount.*"1\.5"/);
    rejects(() => parseAmount('-5'), /Cannot parse amount.*"-5"/);
    rejects(() => parseAmount('0x'), /Cannot parse amount.*"0x"/);
    rejects(() => parseAmount('1,23'), /Cannot parse amount.*"1,23"/);
    rejects(() => parseAmount('1e18'), /Cannot parse amount.*"1e18"/);
  });

  it('rejects non-integer, negative and unsafe numbers', () => {
    rejects(() => parseAmount(1.5), /Not a safe non-negative integer amount: 1\.5/); // non-integer number
    rejects(() => parseAmount(-1), /Not a safe non-negative integer amount: -1/);
    rejects(() => parseAmount(2 ** 53), /Not a safe non-negative integer amount: 9007199254740992/); // beyond exact range
    rejects(() => parseAmount(NaN), /Not a safe non-negative integer amount: NaN/);
  });

  it('rejects negative bigints', () => {
    rejects(() => parseAmount(-1n), /Negative amount: -1/);
  });

  it('rejects other types without crashing while describing them', () => {
    rejects(() => parseAmount(null), /Cannot parse amount: null/);
    rejects(() => parseAmount(undefined), /Cannot parse amount: undefined/);
    rejects(() => parseAmount({}), /Cannot parse amount: \[object Object\]/);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    rejects(() => parseAmount(circular), /Cannot parse amount: \[object Object\]/);
    rejects(() => parseAmount(Object.create(null)), /Cannot parse amount: \[unprintable object\]/);
    rejects(() => parseAmount([1n]), /Cannot parse amount: 1/);
  });
});
