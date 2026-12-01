import type { Address, Channel, Transfer } from '../types.ts';
import { normaliseAddress } from '../units.ts';

/** What `scripts/record-fixture.ts` writes for one address: its transfers and its channels as an agent. */
export interface Fixture {
  address: Address;
  transfers: Transfer[];
  channels: Channel[];
}

type Obj = Record<string, unknown>;

/** Lines of `rows`, one JSON value per line, so a fixture diffs and reviews line by line. */
function lines(rows: unknown[]): string {
  return rows.length === 0 ? '[]' : `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]`;
}

/** Fixture JSON: bigints become decimal strings; every transfer and channel sits on its own line. */
export function encodeFixture(fixture: Fixture): string {
  const bigintToString = (_key: string, value: unknown): unknown => (typeof value === 'bigint' ? value.toString() : value);
  const rows = (items: object[]): unknown[] => items.map((item) => JSON.parse(JSON.stringify(item, bigintToString)) as unknown);
  return [
    '{',
    `"address": ${JSON.stringify(fixture.address)},`,
    `"transfers": ${lines(rows(fixture.transfers))},`,
    `"channels": ${lines(rows(fixture.channels))}`,
    '}',
    '',
  ].join('\n');
}

function object(value: unknown, what: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return value as Obj;
}

function list(parent: Obj, key: string): unknown[] {
  const value = parent[key];
  if (!Array.isArray(value)) throw new Error(`fixture field ${key} is not a list`);
  return value as unknown[];
}

function text(parent: Obj, key: string, what: string): string {
  const value = parent[key];
  if (typeof value !== 'string' || value === '') throw new Error(`${what} field ${key} is not a non-empty string`);
  return value;
}

function address(parent: Obj, key: string, what: string): Address {
  const value = text(parent, key, what);
  if (normaliseAddress(value) !== value) throw new Error(`${what} field ${key} is not a canonical address: ${value}`);
  return value;
}

/** A planck amount written as a decimal string. */
function amount(parent: Obj, key: string, what: string): bigint {
  const value = parent[key];
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error(`${what} field ${key} is not a decimal string`);
  return BigInt(value);
}

function millis(parent: Obj, key: string, what: string): number {
  const value = parent[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${what} field ${key} is not a millisecond time`);
  }
  return value;
}

/** Read fixture JSON back, checking every field. Throws an Error naming the first field that is wrong. */
export function decodeFixture(json: string): Fixture {
  const raw = object(JSON.parse(json), 'the fixture');
  const transfers = list(raw, 'transfers').map((item, index): Transfer => {
    const row = object(item, `transfers[${index}]`);
    const what = `transfers[${index}]`;
    return {
      id: text(row, 'id', what),
      from: address(row, 'from', what),
      to: address(row, 'to', what),
      amount: amount(row, 'amount', what),
      at: millis(row, 'at', what),
    };
  });
  const channels = list(raw, 'channels').map((item, index): Channel => {
    const row = object(item, `channels[${index}]`);
    const what = `channels[${index}]`;
    const channel: Channel = {
      id: text(row, 'id', what),
      agent: address(row, 'agent', what),
      miner: address(row, 'miner', what),
      escrow: amount(row, 'escrow', what),
      minerPaid: amount(row, 'minerPaid', what),
      status: text(row, 'status', what),
      openedAt: millis(row, 'openedAt', what),
    };
    if (row.settledAt !== undefined) channel.settledAt = millis(row, 'settledAt', what);
    return channel;
  });
  return { address: address(raw, 'address', 'the fixture'), transfers, channels };
}

/**
 * The transfers of `address` whose other party is in `keep`. A transfer to or from the address itself always
 * stays. Without a keep set, every transfer stays.
 */
export function filterTransfers(address: Address, transfers: Transfer[], keep: ReadonlySet<Address> | undefined): Transfer[] {
  if (keep === undefined) return transfers;
  return transfers.filter((t) => {
    const other = t.from === address ? t.to : t.from;
    return other === address || keep.has(other);
  });
}
