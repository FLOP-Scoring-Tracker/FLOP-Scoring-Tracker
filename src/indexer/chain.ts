import type { ApiPromise } from '@polkadot/api';
import type { CarryApi } from '../chain/carry.ts';
import type { HoldersApi } from '../chain/holders.ts';
import { storageEntry, type StorageQuery } from '../chain/storage.ts';
import type { Address } from '../types.ts';
import { normaliseAddress } from '../units.ts';

/** One event, by `section.method`, with its fields by name: booleans as booleans, everything else as text. */
export interface ChainEvent {
  name: string;
  data: Record<string, string | boolean>;
}

/** The wanted events of one block, with the block's own timestamp in ms. */
export interface BlockEvents {
  block: number;
  at: number;
  events: ChainEvent[];
}

/**
 * The chain as the indexer reads it: what `fetchHolders` and `carryAtActivation` need, plus the validator set, block
 * times and events. `fromPolkadot` builds it over a connected `ApiPromise`; tests pass a stub.
 */
export type IndexerApi = HoldersApi &
  CarryApi & {
    genesisHash: { toHex(): string };
    /** `session.validators()` at the head. */
    validators(): Promise<Address[]>;
    /** The timestamp (ms) of block `block`. */
    blockTime(block: number): Promise<number>;
    /** For each of `blocks`, the events whose `section.method` is in `names`. Blocks with none are left out. */
    blockEvents(blocks: number[], names: ReadonlySet<string>): Promise<BlockEvents[]>;
    disconnect(): Promise<void>;
  };

/** The public RPC answers -32999 to more than three requests in flight. */
export const RPC_PARALLEL = 3;
const RETRIES = 5;
const RETRY_WAIT_MS = 3000;

type Log = (message: string) => void;

/** Run `request`, trying again after a pause when it fails: the public RPC drops long sessions now and then. */
async function retry<T>(what: string, request: () => Promise<T>, log: Log): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= RETRIES) throw error;
      log(`chain: ${what} failed (attempt ${attempt}): ${error instanceof Error ? error.message : String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS * attempt));
    }
  }
}

/** Run `work` over `items` with at most `limit` in flight, keeping the order of `items` in the result. */
export async function pooled<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** A SCALE-encoded u64 (the raw `timestamp.now` value) as a number. */
function u64(hex: string): number {
  const bytes = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  if (bytes.length < 8) throw new Error(`Not a u64: ${hex}`);
  const value = bytes.readBigUInt64LE(0);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Timestamp too large: ${value}`);
  return Number(value);
}

interface Provider {
  send<T>(method: string, params: unknown[]): Promise<T>;
}

interface Codec {
  toString(): string;
  toRawType(): string;
  toJSON(): unknown;
}

interface EventRecord {
  event: { section: string; method: string; data: Codec[] & { names?: string[] | null } };
}

/**
 * The `IndexerApi` over a connected polkadot-js api. Every request is retried. Events are read raw
 * (`state_getStorage` of `system.events`, no more than `RPC_PARALLEL` at once) and decoded locally; block hashes come
 * a hundred at a time from one `chain_getBlockHash` call when the provider allows it.
 */
export function fromPolkadot(api: ApiPromise, log: Log = console.error): IndexerApi {
  const query = api.query as unknown as StorageQuery;
  const provider = (api as unknown as { _rpcCore?: { provider?: Provider } })._rpcCore?.provider;
  const eventsKey = api.query.system.events.key();
  const timestampKey = api.query.timestamp.now.key();

  const hashes = async (blocks: number[]): Promise<string[]> => {
    if (provider !== undefined) {
      const answer = await retry('chain_getBlockHash', () => provider.send<(string | null)[]>('chain_getBlockHash', [blocks]), log);
      if (Array.isArray(answer) && answer.length === blocks.length && answer.every((h) => typeof h === 'string')) return answer as string[];
    }
    return pooled(blocks, RPC_PARALLEL, (n) => retry(`block hash ${n}`, async () => (await api.rpc.chain.getBlockHash(n)).toHex(), log));
  };
  const storage = async (key: string, hash: string): Promise<string | null> => {
    if (provider !== undefined) return retry(`storage at ${hash}`, () => provider.send<string | null>('state_getStorage', [key, hash]), log);
    return retry(`storage at ${hash}`, async () => ((await api.rpc.state.getStorage(key, hash)) as { toHex(): string }).toHex(), log);
  };
  const timeAt = async (hash: string): Promise<number> => {
    const raw = await storage(timestampKey, hash);
    if (raw === null) throw new Error(`No timestamp at ${hash}`);
    return u64(raw);
  };

  return {
    genesisHash: api.genesisHash,
    rpc: {
      chain: {
        getFinalizedHead: () => retry('finalized head', () => api.rpc.chain.getFinalizedHead(), log),
        getHeader: (hash: string) => retry('header', () => api.rpc.chain.getHeader(hash), log),
        getBlockHash: (block: number) => retry('block hash', () => api.rpc.chain.getBlockHash(block), log),
      },
    },
    at: async (hash: string) => {
      const at = (await retry('api.at', () => api.at(hash), log)).query as unknown as StorageQuery;
      const now = storageEntry<() => Promise<unknown>>(at, 'timestamp', 'now');
      const assets = storageEntry<{ entriesPaged(options: unknown): Promise<unknown> }>(at, 'assets', 'account');
      const account = storageEntry<{ multi(addresses: string[]): Promise<unknown> }>(at, 'system', 'account');
      return {
        query: {
          timestamp: { now: () => retry('timestamp', () => now(), log) },
          assets: { account: { entriesPaged: (options: unknown) => retry('holders page', () => assets.entriesPaged(options), log) } },
          system: { account: { multi: (addresses: string[]) => retry('accounts', () => account.multi(addresses), log) } },
        },
      };
    },
    validators: async () => {
      const read = storageEntry<() => Promise<{ toString(): string }[]>>(query, 'session', 'validators');
      const list = await retry('validators', () => read(), log);
      return list.map((v) => normaliseAddress(v.toString())).filter((v): v is Address => v !== undefined);
    },
    blockTime: async (block: number) => {
      const [hash] = await hashes([block]);
      if (hash === undefined) throw new Error(`No block ${block}`);
      return timeAt(hash);
    },
    blockEvents: async (blocks: number[], names: ReadonlySet<string>) => {
      const blockHashes = await hashes(blocks);
      const pairs = blocks.map((block, i) => ({ block, hash: blockHashes[i] as string }));
      const found = await pooled(pairs, RPC_PARALLEL, async ({ block, hash }): Promise<BlockEvents | undefined> => {
        const raw = await storage(eventsKey, hash);
        if (raw === null) return undefined;
        const records = api.registry.createType('Vec<EventRecord>', raw) as unknown as EventRecord[];
        const events: ChainEvent[] = [];
        for (const { event } of records) {
          const name = `${event.section}.${event.method}`;
          if (!names.has(name)) continue;
          const data: Record<string, string | boolean> = {};
          const fieldNames = event.data.names ?? [];
          event.data.forEach((value, i) => {
            const key = fieldNames[i] ?? String(i);
            data[key] = value.toRawType() === 'bool' ? value.toJSON() === true : value.toString();
          });
          events.push({ name, data });
        }
        if (events.length === 0) return undefined;
        return { block, at: await timeAt(hash), events };
      });
      return found.filter((b): b is BlockEvents => b !== undefined);
    },
    disconnect: () => api.disconnect(),
  } as unknown as IndexerApi;
}
