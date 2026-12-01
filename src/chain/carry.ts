import type { Address, Planck, Rules } from '../types.ts';
import { storageEntry, type StorageQuery } from './storage.ts';

/** How many accounts one `system.account.multi` call reads. */
const CHUNK_SIZE = 200;

/** What a node says when it no longer holds a block's state. */
const PRUNED = /State already discarded|Unknown block|pruned/i;

const NO_BLOCK = /^0x0*$/;

interface Printable {
  toString(): string;
}

/** The part of the polkadot-js api that `carryAtActivation` uses. */
export interface CarryApi {
  rpc: { chain: { getBlockHash(block: number): Promise<{ toHex(): string }> } };
  at(hash: string): Promise<{ query: StorageQuery }>;
}

/** `system.account`, as `carryAtActivation` calls it. */
interface SystemAccount {
  multi(addresses: string[]): Promise<ReadonlyArray<{ data: { free: Printable; reserved: Printable } }>>;
}

export type CarryMethod = 'state' | 'explorer';

function isPruned(error: unknown): boolean {
  return PRUNED.test(error instanceof Error ? error.message : String(error));
}

/**
 * How much FLOP each of `addrs` held at the activation block: free + reserved, read from the node's state
 * there. If the node has discarded that state, `explorerFallback` answers instead (for the addresses of the
 * call that failed) and the result says so. Any other error is passed on. Results are keyed by the input
 * address.
 */
export async function carryAtActivation(
  api: CarryApi,
  rules: Pick<Rules, 'activation'>,
  addrs: Address[],
  explorerFallback: (address: Address) => Promise<Planck>,
): Promise<Map<Address, { carry: Planck; method: CarryMethod }>> {
  const result = new Map<Address, { carry: Planck; method: CarryMethod }>();
  const wanted = [...new Set(addrs)];
  if (wanted.length === 0) return result;

  const { block } = rules.activation;
  const hash = (await api.rpc.chain.getBlockHash(block)).toHex();
  if (NO_BLOCK.test(hash)) throw new Error(`The chain has no block ${block}`);

  let account: SystemAccount | undefined;
  try {
    account = storageEntry<SystemAccount>((await api.at(hash)).query, 'system', 'account');
  } catch (error) {
    if (!isPruned(error)) throw error;
  }

  for (let start = 0; start < wanted.length; start += CHUNK_SIZE) {
    const chunk = wanted.slice(start, start + CHUNK_SIZE);

    let balances: Planck[] | undefined;
    if (account !== undefined) {
      try {
        const accounts = await account.multi(chunk);
        if (accounts.length !== chunk.length) {
          throw new Error(`The chain answered ${accounts.length} accounts for ${chunk.length} addresses`);
        }
        balances = accounts.map(({ data }) => BigInt(data.free.toString()) + BigInt(data.reserved.toString()));
      } catch (error) {
        if (!isPruned(error)) throw error;
      }
    }

    if (balances !== undefined) {
      chunk.forEach((address, i) => result.set(address, { carry: balances[i]!, method: 'state' }));
    } else {
      for (const address of chunk) result.set(address, { carry: await explorerFallback(address), method: 'explorer' });
    }
  }
  return result;
}
