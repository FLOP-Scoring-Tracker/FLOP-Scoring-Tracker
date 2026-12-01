import type { Address, Channel, Planck, Rules, Transfer } from '../types.ts';

/** FLOP that went round: from members to a miner through channels, and back from the miner to the members. */
export interface Loop {
  /** The miner that the members paid and that sent FLOP back. */
  miner: Address;
  /** Settled escrow from the members to this miner, at any time. At least one planck. */
  paid: Planck;
  /** What the miner sent back to the members: directly, plus through each intermediate. At least `rules.loops.dust`. */
  returned: Planck;
  /** The part of `returned` that came back earlier than activation. It counts: that FLOP went round just the same. */
  returnedBefore: Planck;
  /** The largest intermediate, when any of the return went through one. Unset when every return was direct. */
  via?: Address;
  /** When the first return transfer reached a member: the oldest qualifying transfer to a member. */
  firstReturnAt: number;
  /** When the returns, added up in time order, first reached `rules.loops.dust`. */
  reachedDustAt: number;
  /** The transfers that make up the loop (both legs through an intermediate), oldest first, each once. */
  transfers: Transfer[];
}

/** Optional sets that the caller knows and the rules do not: the hubs `buildGroups` found, and the system accounts. */
export interface LoopOptions {
  /** Wallets that never count as an intermediate. Default: none. */
  hubs?: ReadonlySet<Address>;
  /** Wallets that are neither a miner nor an intermediate. Default: `rules.systemAccounts`. */
  system?: ReadonlySet<Address>;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Oldest first, then by id, so equal-time transfers have one order. */
function byTimeThenId(a: Transfer, b: Transfer): number {
  return a.at !== b.at ? a.at - b.at : compare(a.id, b.id);
}

function sum(transfers: readonly Transfer[]): Planck {
  let total = 0n;
  for (const t of transfers) total += t.amount;
  return total;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** One return of FLOP to the members, as it adds to the loop. */
interface Return {
  at: number;
  amount: Planck;
}

/**
 * The loops that `members` (one wallet, or every agent in its group) are in: the miners they paid through
 * settled channels that sent FLOP back to any member.
 *
 * A miner counts when the members' settled escrow to it, at any time, is at least one planck, and it is not a
 * member or a system account. It sent FLOP back directly (a transfer from the miner to a member, at any time:
 * before activation counts too) or through one intermediate X, a wallet that is not a system account, a hub, a
 * member or the miner. For X the return is the smaller of what the miner sent X and what X sent the members, and
 * it is dated by the second leg, the time it reached a member. Nothing goes beyond one intermediate, and
 * `rules.loops.maxIntermediates` of 0 turns intermediates off. `returned` adds the direct and every
 * intermediate return. Only a loop with `returned` of at least `rules.loops.dust` is returned.
 *
 * An intermediate that several miners sent to is measured for each of them, so their `returned` can add up to
 * more than X passed on; each loop is still a real path, and a loop only has to clear the dust threshold.
 *
 * Sorted by `returned`, largest first, then by miner. Pure: no I/O, no clock, and it changes none of its arguments.
 */
export function findLoops(
  members: Address[],
  channels: Channel[],
  transfers: Transfer[],
  rules: Rules,
  opts: LoopOptions = {},
): Loop[] {
  const activationMs = Date.parse(rules.activation.at);
  if (Number.isNaN(activationMs)) throw new RangeError(`activation.at is not a date: ${rules.activation.at}`);
  const memberSet = new Set(members);
  const system = opts.system ?? new Set(rules.systemAccounts.map((account) => account.address));
  const hubs = opts.hubs ?? new Set<Address>();
  const dust = rules.loops.dust > 1n ? rules.loops.dust : 1n;
  const viaAllowed = rules.loops.maxIntermediates >= 1;

  // Miners the members paid.
  const paid = new Map<Address, Planck>();
  for (const channel of channels) {
    if (channel.status !== 'settled' || channel.escrow < 1n) continue;
    if (!memberSet.has(channel.agent) || memberSet.has(channel.miner) || system.has(channel.miner)) continue;
    paid.set(channel.miner, (paid.get(channel.miner) ?? 0n) + channel.escrow);
  }
  if (paid.size === 0) return [];

  // Index each transfer once, whatever number of fixtures or pages it came from.
  const seen = new Set<string>();
  const direct = new Map<Address, Transfer[]>(); // paid miner -> member
  const fromMiner = new Map<Address, Map<Address, Transfer[]>>(); // paid miner -> candidate -> transfers
  const toMembers = new Map<Address, Transfer[]>(); // candidate -> member
  const candidate = (a: Address): boolean => !memberSet.has(a) && !system.has(a) && !hubs.has(a);
  for (const t of transfers) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (t.amount < 1n || t.from === t.to) continue;
    if (paid.has(t.from) && memberSet.has(t.to)) push(direct, t.from, t);
    if (viaAllowed && paid.has(t.from) && candidate(t.to)) {
      let byCandidate = fromMiner.get(t.from);
      if (byCandidate === undefined) fromMiner.set(t.from, (byCandidate = new Map()));
      push(byCandidate, t.to, t);
    }
    if (viaAllowed && memberSet.has(t.to) && candidate(t.from)) push(toMembers, t.from, t);
  }

  const loops: Loop[] = [];
  for (const [miner, paidAmount] of paid) {
    const evidence = new Map<string, Transfer>();
    const returns: Return[] = [];
    let returned = 0n;
    let returnedBefore = 0n;
    let firstReturnAt = Number.POSITIVE_INFINITY;
    let via: { address: Address; returned: Planck } | undefined;

    for (const t of direct.get(miner) ?? []) {
      evidence.set(t.id, t);
      returns.push({ at: t.at, amount: t.amount });
      returned += t.amount;
      if (t.at < activationMs) returnedBefore += t.amount;
      firstReturnAt = Math.min(firstReturnAt, t.at);
    }

    for (const [x, legIn] of fromMiner.get(miner) ?? []) {
      if (x === miner) continue;
      const legOut = [...(toMembers.get(x) ?? [])].sort(byTimeThenId);
      if (legOut.length === 0) continue;
      const received = sum(legIn);
      const passed = sum(legOut);
      const viaX = received < passed ? received : passed;
      if (viaX < 1n) continue;

      returned += viaX;
      const passedBefore = sum(legOut.filter((t) => t.at < activationMs));
      returnedBefore += viaX < passedBefore ? viaX : passedBefore;
      // The return reaches the members as X passes it on, up to what the miner sent X.
      let cumulative = 0n;
      let counted = 0n;
      for (const t of legOut) {
        cumulative += t.amount;
        const upTo = cumulative < received ? cumulative : received;
        if (upTo > counted) returns.push({ at: t.at, amount: upTo - counted });
        counted = upTo;
      }
      for (const t of legIn) evidence.set(t.id, t);
      for (const t of legOut) {
        evidence.set(t.id, t);
        firstReturnAt = Math.min(firstReturnAt, t.at);
      }
      if (via === undefined || viaX > via.returned || (viaX === via.returned && compare(x, via.address) < 0)) {
        via = { address: x, returned: viaX };
      }
    }

    if (returned < dust) continue;

    returns.sort((a, b) => a.at - b.at);
    let running = 0n;
    let reachedDustAt = firstReturnAt;
    for (const r of returns) {
      running += r.amount;
      if (running >= dust) {
        reachedDustAt = r.at;
        break;
      }
    }

    const loop: Loop = {
      miner,
      paid: paidAmount,
      returned,
      returnedBefore,
      firstReturnAt,
      reachedDustAt,
      transfers: [...evidence.values()].sort(byTimeThenId),
    };
    if (via !== undefined) loop.via = via.address;
    loops.push(loop);
  }

  loops.sort((a, b) => (a.returned !== b.returned ? (a.returned > b.returned ? -1 : 1) : compare(a.miner, b.miner)));
  return loops;
}
