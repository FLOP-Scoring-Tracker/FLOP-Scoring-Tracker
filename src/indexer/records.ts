import type { FlagRecord, GroupFlag } from '../analysis/flags.ts';
import type { Funding } from '../analysis/funding.ts';
import type { Loop } from '../analysis/loops.ts';
import type { Takedown } from '../analysis/takedowns.ts';
import type { CarryMethod } from '../chain/carry.ts';
import { COUNTER_NAMES, readSnapshot, toJson, type CounterName, type Counters, type Json } from '../state/store.ts';
import type { Address, Channel, Holder, Planck, Transfer } from '../types.ts';

/** One miner a wallet opened channels with, added up. */
export interface MinerChannels {
  miner: Address;
  channels: number;
  settled: number;
  escrow: Planck;
  settledEscrow: Planck;
  minerPaid: Planck;
}

/** The channels of one wallet, by miner, largest settled escrow first. */
export function channelsByMiner(channels: Channel[]): MinerChannels[] {
  const byMiner = new Map<Address, MinerChannels>();
  for (const c of channels) {
    const row = byMiner.get(c.miner) ?? { miner: c.miner, channels: 0, settled: 0, escrow: 0n, settledEscrow: 0n, minerPaid: 0n };
    row.channels += 1;
    row.escrow += c.escrow;
    row.minerPaid += c.minerPaid;
    if (c.status === 'settled') {
      row.settled += 1;
      row.settledEscrow += c.escrow;
    }
    byMiner.set(c.miner, row);
  }
  return [...byMiner.values()].sort((a, b) =>
    a.settledEscrow !== b.settledEscrow ? (a.settledEscrow > b.settledEscrow ? -1 : 1) : a.miner < b.miner ? -1 : a.miner > b.miner ? 1 : 0,
  );
}

const byTimeThenId = (a: Transfer, b: Transfer): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface WalletInputs {
  address: Address;
  vouchers: Planck;
  estimate: Planck;
  flag: FlagRecord;
  current: GroupFlag | undefined;
  funding: Funding | undefined;
  carryMethod: CarryMethod | undefined;
  /** The loops of the wallet, or of its group when `loopsGroup` is set. */
  loops: Loop[];
  /** The wallet's group, when `loops` are the group's: they are then stored once, in `groups/<id>.json`. */
  loopsGroup?: string;
  channels: Channel[];
  /** The wallet's own transfers: the inbound ones from its funding sources are evidence. */
  transfers: Transfer[];
  /** The links of its group that touch it. */
  links: Transfer[];
  system: ReadonlySet<Address>;
  notes: string[];
}

/**
 * `wallets/<address>.json`: what the site shows on a wallet's page. Evidence is every transfer of its loops, the
 * group links that touch it, and every transfer into it from a funding source (a non-system sender), oldest first.
 *
 * A group member's loops are its group's: the record names the group in `loopsGroup` (see `groupLoopsRecord`) and
 * leaves out `loops`, and its evidence leaves out the loop transfers.
 */
export function walletRecord(w: WalletInputs): Json {
  const evidence = new Map<string, Transfer>();
  if (w.loopsGroup === undefined) for (const loop of w.loops) for (const t of loop.transfers) evidence.set(t.id, t);
  for (const t of w.links) evidence.set(t.id, t);
  for (const t of w.transfers) if (t.to === w.address && t.from !== w.address && !w.system.has(t.from)) evidence.set(t.id, t);
  return toJson({
    address: w.address,
    vouchers: w.vouchers,
    estimate: w.estimate,
    colour: w.flag.colour,
    // This run's reason, unless the record's colour is not the computed one (a flag cleared on appeal): then the
    // reason the record last changed colour.
    reason: w.current === undefined || w.current.colour === w.flag.colour ? w.current?.reason : w.flag.history[w.flag.history.length - 1]?.reason,
    group: w.flag.group,
    viaGroup: w.flag.viaGroup === true,
    linked: w.flag.linked,
    flag: w.flag,
    funding: w.funding === undefined ? undefined : { ...w.funding, carryMethod: w.carryMethod },
    loops: w.loopsGroup === undefined ? w.loops : undefined,
    loopsGroup: w.loopsGroup,
    channelsByMiner: channelsByMiner(w.channels),
    evidence: [...evidence.values()].sort(byTimeThenId),
    notes: w.notes,
  });
}

/** `groups/<id>.json`: a group's loops, stored once for all its members. */
export function groupLoopsRecord(id: string, loops: Loop[]): Json {
  return toJson({ id, loops });
}

const DEALT_AGENT = new Set(['vouchers-drained', 'excluded', 'flop-announced']);
const DEALT_MINER = new Set(['slashed', 'flop-announced']);

/**
 * The counters' values, from this run's holders, estimate, flag records and takedowns. `aboveEstimate` is every holder
 * with more vouchers than `estimate`, whatever its colour: a member that is red via its group while holding less is
 * not above it.
 */
export function counterValues(holders: Holder[], estimate: Planck, flags: Iterable<FlagRecord>, takedowns: Takedown[]): Record<CounterName, number> {
  const aboveEstimate = holders.filter((h) => h.vouchers > estimate).length;
  let badActors = 0;
  let badActorsViaGroup = 0;
  const badGroups = new Set<string>();
  for (const record of flags) {
    if (record.colour !== 'red') continue;
    badActors += 1;
    if (record.viaGroup === true) badActorsViaGroup += 1;
    if (record.group !== undefined) badGroups.add(record.group);
  }
  const subjects = (kind: Takedown['kind'], signals: ReadonlySet<string>): number =>
    new Set(takedowns.filter((t) => t.kind === kind && signals.has(t.signal)).map((t) => t.subject)).size;
  return {
    agents: holders.length,
    aboveEstimate,
    badActors,
    badActorsViaGroup,
    badActorGroups: badGroups.size,
    dealtWithAgents: subjects('agent', DEALT_AGENT),
    dealtWithMiners: subjects('miner', DEALT_MINER),
  };
}

const DAY_MS = 86_400_000;
/** A snapshot more than this far from 24 h before now is not "a day ago". */
const DAY_AGO_TOLERANCE_MS = 12 * 3_600_000;

/** The UTC date of `ms`, as YYYY-MM-DD. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The counters with their values about a day ago: from the snapshot whose time is nearest to `now - 24 h`, if one is
 * within 12 h of it. Otherwise every `dayAgo` is null.
 */
export function withDayAgo(values: Record<CounterName, number>, snapshotDates: string[], now: number, dir: string): Counters {
  const target = now - DAY_MS;
  const nearby = snapshotDates.filter((date) => Math.abs(Date.parse(`${date}T00:00:00Z`) - target) <= DAY_MS + DAY_AGO_TOLERANCE_MS);
  let best: Counters | undefined;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const date of nearby) {
    const snapshot = readSnapshot(date, dir);
    if (snapshot === undefined || snapshot.at >= now) continue;
    const gap = Math.abs(snapshot.at - target);
    if (gap <= DAY_AGO_TOLERANCE_MS && gap < bestGap) {
      best = snapshot.counters;
      bestGap = gap;
    }
  }
  const counters = {} as Counters;
  for (const name of COUNTER_NAMES) counters[name] = { value: values[name], dayAgo: best?.[name]?.value ?? null };
  return counters;
}
