/**
 * The indexer: one run reads the chain and the explorer, analyses every wallet above the estimate, and writes the
 * state to `data/` (see src/state/store.ts). Run from the repository root:
 *
 *   npm run index [-- --deadline <minutes>]
 *
 * A run that fails anywhere, or passes its deadline, writes only `meta.lastAttempt`. Partial data never raises or
 * clears a flag: a wallet the explorer fails for keeps its previous record and is listed in `meta.staleWallets`.
 *
 * The one exception: a run that fails after it began reading the explorer for its candidates (step 4) also keeps the
 * explorer reads it completed, merged into `data/progress.json` (see `Progress` in src/state/store.ts). The next run
 * lays them over the previous cursors and transfers before it reads, so it carries on from them instead of reading
 * everything again; a successful run removes the file, as its own cursors.json and transfers.json then hold them.
 * progress.json changes no flag, wallet, group or counter. When the explorer fails 3 reads in a row, the run stops
 * there as failed (`ExplorerDownError`), keeping its reads in the same way.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { estimateAt } from './analysis/estimate.ts';
import { advanceFlags, backfillSince, classify, clearedOnAppeal, inheritGroupFlags, type FlagRecord, type NewEvidence, type NextFlag } from './analysis/flags.ts';
import { fundingFor, paidMinersFrom, type Funding } from './analysis/funding.ts';
import { buildGroups, type Group } from './analysis/groups.ts';
import { findLoops, returnedAfter, type Loop } from './analysis/loops.ts';
import { detectTakedowns, isFlagged, loadManualTakedowns, mattersMiners, type Standing, type Takedown } from './analysis/takedowns.ts';
import { loadAppealDecisions } from './appeals/decisions.ts';
import { carryAtActivation } from './chain/carry.ts';
import { assertGenesis, connect } from './chain/connect.ts';
import { fetchHolders } from './chain/holders.ts';
import { loadRules } from './config.ts';
import { ExplorerClient } from './explorer/client.ts';
import { fetchSponsors, type SponsorPosition } from './explorer/fetch.ts';
import { fromPolkadot, type IndexerApi } from './indexer/chain.ts';
import { counterValues, groupLoopsRecord, utcDate, walletRecord, withDayAgo } from './indexer/records.ts';
import { readStanding } from './indexer/standing.ts';
import { DeadlineError, WalletFetcher, type RefreshPolicy, eachInParallel, explorerCarry, fetchCandidates, movedVouchersTo, uniqueById } from './indexer/wallets.ts';
import { applyProgress, filesToRemove, mergeProgress, readProgress, readState, stableJson, stateFiles, writeAttempt, writeMeta, writeProgress, writeState, type Hub, type Progress, type Json, type PendingDrainCheck, type State, type Timings } from './state/store.ts';
import type { Address, AppealDecision, Colour, Rules, Transfer } from './types.ts';

export interface IndexerDeps {
  /** Connect to the chain within `timeoutMs`. */
  connect: (url: string, timeoutMs: number) => Promise<IndexerApi>;
  explorer: ExplorerClient;
  now: () => number;
  rules: Rules;
  dir: string;
  /** The whole run's budget from its start, in ms (default 28 minutes). Past it the run aborts and writes only `meta.lastAttempt`. */
  deadlineMs?: number;
  /** The takedowns FLOP announced off chain (default decisions/takedowns.yaml). */
  manualTakedownsPath?: string;
  /** The recorded appeal decisions (the CLI passes `loadAppealDecisions` of decisions/appeals.yaml). */
  appeals?: AppealDecision[];
  /** When a counterparty's known transfers are read again (default: after 24 h, at most 150 a run). */
  refresh?: RefreshPolicy;
  /** How many explorer reads of wallets run at the same time (default 1; the CLI passes EXPLORER_PARALLEL). */
  explorerParallel?: number;
  log?: (message: string) => void;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CONNECT_TIMEOUT_MS = 8 * MINUTE;
const DEFAULT_DEADLINE_MS = 28 * MINUTE;
/** The takedown checks give up this long before the run's deadline, to leave time for the analysis and the write. */
const CHECKS_RESERVE_MS = 4 * MINUTE;
/** With no previous successful run, a drain check looks for the agent's own moves in the last 2 h. */
const FIRST_DRAIN_CHECK_MS = 2 * HOUR;

const isFlag = (colour: Colour): boolean => colour === 'amber' || colour === 'red';
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const sorted = <T extends string>(items: Iterable<T>): T[] => [...items].sort();

interface Run {
  deps: IndexerDeps;
  now: number;
  deadline: number;
  log: (message: string) => void;
  checkDeadline: () => void;
  /** Milliseconds spent in each phase so far, by the run clock (see `Timings`). */
  spent: Record<Exclude<keyof Timings, 'analysisAndWrite' | 'total'>, number>;
  /** When the reads ended and the analysis began. */
  readsDoneAt?: number;
  /** The part of `spent.explorerOther` that fell after `readsDoneAt`: the drain checks. */
  analysisExplorerMs: number;
  /** Time `phase` from `since` to now, adding to what it has. */
  mark: (phase: keyof Run['spent'], since: number) => void;
  /** Set once step 4 starts reading the explorer: a run that fails from then on keeps its completed reads. */
  fetcher?: WalletFetcher;
}

/** The complete reads of this run (see `WalletFetcher.cursors`), with every transfer they name. */
function readsOf(fetcher: WalletFetcher): Progress {
  const cursors = fetcher.cursors();
  const byId = new Map(fetcher.allTransfers().map((t) => [t.id, t]));
  const transfers = new Map<string, Transfer>();
  for (const cursor of cursors.values()) {
    for (const id of cursor.ids) {
      const t = byId.get(id);
      if (t !== undefined) transfers.set(id, t);
    }
  }
  return { cursors, transfers };
}

/**
 * Merge the run's completed reads into `progress.json` (a file that cannot be read is replaced). Returns how many
 * addresses it now holds, or undefined when there is nothing to keep. Never throws: the run has failed already.
 */
function keepProgress(fetcher: WalletFetcher, dir: string, log: (message: string) => void): number | undefined {
  try {
    let existing: Progress | undefined;
    try {
      existing = readProgress(dir);
    } catch (error) {
      log(`indexer: progress.json cannot be read, so it is replaced: ${reason(error)}`);
    }
    const merged = mergeProgress(existing, readsOf(fetcher));
    if (merged.cursors.size === 0) return undefined;
    writeProgress(merged, dir);
    return merged.cursors.size;
  } catch (error) {
    log(`indexer: could not keep the completed explorer reads in progress.json: ${reason(error)}`);
    return undefined;
  }
}

const seconds = (ms: number): number => Math.round(Math.max(0, ms) / 100) / 10;

/** `rules` with every sponsor the explorer lists added to the system accounts (labelled "miner sponsor"). */
function withSponsors(rules: Rules, sponsors: Map<Address, SponsorPosition>): Rules {
  const known = new Set(rules.systemAccounts.map((a) => a.address));
  const added = sorted(new Set([...sponsors.values()].map((p) => p.sponsor))).filter((a) => !known.has(a));
  return { ...rules, systemAccounts: [...rules.systemAccounts, ...added.map((address) => ({ address, label: 'miner sponsor' }))] };
}

/** Whether the new state differs from what is on disk, leaving out the run times and phase timings in meta.json. */
function differs(next: State, dir: string): boolean {
  const withoutTimes = (text: string): string => {
    const { lastAttempt: _a, lastSuccess: _s, timings: _t, ...rest } = JSON.parse(text) as Record<string, unknown>;
    return stableJson(rest);
  };
  for (const [path, text] of stateFiles(next)) {
    const full = join(dir, path);
    if (!existsSync(full)) return true;
    const old = readFileSync(full, 'utf8');
    if (path === 'meta.json' ? withoutTimes(old) !== withoutTimes(text) : old !== text) return true;
  }
  return filesToRemove(next, dir).length > 0;
}

/**
 * One indexer run (see the file comment). Resolves `{ ok: false }` after writing only `meta.lastAttempt` when the
 * connection, any step, or the deadline fails it; `changed` says whether any data file differs from the last run.
 */
export async function runIndex(deps: IndexerDeps): Promise<{ ok: boolean; changed: boolean }> {
  const log = deps.log ?? console.error;
  const now = deps.now();
  const deadline = now + (deps.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const spent: Run['spent'] = { connect: 0, holders: 0, explorerCandidates: 0, explorerOther: 0, takedownChecks: 0, carry: 0 };
  const run: Run = {
    deps,
    now,
    deadline,
    log,
    checkDeadline: () => {
      if (deps.now() > deadline) throw new DeadlineError(`the run passed its deadline of ${Math.round((deadline - now) / MINUTE)} minutes`);
    },
    spent,
    analysisExplorerMs: 0,
    mark: (phase, since) => {
      spent[phase] += Math.max(0, deps.now() - since);
    },
  };
  const fail = (step: string, error: unknown): { ok: false; changed: false } => {
    const kept = run.fetcher === undefined ? undefined : keepProgress(run.fetcher, deps.dir, log);
    const written = kept === undefined ? 'only meta.lastAttempt is written' : `only meta.lastAttempt and the completed explorer reads (progress.json, ${kept} addresses) are written`;
    log(`indexer: ${step} failed, so ${written}: ${reason(error)}`);
    writeAttempt(now, deps.dir);
    return { ok: false, changed: false };
  };

  let prev: State;
  try {
    prev = readState(deps.dir);
  } catch (error) {
    return fail('reading the previous state', error);
  }
  // Explorer reads kept by runs that did not finish, laid over the previous ones before anything is read.
  try {
    const progress = readProgress(deps.dir);
    if (progress !== undefined) {
      applyProgress(prev, progress);
      log(`indexer: carrying on from progress.json: ${progress.cursors.size} addresses read by runs that did not finish`);
    }
  } catch (error) {
    log(`indexer: progress.json cannot be read, so it is ignored: ${reason(error)}`);
  }
  let api: IndexerApi;
  const connecting = deps.now();
  try {
    api = await deps.connect(deps.rules.rpc, CONNECT_TIMEOUT_MS);
  } catch (error) {
    return fail('connecting to the chain', error);
  }
  run.mark('connect', connecting);
  try {
    const next = await index(api, prev, run);
    run.checkDeadline();
    const changed = differs(next, deps.dir);
    writeState(next, deps.dir);
    // The timings are known only once the data is written, so meta.json is written again with them.
    const end = deps.now();
    const timings: Timings = {
      connect: seconds(spent.connect),
      holders: seconds(spent.holders),
      explorerCandidates: seconds(spent.explorerCandidates),
      explorerOther: seconds(spent.explorerOther),
      takedownChecks: seconds(spent.takedownChecks),
      carry: seconds(spent.carry),
      analysisAndWrite: seconds(end - (run.readsDoneAt ?? end) - run.analysisExplorerMs - spent.takedownChecks),
      total: seconds(end - now),
    };
    if (next.meta !== undefined) writeMeta({ ...next.meta, timings }, deps.dir);
    log(`indexer: timings in seconds: ${Object.entries(timings).map(([name, value]) => `${name} ${value}`).join(', ')}`);
    return { ok: true, changed };
  } catch (error) {
    return fail('the run', error);
  } finally {
    await api.disconnect().catch(() => {});
  }
}

async function index(api: IndexerApi, prev: State, run: Run): Promise<State> {
  const { deps, now, log, checkDeadline, mark } = run;
  const { rules, explorer } = deps;
  const firstRun = prev.meta?.lastSuccess === undefined;
  assertGenesis(api, rules.genesis);
  checkDeadline();

  // 2. Holders. Zero-voucher entries are not agents.
  const readingHolders = deps.now();
  const head = await fetchHolders(api, rules.voucherAsset);
  mark('holders', readingHolders);
  const holders = head.holders.filter((h) => h.vouchers > 0n);
  const vouchers = new Map(holders.map((h) => [h.address, h.vouchers]));
  log(`chain: ${holders.length} holders at block ${head.block}`);
  checkDeadline();

  // 3. Candidates: above the estimate, plus every wallet the last run coloured or linked.
  const estimate = estimateAt(rules, now);
  const candidateSet = new Set(holders.filter((h) => h.vouchers > estimate).map((h) => h.address));
  for (const [address, record] of prev.flags) if (record.colour !== 'none' || record.linked !== undefined) candidateSet.add(address);
  const candidates = [...candidateSet];

  // 5 (first, as the sponsors are system accounts the one-hop fetch must skip). Sponsors and validators.
  const readingSponsors = deps.now();
  const sponsors = await fetchSponsors(explorer, { log });
  mark('explorerOther', readingSponsors);
  const runRules = withSponsors(rules, sponsors);
  const system = new Set(runRules.systemAccounts.map((a) => a.address));
  const sponsoredMiners = new Set(sponsors.keys());
  const validators = new Set(await api.validators());
  checkDeadline();

  // 4. Per candidate: transfers, channels, and the transfers of its counterparties.
  const fetcher = new WalletFetcher(explorer, prev, log, checkDeadline, now, deps.refresh, rules.hubs.maxTransactions);
  run.fetcher = fetcher;
  const staleGroups = new Set<string>();
  const readingCandidates = deps.now();
  log(`explorer: reading ${candidates.length} candidates (estimate ${estimate} planck)`);
  const parallel = deps.explorerParallel ?? 1;
  const stale = await fetchCandidates(fetcher, candidates, system, log, rules.hubs.maxCounterparties, parallel);

  // Groups, then the transfers and channels of members that are not candidates, for their funding and loops.
  // An account too large to read counts as a hub: its transfers are left out of the links. A member found to be too
  // large only when its group is read is made a hub the same way, and the groups are built again without it.
  const unread = fetcher.oversized();
  let built: { groups: Group[]; hubs: Address[] };
  for (;;) {
    const linkable = fetcher.allTransfers().filter((t) => !unread.has(t.from) && !unread.has(t.to));
    built = buildGroups(new Set(vouchers.keys()), linkable, runRules, prev.groups);
    const before = unread.size;
    staleGroups.clear();
    const members = built.groups.flatMap((group) => group.agents.map((member) => ({ group, member })));
    await eachInParallel(members, parallel, async ({ group, member }) => {
      const transfers = await fetcher.transfers(member, 'reuse');
      const channels = await fetcher.channels(member);
      if (!transfers.ok || !channels.ok) staleGroups.add(group.id);
    });
    if (unread.size === before) break;
  }
  const groups = built.groups;
  const degreeHubs = new Set(built.hubs);
  const hubs: Hub[] = sorted(new Set([...built.hubs, ...unread])).map((address) => ({ address, reason: degreeHubs.has(address) ? 'degree' : 'too-large' }));
  mark('explorerCandidates', readingCandidates);
  checkDeadline();

  // 6. Carry, for wallets that have none on record.
  const groupOf = new Map<Address, Group>();
  for (const group of groups) for (const member of group.agents) groupOf.set(member, group);
  const analysed = sorted(new Set([...candidates, ...groupOf.keys()]));
  const analysedSet = new Set(analysed);
  const missing = analysed.filter((a) => !prev.carry.has(a));
  const readingCarry = deps.now();
  const carryNew = await carryAtActivation(api, rules, missing, async (a) => explorerCarry(a, fetcher.listing(a), fetcher.channelList(a), rules));
  mark('carry', readingCarry);
  const carry = new Map([...prev.carry].filter(([a]) => analysedSet.has(a)));
  for (const [a, entry] of carryNew) carry.set(a, entry);
  checkDeadline();

  run.readsDoneAt = deps.now();

  // 7. Analysis: funding, groups (above), loops, classification, group flags, history, takedowns, counters.
  const allTransfers = fetcher.allTransfers();
  const fundings = new Map<Address, Funding>();
  for (const a of analysed) {
    const own = fetcher.channelList(a);
    const amount = vouchers.get(a) ?? 0n;
    const carried = carry.get(a)?.carry ?? 0n;
    fundings.set(a, fundingFor(a, amount, carried, uniqueById(fetcher.listing(a)), paidMinersFrom(own), validators, runRules, sponsoredMiners));
  }
  const hubSet = new Set(hubs.map((h) => h.address));
  const groupLoopsById = new Map<string, Loop[]>();
  for (const group of groups) {
    const channels = group.agents.flatMap((m) => fetcher.channelList(m));
    const loops = findLoops(group.agents, channels, allTransfers, runRules, { hubs: hubSet });
    groupLoopsById.set(group.id, loops);
    group.miners = sorted(new Set([...group.miners, ...loops.map((l) => l.miner)]));
  }
  const ownLoops = new Map<Address, Loop[]>();
  for (const a of analysed) {
    if (!groupOf.has(a)) ownLoops.set(a, findLoops([a], fetcher.channelList(a), allTransfers, runRules, { hubs: hubSet }));
  }
  const loopsOf = (a: Address): Loop[] => {
    const group = groupOf.get(a);
    return group === undefined ? (ownLoops.get(a) ?? []) : (groupLoopsById.get(group.id) ?? []);
  };

  const own = new Map<Address, { colour: Colour; reason: string }>();
  for (const a of analysed) own.set(a, classify(vouchers.get(a) ?? 0n, estimate, fundings.get(a) as Funding, loopsOf(a), runRules));

  // New evidence after an upheld appeal must be the wallet's own, so no one else can undo the decision:
  //  (1) a new loop: a channel the wallet settled with a miner after the decision (at least 1 planck escrowed: its own
  //      act), and at least loops.dust that this miner sent back to the wallet after the decision, directly or
  //      through one go-between as findLoops counts it; or
  //  (2) new inflow of at least links.minTransfer that it spent, so that its unexplained FLOP is now above what it was
  //      at the decision.
  // A transfer from any miner with no new payment of the wallet's, a group-mate's loop, or a tip it has not spent,
  // is not new evidence against it.
  const unexplainedOf = (a: Address): bigint | undefined => fundings.get(a)?.unexplained;
  const newEvidenceAfter: NewEvidence = (a, t, atDecision) => {
    const newlyPaid = new Set(
      fetcher
        .channelList(a)
        .filter((c) => c.agent === a && c.status === 'settled' && c.escrow >= 1n && c.settledAt !== undefined && c.settledAt > t && !system.has(c.miner))
        .map((c) => c.miner),
    );
    for (const miner of newlyPaid) if (returnedAfter(a, miner, allTransfers, runRules, t, { hubs: hubSet }) >= rules.loops.dust) return true;
    if (atDecision === undefined) return false;
    const inflow = uniqueById(fetcher.listing(a))
      .filter((x) => x.to === a && x.from !== a && !system.has(x.from) && x.at > t)
      .reduce((sum, x) => sum + x.amount, 0n);
    return inflow >= rules.links.minTransfer && (unexplainedOf(a) ?? 0n) > atDecision;
  };
  // A member cleared on appeal passes no flag on to its group.
  const cleared = clearedOnAppeal(prev.flags, own, unexplainedOf, deps.appeals ?? [], newEvidenceAfter);
  const final = inheritGroupFlags(own, groups, fundings, runRules, cleared);

  // A stale wallet, or any member of a group with a stale member, keeps its previous record.
  const staleAll = new Set(stale);
  for (const group of groups) {
    if (staleGroups.has(group.id) || group.agents.some((m) => stale.has(m))) for (const m of group.agents) staleAll.add(m);
  }
  const next = new Map<Address, NextFlag>();
  for (const [a, flag] of final) {
    if (staleAll.has(a)) continue;
    const unexplained = unexplainedOf(a);
    next.set(a, unexplained === undefined ? flag : { ...flag, unexplained });
  }

  const advanced = advanceFlags(prev.flags, next, now, rules.version, deps.appeals ?? [], newEvidenceAfter);
  if (firstRun) {
    for (const [a, record] of advanced) {
      if (!next.has(a) || !isFlag(record.colour) || prev.flags.has(a)) continue;
      const { amberSince, redSince } = backfillSince(fetcher.channelList(a), loopsOf(a), rules);
      record.since = (record.colour === 'red' ? redSince : amberSince) ?? now;
    }
  }
  const flags = new Map<Address, FlagRecord>();
  for (const [a, record] of advanced) {
    if (record.colour !== 'none' || record.history.length > 0 || record.linked !== undefined || record.appeal !== undefined) flags.set(a, record);
  }

  // Takedowns. `flagged` is the previous run's records, before this run reclassified anyone: a drained agent may
  // already be "none" now. So a first run watches nothing, and a miner is watched from the run after its agent is
  // first flagged.
  const flagged = prev.flags;
  const watched: Group[] = [...groups];
  for (const [a, loops] of ownLoops) {
    if (loops.length > 0) watched.push({ id: `wallet-${a}`, agents: [a], miners: sorted(new Set(loops.map((l) => l.miner))), links: [] });
  }
  // The takedown checks read the standing of the miners that matter and of the flagged agents, by the last run's flags
  // or this one's, so that a miner or agent that starts to matter now has a baseline to compare with on the next run.
  // A failed read, or one that would run into the deadline reserve, keeps the previous standing and raises no slash or
  // exclusion this run.
  const mattering = sorted(new Set([...mattersMiners(flagged, watched, now).keys(), ...mattersMiners(flags, watched, now).keys()]));
  const flaggedAgents = sorted(new Set([...flagged.keys(), ...flags.keys()].filter((a) => isFlagged(flagged.get(a)) || isFlagged(flags.get(a)))));
  let standing: Standing | undefined;
  const checking = deps.now();
  try {
    const budget = run.deadline - CHECKS_RESERVE_MS - checking;
    if (budget <= 0) throw new Error('no time is left before the deadline reserve');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reading = readStanding(api, mattering, flaggedAgents, rules.voucherAsset, prev.standing, log);
    reading.catch(() => {});
    try {
      standing = await Promise.race([
        reading,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the reads did not finish within ${Math.round(budget / 1000)} s, before the deadline reserve`)), budget);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    log(`takedowns: cannot read the slash, blacklist and identity state, so the previous one is kept and no slash or exclusion is recorded this run: ${reason(error)}`);
  } finally {
    mark('takedownChecks', checking);
  }
  checkDeadline();
  const manual = loadManualTakedowns(deps.manualTakedownsPath ?? 'decisions/takedowns.yaml');
  for (const error of manual.errors) log(`takedowns: ${error}`);
  const threshold = rules.drainThreshold;
  if (threshold === undefined) throw new Error('rules.drainThreshold is missing');
  const detected = detectTakedowns(
    { holders: new Map(prev.holders.map((h) => [h.address, h.vouchers])), sponsors: prev.sponsors, standing: prev.standing },
    { holders: vouchers, sponsors, standing },
    flagged,
    watched,
    manual.entries,
    now,
    prev.takedowns,
    threshold,
  );
  const known = new Set(prev.takedowns.map((t) => `${t.signal}\u0000${t.subject}`));
  // Notes carry over from the previous wallet records, so a "moved vouchers" note stays.
  const notes = new Map<Address, string[]>();
  for (const [a, record] of prev.wallets) {
    const kept = (record as { notes?: unknown } | null)?.notes;
    if (Array.isArray(kept) && kept.length > 0) notes.set(a, kept.map(String));
  }
  const addNote = (a: Address, note: string): void => {
    const list = notes.get(a) ?? [];
    if (!list.includes(note)) notes.set(a, [...list, note]);
  };
  const takedowns: Takedown[] = [];
  const movedNote = (to: Address | undefined): string => (to === undefined ? 'moved vouchers to an address the explorer does not show' : `moved vouchers to ${to}`);
  // Ruling R32: vouchers the agent moved itself are not a takedown. A drain the explorer cannot check is kept in
  // meta.pendingDrainChecks and checked again on the next run; it is never lost or guessed, and one address the
  // explorer fails for does not fail the run.
  const pendingDrainChecks: PendingDrainCheck[] = [];
  const checkMoved = async (address: Address, from: number, until: number): Promise<{ to: Address | undefined } | undefined> => {
    const checking = deps.now();
    try {
      return await movedVouchersTo(explorer, address, from, until);
    } finally {
      const ms = Math.max(0, deps.now() - checking);
      run.spent.explorerOther += ms;
      run.analysisExplorerMs += ms;
    }
  };
  const pendingBefore = prev.meta?.pendingDrainChecks ?? [];
  const waiting = new Set(pendingBefore.map((p) => p.address));
  for (const item of pendingBefore) {
    if (known.has(`vouchers-drained\u0000${item.address}`)) continue;
    let moved: { to: Address | undefined } | undefined;
    try {
      moved = await checkMoved(item.address, item.checkFrom, item.firstSeen);
    } catch (error) {
      log(`takedowns: still cannot check whether ${item.address} moved its vouchers itself, so it waits for the next run: ${reason(error)}`);
      pendingDrainChecks.push(item);
      continue;
    }
    if (moved !== undefined) addNote(item.address, movedNote(moved.to));
    else takedowns.push({ subject: item.address, kind: 'agent', signal: 'vouchers-drained', flaggedSince: item.flaggedSince, actedAt: item.firstSeen, detail: item.detail });
  }
  for (const takedown of detected) {
    if (!known.has(`${takedown.signal}\u0000${takedown.subject}`)) {
      if (takedown.signal === 'vouchers-drained') {
        const before = prev.flags.get(takedown.subject);
        if (before === undefined || !isFlag(before.colour) || waiting.has(takedown.subject)) continue;
        const checkFrom = prev.meta?.lastSuccess ?? now - FIRST_DRAIN_CHECK_MS;
        let moved: { to: Address | undefined } | undefined;
        try {
          moved = await checkMoved(takedown.subject, checkFrom, now);
        } catch (error) {
          log(`takedowns: cannot check whether ${takedown.subject} moved its vouchers itself, so it waits for the next run: ${reason(error)}`);
          const previousVouchers = (prev.holders.find((h) => h.address === takedown.subject)?.vouchers ?? 0n).toString();
          pendingDrainChecks.push({ address: takedown.subject, previousVouchers, firstSeen: now, checkFrom, flaggedSince: takedown.flaggedSince, detail: takedown.detail });
          continue;
        }
        if (moved !== undefined) {
          addNote(takedown.subject, movedNote(moved.to));
          continue;
        }
      }
    }
    takedowns.push(takedown);
  }
  // Oldest action first, as detectTakedowns orders them: a drain checked late is dated when it was first seen.
  takedowns.sort((x, y) => x.actedAt - y.actedAt || (x.subject < y.subject ? -1 : x.subject > y.subject ? 1 : 0) || (x.signal < y.signal ? -1 : x.signal > y.signal ? 1 : 0));

  // Wallet records: every wallet coloured grey, amber or red, every linked wallet, and any with a note. A wallet with
  // a note that this run did not analyse keeps its previous file.
  const wallets = new Map<Address, Json>();
  for (const a of notes.keys()) {
    const previous = prev.wallets.get(a);
    if (!analysedSet.has(a) && previous !== undefined) wallets.set(a, previous);
  }
  for (const a of analysed) {
    const previous = prev.wallets.get(a);
    if (staleAll.has(a)) {
      if (previous !== undefined) wallets.set(a, previous);
      continue;
    }
    const record = flags.get(a);
    const walletNotes = notes.get(a) ?? [];
    if (record === undefined) continue;
    // A wallet with an appeal keeps its page's evidence, so the decision can be checked against it.
    if (record.colour === 'none' && record.linked === undefined && record.appeal === undefined && walletNotes.length === 0) continue;
    const group = groupOf.get(a);
    wallets.set(
      a,
      walletRecord({
        address: a,
        vouchers: vouchers.get(a) ?? 0n,
        estimate,
        flag: record,
        current: final.get(a),
        funding: fundings.get(a),
        carryMethod: carry.get(a)?.method,
        loops: loopsOf(a),
        ...(group === undefined ? {} : { loopsGroup: group.id }),
        channels: fetcher.channelList(a),
        transfers: fetcher.listing(a),
        links: group === undefined ? [] : group.links.filter((t) => t.from === a || t.to === a),
        system,
        notes: walletNotes,
      }),
    );
  }

  // Each group's loops, stored once. A stale group keeps its previous file, as its members keep their previous wallet
  // files; so does a group that is gone but still named by a wallet file kept from an earlier run.
  const groupLoops = new Map<string, Json>();
  for (const group of groups) {
    const previous = prev.groupLoops.get(group.id);
    const stale = group.agents.some((m) => staleAll.has(m));
    groupLoops.set(group.id, stale && previous !== undefined ? previous : groupLoopsRecord(group.id, groupLoopsById.get(group.id) ?? []));
  }
  for (const record of wallets.values()) {
    const id = (record as { loopsGroup?: unknown } | null)?.loopsGroup;
    if (typeof id !== 'string' || groupLoops.has(id)) continue;
    const previous = prev.groupLoops.get(id);
    if (previous !== undefined) groupLoops.set(id, previous);
  }

  const values = counterValues(holders, estimate, flags.values(), takedowns);
  const counters = withDayAgo(values, prev.snapshotDates, now, deps.dir);
  const date = utcDate(now);
  const cursors = fetcher.cursors();
  const byId = new Map(allTransfers.map((t) => [t.id, t]));
  const transfers = new Map<string, Transfer>();
  for (const cursor of cursors.values()) for (const id of cursor.ids) transfers.set(id, byId.get(id) as Transfer);

  log(`indexer: ${values.aboveEstimate} above the estimate, ${values.badActors} red (${values.badActorsViaGroup} via group), ${staleAll.size} stale`);
  return {
    meta: {
      lastAttempt: now,
      lastSuccess: now,
      block: head.block,
      ruleVersion: rules.version,
      staleWallets: sorted(staleAll),
      counters,
      estimate: {
        activation: rules.activation.at,
        activationBlock: rules.activation.block,
        grant: rules.faucet.grant.toString(),
        windowHours: rules.faucet.windowHours,
        carryAllowance: rules.estimate.carryAllowance.toString(),
        bufferPct: rules.estimate.bufferPct,
        bufferFlat: rules.estimate.bufferFlat.toString(),
        ruleVersion: rules.version,
      },
      ...(pendingDrainChecks.length === 0 ? {} : { pendingDrainChecks }),
    },
    holders,
    flags,
    groups,
    takedowns,
    hubs,
    wallets,
    groupLoops,
    cursors,
    transfers,
    carry,
    sponsors,
    ...(standing === undefined ? (prev.standing === undefined ? {} : { standing: prev.standing }) : { standing }),
    snapshotDates: prev.snapshotDates,
    ...(prev.snapshotDates.includes(date) ? {} : { newSnapshot: { date, snapshot: { block: head.block, at: now, counters } } }),
  };
}

/**
 * How many wallet reads a live run has under way at once. The explorer takes 0.5 to 1.3 s to answer, longer than the
 * client's 450 ms between request starts, so one read at a time leaves most of that gap unused. With 4 under way,
 * starts are still at least 450 ms apart (the client keeps that for every caller), so the explorer gets no more than
 * about 2 requests a second, as before at its busiest.
 */
const EXPLORER_PARALLEL = 4;

/** `npm run index`: one live run against the chain and explorer in config/rules.yaml, writing to data/. */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { deadline: { type: 'string' }, dir: { type: 'string', default: 'data' } } });
  const deadlineMinutes = values.deadline === undefined ? undefined : Number(values.deadline);
  if (deadlineMinutes !== undefined && !(deadlineMinutes > 0)) throw new Error(`--deadline must be a number of minutes above 0 (got ${values.deadline})`);
  const rules = loadRules();
  // The explorer answers 429 (Retry-After 10) after about two dozen quick requests, and 503 now and then.
  const explorer = new ExplorerClient(rules.explorer, { minGapMs: 450, retries: 6 });
  const log = (message: string): void => console.error(`${new Date().toISOString()} ${message}`);
  // An entry of decisions/appeals.yaml that is not valid is skipped and reported, never a failed run.
  const appeals = loadAppealDecisions();
  for (const error of appeals.errors) log(`appeals: ${error}`);
  const started = Date.now();
  const result = await runIndex({
    connect: async (url, timeoutMs) => fromPolkadot(await connect(url, timeoutMs), log),
    explorer,
    now: Date.now,
    rules,
    dir: values.dir ?? 'data',
    appeals: appeals.entries,
    ...(deadlineMinutes === undefined ? {} : { deadlineMs: deadlineMinutes * MINUTE }),
    explorerParallel: EXPLORER_PARALLEL,
    log,
  });
  log(`indexer: ${result.ok ? 'done' : 'failed'} in ${((Date.now() - started) / MINUTE).toFixed(1)} min; ${result.changed ? 'data changed' : 'no change'}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(reason(error));
    process.exitCode = 1;
  }
}
