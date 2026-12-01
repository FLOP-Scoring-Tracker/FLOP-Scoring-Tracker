import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { estimateAt } from '../../src/analysis/estimate.ts';
import { loadRules } from '../../src/config.ts';
import type { Rules } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';

const RULES_PATH = fileURLToPath(new URL('../../config/rules.yaml', import.meta.url));
const A = Date.parse('2026-11-30T06:51:13Z');
const h = 3_600_000;

describe('estimateAt', () => {
  let rules: Rules;
  before(() => {
    rules = loadRules(RULES_PATH);
  });

  it('is carry plus one grant, with buffer, at activation', () => {
    // (11 + 10) = 21; 21 x 1.1 = 23.1; + 2 = 25.1
    assert.equal(estimateAt(rules, A), parseFlop('25.1'));
  });

  it('stays in the first window until 24 hours have passed', () => {
    assert.equal(estimateAt(rules, A + 24 * h - 1), parseFlop('25.1'));
  });

  it('adds one grant at each window boundary', () => {
    assert.equal(estimateAt(rules, A + 24 * h), parseFlop('36.1')); // base 31
    assert.equal(estimateAt(rules, A + 29 * h), parseFlop('36.1'));
    assert.equal(estimateAt(rules, A + 48 * h), parseFlop('47.1')); // base 41
  });

  it('is carry only, with buffer, before activation', () => {
    assert.equal(estimateAt(rules, A - h), parseFlop('14.1')); // base 11
    assert.equal(estimateAt(rules, A - 1), parseFlop('14.1'));
  });

  it('never decreases as time passes', () => {
    let previous = estimateAt(rules, A - 48 * h);
    for (let t = A - 48 * h; t <= A + 96 * h; t += 37 * 60_000) {
      const next = estimateAt(rules, t);
      assert.ok(next >= previous, `estimate fell at ${new Date(t).toISOString()}`);
      previous = next;
    }
  });

  it('takes every value from the rules, not from constants', () => {
    const custom: Rules = {
      ...rules,
      faucet: { grant: parseFlop('5'), windowHours: 12 },
      estimate: { carryAllowance: parseFlop('1'), bufferPct: 50, bufferFlat: parseFlop('0.5') },
    };
    assert.equal(estimateAt(custom, A), parseFlop('9.5')); // base 6; 6 x 1.5 + 0.5
    assert.equal(estimateAt(custom, A + 12 * h), parseFlop('17')); // base 11; 11 x 1.5 + 0.5
  });

  it('keeps planck precision: no rounding to whole FLOP', () => {
    const odd: Rules = {
      ...rules,
      faucet: { grant: parseFlop('0.000000000000000003'), windowHours: 24 },
      estimate: { carryAllowance: 0n, bufferPct: 10, bufferFlat: 0n },
    };
    // base = 3 planck; 3 x 10 / 100 truncates to 0 in bigint
    assert.equal(estimateAt(odd, A), 3n);
  });

  it('rejects a time that is not a finite number', () => {
    assert.throws(() => estimateAt(rules, Number.NaN), RangeError);
    assert.throws(() => estimateAt(rules, Number.POSITIVE_INFINITY), RangeError);
  });
});
