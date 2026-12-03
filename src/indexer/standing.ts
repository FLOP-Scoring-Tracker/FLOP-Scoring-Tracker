import type { AgentStanding, MinerStanding, SlashCounters, Standing } from '../analysis/takedowns.ts';
import type { Address } from '../types.ts';
import type { IndexerApi, MinerRecords, PouiSlashEvent, SponsorPositionState } from './chain.ts';

type Log = (message: string) => void;

const SLASHED = 'Slashed';
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The takedown checks: the standing (see `Standing`) of `miners` and `agents`, read from chain state in a handful of
 * requests: the three slash and blacklist maps whole, the plain slash counters, then the stakes and sponsor positions
 * of the miners and the identities and voucher accounts of the agents in batches.
 *
 * flopPoui keeps no per-miner record of a slash that does not blacklist. So when `flopPoui.slashingStats`
 * `lastSlashBlock` differs from `previous` (or there is no previous and it is set), the events of that one block are
 * read and each `flopPoui.MinerSlashed` in it is kept for its miner, if it is one of `miners`; those found before are
 * kept from `previous`. When `totalMinersSlashed` rose by more than the block accounts for, that is logged, and nothing
 * is inferred from it. A block that cannot be read is logged and leaves the counters as `previous` had them, so the
 * next run reads it again; the other reads still count.
 *
 * Throws when any other read fails after its retries; the caller then keeps the previous standing.
 */
export async function readStanding(
  api: Pick<IndexerApi, 'minerRecords' | 'minerStakes' | 'sponsorPositions' | 'agentStandings' | 'slashCounters' | 'pouiSlashEvents'>,
  miners: Address[],
  agents: Address[],
  voucherAsset: string,
  previous: Standing | undefined,
  log: Log,
): Promise<Standing> {
  const records = miners.length === 0 ? new Map<Address, MinerRecords>() : await api.minerRecords();
  const stakes = miners.length === 0 ? new Map<Address, bigint>() : await api.minerStakes(miners);
  const positions = miners.length === 0 ? new Map<Address, SponsorPositionState[]>() : await api.sponsorPositions(miners);
  const agentStandings = agents.length === 0 ? new Map<Address, AgentStanding>() : await api.agentStandings(agents, voucherAsset);

  let counters: SlashCounters | undefined = await api.slashCounters();
  const before = previous?.counters;
  let events: PouiSlashEvent[] = [];
  const block = counters.pouiLastSlashBlock;
  if (block > 0 && block !== before?.pouiLastSlashBlock) {
    try {
      events = await api.pouiSlashEvents(block);
    } catch (error) {
      log(`takedowns: cannot read the flopPoui slashes in block ${block}, so it is read again on the next run: ${reasonOf(error)}`);
      counters = before;
    }
  }
  if (counters !== undefined && before !== undefined) {
    const unexplained = counters.pouiTotalMinersSlashed - before.pouiTotalMinersSlashed - events.length;
    if (unexplained > 0) log(`takedowns: ${unexplained} flopPoui slashes since the last run could not be attributed to a miner`);
  }

  const minerStandings = new Map<Address, MinerStanding>();
  for (const miner of miners) {
    const found = records.get(miner);
    const slashes = found?.slashes ?? [];
    const blacklistedBy = new Set(found?.blacklistedBy ?? []);
    if (slashes.some((s) => s.blacklisted)) blacklistedBy.add('minerSlashing');
    const sponsorSlashed: MinerStanding['sponsorSlashed'] = {};
    for (const p of positions.get(miner) ?? []) if (p.status === SLASHED) sponsorSlashed[p.id] = { amount: p.amount, remaining: p.remaining };
    const pouiSlashes = [...(previous?.miners.get(miner)?.pouiSlashes ?? [])];
    for (const e of events) {
      if (e.miner === miner && !pouiSlashes.some((k) => k.block === block)) pouiSlashes.push({ block, percentage: e.percentage });
    }
    minerStandings.set(miner, {
      stake: stakes.get(miner) ?? 0n,
      slashes: slashes.length,
      lastSlashBlock: slashes.reduce((most, s) => Math.max(most, s.block), 0),
      slashed: slashes.reduce((sum, s) => sum + s.amount, 0n),
      blacklistedBy: [...blacklistedBy].sort(),
      sponsorSlashed,
      pouiSlashes: pouiSlashes.sort((a, b) => a.block - b.block),
    });
  }
  const agentMap = new Map<Address, AgentStanding>();
  for (const agent of agents) {
    const standing = agentStandings.get(agent);
    if (standing !== undefined) agentMap.set(agent, standing);
  }
  return { miners: minerStandings, agents: agentMap, ...(counters === undefined ? {} : { counters }) };
}
