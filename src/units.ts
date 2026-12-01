import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import type { Address } from './types.ts';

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
 * An amount as FLOP for a sentence: one decimal with thousands separators ("3,121.1"), "0" for none. It truncates,
 * so it never overstates, and an amount too small to show in tenths gets three decimals ("0.040"), or "<0.001",
 * so that it is never shown as zero.
 */
export function flopText(planck: bigint): string {
  if (planck === 0n) return '0';
  let text = formatFlop(planck, 1);
  if (text === '0.0' || text === '-0.0') text = formatFlop(planck, 3);
  if (text === '0.000' || text === '-0.000') return planck < 0n ? '>-0.001' : '<0.001';
  const [whole = '0', fraction = ''] = text.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`;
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

/** The SS58 prefix this chain's addresses are written in (they start with "5"). */
const SS58_PREFIX = 42;
/** Account ids are 32 bytes; `decodeAddress` also accepts shorter hex values, which are not accounts. */
const ACCOUNT_ID_BYTES = 32;

/**
 * Re-encode an explorer address in the canonical prefix-42 form. Accepts an SS58 string (any prefix), a
 * 32-byte hex account id, or an object holding one as `{ Id }` or `{ id }` (how the explorer writes a
 * transfer's recipient). Returns undefined for anything else, including bad checksums and non-strings.
 */
export function normaliseAddress(raw: unknown): Address | undefined {
  let value = raw;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const wrapped = value as { Id?: unknown; id?: unknown };
    value = wrapped.Id ?? wrapped.id;
  }
  if (typeof value !== 'string') return undefined;
  try {
    const bytes = decodeAddress(value);
    return bytes.length === ACCOUNT_ID_BYTES ? encodeAddress(bytes, SS58_PREFIX) : undefined;
  } catch {
    return undefined;
  }
}
