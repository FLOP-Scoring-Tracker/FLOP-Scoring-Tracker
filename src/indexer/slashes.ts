import type { SlashEvent } from '../analysis/takedowns.ts';
import type { SlashScan, SlashScanGap } from '../state/store.ts';
import type { Address } from '../types.ts';
import { normaliseAddress } from '../units.ts';
import type { BlockEvents, IndexerApi } from './chain.ts';

type Log = (message: string) => void;

/** How the slash scan reads the chain: every block's `system.events`, through the RPC. */
export const SCAN_METHOD = 'rpc-block-scan';
/** Blocks per `blockEvents` call. */
const CHUNK = 100;
/** A chunk that has failed on this many runs in a row is read block by block, and the blocks that still fail are skipped. */
const SKIP_AFTER_RUNS = 3;
/** At most this many gaps are kept in `meta.slashScan`. */
const MAX_GAPS = 50;
const MAX_REASON = 200;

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

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON);
const range = (g: Pick<SlashScanGap, 'from' | 'to'>): string => (g.from === g.to ? String(g.from) : `${g.from}–${g.to}`);

/** What a scan found, and where it stands: see `scanSlashes`. */
export interface ScanResult {
  /** The window actually read or moved past (none if not even one chunk was). */
  scanned: SlashScan | undefined;
  blocks: BlockEvents[];
  /** Blocks this run moved past unread. */
  gaps: SlashScanGap[];
  /** Set when the scan stopped at a chunk that failed. */
  failing?: { block: number; runs: number; reason: string };
}

/**
 * Read the events in `names` from block `from` to `to`, oldest first, a chunk at a time, until done or until `stop()`
 * says the time is up. A failing chunk ends the scan there, and `failing` says where and on how many runs in a row
 * (counted on from `prior.failing` when it names the same block), so the next run carries on from that block. When
 * a chunk has failed on 3 runs in a row, a block it cannot decode would stall the scan for good: so that run reads
 * the chunk block by block, keeps what it can read, logs the blocks it cannot as `gaps`, and moves on.
 */
export async function scanSlashes(
  api: Pick<IndexerApi, 'blockEvents'>,
  from: number,
  to: number,
  names: ReadonlySet<string>,
  stop: () => boolean,
  log: Log,
  prior: Pick<SlashScan, 'failing'> = {},
): Promise<ScanResult> {
  const blocks: BlockEvents[] = [];
  const gaps: SlashScanGap[] = [];
  let failing: ScanResult['failing'];
  let last = from - 1;
  // At least one chunk a run, so the scan always moves forward.
  while (last < to && (last < from || !stop())) {
    const chunk = Array.from({ length: Math.min(CHUNK, to - last) }, (_, i) => last + 1 + i);
    const start = chunk[0] as number;
    try {
      blocks.push(...(await api.blockEvents(chunk, names)));
    } catch (error) {
      const runs = prior.failing?.block === start ? prior.failing.runs + 1 : 1;
      if (runs < SKIP_AFTER_RUNS) {
        failing = { block: start, runs, reason: messageOf(error) };
        log(`chain: slash scan stopped at block ${start} (run ${runs} in a row): ${failing.reason}`);
        break;
      }
      const skipped: SlashScanGap[] = [];
      for (const block of chunk) {
        try {
          blocks.push(...(await api.blockEvents([block], names)));
        } catch (blockError) {
          const open = skipped[skipped.length - 1];
          if (open !== undefined && open.to === block - 1) open.to = block;
          else skipped.push({ from: block, to: block, reason: messageOf(blockError) });
        }
      }
      for (const gap of skipped) log(`chain: slash scan could not read blocks ${range(gap)} after ${runs} runs, so it moved past them: ${gap.reason}`);
      gaps.push(...skipped);
    }
    last = chunk[chunk.length - 1] as number;
  }
  if (last < to) log(`chain: slash scan read blocks ${from} to ${last} of ${to}; the next run carries on from ${last + 1}`);
  return { scanned: last >= from ? { from, to: last, method: SCAN_METHOD } : undefined, blocks, gaps, ...(failing === undefined ? {} : { failing }) };
}

/** The gaps on record after this run: `previous` ones and `added`, at most 50 (the newest), with a count of those left out. */
export function withGaps(previous: Pick<SlashScan, 'gaps' | 'gapsDropped'> | undefined, added: SlashScanGap[]): { gaps: SlashScanGap[]; gapsDropped: number } {
  const all = [...(previous?.gaps ?? []), ...added];
  const dropped = Math.max(0, all.length - MAX_GAPS);
  return { gaps: all.slice(dropped), gapsDropped: (previous?.gapsDropped ?? 0) + dropped };
}

/** The gaps as text for the site: "610–612 and 700". */
export function gapText(gaps: Pick<SlashScanGap, 'from' | 'to'>[]): string {
  const parts = gaps.map(range);
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
