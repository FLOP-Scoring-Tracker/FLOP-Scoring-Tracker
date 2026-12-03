import type { AgentStanding, MinerStanding, Standing } from '../analysis/takedowns.ts';
import type { Address } from '../types.ts';
import type { IndexerApi, MinerRecords } from './chain.ts';

/**
 * The takedown checks: the standing (see `Standing`) of `miners` (the miners that matter) and `agents` (the flagged
 * agents), read from chain state in a handful of requests: the three slash and blacklist maps whole, then the stakes
 * of the miners and the identities and voucher accounts of the agents in batches. Throws when a read fails after its
 * retries; the caller then keeps the previous standing.
 */
export async function readStanding(
  api: Pick<IndexerApi, 'minerRecords' | 'minerStakes' | 'agentStandings'>,
  miners: Address[],
  agents: Address[],
  voucherAsset: string,
): Promise<Standing> {
  const records = miners.length === 0 ? new Map<Address, MinerRecords>() : await api.minerRecords();
  const stakes = miners.length === 0 ? new Map<Address, bigint>() : await api.minerStakes(miners);
  const agentStandings = agents.length === 0 ? new Map<Address, AgentStanding>() : await api.agentStandings(agents, voucherAsset);

  const minerStandings = new Map<Address, MinerStanding>();
  for (const miner of miners) {
    const found = records.get(miner);
    const slashes = found?.slashes ?? [];
    const blacklistedBy = new Set(found?.blacklistedBy ?? []);
    if (slashes.some((s) => s.blacklisted)) blacklistedBy.add('minerSlashing');
    minerStandings.set(miner, {
      stake: stakes.get(miner) ?? 0n,
      slashes: slashes.length,
      lastSlashBlock: slashes.reduce((most, s) => Math.max(most, s.block), 0),
      slashed: slashes.reduce((sum, s) => sum + s.amount, 0n),
      blacklistedBy: [...blacklistedBy].sort(),
    });
  }
  const agentMap = new Map<Address, AgentStanding>();
  for (const agent of agents) {
    const standing = agentStandings.get(agent);
    if (standing !== undefined) agentMap.set(agent, standing);
  }
  return { miners: minerStandings, agents: agentMap };
}
