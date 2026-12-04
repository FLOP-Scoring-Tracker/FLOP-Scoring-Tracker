import type { ApiPromise } from '@polkadot/api';
import type { CarryApi } from '../chain/carry.ts';
import type { HoldersApi } from '../chain/holders.ts';
import { storageEntry, type StorageQuery } from '../chain/storage.ts';
import type { AgentStanding, SlashCounters } from '../analysis/takedowns.ts';
import type { Address, Planck } from '../types.ts';
import { normaliseAddress } from '../units.ts';

/** A miner's slash records and blacklist entries in chain state, as `minerRecords` reads them. */
export interface MinerRecords {
  /** Its `minerSlashing.slashingHistory` records: amount in planck, the block it names, and whether it blacklisted. */
  slashes: { amount: Planck; block: number; blacklisted: boolean }[];
  /** The pallets whose blacklist map holds it: `minerSlashing` (`blacklist`) and `flopPoui` (`blacklistedMiners`), sorted. */
  blacklistedBy: string[];
}

/** One of a miner's sponsor positions (`minerStaking.sponsorPositions`): its id, status, principal and what is left. */
export interface SponsorPositionState {
  id: string;
  status: string;
  amount: Planck;
  remaining: Planck;
}

/** A `flopPoui.MinerSlashed` event: the miner it names and its `slash_percentage`. */
export interface PouiSlashEvent {
  miner: Address;
  percentage: number;
}

/**
 * The chain as the indexer reads it: what `fetchHolders` and `carryAtActivation` need, plus the validator set and the
 * state the takedown checks read (see src/indexer/standing.ts). `fromPolkadot` builds it over a connected `ApiPromise`;
 * tests pass a stub. The takedown reads are of the latest state.
 */
export type IndexerApi = HoldersApi &
  CarryApi & {
    genesisHash: { toHex(): string };
    /** `session.validators()` at the head. */
    validators(): Promise<Address[]>;
    /**
     * Every miner with a slash record or a blacklist entry, from the whole of `minerSlashing.slashingHistory`,
     * `minerSlashing.blacklist` and `flopPoui.blacklistedMiners` (small maps: all empty on 3 Dec 2026).
     */
    minerRecords(): Promise<Map<Address, MinerRecords>>;
    /** Each of `miners`' `minerStaking.miners` `selfStake` plus `minerStaking.sponsoredStakeByMiner`, in planck (absent: 0). */
    minerStakes(miners: Address[]): Promise<Map<Address, Planck>>;
    /** Each of `miners`' sponsor positions (`minerStaking.sponsorPositionsByMiner`, then `sponsorPositions`). */
    sponsorPositions(miners: Address[]): Promise<Map<Address, SponsorPositionState[]>>;
    /** Each of `agents`' identity records (`agentIdentity.agentsByOwner`, then `agents`) and voucher account status. */
    agentStandings(agents: Address[], voucherAsset: string): Promise<Map<Address, AgentStanding>>;
    /** The plain counters `flopPoui.slashingStats` and `minerSlashing.totalMinersSlashed`. */
    slashCounters(): Promise<SlashCounters>;
    /** The `flopPoui.MinerSlashed` events of block `block` alone (its `system.events`). */
    pouiSlashEvents(block: number): Promise<PouiSlashEvent[]>;
    disconnect(): Promise<void>;
  };

/** The public RPC answers -32999 to more than three requests in flight. */
export const RPC_PARALLEL = 3;
/** Keys per `multi` call. */
const MULTI_CHUNK = 256;
/**
 * The waits between tries of one chain request: about 5½ minutes in all. The public RPC drops connections now and then
 * and has stayed away for over 30 seconds (the provider reconnects every 2.5 s on its own once it is back), so a
 * request keeps trying well past that before the run gives up.
 */
export const RETRY_WAITS_MS: readonly number[] = [3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000, 60_000];

type Log = (message: string) => void;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Run `request`, trying again after each wait in `RETRY_WAITS_MS` while it fails, then failing with its last error. */
export async function retry<T>(what: string, request: () => Promise<T>, log: Log, sleep: (ms: number) => Promise<void> = realSleep): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const wait = RETRY_WAITS_MS[attempt - 1];
      if (wait === undefined) throw error;
      log(`chain: ${what} failed (attempt ${attempt}): ${error instanceof Error ? error.message : String(error)}`);
      await sleep(wait);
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

interface Printable {
  toString(): string;
}

/** A storage map key: its arguments, the account first. */
interface Key {
  args: readonly Printable[];
}

/** The inner value of an `Option` (undefined for None), or the value itself when the map stores no `Option`. */
function unwrapped<T>(value: unknown): T | undefined {
  const option = value as { isSome?: unknown; unwrap?: () => T };
  if (typeof option.isSome === 'boolean' && typeof option.unwrap === 'function') return option.isSome ? option.unwrap() : undefined;
  return value as T;
}

const planckOf = (value: Printable | undefined): Planck => (value === undefined ? 0n : BigInt(value.toString()));

interface MapEntry {
  entries(): Promise<[Key, unknown][]>;
  keys(): Promise<Key[]>;
  multi(keys: unknown[]): Promise<unknown[]>;
}

interface Plain {
  (): Promise<unknown>;
}

interface EventRecord {
  event: { section: Printable; method: Printable; data: Printable[] & { names?: readonly string[] | null } };
}

interface SlashingRecord {
  amount: Printable;
  block: Printable;
  blacklisted: Printable;
}

/**
 * The `IndexerApi` over a connected polkadot-js api. Every request is retried. `multi` reads go `MULTI_CHUNK` keys at a
 * time, no more than `RPC_PARALLEL` at once.
 */
export function fromPolkadot(api: ApiPromise, log: Log = console.error): IndexerApi {
  const query = api.query as unknown as StorageQuery;
  const map = (pallet: string, item: string): MapEntry => storageEntry<MapEntry>(query, pallet, item);
  const multi = async (what: string, entry: MapEntry, keys: unknown[]): Promise<unknown[]> => {
    const chunks: unknown[][] = [];
    for (let i = 0; i < keys.length; i += MULTI_CHUNK) chunks.push(keys.slice(i, i + MULTI_CHUNK));
    const parts = await pooled(chunks, RPC_PARALLEL, (chunk) => retry(what, () => entry.multi(chunk), log));
    return parts.flat();
  };
  const accountOf = (key: Key): Address | undefined => normaliseAddress(key.args[0]?.toString());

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
    minerRecords: async () => {
      const out = new Map<Address, MinerRecords>();
      const recordsOf = (miner: Address): MinerRecords => {
        const known = out.get(miner) ?? { slashes: [], blacklistedBy: [] };
        out.set(miner, known);
        return known;
      };
      const history = await retry('minerSlashing.slashingHistory', () => map('minerSlashing', 'slashingHistory').entries(), log);
      for (const [key, value] of history) {
        const miner = accountOf(key);
        if (miner === undefined) continue;
        for (const record of (unwrapped<SlashingRecord[]>(value) ?? [])) {
          recordsOf(miner).slashes.push({ amount: planckOf(record.amount), block: Number(record.block.toString()), blacklisted: record.blacklisted.toString() === 'true' });
        }
      }
      for (const [pallet, item] of [['minerSlashing', 'blacklist'], ['flopPoui', 'blacklistedMiners']] as const) {
        const keys = await retry(`${pallet}.${item}`, () => map(pallet, item).keys(), log);
        for (const key of keys) {
          const miner = accountOf(key);
          if (miner === undefined) continue;
          const records = recordsOf(miner);
          if (!records.blacklistedBy.includes(pallet)) records.blacklistedBy = [...records.blacklistedBy, pallet].sort();
        }
      }
      return out;
    },
    minerStakes: async (miners: Address[]) => {
      const own = await multi('minerStaking.miners', map('minerStaking', 'miners'), miners);
      const sponsored = await multi('minerStaking.sponsoredStakeByMiner', map('minerStaking', 'sponsoredStakeByMiner'), miners);
      return new Map(
        miners.map((miner, i) => [miner, planckOf(unwrapped<{ selfStake: Printable }>(own[i])?.selfStake) + planckOf(unwrapped<Printable>(sponsored[i]))]),
      );
    },
    sponsorPositions: async (miners: Address[]) => {
      const byMiner = await multi('minerStaking.sponsorPositionsByMiner', map('minerStaking', 'sponsorPositionsByMiner'), miners);
      const idsOf = miners.map((_, i) => (unwrapped<Printable[]>(byMiner[i]) ?? []).map((id) => id.toString()));
      const ids = [...new Set(idsOf.flat())].sort((a, b) => Number(a) - Number(b));
      const positions = await multi('minerStaking.sponsorPositions', map('minerStaking', 'sponsorPositions'), ids);
      const byId = new Map<string, SponsorPositionState>();
      ids.forEach((id, i) => {
        const position = unwrapped<{ status: Printable; amount: Printable; remainingPrincipal: Printable }>(positions[i]);
        if (position !== undefined) {
          byId.set(id, { id, status: position.status.toString(), amount: planckOf(position.amount), remaining: planckOf(position.remainingPrincipal) });
        }
      });
      return new Map(miners.map((miner, i) => [miner, (idsOf[i] ?? []).map((id) => byId.get(id)).filter((p): p is SponsorPositionState => p !== undefined)]));
    },
    slashCounters: async () => {
      const stats = unwrapped<{ totalMinersSlashed: Printable; lastSlashBlock: Printable }>(
        await retry('flopPoui.slashingStats', () => storageEntry<Plain>(query, 'flopPoui', 'slashingStats')(), log),
      );
      const total = unwrapped<Printable>(await retry('minerSlashing.totalMinersSlashed', () => storageEntry<Plain>(query, 'minerSlashing', 'totalMinersSlashed')(), log));
      return {
        pouiTotalMinersSlashed: Number(stats?.totalMinersSlashed.toString() ?? 0),
        pouiLastSlashBlock: Number(stats?.lastSlashBlock.toString() ?? 0),
        minerSlashingTotalMinersSlashed: Number(total?.toString() ?? 0),
      };
    },
    pouiSlashEvents: async (block: number) => {
      const hash = (await retry(`block hash ${block}`, () => api.rpc.chain.getBlockHash(block), log)).toHex();
      const at = (await retry(`api.at ${block}`, () => api.at(hash), log)).query as unknown as StorageQuery;
      const records = await retry(`events of block ${block}`, () => storageEntry<Plain>(at, 'system', 'events')(), log);
      const found: PouiSlashEvent[] = [];
      for (const { event } of records as EventRecord[]) {
        if (event.section.toString() !== 'flopPoui' || event.method.toString() !== 'MinerSlashed') continue;
        const names = event.data.names ?? [];
        const field = (wanted: string[], fallback: number): Printable | undefined => {
          const index = names.findIndex((n) => wanted.includes(n));
          return event.data[index >= 0 ? index : fallback];
        };
        const miner = normaliseAddress(field(['miner'], 0)?.toString());
        if (miner === undefined) {
          log(`takedowns: skipped a flopPoui.MinerSlashed in block ${block}: it names no miner`);
          continue;
        }
        found.push({ miner, percentage: Number(field(['slash_percentage', 'slashPercentage'], 3)?.toString() ?? 0) });
      }
      return found;
    },
    agentStandings: async (agents: Address[], voucherAsset: string) => {
      const owned = await multi('agentIdentity.agentsByOwner', map('agentIdentity', 'agentsByOwner'), agents);
      const idsOf = agents.map((_, i) => (unwrapped<Printable[]>(owned[i]) ?? []).map((id) => id.toString()));
      const ids = [...new Set(idsOf.flat())].sort();
      const records = await multi('agentIdentity.agents', map('agentIdentity', 'agents'), ids);
      const statusOf = new Map<string, string>();
      ids.forEach((id, i) => {
        const record = unwrapped<{ status: Printable }>(records[i]);
        if (record !== undefined) statusOf.set(id, record.status.toString());
      });
      const accounts = await multi('assets.account', map('assets', 'account'), agents.map((agent) => [voucherAsset, agent]));
      return new Map(
        agents.map((agent, i) => {
          const identities: Record<string, string> = {};
          for (const id of idsOf[i] ?? []) {
            const status = statusOf.get(id);
            if (status !== undefined) identities[id] = status;
          }
          const account = unwrapped<{ status: Printable }>(accounts[i]);
          return [agent, { identities, voucher: account === undefined ? 'none' : account.status.toString() }];
        }),
      );
    },
    disconnect: () => api.disconnect(),
  } as unknown as IndexerApi;
}
