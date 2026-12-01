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
  signal: 'vouchers-drained' | 'slashed' | 'sponsor-lost' | 'flop-announced';
  /**
   * When the tracker's flag on the subject began, in ms. A miner takes the earliest flag among the flagged
   * agents of its groups. A subject the tracker never flagged has no such time: an announcement then keeps
   * the value it was written with (see `loadManualTakedowns`), so no lead time should be claimed from it.
   */
  flaggedSince: number;
  /** When FLOP acted, in ms: the time of the run that saw it, or of the slash event itself. */
  actedAt: number;
  detail: string;
  /** A link to FLOP's own announcement. Set for `flop-announced` only. */
  source?: string;
}

/** What one run read from the chain: voucher balances, and the status of each miner's sponsor position. */
export interface TakedownSnapshot {
  holders: Map<Address, Planck>;
  sponsors: Map<Address, { status: string }>;
}

/**
 * One slash-related event that the chain reported against the miner `who`, at `at` ms (its block's time).
 *
 * The indexer passes one entry per event it read from the events named in `rules.takedownEvents` that name a miner
 * (the sponsorship events are not slash events: a lost sponsorship is read from the `sponsors` maps). `event` is the
 * event's `section.method`, for example `minerSlashing.MinerSlashed`. `amount` is what the event reports as slashed,
 * in planck, and is left out when it reports none: `minerSlashing.MinerBlacklisted` and `flopPoui.MinerSlashed` carry
 * no amount, and a reported 0 counts as none.
 *
 * Events for one miner with the same `at` are one incident. A `minerStaking.SponsorStakeSlashed` in an incident that
 * also holds a `MinerSlashed` is the sponsor-owned part of that same slash, so its amount is not added again.
 */
export interface SlashEvent {
  who: Address;
  at: number;
  event: string;
  amount?: Planck;
}

const ACTIVE = 'active';

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Amber and red are the flags; the colour is what counts, `since` only says when it began. */
function isFlagged(record: FlagRecord | undefined): record is FlagRecord {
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

function methodOf(event: string): string {
  return event.slice(event.lastIndexOf('.') + 1);
}

const isBlacklist = (event: SlashEvent): boolean => methodOf(event.event).endsWith('Blacklisted');

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function distinct(names: string[], add: string): void {
  if (!names.includes(add)) names.push(add);
}

/**
 * When FLOP first acted on a miner and what it did, from all of the miner's slash events. Events are grouped into
 * incidents by `at`; within an incident the sponsor's share of a slash is not added to the amount again. The text
 * never says "Slashed 0 FLOP": a slash with no reported amount says so.
 */
function slashSummary(events: SlashEvent[]): { actedAt: number; detail: string } {
  const sorted = [...events].sort((a, b) => a.at - b.at);
  const incidents = new Map<number, SlashEvent[]>();
  for (const event of sorted) incidents.set(event.at, [...(incidents.get(event.at) ?? []), event]);

  const blacklisted: string[] = [];
  const slashed: string[] = [];
  let slashIncidents = 0;
  let unknownAmount = false;
  let total = 0n;
  for (const incident of incidents.values()) {
    for (const event of incident) if (isBlacklist(event)) distinct(blacklisted, event.event);
    const slashes = incident.filter((event) => !isBlacklist(event));
    if (slashes.length === 0) continue;

    const primary = slashes.some((event) => methodOf(event.event) === 'MinerSlashed');
    const counted = slashes.filter((event) => !(primary && methodOf(event.event) === 'SponsorStakeSlashed'));
    const known = counted.reduce((sum, event) => sum + (event.amount ?? 0n), 0n);
    slashIncidents += 1;
    total += known;
    if (known === 0n) unknownAmount = true;
    for (const event of counted) distinct(slashed, event.event);
  }

  const parts: string[] = [];
  if (blacklisted.length > 0) parts.push(`Blacklisted by FLOP (${blacklisted.join(', ')})`);
  if (slashIncidents > 0) {
    const notes = [slashed.join(', ')];
    if (slashIncidents > 1) notes.push(`${slashIncidents} incidents`);
    if (total === 0n) notes.push('amount not reported');
    const text = total === 0n ? 'Slashed' : `Slashed ${unknownAmount ? 'at least ' : ''}${flopText(total)} FLOP`;
    parts.push(`${text} (${notes.join('; ')})`);
  }
  const [first = 'Slashed', second] = parts;
  return { actedAt: sorted[0]?.at ?? 0, detail: second === undefined ? first : `${first} and ${lowerFirst(second)}` };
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
 * - **Miner signals:** for each miner of a group that has a flagged agent, slash events against it (see
 *   `SlashEvent`) give one `slashed` takedown, at the earliest event's time. Its detail names the events and the
 *   amount slashed, or says that no amount was reported, or that the miner was blacklisted. A sponsor position that
 *   was `active` in `prev` and is anything else, or absent, in `now` is `sponsor-lost` (at `at`); a sponsor may leave
 *   for its own reasons, so this shows a change, not that FLOP acted. Slashes on any other wallet are not takedowns.
 * - **Manual:** every entry of `manual` becomes `flop-announced`. Its `flaggedSince` is replaced by the tracker's
 *   own flag time when the subject is a flagged wallet, a group id or a miner the tracker knows.
 *
 * There is one takedown per subject and signal: those already in `existing` are kept as they are, so running
 * again over the same input adds nothing. The result holds `existing` and the new ones, oldest `actedAt` first.
 * Pure: it changes none of its arguments. `threshold` is `rules.drainThreshold`.
 */
export function detectTakedowns(
  prev: TakedownSnapshot,
  now: TakedownSnapshot & { slashEvents: SlashEvent[] },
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
  const minerSince = new Map<Address, number>();
  for (const group of groups) {
    let since: number | undefined;
    for (const agent of group.agents) {
      const record = flagged.get(agent);
      if (isFlagged(record)) since = earliest(since, sinceOf(record));
    }
    if (since === undefined) continue;
    groupSince.set(group.id, since);
    for (const miner of group.miners) minerSince.set(miner, earliest(minerSince.get(miner), since));
  }

  // Drain.
  const percent = BigInt(threshold.pct);
  for (const [address, record] of flagged) {
    if (!isFlagged(record)) continue;
    const before = prev.holders.get(address) ?? 0n;
    const after = now.holders.get(address) ?? 0n;
    const fall = before - after;
    if (fall <= 0n || fall * 100n < before * percent || fall < threshold.minFlop) continue;
    add({
      subject: address,
      kind: 'agent',
      signal: 'vouchers-drained',
      flaggedSince: sinceOf(record),
      actedAt: at,
      detail: `Vouchers fell from ${flopText(before)} to ${flopText(after)}`,
    });
  }

  // Slashes and sponsorships.
  const slashes = new Map<Address, SlashEvent[]>();
  for (const event of now.slashEvents) slashes.set(event.who, [...(slashes.get(event.who) ?? []), event]);
  for (const [miner, flaggedSince] of minerSince) {
    const events = slashes.get(miner);
    if (events !== undefined) {
      const { actedAt, detail } = slashSummary(events);
      add({ subject: miner, kind: 'miner', signal: 'slashed', flaggedSince, actedAt, detail });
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
