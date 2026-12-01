import type { Holder } from '../types.ts';
import { normaliseAddress } from '../units.ts';
import { storageEntry, type StorageQuery } from './storage.ts';

/** How many `assets.account` entries to ask for at a time. */
const PAGE_SIZE = 1000;

interface Printable {
  toString(): string;
}

/** The storage key of an `assets.account` entry: (asset, holder). */
interface HolderKey {
  args: readonly Printable[];
  toHex(): string;
}

/** The stored value: an `Option` of the holder's asset account. */
interface HolderValue {
  isSome: boolean;
  unwrap(): { balance: Printable };
}

/** The part of the polkadot-js api that `fetchHolders` uses. */
export interface HoldersApi {
  rpc: {
    chain: {
      getFinalizedHead(): Promise<{ toHex(): string }>;
      getHeader(hash: string): Promise<{ number: { toNumber(): number } }>;
    };
  };
  at(hash: string): Promise<{ query: StorageQuery }>;
}

/** `timestamp.now` and `assets.account`, as `fetchHolders` calls them. */
type TimestampNow = () => Promise<Printable>;
interface AssetAccount {
  entriesPaged(options: {
    args: unknown[];
    pageSize: number;
    startKey?: string;
  }): Promise<ReadonlyArray<readonly [HolderKey, HolderValue]>>;
}

/** A chain timestamp (a u64 of milliseconds) as a number. */
function millis(value: Printable): number {
  const ms = Number(value.toString());
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`Not a timestamp: ${value.toString()}`);
  return ms;
}

/** Largest vouchers first; equal amounts by address, in code-unit order. */
function byVouchersThenAddress(a: Holder, b: Holder): number {
  if (a.vouchers !== b.vouchers) return a.vouchers > b.vouchers ? -1 : 1;
  if (a.address === b.address) return 0;
  return a.address < b.address ? -1 : 1;
}

/**
 * Every holder of the voucher asset at the chain's finalized head (or at the block `atHash`, when given),
 * with that block's number and its timestamp in milliseconds. Sorted by vouchers, largest first, then by
 * address. Throws if a holder's key is not an address, so a holder is never dropped without notice.
 */
export async function fetchHolders(
  api: HoldersApi,
  asset: string,
  atHash?: string,
): Promise<{ block: number; at: number; holders: Holder[] }> {
  const hash = atHash ?? (await api.rpc.chain.getFinalizedHead()).toHex();
  const block = (await api.rpc.chain.getHeader(hash)).number.toNumber();
  const state = await api.at(hash);
  const at = millis(await storageEntry<TimestampNow>(state.query, 'timestamp', 'now')());
  const accounts = storageEntry<AssetAccount>(state.query, 'assets', 'account');

  const holders: Holder[] = [];
  let startKey: string | undefined;
  for (;;) {
    const page = await accounts.entriesPaged({ args: [asset], pageSize: PAGE_SIZE, startKey });
    for (const [key, value] of page) {
      if (!value.isSome) continue;
      const who = key.args[1]?.toString();
      const address = normaliseAddress(who);
      if (address === undefined) throw new Error(`Voucher holder key is not an address: ${String(who)}`);
      holders.push({ address, vouchers: BigInt(value.unwrap().balance.toString()) });
    }
    // Count raw entries, not holders: a page of PAGE_SIZE with some None values is still a full page.
    const last = page[page.length - 1];
    if (page.length < PAGE_SIZE || last === undefined) break;
    startKey = last[0].toHex();
  }

  holders.sort(byVouchersThenAddress);
  return { block, at, holders };
}
