/**
 * How FLOP amounts are written. A leaf module with no imports, so that it can be used anywhere; site-assets/app.js
 * holds a copy of these functions for the browser, and tests/unit/site.test.ts checks that the two agree.
 */

/** Planck per FLOP: FLOP amounts on chain have 18 decimals. */
const DECIMALS = 18;

/**
 * Format planck as FLOP with exactly `dp` decimals. Truncates toward zero, so an
 * amount is never overstated. No thousands separators; negatives get a leading "-".
 */
export function formatFlop(planck: bigint, dp = 3): string {
  if (!Number.isInteger(dp) || dp < 0 || dp > DECIMALS) {
    throw new RangeError(`dp must be an integer from 0 to ${DECIMALS}, got ${dp}`);
  }
  const negative = planck < 0n;
  const magnitude = negative ? -planck : planck;
  const units = magnitude / 10n ** BigInt(DECIMALS - dp);
  const unitsPerFlop = 10n ** BigInt(dp);
  const whole = units / unitsPerFlop;
  const fraction = dp === 0 ? '' : `.${(units % unitsPerFlop).toString().padStart(dp, '0')}`;
  const sign = negative && units > 0n ? '-' : '';
  return `${sign}${whole}${fraction}`;
}

/** Thousands separators in the whole part of a decimal number written as text: "1234.5" becomes "1,234.5". */
export function groupThousands(text: string): string {
  const [whole = '', fraction] = text.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

/** An amount for a table: `formatFlop` with thousands separators ("3,121.128"). */
export function flopAmount(planck: bigint, dp = 3): string {
  return groupThousands(formatFlop(planck, dp));
}

/** An amount exactly, with no trailing zeros and with thousands separators: "47.1", "11", "0.4". For rule values. */
export function flopShort(planck: bigint): string {
  return groupThousands(formatFlop(planck, DECIMALS).replace(/\.?0+$/, ''));
}

/**
 * An amount as FLOP for a sentence: one decimal with thousands separators ("3,121.1"), "0" for none. It truncates,
 * so it never overstates, and an amount too small to show in tenths gets three decimals ("0.040"), or "<0.001",
 * so that it is never shown as zero.
 */
export function flopText(planck: bigint): string {
  if (planck === 0n) return '0';
  let text = formatFlop(planck, 1);
  if (text === '0.0' || text === '-0.0') text = formatFlop(planck, 3);
  if (text === '0.000' || text === '-0.000') return planck < 0n ? '>-0.001' : '<0.001';
  return groupThousands(text);
}
