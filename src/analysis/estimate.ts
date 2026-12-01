import type { Planck, Rules } from '../types.ts';

const MS_PER_HOUR = 3_600_000;

/**
 * The most vouchers an honest agent wallet could hold at `atMs` (epoch milliseconds), from the faucet
 * rules alone: the FLOP it carried into scoring, plus every faucet grant it could have claimed since
 * activation (one per rolling window, the first window starting at activation), plus a buffer.
 *
 * Before activation only the carry allowance counts. All amounts are bigint planck.
 */
export function estimateAt(rules: Rules, atMs: number): Planck {
  if (!Number.isFinite(atMs)) throw new RangeError(`atMs must be a finite number, got ${atMs}`);
  const activationMs = Date.parse(rules.activation.at);
  if (Number.isNaN(activationMs)) {
    throw new RangeError(`activation.at is not a date: ${rules.activation.at}`);
  }

  const { carryAllowance, bufferPct, bufferFlat } = rules.estimate;
  let base = carryAllowance;
  if (atMs >= activationMs) {
    const windows = Math.floor((atMs - activationMs) / (rules.faucet.windowHours * MS_PER_HOUR)) + 1;
    base += rules.faucet.grant * BigInt(windows);
  }
  return base + (base * BigInt(bufferPct)) / 100n + bufferFlat;
}
