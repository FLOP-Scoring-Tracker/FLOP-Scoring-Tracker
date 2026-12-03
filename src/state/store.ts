import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FlagRecord } from '../analysis/flags.ts';
import type { Group } from '../analysis/groups.ts';
import type { AgentStanding, MinerStanding, Standing, Takedown } from '../analysis/takedowns.ts';
import type { CarryMethod } from '../chain/carry.ts';
import type { SponsorPosition } from '../explorer/fetch.ts';
import type { Cursor } from '../indexer/wallets.ts';
import type { Address, Holder, Planck, Transfer } from '../types.ts';

/** The headline counters, each with its value now and its value in the snapshot about 24 h earlier. */
export const COUNTER_NAMES = [
  'agents',
  'aboveEstimate',
  'badActors',
  'badActorsViaGroup',
  'badActorGroups',
  'dealtWithAgents',
  'dealtWithMiners',
] as const;
export type CounterName = (typeof COUNTER_NAMES)[number];
export interface Counter {
  value: number;
  dayAgo: number | null;
}
export type Counters = Record<CounterName, Counter>;

/** The inputs of the estimate, so the site can recompute it in the browser. FLOP amounts are planck decimal strings. */
export interface EstimateInputs {
  activation: string;
  activationBlock: number;
  grant: string;
  windowHours: number;
  carryAllowance: string;
  bufferPct: number;
  bufferFlat: string;
  ruleVersion: string;
}

/**
 * A flagged agent whose vouchers fell by the drain threshold, but for which the explorer could not say whether the
 * agent moved them itself (ruling R32). It is checked again on each run, and becomes a `vouchers-drained` takedown,
 * dated `firstSeen`, only once the explorer answers that it did not.
 */
export interface PendingDrainCheck {
  address: Address;
  /** Its vouchers before the fall (planck, decimal string). */
  previousVouchers: string;
  /** The run that first saw the fall: the takedown's `actedAt`. */
  firstSeen: number;
  /** Moves since this time count as the agent's own. */
  checkFrom: number;
  flaggedSince: number;
  /** The takedown's detail, as worked out when the fall was seen. */
  detail: string;
}

/**
 * How long each phase of the last successful run took, in seconds (to 0.1 s), so drift towards the run's deadline
 * shows. The phases do not overlap. `analysisAndWrite` runs from the end of the reads to the data written, less the
 * explorer reads made in it (counted in `explorerOther`) and the takedown checks (`takedownChecks`), and `total` from
 * the start of the run to the data written.
 */
export interface Timings {
  connect: number;
  holders: number;
  /** Step 4: the candidates, their counterparties and the members of their groups. */
  explorerCandidates: number;
  /** The sponsors, and the checks of whether a drained agent moved its vouchers. */
  explorerOther: number;
  /** The chain state read for the takedown checks: slash and blacklist records, stakes, identities, voucher accounts. */
  takedownChecks: number;
  /** The starting balances read for wallets that have none on record. */
  carry: number;
  analysisAndWrite: number;
  total: number;
}

/**
 * `meta.json`. Times are epoch milliseconds. After a run that never succeeded it holds `lastAttempt` only, so every
 * other field is optional when read.
 */
export interface Meta {
  lastAttempt: number;
  lastSuccess?: number;
  block?: number;
  ruleVersion?: string;
  staleWallets?: Address[];
  counters?: Counters;
  estimate?: EstimateInputs;
  /** Drains waiting for the explorer to say whether the agent moved its vouchers itself. Left out when none. */
  pendingDrainChecks?: PendingDrainCheck[];
  timings?: Timings;
}

/**
 * `snapshots/YYYY-MM-DD.json`: the counters of the first successful run of a UTC day. Only the counters are kept, as
 * nothing reads more and `holders.json` already has the holders; snapshots written before that also hold `holders`.
 */
export interface Snapshot {
  block: number;
  at: number;
  counters: Counters;
  /** Only in snapshots written before they kept the counters alone. */
  holders?: Holder[];
}

/** A hub: an address that never joins a group. `degree`: more than `links.hubDegree` counterparties; `too-large`:
 * more than `hubs.maxTransactions` transactions, so it was not read. */
export interface Hub {
  address: Address;
  reason: 'degree' | 'too-large';
}

/** A value as it is written to disk: plain JSON, with bigints already turned into decimal strings. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Everything under `data/`. Wallet records are kept as written (`Json`), so a stale wallet's file round-trips unchanged. */
export interface State {
  meta: Meta | undefined;
  holders: Holder[];
  flags: Map<Address, FlagRecord>;
  groups: Group[];
  takedowns: Takedown[];
  hubs: Hub[];
  wallets: Map<Address, Json>;
  /**
   * `groups/<id>.json`: each group's loops (`{ id, loops }`), stored once. The wallet files of its members name the
   * group in `loopsGroup` instead of repeating them. Kept as written, like the wallet records.
   */
  groupLoops: Map<string, Json>;
  /** Known transfer ids per address (what `fetchTransfers` may stop at), and when each address was last read in full. */
  cursors: Map<Address, Cursor>;
  /** Every transfer a cursor names, by id. */
  transfers: Map<string, Transfer>;
  /** Carry at the activation block, read once per wallet. */
  carry: Map<Address, { carry: Planck; method: CarryMethod }>;
  /** Each miner's sponsor position as the last run saw it, for `sponsor-lost`. */
  sponsors: Map<Address, SponsorPosition>;
  /**
   * `takedown-state.json`: the standing of the miners that matter and of the flagged agents as the last run that could
   * read it saw it, for `slashed` and `excluded`. Undefined until a run has read it.
   */
  standing?: Standing;
  /** The UTC dates (YYYY-MM-DD) that already have a snapshot. */
  snapshotDates: string[];
  /** A snapshot to add on write (the first successful run of its day). Existing snapshots are never rewritten. */
  newSnapshot?: { date: string; snapshot: Snapshot };
}

export function emptyState(): State {
  return {
    meta: undefined,
    holders: [],
    flags: new Map(),
    groups: [],
    takedowns: [],
    hubs: [],
    wallets: new Map(),
    groupLoops: new Map(),
    cursors: new Map(),
    transfers: new Map(),
    carry: new Map(),
    sponsors: new Map(),
    snapshotDates: [],
  };
}

// --- writing -------------------------------------------------------------------------------------------------

/** `value` as plain JSON: bigints become decimal strings, Maps become objects, undefined fields are left out. */
export function toJson(value: unknown): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Cannot write ${value} as JSON`);
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : toJson(item)));
  if (value instanceof Map) return toJson(Object.fromEntries(value));
  if (value instanceof Set) return toJson([...value]);
  if (typeof value === 'object') {
    const out: { [key: string]: Json } = {};
    for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = toJson(item);
    return out;
  }
  throw new Error(`Cannot write a ${typeof value} as JSON`);
}

function compactJson(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(compactJson).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${compactJson(value[key] as Json)}`)
    .join(',')}}`;
}

/**
 * JSON with sorted keys and a two-space indent, so that diffs stay small. Values nested `compactDepth` levels down
 * (or deeper) go on one line each: 1 puts each entry of the top-level list or object on its own line.
 */
export function stableJson(value: unknown, compactDepth = Number.POSITIVE_INFINITY): string {
  const write = (v: Json, depth: number, indent: string): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (depth >= compactDepth) return compactJson(v);
    const inner = `${indent}  `;
    if (Array.isArray(v)) {
      if (v.length === 0) return '[]';
      return `[\n${v.map((item) => `${inner}${write(item, depth + 1, inner)}`).join(',\n')}\n${indent}]`;
    }
    const keys = Object.keys(v).sort();
    if (keys.length === 0) return '{}';
    return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${write(v[key] as Json, depth + 1, inner)}`).join(',\n')}\n${indent}}`;
  };
  return `${write(toJson(value), 0, '')}\n`;
}

const sortedEntries = <V>(map: Map<string, V>): [string, V][] => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** Cursors as `cursors.json` holds them: by address, each `{ fetchedAt, ids }` with its ids sorted. */
function cursorsJson(cursors: Map<Address, Cursor>): Record<Address, { fetchedAt: number; ids: string[] }> {
  return Object.fromEntries(sortedEntries(cursors).map(([a, c]) => [a, { fetchedAt: c.fetchedAt, ids: [...c.ids].sort() }]));
}

/** Transfers as `transfers.json` holds them: by id, each `{ from, to, amount, at }`. */
function transfersJson(transfers: Map<string, Transfer>): Record<string, { from: Address; to: Address; amount: Planck; at: number }> {
  return Object.fromEntries(sortedEntries(transfers).map(([id, t]) => [id, { from: t.from, to: t.to, amount: t.amount, at: t.at }]));
}

/** The standing as `takedown-state.json` holds it: by address, amounts as planck strings, one entry a line. */
function standingJson(standing: Standing): unknown {
  return {
    agents: Object.fromEntries(sortedEntries(standing.agents)),
    miners: Object.fromEntries(sortedEntries(standing.miners)),
    ...(standing.counters === undefined ? {} : { counters: standing.counters }),
  };
}

/** Every file of `s` as it is written, by path relative to the data directory. Snapshots other than `newSnapshot` are not included. */
export function stateFiles(s: State): Map<string, string> {
  const files = new Map<string, string>();
  files.set('holders.json', stableJson(s.holders.map((h) => [h.address, h.vouchers]), 1));
  files.set('flags.json', stableJson(Object.fromEntries(sortedEntries(s.flags))));
  files.set('groups.json', stableJson(s.groups));
  files.set('takedowns.json', stableJson(s.takedowns));
  files.set('hubs.json', stableJson(s.hubs));
  files.set('cursors.json', stableJson(cursorsJson(s.cursors)));
  files.set('transfers.json', stableJson(transfersJson(s.transfers), 1));
  files.set('carry.json', stableJson(Object.fromEntries(sortedEntries(s.carry)), 1));
  files.set('sponsors.json', stableJson(Object.fromEntries(sortedEntries(s.sponsors)), 1));
  if (s.standing !== undefined) files.set(TAKEDOWN_STATE_FILE, stableJson(standingJson(s.standing), 2));
  for (const [address, record] of s.wallets) files.set(`wallets/${address}.json`, stableJson(record));
  for (const [id, record] of s.groupLoops) files.set(`groups/${id}.json`, stableJson(record));
  if (s.newSnapshot !== undefined) {
    const { date, snapshot } = s.newSnapshot;
    files.set(`snapshots/${date}.json`, stableJson({ block: snapshot.block, at: snapshot.at, counters: snapshot.counters }, 2));
  }
  if (s.meta !== undefined) files.set('meta.json', stableJson(s.meta));
  return files;
}

const STAGING = '.staging';
export const TAKEDOWN_STATE_FILE = 'takedown-state.json';

/** Write `text` to `path` through a temporary file and a rename, so the file is never half-written. */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/**
 * The wallet files and group loop files in `dir` that `s` no longer has, and `progress.json` if there is one: a
 * successful run's cursors.json and transfers.json hold the reads it kept.
 */
export function filesToRemove(s: State, dir: string): string[] {
  const unused = (folder: string, keep: Map<string, Json>): string[] => {
    const full = join(dir, folder);
    if (!existsSync(full)) return [];
    return readdirSync(full)
      .filter((name) => name.endsWith('.json') && !keep.has(name.slice(0, -'.json'.length)))
      .sort()
      .map((name) => `${folder}/${name}`);
  };
  const progress = existsSync(join(dir, PROGRESS_FILE)) ? [PROGRESS_FILE] : [];
  return [...unused('wallets', s.wallets), ...unused('groups', s.groupLoops), ...progress];
}

/**
 * Write the whole state to `dir`. Every file is first written to a staging folder and then renamed into place, and
 * `meta.json` (which carries `lastSuccess`) is moved last, so no file is ever half-written and a crash part-way
 * leaves the previous `meta.json`. Wallet and group loop files the state no longer has are removed, and so is
 * `progress.json`. Existing snapshots are kept.
 */
export function writeState(s: State, dir = 'data'): void {
  const files = stateFiles(s);
  const staging = join(dir, STAGING);
  rmSync(staging, { recursive: true, force: true });
  for (const [path, text] of files) {
    const target = join(staging, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const order = [...files.keys()].filter((path) => path !== 'meta.json');
  if (files.has('meta.json')) order.push('meta.json');
  for (const path of order) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    renameSync(join(staging, path), join(dir, path));
  }
  for (const path of filesToRemove(s, dir)) rmSync(join(dir, path), { force: true });
  rmSync(staging, { recursive: true, force: true });
}

/** Write `meta.json` alone, as `writeState` would write it. */
export function writeMeta(meta: Meta, dir = 'data'): void {
  writeAtomic(join(dir, 'meta.json'), stableJson(meta));
}

/**
 * Record a run attempt that did not succeed: set `meta.lastAttempt` and change nothing else, in `meta.json` or in
 * any other file. A `meta.json` that cannot be read is replaced by one holding only `lastAttempt`. Never throws on
 * the old file's content.
 */
export function writeAttempt(at: number, dir = 'data'): void {
  const path = join(dir, 'meta.json');
  let meta: Record<string, unknown> = {};
  try {
    const parsed: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
  } catch {
    // A meta.json that cannot be read is replaced by one that holds only lastAttempt.
  }
  writeAtomic(path, stableJson({ ...meta, lastAttempt: at }));
}

// --- progress.json -------------------------------------------------------------------------------------------

/**
 * `progress.json`: the explorer reads completed by runs that did not succeed, so the next run carries on from them
 * instead of reading everything again. It holds cursors and the transfers they name, in the entry shapes of
 * `cursors.json` and `transfers.json`; every cursor's transfers are all in it. A failed run merges its reads into it, a
 * run reads it at its start (`applyProgress`), and a successful run removes it (see `filesToRemove`). It is not part of
 * `State`: `readState` does not read it, so the site never sees it.
 */
export interface Progress {
  cursors: Map<Address, Cursor>;
  transfers: Map<string, Transfer>;
}

export const PROGRESS_FILE = 'progress.json';

/** `progress.json` as it is written: sorted keys, one cursor or transfer a line. */
export function progressText(p: Progress): string {
  return stableJson({ cursors: cursorsJson(p.cursors), transfers: transfersJson(p.transfers) }, 2);
}

/** Write `progress.json` through a temporary file and a rename. */
export function writeProgress(p: Progress, dir = 'data'): void {
  writeAtomic(join(dir, PROGRESS_FILE), progressText(p));
}

/**
 * `older` and `newer` merged: per address the cursor with the later `fetchedAt` (`newer`'s on a tie), with the
 * transfers it names. A cursor whose transfers are not all known is never kept; the other copy is taken instead, if
 * it is whole, and otherwise the address is left out (so the next run reads it again).
 */
export function mergeProgress(older: Progress | undefined, newer: Progress): Progress {
  const known = new Map([...(older?.transfers ?? []), ...newer.transfers]);
  const out: Progress = { cursors: new Map(), transfers: new Map() };
  const addresses = [...new Set([...(older?.cursors.keys() ?? []), ...newer.cursors.keys()])].sort();
  for (const address of addresses) {
    const copies = [newer.cursors.get(address), older?.cursors.get(address)].filter((c): c is Cursor => c !== undefined);
    copies.sort((x, y) => y.fetchedAt - x.fetchedAt);
    for (const cursor of copies) {
      const found = cursor.ids.map((id) => known.get(id));
      if (!found.every((t): t is Transfer => t !== undefined)) continue;
      out.cursors.set(address, cursor);
      for (const t of found) out.transfers.set(t.id, t);
      break;
    }
  }
  return out;
}

/** Lay `p` over the state's cursors and transfers: per address, its cursor wins when its `fetchedAt` is at least the state's. */
export function applyProgress(s: State, p: Progress): void {
  for (const [id, t] of p.transfers) s.transfers.set(id, t);
  for (const [address, cursor] of p.cursors) {
    const current = s.cursors.get(address);
    if (current === undefined || cursor.fetchedAt >= current.fetchedAt) s.cursors.set(address, cursor);
  }
}

// --- reading -------------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function optional(dir: string, name: string): unknown {
  const path = join(dir, name);
  return existsSync(path) ? readJsonFile(path) : undefined;
}

function obj(value: unknown, what: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return value as Obj;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not a list`);
  return value;
}

function big(value: unknown, what: string): bigint {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) throw new Error(`${what} is not a decimal string`);
  return BigInt(value);
}

function transferOf(raw: unknown, what: string, id?: string): Transfer {
  const t = obj(raw, what);
  return { id: id ?? String(t.id), from: String(t.from), to: String(t.to), amount: big(t.amount, `${what}.amount`), at: Number(t.at) };
}

function holdersOf(raw: unknown, what: string): Holder[] {
  return list(raw, what).map((entry, i) => {
    const [address, vouchers] = list(entry, `${what}[${i}]`);
    return { address: String(address), vouchers: big(vouchers, `${what}[${i}]`) };
  });
}

/**
 * Cursors as `cursors.json` holds them. Only `{ ids, fetchedAt }` entries are cursors. Anything else is ignored, so that
 * address is read again in full: a cursor must never claim a read that did not happen.
 */
function cursorsOf(raw: unknown, what: string): Map<Address, Cursor> {
  const out = new Map<Address, Cursor>();
  for (const [address, value] of Object.entries(obj(raw, what))) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const entry = value as Obj;
    const fetchedAt = Number(entry.fetchedAt);
    if (!Array.isArray(entry.ids) || !Number.isSafeInteger(fetchedAt)) continue;
    out.set(address, { ids: entry.ids.map(String), fetchedAt });
  }
  return out;
}

/** Transfers as `transfers.json` holds them, by id. */
function transfersOf(raw: unknown, what: string): Map<string, Transfer> {
  const out = new Map<string, Transfer>();
  for (const [id, value] of Object.entries(obj(raw, what))) out.set(id, transferOf(value, `${what} ${id}`, id));
  return out;
}

function strings(value: unknown, what: string): string[] {
  return list(value, what).map(String);
}

/** The standing as `takedown-state.json` holds it. Throws when it is not valid. */
function standingOf(raw: unknown, what: string): Standing {
  const file = obj(raw, what);
  const miners = new Map<Address, MinerStanding>();
  for (const [miner, value] of Object.entries(obj(file.miners, `${what} miners`))) {
    const m = obj(value, `${what} ${miner}`);
    miners.set(miner, {
      stake: big(m.stake, `${what} ${miner}.stake`),
      slashes: Number(m.slashes),
      lastSlashBlock: Number(m.lastSlashBlock),
      slashed: big(m.slashed, `${what} ${miner}.slashed`),
      blacklistedBy: strings(m.blacklistedBy, `${what} ${miner}.blacklistedBy`),
      sponsorSlashed: Object.fromEntries(
        Object.entries(m.sponsorSlashed === undefined ? {} : obj(m.sponsorSlashed, `${what} ${miner}.sponsorSlashed`)).map(([id, raw]) => {
          const p = obj(raw, `${what} ${miner}.sponsorSlashed.${id}`);
          return [id, { amount: big(p.amount, `${what} ${miner}.sponsorSlashed.${id}.amount`), remaining: big(p.remaining, `${what} ${miner}.sponsorSlashed.${id}.remaining`) }];
        }),
      ),
      pouiSlashes: (m.pouiSlashes === undefined ? [] : list(m.pouiSlashes, `${what} ${miner}.pouiSlashes`)).map((raw, i) => {
        const e = obj(raw, `${what} ${miner}.pouiSlashes[${i}]`);
        return { block: Number(e.block), percentage: Number(e.percentage) };
      }),
    });
  }
  const agents = new Map<Address, AgentStanding>();
  for (const [agent, value] of Object.entries(obj(file.agents, `${what} agents`))) {
    const a = obj(value, `${what} ${agent}`);
    const identities = Object.fromEntries(Object.entries(obj(a.identities, `${what} ${agent}.identities`)).map(([id, status]) => [id, String(status)]));
    agents.set(agent, { identities, voucher: String(a.voucher) });
  }
  if (file.counters === undefined) return { miners, agents };
  const c = obj(file.counters, `${what} counters`);
  const counters = {
    pouiTotalMinersSlashed: Number(c.pouiTotalMinersSlashed),
    pouiLastSlashBlock: Number(c.pouiLastSlashBlock),
    minerSlashingTotalMinersSlashed: Number(c.minerSlashingTotalMinersSlashed),
  };
  return { miners, agents, counters };
}

/** `progress.json` in `dir`, or undefined if there is none. Throws when it is not valid. */
export function readProgress(dir = 'data'): Progress | undefined {
  const raw = optional(dir, PROGRESS_FILE);
  if (raw === undefined) return undefined;
  const p = obj(raw, PROGRESS_FILE);
  return { cursors: cursorsOf(p.cursors, `${PROGRESS_FILE} cursors`), transfers: transfersOf(p.transfers, `${PROGRESS_FILE} transfers`) };
}

/** Read the state in `dir`. A missing directory or file reads as empty. Snapshot contents are read with `readSnapshot`. */
export function readState(dir = 'data'): State {
  const s = emptyState();
  const meta = optional(dir, 'meta.json');
  if (meta !== undefined) {
    // `slashScan` is what the block-by-block slash scan of older runs left; it is no longer read or written.
    const { slashScan: _scan, ...rest } = obj(meta, 'meta.json');
    s.meta = rest as unknown as Meta;
  }

  const holders = optional(dir, 'holders.json');
  if (holders !== undefined) s.holders = holdersOf(holders, 'holders.json');

  const flags = optional(dir, 'flags.json');
  if (flags !== undefined) {
    for (const [address, raw] of Object.entries(obj(flags, 'flags.json'))) {
      const record = obj(raw, `flags.json ${address}`) as unknown as FlagRecord & { linked?: { group: string; received: unknown } };
      if (record.linked !== undefined) record.linked = { group: record.linked.group, received: big(record.linked.received, `flags.json ${address}.linked`) };
      s.flags.set(address, record as FlagRecord);
    }
  }

  const groups = optional(dir, 'groups.json');
  if (groups !== undefined) {
    s.groups = list(groups, 'groups.json').map((raw, i) => {
      const g = obj(raw, `groups.json[${i}]`);
      return {
        id: String(g.id),
        agents: list(g.agents, `groups.json[${i}].agents`).map(String),
        miners: list(g.miners, `groups.json[${i}].miners`).map(String),
        links: list(g.links, `groups.json[${i}].links`).map((t, j) => transferOf(t, `groups.json[${i}].links[${j}]`)),
      };
    });
  }

  const takedowns = optional(dir, 'takedowns.json');
  if (takedowns !== undefined) s.takedowns = list(takedowns, 'takedowns.json') as Takedown[];
  const hubs = optional(dir, 'hubs.json');
  if (hubs !== undefined) {
    s.hubs = list(hubs, 'hubs.json').map((raw, i) => {
      const hub = obj(raw, `hubs.json[${i}]`);
      if (hub.reason !== 'degree' && hub.reason !== 'too-large') throw new Error(`hubs.json[${i}].reason is not "degree" or "too-large"`);
      return { address: String(hub.address), reason: hub.reason };
    });
  }

  const cursors = optional(dir, 'cursors.json');
  if (cursors !== undefined) s.cursors = cursorsOf(cursors, 'cursors.json');
  const transfers = optional(dir, 'transfers.json');
  if (transfers !== undefined) s.transfers = transfersOf(transfers, 'transfers.json');
  const carry = optional(dir, 'carry.json');
  if (carry !== undefined) {
    for (const [address, raw] of Object.entries(obj(carry, 'carry.json'))) {
      const entry = obj(raw, `carry.json ${address}`);
      const method = entry.method === 'explorer' ? 'explorer' : 'state';
      s.carry.set(address, { carry: big(entry.carry, `carry.json ${address}`), method });
    }
  }
  const sponsors = optional(dir, 'sponsors.json');
  if (sponsors !== undefined) {
    for (const [miner, raw] of Object.entries(obj(sponsors, 'sponsors.json'))) {
      const entry = obj(raw, `sponsors.json ${miner}`);
      s.sponsors.set(miner, { sponsor: String(entry.sponsor), amount: big(entry.amount, `sponsors.json ${miner}`), status: String(entry.status) });
    }
  }

  const standing = optional(dir, TAKEDOWN_STATE_FILE);
  if (standing !== undefined) s.standing = standingOf(standing, TAKEDOWN_STATE_FILE);

  const walletsDir = join(dir, 'wallets');
  if (existsSync(walletsDir)) {
    for (const name of readdirSync(walletsDir).filter((n) => n.endsWith('.json'))) {
      s.wallets.set(name.slice(0, -'.json'.length), readJsonFile(join(walletsDir, name)) as Json);
    }
  }
  const groupsDir = join(dir, 'groups');
  if (existsSync(groupsDir)) {
    for (const name of readdirSync(groupsDir).filter((n) => n.endsWith('.json'))) {
      s.groupLoops.set(name.slice(0, -'.json'.length), readJsonFile(join(groupsDir, name)) as Json);
    }
  }
  const snapshotsDir = join(dir, 'snapshots');
  if (existsSync(snapshotsDir)) {
    s.snapshotDates = readdirSync(snapshotsDir)
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .map((n) => n.slice(0, 10))
      .sort();
  }
  return s;
}

/** The snapshot of UTC day `date` (YYYY-MM-DD), or undefined if there is none. An older snapshot's holders are read too. */
export function readSnapshot(date: string, dir = 'data'): Snapshot | undefined {
  const raw = optional(dir, `snapshots/${date}.json`);
  if (raw === undefined) return undefined;
  const s = obj(raw, `snapshots/${date}.json`);
  const snapshot: Snapshot = { block: Number(s.block), at: Number(s.at), counters: s.counters as Counters };
  if (s.holders !== undefined) snapshot.holders = holdersOf(s.holders, `snapshots/${date}.json holders`);
  return snapshot;
}
