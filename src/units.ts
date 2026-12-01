/** Planck per FLOP: FLOP amounts on chain have 18 decimals. */
const DECIMALS = 18;
const PLANCK_PER_FLOP = 10n ** BigInt(DECIMALS);

const DECIMAL_FLOP = new RegExp(`^(\\d+)(?:\\.(\\d{1,${DECIMALS}}))?$`);
const GROUPED_INTEGER = /^\d{1,3}(?:,\d{3})+$/;
const PLAIN_INTEGER = /^\d+$/;
const HEX_INTEGER = /^0x[0-9a-f]+$/i;

/** Describe any value for an error message. Never throws (bigint, circular and null-prototype safe). */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  try {
    return String(value);
  } catch {
    return `[unprintable ${typeof value}]`;
  }
}

/** Parse a decimal FLOP amount such as "3.5" into planck. Throws on anything else. */
export function parseFlop(text: string): bigint {
  const match = DECIMAL_FLOP.exec(text.trim());
  if (match === null) {
    throw new Error(`Not a FLOP amount (up to ${DECIMALS} decimals): ${describe(text)}`);
  }
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').padEnd(DECIMALS, '0');
  return BigInt(whole) * PLANCK_PER_FLOP + BigInt(fraction);
}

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

/**
 * Parse an explorer amount in planck: a bigint, a safe non-negative integer, or a
 * string holding digits, comma-grouped digits or 0x-prefixed hex. Throws otherwise.
 */
export function parseAmount(raw: unknown): bigint {
  if (typeof raw === 'bigint') {
    if (raw < 0n) throw new Error(`Negative amount: ${raw}`);
    return raw;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Not a safe non-negative integer amount: ${raw}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (PLAIN_INTEGER.test(text) || HEX_INTEGER.test(text)) return BigInt(text);
    if (GROUPED_INTEGER.test(text)) return BigInt(text.replaceAll(',', ''));
  }
  throw new Error(`Cannot parse amount: ${describe(raw)}`);
}
