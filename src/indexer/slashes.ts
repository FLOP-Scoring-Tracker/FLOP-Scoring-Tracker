import type { SlashEvent } from '../analysis/takedowns.ts';
import type { SlashScan } from '../state/store.ts';
import type { Address } from '../types.ts';
import { normaliseAddress } from '../units.ts';
import type { BlockEvents, IndexerApi } from './chain.ts';

type Log = (message: string) => void;

/** How the slash scan reads the chain: every block's `system.events`, through the RPC. */
export const SCAN_METHOD = 'rpc-block-scan';
/** Blocks per `blockEvents` call. */
const CHUNK = 100;

/** The first block at or after `ms`, by block timestamp, between `lo` and `hi`; `hi + 1` if even `hi` is earlier. */
export async function firstBlockAtOrAfter(api: Pick<IndexerApi, 'blockTime'>, ms: number, lo: number, hi: number): Promise<number> {
  let low = lo;
  let high = hi + 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((await api.blockTime(mid)) >= ms) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** A slash, blacklist or sponsorship event named in the rules, by the miner it names. */
export interface SponsorshipEvent {
  who: Address;
  at: number;
  event: string;
}

const methodOf = (name: string): string => name.slice(name.lastIndexOf('.') + 1);
const sectionOf = (name: string): string => name.slice(0, name.lastIndexOf('.'));

/** Slashes and blacklists: the events whose method ends in `Slashed` or `Blacklisted`. The rest are sponsorship events. */
export function isSlashEvent(name: string): boolean {
  return /(?:Slashed|Blacklisted)$/.test(methodOf(name));
}

/**
 * Split the scanned events into slash events (for `detectTakedowns`) and sponsorship events. `at` is the block's own
 * timestamp. An amount of 0, or none, is left out. A `MinerSlashed` that says `blacklisted: true` also gives a
 * `<section>.MinerBlacklisted` entry for that miner. Events whose miner cannot be read are logged and skipped.
 */
export function slashEventsFrom(blocks: BlockEvents[], log: Log): { slashes: SlashEvent[]; sponsorship: SponsorshipEvent[] } {
  const slashes: SlashEvent[] = [];
  const sponsorship: SponsorshipEvent[] = [];
  for (const block of blocks) {
    for (const event of block.events) {
      const who = normaliseAddress(event.data.miner);
      if (who === undefined) {
        log(`chain: skipped ${event.name} in block ${block.block}: it names no miner`);
        continue;
      }
      if (!isSlashEvent(event.name)) {
        sponsorship.push({ who, at: block.at, event: event.name });
        continue;
      }
      const slash: SlashEvent = { who, at: block.at, event: event.name };
      const amount = event.data.amount;
      if (typeof amount === 'string' && /^\d+$/.test(amount) && BigInt(amount) > 0n) slash.amount = BigInt(amount);
      slashes.push(slash);
      if (event.data.blacklisted === true && methodOf(event.name) === 'MinerSlashed') {
        slashes.push({ who, at: block.at, event: `${sectionOf(event.name)}.MinerBlacklisted` });
      }
    }
  }
  return { slashes, sponsorship };
}

/**
 * Read the events in `names` from block `from` to `to`, oldest first, a chunk at a time, until done or until `stop()`
 * says the time is up. A failing chunk ends the scan there. Returns the events and the window actually read (none if
 * not even one chunk was read), so the next run carries on from `scanned.to + 1` and no block is skipped.
 */
export async function scanSlashes(
  api: Pick<IndexerApi, 'blockEvents'>,
  from: number,
  to: number,
  names: ReadonlySet<string>,
  stop: () => boolean,
  log: Log,
): Promise<{ scanned: SlashScan | undefined; blocks: BlockEvents[] }> {
  const blocks: BlockEvents[] = [];
  let last = from - 1;
  while (last < to && !stop()) {
    const chunk = Array.from({ length: Math.min(CHUNK, to - last) }, (_, i) => last + 1 + i);
    try {
      blocks.push(...(await api.blockEvents(chunk, names)));
    } catch (error) {
      log(`chain: slash scan stopped at block ${last + 1}: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
    last = chunk[chunk.length - 1] as number;
  }
  if (last < to) log(`chain: slash scan read blocks ${from} to ${last} of ${to}; the next run carries on from ${last + 1}`);
  return { scanned: last >= from ? { from, to: last, method: SCAN_METHOD } : undefined, blocks };
}
