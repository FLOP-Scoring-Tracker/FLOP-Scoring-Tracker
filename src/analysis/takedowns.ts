import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { Address, Planck, Rules } from '../types.ts';
import { flopText, normaliseAddress } from '../units.ts';
import type { FlagRecord } from './flags.ts';
import type { Group } from './groups.ts';

/** What FLOP did to a flagged wallet, group or miner, and when. One per subject and signal. */
export interface Takedown {
  /** A wallet address, or a group id (such as `g-0123abcd`) for an announcement about a group. */
  subject: Address | string;
  kind: 'agent' | 'miner';
  signal: 'vouchers-drained' | 'excluded' | 'slashed' | 'sponsor-lost' | 'flop-announced';
  /**
   * When the tracker's flag on the subject began, in ms. A miner takes the earliest flag among the flagged
   * agents of its groups. A subject the tracker never flagged has no such time: an announcement then keeps
   * the value it was written with (see `loadManualTakedowns`), so no lead time should be claimed from it.
   */
  flaggedSince: number;
  /** When FLOP acted, in ms: the time of the run that saw it. */
  actedAt: number;
  detail: string;
  /** A link to FLOP's own announcement. Set for `flop-announced` only. */
  source?: string;
}

/**
 * What the chain holds about a miner that matters (see `mattersMiners`), as one run read it: its stake, its slash
 * records and the pallets that blacklist it.
 *
 * - `stake`: `minerStaking.miners` `selfStake` plus `minerStaking.sponsoredStakeByMiner`, in planck (absent counts as
 *   0). A slash takes from both, but the sponsored part also falls when a sponsor unbonds, which is routine, so a fall
 *   in stake never raises a takedown: it is only named in the detail of one that a new record raises.
 * - `slashes`, `lastSlashBlock`, `slashed`: the number of `minerSlashing.slashingHistory` records, the highest block
 *   they name (0 for none) and the sum of their amounts, in planck.
 * - `blacklistedBy`: the pallets that blacklist it, sorted: `minerSlashing` (its `blacklist` map, or a slash record
 *   with `blacklisted` set) and `flopPoui` (its `blacklistedMiners` map).
 * - `sponsorSlashed`: its sponsor positions (`minerStaking.sponsorPositionsByMiner`, then `sponsorPositions`) whose
 *   status is `Slashed`, by position id, with the principal the position started with and what is left, in planck.
 * - `pouiSlashes`: the `flopPoui.MinerSlashed` events that named it, by block, with their `slash_percentage`. flopPoui
 *   keeps no per-miner record of a slash that does not blacklist, so these are read from the one block that
 *   `flopPoui.slashingStats.lastSlashBlock` names when it changes, and kept from run to run.
 */
export interface MinerStanding {
  stake: Planck;
  slashes: number;
  lastSlashBlock: number;
  slashed: Planck;
  blacklistedBy: string[];
  sponsorSlashed: Record<string, { amount: Planck; remaining: Planck }>;
  pouiSlashes: { block: number; percentage: number }[];
}

/**
 * What the chain holds about a flagged agent's standing, as one run read it.
 *
 * - `identities`: the status (`Active`, `Paused`, `Deprecated`, `Revoked` or `Pending`) of each `agentIdentity.agents`
 *   record the agent owns, by agent id. An id listed in `agentIdentity.agentsByOwner` with no record is left out, as is
 *   an agent with no identity at all (many agents never register one).
 * - `voucher`: the status of its voucher-asset `assets.account`: `Liquid`, `Frozen` or `Blocked`, or `none` when it
 *   has no such account.
 */
export interface AgentStanding {
  identities: Record<string, string>;
  voucher: string;
}

/**
 * The chain's own slash counters: `flopPoui.slashingStats` `totalMinersSlashed` and `lastSlashBlock`, and
 * `minerSlashing.totalMinersSlashed`. A change in `pouiLastSlashBlock` is what makes a run read that block's events.
 */
export interface SlashCounters {
  pouiTotalMinersSlashed: number;
  pouiLastSlashBlock: number;
  minerSlashingTotalMinersSlashed: number;
}

/**
 * The standing of the miners that matter and of the flagged agents, as one run read it from chain state. `counters`
 * is left out when they could not be read with the block they name, so the next run reads that block again.
 */
export interface Standing {
  miners: Map<Address, MinerStanding>;
  agents: Map<Address, AgentStanding>;
  counters?: SlashCounters;
}

/** What one run read: voucher balances, the status of each miner's sponsor position, and the standing. */
export interface TakedownSnapshot {
  holders: Map<Address, Planck>;
  sponsors: Map<Address, { status: string }>;
  /**
   * The standing read from chain state. Undefined in `prev` when no run has read it yet, and in `now` when this
   * run's reads failed: then no `slashed` or `excluded` takedown is raised.
   */
  standing?: Standing | undefined;
}

const ACTIVE = 'active';
const REVOKED = 'Revoked';
const EXCLUDED_VOUCHER = new Set(['Frozen', 'Blocked']);

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Amber and red are the flags; the colour is what counts, `since` only says when it began. */
export function isFlagged(record: FlagRecord | undefined): record is FlagRecord {
  return record !== undefined && (record.colour === 'amber' || record.colour === 'red');
}

function keyOf(takedown: Pick<Takedown, 'subject' | 'signal'>): string {
  return `${takedown.signal}\u0000${takedown.subject}`;
}

/** Oldest action first, then by subject and signal so that takedowns of one moment keep one order. */
function byTime(a: Takedown, b: Takedown): number {
  return a.actedAt - b.actedAt || compare(a.subject, b.subject) || compare(a.signal, b.signal);
}

function earliest(current: number | undefined, candidate: number): number {
  return current === undefined || candidate < current ? candidate : current;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function joined(parts: string[]): string {
  const [first = '', ...rest] = parts;
  return [first, ...rest.map(lowerFirst)].join(' and ');
}

/**
 * The miners that matter, each with the earliest flag among the flagged agents (amber or red, in `flagged`) of the
 * groups it is in: the miners of every group that has a flagged agent. `at` stands in for a flag with no `since`.
 */
export function mattersMiners(flagged: Map<Address, FlagRecord>, groups: Group[], at: number): Map<Address, number> {
  const minerSince = new Map<Address, number>();
  for (const group of groups) {
    let since: number | undefined;
    for (const agent of group.agents) {
      const record = flagged.get(agent);
      if (isFlagged(record)) since = earliest(since, record.since ?? at);
    }
    if (since === undefined) continue;
    for (const miner of group.miners) minerSince.set(miner, earliest(minerSince.get(miner), since));
  }
  return minerSince;
}

const hasRecord = (s: MinerStanding): boolean =>
  s.slashes > 0 || s.blacklistedBy.length > 0 || Object.keys(s.sponsorSlashed).length > 0 || s.pouiSlashes.length > 0;

/**
 * Whether the miner's standing now is a takedown: it has a slash, blacklist, slashed sponsor position or flopPoui slash
 * record it did not have in `before`. A fall in stake never is, with or without an old record: a sponsor unbonding, or
 * any other routine change, lowers it too.
 *
 * With no `before`, a record counts only when no standing was ever read (`firstRun`). A miner missing from a standing
 * that was read only starts to matter now, so what it has is its baseline, not a change.
 */
function slashedNow(before: MinerStanding | undefined, after: MinerStanding, firstRun: boolean): boolean {
  if (!hasRecord(after)) return false;
  if (before === undefined) return firstRun;
  return (
    after.slashes > before.slashes ||
    after.lastSlashBlock > before.lastSlashBlock ||
    after.blacklistedBy.some((p) => !before.blacklistedBy.includes(p)) ||
    Object.keys(after.sponsorSlashed).some((id) => before.sponsorSlashed[id] === undefined) ||
    after.pouiSlashes.some((e) => !before.pouiSlashes.some((b) => b.block === e.block))
  );
}

/**
 * "Blacklisted by flopPoui and slashed 12.5 FLOP (minerSlashing)", "Slashed by flopPoui (slash_percentage 50)", "Sponsor
 * stake slashed (principal fell from 1,000.0 to 400.0 FLOP)". Never "Slashed 0 FLOP". A fall in stake since `before`,
 * seen in the same run, is added: "; stake fell from 1,000.0 to 987.5 FLOP".
 */
function slashDetail(s: MinerStanding, before: MinerStanding | undefined): string {
  const parts = s.blacklistedBy.map((pallet) => `Blacklisted by ${pallet}`);
  if (s.slashes > 0) parts.push(s.slashed > 0n ? `Slashed ${flopText(s.slashed)} FLOP (minerSlashing)` : 'Slashed (minerSlashing; amount not recorded)');
  if (s.pouiSlashes.length > 0) parts.push(`Slashed by flopPoui (slash_percentage ${s.pouiSlashes.map((e) => e.percentage).join(', ')})`);
  const positions = Object.values(s.sponsorSlashed);
  if (positions.length > 0) {
    const amount = positions.reduce((sum, p) => sum + p.amount, 0n);
    const remaining = positions.reduce((sum, p) => sum + p.remaining, 0n);
    parts.push(amount > remaining ? `Sponsor stake slashed (principal fell from ${flopText(amount)} to ${flopText(remaining)} FLOP)` : 'Sponsor stake slashed');
  }
  const fell = before !== undefined && s.stake < before.stake ? `; stake fell from ${flopText(before.stake)} to ${flopText(s.stake)} FLOP` : '';
  return `${joined(parts)}${fell}`;
}

/** What changed in an agent's standing since `before` that excludes it, as sentences; empty when nothing did. */
function exclusions(before: AgentStanding, after: AgentStanding): string[] {
  const parts: string[] = [];
  const held = Object.entries(before.identities).filter(([, status]) => status !== REVOKED).map(([id]) => id);
  if (held.some((id) => after.identities[id] === REVOKED)) parts.push('Agent identity revoked');
  else if (held.some((id) => after.identities[id] === undefined)) parts.push('Agent identity removed');
  if (!EXCLUDED_VOUCHER.has(before.voucher) && EXCLUDED_VOUCHER.has(after.voucher)) parts.push(`Voucher account ${after.voucher.toLowerCase()}`);
  return parts;
}

/**
 * Work out which flagged wallets and miners FLOP has acted on, and add them to `existing`.
 *
 * `flagged` is the flag records in force at `prev`: the previous run's, before this run reclassifies anyone. An agent
 * whose vouchers have fallen to almost nothing is soon no longer over the estimate, so with this run's records it
 * would already be "none" and its drain would be missed.
 *
 * - **Drain:** a flagged agent (amber or red, its own or through its group) whose vouchers fell from `v0` in
 *   `prev` to `v1` in `now` (absent counts as 0) with `v0 - v1` at least `threshold.pct` percent of `v0` and at
 *   least `threshold.minFlop`. `actedAt` is `at`, the time of this run.
 * - **Excluded:** a flagged agent whose standing in `prev` and `now` shows an identity it held (any status but
 *   `Revoked`) now revoked or gone, or its voucher account now `Frozen` or `Blocked` when it was not. An agent with no
 *   standing in `prev` (not read before) raises nothing: there is nothing to compare with. At `at`.
 * - **Miner signals:** for each miner that matters (see `mattersMiners`), a slash or blacklist record in its standing
 *   in `now` that it did not have in `prev` is `slashed` (at `at`); a fall in its stake never is on its own. When `prev` has no standing at all (a first run), a record it has now counts; a miner merely missing from
 *   `prev`'s standing has its first baseline now, and raises nothing. A sponsor position
 *   that was `active` in `prev` and is anything else, or absent, in `now` is `sponsor-lost` (at `at`); a sponsor may
 *   leave for its own reasons, so this shows a change, not that FLOP acted. Records on any other wallet are not
 *   takedowns. With no standing in `now` (the reads failed) there is no `slashed` or `excluded` takedown.
 * - **Manual:** every entry of `manual` becomes `flop-announced`. Its `flaggedSince` is replaced by the tracker's
 *   own flag time when the subject is a flagged wallet, a group id or a miner the tracker knows.
 *
 * There is one takedown per subject and signal: those already in `existing` are kept as they are, so running
 * again over the same input adds nothing. The result holds `existing` and the new ones, oldest `actedAt` first.
 * Pure: it changes none of its arguments. `threshold` is `rules.drainThreshold`.
 */
export function detectTakedowns(
  prev: TakedownSnapshot,
  now: TakedownSnapshot,
  flagged: Map<Address, FlagRecord>,
  groups: Group[],
  manual: Takedown[],
  at: number,
  existing: Takedown[],
  threshold: NonNullable<Rules['drainThreshold']>,
): Takedown[] {
  const result = new Map<string, Takedown>();
  const add = (takedown: Takedown): void => {
    const key = keyOf(takedown);
    if (!result.has(key)) result.set(key, takedown);
  };

  for (const takedown of existing) add({ ...takedown });

  const sinceOf = (record: FlagRecord): number => record.since ?? at;

  // The earliest flag among the flagged agents of each group, and for each miner of such a group.
  const groupSince = new Map<string, number>();
  for (const group of groups) {
    let since: number | undefined;
    for (const agent of group.agents) {
      const record = flagged.get(agent);
      if (isFlagged(record)) since = earliest(since, sinceOf(record));
    }
    if (since !== undefined) groupSince.set(group.id, since);
  }
  const minerSince = mattersMiners(flagged, groups, at);

  // Drain and exclusion.
  const percent = BigInt(threshold.pct);
  for (const [address, record] of flagged) {
    if (!isFlagged(record)) continue;
    const before = prev.holders.get(address) ?? 0n;
    const after = now.holders.get(address) ?? 0n;
    const fall = before - after;
    if (fall > 0n && fall * 100n >= before * percent && fall >= threshold.minFlop) {
      add({
        subject: address,
        kind: 'agent',
        signal: 'vouchers-drained',
        flaggedSince: sinceOf(record),
        actedAt: at,
        detail: `Vouchers fell from ${flopText(before)} to ${flopText(after)}`,
      });
    }

    const standingBefore = prev.standing?.agents.get(address);
    const standingAfter = now.standing?.agents.get(address);
    if (standingBefore === undefined || standingAfter === undefined) continue;
    const changes = exclusions(standingBefore, standingAfter);
    if (changes.length > 0) add({ subject: address, kind: 'agent', signal: 'excluded', flaggedSince: sinceOf(record), actedAt: at, detail: joined(changes) });
  }

  // Slashes and sponsorships.
  for (const [miner, flaggedSince] of minerSince) {
    const standing = now.standing?.miners.get(miner);
    const standingBefore = prev.standing?.miners.get(miner);
    if (standing !== undefined && slashedNow(standingBefore, standing, prev.standing === undefined)) {
      add({ subject: miner, kind: 'miner', signal: 'slashed', flaggedSince, actedAt: at, detail: slashDetail(standing, standingBefore) });
    }

    const before = prev.sponsors.get(miner)?.status;
    if (before?.trim().toLowerCase() !== ACTIVE) continue;
    const after = now.sponsors.get(miner)?.status;
    if (after?.trim().toLowerCase() === ACTIVE) continue;
    add({
      subject: miner,
      kind: 'miner',
      signal: 'sponsor-lost',
      flaggedSince,
      actedAt: at,
      detail: `Sponsor status went from ${before} to ${after ?? 'missing'}`,
    });
  }

  // Announcements by FLOP.
  for (const entry of manual) {
    const record = flagged.get(entry.subject);
    const known = isFlagged(record) ? sinceOf(record) : (groupSince.get(entry.subject) ?? minerSince.get(entry.subject));
    add({ ...entry, signal: 'flop-announced', flaggedSince: known ?? entry.flaggedSince });
  }

  return [...result.values()].sort(byTime);
}

const GROUP_ID = /^g-[0-9a-f]{8}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const HTTPS_URL = /^https:\/\/\S+$/;

function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One entry of the manual file as a takedown, or the first thing wrong with it as an Error. */
function readManualEntry(raw: unknown): Takedown {
  if (!isObject(raw)) throw new Error('is not a mapping');

  const { subject, kind, actedAt, detail, source } = raw;
  if (typeof subject !== 'string' || (normaliseAddress(subject) !== subject && !GROUP_ID.test(subject))) {
    throw new Error(`subject must be a wallet address in the "5..." form or a group id such as g-0123abcd (got ${describe(subject)})`);
  }
  if (kind !== 'agent' && kind !== 'miner') throw new Error(`kind must be "agent" or "miner" (got ${describe(kind)})`);
  if (typeof actedAt !== 'string' || !UTC_TIMESTAMP.test(actedAt)) {
    throw new Error(`actedAt must be a UTC time such as 2026-12-05T10:00:00Z (got ${describe(actedAt)})`);
  }
  const ms = Date.parse(actedAt);
  // Date.parse rolls impossible days (such as 31 February) forward; the round trip catches that.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== actedAt.slice(0, 19)) {
    throw new Error(`actedAt is not a real date (got ${describe(actedAt)})`);
  }
  if (typeof detail !== 'string' || detail.trim() === '') throw new Error('detail must be a non-empty sentence');
  if (typeof source !== 'string' || !HTTPS_URL.test(source)) {
    throw new Error(`source must be an https:// link to FLOP's announcement (got ${describe(source)})`);
  }

  // The file does not say when the tracker flagged the subject; `detectTakedowns` fills that in when it knows.
  return { subject, kind, signal: 'flop-announced', flaggedSince: ms, actedAt: ms, detail: detail.trim(), source };
}

/**
 * Read the takedowns that FLOP announced off chain, from `decisions/takedowns.yaml`. Every valid entry becomes
 * a `flop-announced` takedown with `flaggedSince` set to `actedAt` until `detectTakedowns` finds the real flag
 * time. An entry that is not valid is skipped with a reason in `errors` ("entry 3: source must be ..."), as is
 * a second entry for a subject that has one. A file that is missing, not YAML or not a list gives no entries and
 * one error. It never throws.
 */
export function loadManualTakedowns(path = 'decisions/takedowns.yaml'): { entries: Takedown[]; errors: string[] } {
  const entries: Takedown[] = [];
  const errors: string[] = [];

  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return { entries, errors: [`${path} could not be read: ${reason}`] };
  }
  if (raw === null || raw === undefined) return { entries, errors };
  if (!Array.isArray(raw)) return { entries, errors: [`${path} must hold a list of entries`] };

  const firstOf = new Map<string, number>();
  raw.forEach((item: unknown, index) => {
    const number = index + 1;
    try {
      const entry = readManualEntry(item);
      const earlier = firstOf.get(entry.subject);
      if (earlier !== undefined) {
        errors.push(`entry ${number}: ${entry.subject} already has entry ${earlier}; only the first is used`);
        return;
      }
      firstOf.set(entry.subject, number);
      entries.push(entry);
    } catch (error) {
      errors.push(`entry ${number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return { entries, errors };
}
