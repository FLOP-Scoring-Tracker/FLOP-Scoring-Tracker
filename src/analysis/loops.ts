import type { Address, Channel, Planck, Rules, Transfer } from '../types.ts';
import { findHubs } from './groups.ts';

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

/** Optional sets that the caller knows and the rules do not: the hubs `buildGroups` found, and more system accounts. */
export interface LoopOptions {
  /**
   * Wallets that never count as an intermediate. Default: the hubs in `transfers`, worked out as `buildGroups`
   * does (`findHubs`). Pass `buildGroups`' own hubs when `transfers` is only part of what it saw.
   */
  hubs?: ReadonlySet<Address>;
  /** System accounts to add to `rules.systemAccounts` (the runtime sponsors, say). It never replaces them. */
  system?: ReadonlySet<Address>;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Oldest first, then by id, so equal-time transfers have one order. */
function byTimeThenId(a: Transfer, b: Transfer): number {
  return a.at !== b.at ? a.at - b.at : compare(a.id, b.id);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** Part of one transfer that a relay passed on. */
export interface Relayed {
  transfer: Transfer;
  /** At most `transfer.amount`, and more than zero. */
  amount: Planck;
}

/**
 * What a go-between X passed on, in order. `legIn` is what was sent to X, `legOut` what X sent on. FLOP cannot leave
 * before it arrived, so each transfer of `legOut`, oldest first, counts only up to what `legIn` had delivered at or
 * before its time, less what earlier transfers of `legOut` already used. A transfer with nothing to draw on counts
 * for nothing and is left out of the result. Equal times count the arrival first. The inputs are not changed.
 */
export function relayed(legIn: readonly Transfer[], legOut: readonly Transfer[]): Relayed[] {
  const arrivals = [...legIn].sort(byTimeThenId);
  const result: Relayed[] = [];
  let next = 0;
  let available = 0n;
  let used = 0n;
  for (const transfer of [...legOut].sort(byTimeThenId)) {
    while (next < arrivals.length && (arrivals[next] as Transfer).at <= transfer.at) available += (arrivals[next++] as Transfer).amount;
    const room = available - used;
    if (room < 1n) continue;
    const amount = transfer.amount < room ? transfer.amount : room;
    used += amount;
    result.push({ transfer, amount });
  }
  return result;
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
 * member or the miner. System accounts are `rules.systemAccounts` plus `opts.system`; hubs are `opts.hubs`, or
 * those `findHubs` finds in `transfers`. For X the return is what X sent the members, in time order, each transfer
 * counted only up to what the miner had sent X by then (see `relayed`): X's earlier payments to the members, from
 * its own money, are not the miner's. It is dated by the second leg, the time it reached a member. Nothing goes
 * beyond one intermediate, and `rules.loops.maxIntermediates` of 0 turns intermediates off. `returned` adds the
 * direct and every intermediate return. Only a loop with `returned` of at least `rules.loops.dust` is returned.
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
  const system = new Set([...rules.systemAccounts.map((account) => account.address), ...(opts.system ?? [])]);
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
  const hubs = viaAllowed ? (opts.hubs ?? new Set(findHubs(transfers, rules, system))) : new Set<Address>();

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
      const counted = relayed(legIn, toMembers.get(x) ?? []);
      if (counted.length === 0) continue;

      let viaX = 0n;
      for (const { transfer, amount } of counted) {
        viaX += amount;
        returns.push({ at: transfer.at, amount });
        if (transfer.at < activationMs) returnedBefore += amount;
        firstReturnAt = Math.min(firstReturnAt, transfer.at);
        evidence.set(transfer.id, transfer);
      }
      returned += viaX;
      // The sends to X that the counted returns drew on: the oldest, up to what was passed on.
      let covered = 0n;
      for (const t of [...legIn].sort(byTimeThenId)) {
        if (covered >= viaX) break;
        evidence.set(t.id, t);
        covered += t.amount;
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

/**
 * What `miner` sent back to `member` after `since` (ms), counted as `findLoops` counts a loop's returns: directly, plus
 * through one intermediate X (not a system account, a hub, the member or the miner), each of X's transfers to the
 * member counted only up to what the miner had sent X by then (see `relayed`). Only the returns that reach the member
 * after `since` are added; what X passed on earlier still uses up what the miner had sent it. Used to judge whether a
 * wallet cleared on appeal closed a loop of its own after the decision. Pure.
 */
export function returnedAfter(member: Address, miner: Address, transfers: Transfer[], rules: Rules, since: number, opts: LoopOptions = {}): Planck {
  const system = new Set([...rules.systemAccounts.map((account) => account.address), ...(opts.system ?? [])]);
  const viaAllowed = rules.loops.maxIntermediates >= 1;
  const hubs = viaAllowed ? (opts.hubs ?? new Set(findHubs(transfers, rules, system))) : new Set<Address>();
  const candidate = (a: Address): boolean => a !== member && a !== miner && !system.has(a) && !hubs.has(a);
  const seen = new Set<string>();
  let returned = 0n;
  const legIn = new Map<Address, Transfer[]>();
  const legOut = new Map<Address, Transfer[]>();
  for (const t of transfers) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (t.amount < 1n || t.from === t.to) continue;
    if (t.from === miner && t.to === member) {
      if (t.at > since) returned += t.amount;
      continue;
    }
    if (!viaAllowed) continue;
    if (t.from === miner && candidate(t.to)) push(legIn, t.to, t);
    if (t.to === member && candidate(t.from)) push(legOut, t.from, t);
  }
  for (const [x, ins] of legIn) {
    for (const { transfer, amount } of relayed(ins, legOut.get(x) ?? [])) if (transfer.at > since) returned += amount;
  }
  return returned;
}
