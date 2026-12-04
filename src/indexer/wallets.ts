import { isOutage, type ExplorerClient } from '../explorer/client.ts';
import { fetchChannels, fetchTransfers } from '../explorer/fetch.ts';
import type { Address, Channel, Planck, Rules, Transfer } from '../types.ts';
import { normaliseAddress } from '../units.ts';

type Log = (message: string) => void;

/** Thrown when the run has used up its time. It is never caught as a failure of one wallet. */
export class DeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeadlineError';
  }
}

/**
 * Thrown when the explorer failed `explorerDownAfter` reads in a row: it is down, so the run stops at once rather than
 * marking wallet after wallet stale. Like `DeadlineError`, it is never caught as a failure of one wallet.
 */
export class ExplorerDownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExplorerDownError';
  }
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Run `work` on every item, at most `limit` at a time, taking the items in order. After the first error no new item is
 * started; the ones already started are waited for, then that first error is thrown.
 */
export async function eachInParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next++]!;
      try {
        await work(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failure !== undefined) throw failure.error;
}

/** Each transfer once, by id; the first copy wins. */
export function uniqueById(transfers: Iterable<Transfer>): Transfer[] {
  const byId = new Map<string, Transfer>();
  for (const t of transfers) if (!byId.has(t.id)) byId.set(t.id, t);
  return [...byId.values()];
}

/** What one address's fetch gave: `ok` false means the explorer failed and `transfers` are only what was known before. */
export interface Listing<T> {
  ok: boolean;
  items: T[];
}

/** What the previous run knew about one address's transfers: their ids, and when they were last read in full. */
export interface Cursor {
  ids: string[];
  fetchedAt: number;
}

/** When a counterparty's known transfers are re-read: after `maxAgeMs`, and for at most `perRun` such addresses per run. */
export interface RefreshPolicy {
  maxAgeMs: number;
  perRun: number;
}

export const DEFAULT_REFRESH: RefreshPolicy = { maxAgeMs: 24 * 3_600_000, perRun: 150 };


interface Read<T> extends Listing<T> {
  /** True when the explorer was asked this run; false for a copy reused from the previous run. */
  fetched: boolean;
}

/**
 * Reads wallets from the explorer once per run each, and remembers the result. Transfers are fetched incrementally:
 * paging stops at the first transaction the previous run already knew (its cursor), and the known transfers are
 * added back from the previous state. A failed fetch is all or nothing: the wallet keeps what was known before and
 * is reported as not `ok`, never as a partial list.
 *
 * A counterparty may instead reuse its previous copy without asking the explorer (`reuse`): the copy is complete up
 * to the time it was read, so it can only lack newer transfers, never hold wrong ones. It is read again when it is
 * older than `refresh.maxAgeMs`, for up to `refresh.perRun` addresses a run. A counterparty read for the first time
 * is first sized, and is not read if it is too large (see `oversized`).
 *
 * A failed read is one wallet's failure, until `explorerDownAfter` reads (transfers or channels) fail in a row with a
 * sign of an outage (see `isOutage`: no answer, a 5xx or a 429): then the explorer is taken to be down and
 * `ExplorerDownError` is thrown. A read the explorer answers starts the count again. A failure of one address's own,
 * such as a 404, neither counts nor starts the count again, and nor does a copy reused without asking. Once the
 * explorer is taken to be down, every read still going stops before its next request with the same error.
 *
 * Reads may run at the same time (see `fetchCandidates`). Two reads of one address at once make one request: the
 * second waits for the first and then decides as it would have one after the other.
 */
export class WalletFetcher {
  readonly #explorer: ExplorerClient;
  readonly #cursors: ReadonlyMap<Address, Cursor>;
  readonly #known: ReadonlyMap<string, Transfer>;
  readonly #log: Log;
  readonly #checkDeadline: () => void;
  readonly #now: number;
  readonly #refresh: RefreshPolicy;
  /** `rules.hubs.maxTransactions`: a counterparty with more is not read (see `oversized`). */
  readonly #maxTransactions: number;
  #agedRefreshes = 0;
  readonly #explorerDownAfter: number;
  #failuresInARow = 0;
  /** Set once the explorer is taken to be down; every read after that throws it. */
  #down: ExplorerDownError | undefined;
  /** The transfers and channels reads under way, by address, so a second read of one waits for the first. */
  readonly #readingTransfers = new Map<Address, Promise<unknown>>();
  readonly #readingChannels = new Map<Address, Promise<unknown>>();
  readonly #oversized = new Set<Address>();
  readonly #transfers = new Map<Address, Read<Transfer>>();
  readonly #channels = new Map<Address, Listing<Channel>>();

  constructor(
    explorer: ExplorerClient,
    previous: { cursors: ReadonlyMap<Address, Cursor>; transfers: ReadonlyMap<string, Transfer> },
    log: Log,
    checkDeadline: () => void,
    now: number,
    refresh: RefreshPolicy = DEFAULT_REFRESH,
    maxTransactions = Number.POSITIVE_INFINITY,
    explorerDownAfter = 3,
  ) {
    this.#maxTransactions = maxTransactions;
    this.#explorerDownAfter = explorerDownAfter;
    this.#explorer = explorer;
    this.#cursors = previous.cursors;
    this.#known = previous.transfers;
    this.#log = log;
    this.#checkDeadline = checkDeadline;
    this.#now = now;
    this.#refresh = refresh;
  }

  /** Count a read that failed with a sign of an outage; throw `ExplorerDownError` once `explorerDownAfter` have in a row. */
  #failed(error: unknown): void {
    if (this.#down !== undefined) throw this.#down;
    if (!isOutage(error)) return;
    this.#failuresInARow += 1;
    if (this.#failuresInARow < this.#explorerDownAfter) return;
    const message = `explorer: ${this.#failuresInARow} reads in a row failed, so the run stops here; completed reads are kept for the next run`;
    this.#log(message);
    this.#down = new ExplorerDownError(message);
    throw this.#down;
  }

  /** Before each request: stop at the run's deadline, or if the explorer has been taken to be down. */
  readonly #beforeRequest = (): void => {
    this.#checkDeadline();
    if (this.#down !== undefined) throw this.#down;
  };

  /** The transfers the previous run knew for `address`, or undefined if any of them is missing (then fetch it all again). */
  #cached(address: Address): Transfer[] | undefined {
    const cursor = this.#cursors.get(address);
    if (cursor === undefined) return undefined;
    const found = cursor.ids.map((id) => this.#known.get(id));
    return found.every((t): t is Transfer => t !== undefined) ? found : undefined;
  }

  /** The ids the previous run knew for `address` (empty if none). */
  knownIds(address: Address): ReadonlySet<string> {
    return new Set(this.#cursors.get(address)?.ids ?? []);
  }

  /**
   * The transfers of `address`. A `candidate` is always read (for anything new). A counterparty is read for anything
   * new when `renew`ed, and with `reuse` its complete copy from the previous run is used as it is unless due for a
   * refresh (see the class comment). A counterparty read for the first time is sized first and skipped if too large.
   */
  async transfers(address: Address, mode: 'candidate' | 'renew' | 'reuse' = 'candidate'): Promise<Listing<Transfer>> {
    for (let reading = this.#readingTransfers.get(address); reading !== undefined; reading = this.#readingTransfers.get(address)) {
      await reading.catch(() => {});
    }
    const read = this.#readTransfers(address, mode);
    this.#readingTransfers.set(address, read);
    try {
      return await read;
    } finally {
      if (this.#readingTransfers.get(address) === read) this.#readingTransfers.delete(address);
    }
  }

  async #readTransfers(address: Address, mode: 'candidate' | 'renew' | 'reuse'): Promise<Listing<Transfer>> {
    const reuse = mode === 'reuse';
    const done = this.#transfers.get(address);
    if (done !== undefined && (done.fetched || reuse || (mode === 'renew' && this.#oversized.has(address)))) return done;
    const cached = this.#cached(address);
    if (reuse && cached !== undefined) {
      const age = this.#now - (this.#cursors.get(address)?.fetchedAt ?? 0);
      const due = age >= this.#refresh.maxAgeMs && this.#agedRefreshes < this.#refresh.perRun;
      if (!due) {
        const listing: Read<Transfer> = { ok: true, items: cached, fetched: false };
        this.#transfers.set(address, listing);
        return listing;
      }
      this.#agedRefreshes += 1;
    }
    this.#beforeRequest();
    let listing: Read<Transfer>;
    try {
      if (mode !== 'candidate' && cached === undefined && (await this.#transactionCount(address)) > this.#maxTransactions) {
        this.#log(`explorer: ${address} has more than ${this.#maxTransactions} transactions, so it is not read and counts as a hub`);
        this.#oversized.add(address);
        this.#failuresInARow = 0;
        listing = { ok: true, items: [], fetched: false };
        this.#transfers.set(address, listing);
        return listing;
      }
      const ids = cached === undefined ? undefined : new Set(cached.map((t) => t.id));
      this.#beforeRequest();
      const fresh = await fetchTransfers(this.#explorer, address, ids, { log: this.#log, beforePage: this.#beforeRequest });
      listing = { ok: true, items: uniqueById([...fresh, ...(cached ?? [])]), fetched: true };
      this.#failuresInARow = 0;
    } catch (error) {
      if (error instanceof DeadlineError || error instanceof ExplorerDownError) throw error;
      // A read that was already asked for when the explorer was taken to be down ends with that, not as its own failure.
      if (this.#down !== undefined) throw this.#down;
      this.#log(`explorer: transfers of ${address} failed, keeping what was known: ${reason(error)}`);
      this.#failed(error);
      listing = { ok: false, items: cached ?? [], fetched: true };
    }
    this.#transfers.set(address, listing);
    return listing;
  }

  async #transactionCount(address: Address): Promise<number> {
    const summary = await this.#explorer.get<{ txCount?: unknown }>(`/accounts/${address}`);
    const count = Number(summary?.txCount);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(`the explorer gives no txCount for ${address}`);
    return count;
  }

  /**
   * Counterparties met for the first time with more than `rules.hubs.maxTransactions` transactions. They are not
   * read; the indexer treats them as hubs, so they never link wallets or stand between a miner and an agent. That can
   * only take links and loops away, never add them.
   */
  oversized(): ReadonlySet<Address> {
    return this.#oversized;
  }

  /** The channels `address` opened as an agent. Entries the explorer lists under another agent are dropped and logged. */
  async channels(address: Address): Promise<Listing<Channel>> {
    for (let reading = this.#readingChannels.get(address); reading !== undefined; reading = this.#readingChannels.get(address)) {
      await reading.catch(() => {});
    }
    const done = this.#channels.get(address);
    if (done !== undefined) return done;
    const read = this.#readChannels(address);
    this.#readingChannels.set(address, read);
    try {
      return await read;
    } finally {
      this.#readingChannels.delete(address);
    }
  }

  async #readChannels(address: Address): Promise<Listing<Channel>> {
    this.#beforeRequest();
    let listing: Listing<Channel>;
    try {
      const all = await fetchChannels(this.#explorer, address, { log: this.#log, beforePage: this.#beforeRequest });
      const own = all.filter((c) => c.agent === address);
      for (const c of all) if (c.agent !== address) this.#log(`explorer: dropped channel ${c.id} listed under ${address}: its agent is ${c.agent}`);
      listing = { ok: true, items: own };
      this.#failuresInARow = 0;
    } catch (error) {
      if (error instanceof DeadlineError || error instanceof ExplorerDownError) throw error;
      // A read that was already asked for when the explorer was taken to be down ends with that, not as its own failure.
      if (this.#down !== undefined) throw this.#down;
      this.#log(`explorer: channels of ${address} failed: ${reason(error)}`);
      this.#failed(error);
      listing = { ok: false, items: [] };
    }
    this.#channels.set(address, listing);
    return listing;
  }

  /** The transfers and channels already read for `address` this run (empty if none). */
  listing(address: Address): Transfer[] {
    return this.#transfers.get(address)?.items ?? [];
  }

  channelList(address: Address): Channel[] {
    return this.#channels.get(address)?.items ?? [];
  }

  /**
   * Every transfer read this run (known ones included), each once, by id: the same list whatever order the reads
   * finished in.
   */
  allTransfers(): Transfer[] {
    return uniqueById([...this.#transfers.values()].flatMap((l) => l.items)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * The cursors to keep, for every address read this run: its known ids, and when it was last read in full (now, if
   * the explorer answered this run). An address that has never been read successfully gets no cursor.
   */
  cursors(): Map<Address, Cursor> {
    const out = new Map<Address, Cursor>();
    for (const [address, listing] of this.#transfers) {
      const previous = this.#cursors.get(address);
      const ids = listing.items.map((t) => t.id).sort();
      if (listing.ok && listing.fetched) out.set(address, { ids, fetchedAt: this.#now });
      // A copy reused as it was keeps its read time. A failed read gets no cursor at all: the next run reads it in full.
      else if (listing.ok && previous !== undefined) out.set(address, { ids, fetchedAt: previous.fetchedAt });
    }
    return out;
  }
}

/** The other ends of `address`'s transfers that are not system accounts. */
export function counterparties(address: Address, transfers: Transfer[], system: ReadonlySet<Address>): Address[] {
  const others = new Set<Address>();
  for (const t of transfers) {
    const other = t.from === address ? t.to : t.from;
    if (other !== address && !system.has(other)) others.add(other);
  }
  return [...others].sort();
}

/**
 * Step 4 of the run: for each candidate, its transfers, its channels and the transfers of its non-system
 * counterparties (one hop). The candidate itself is always read again. A counterparty is read again when its copy
 * lacks a transfer the candidate has with it (or when its copy is due for a refresh); otherwise its copy is used.
 * Up to `parallel` reads run at the same time: every candidate first, then every counterparty.
 * Returns the candidates whose data is incomplete because a fetch failed (stale).
 */
export async function fetchCandidates(
  fetcher: WalletFetcher,
  candidates: Address[],
  system: ReadonlySet<Address>,
  log: Log,
  maxCounterparties = Number.POSITIVE_INFINITY,
  parallel = 1,
): Promise<Set<Address>> {
  const stale = new Set<Address>();
  // Every candidate first, so the refresh budget goes to counterparties that are not candidates themselves.
  await eachInParallel(candidates, parallel, async (candidate) => {
    const own = await fetcher.transfers(candidate);
    const channels = await fetcher.channels(candidate);
    if (!own.ok || !channels.ok) stale.add(candidate);
  });
  log(`explorer: ${candidates.length} candidates read; now their counterparties`);
  let done = 0;
  const finished = (): void => {
    done += 1;
    if (done % 25 === 0 || done === candidates.length) log(`explorer: counterparties of ${done} of ${candidates.length} candidates read`);
  };
  const left = new Map<Address, number>();
  const reads: { candidate: Address; other: Address; mode: 'renew' | 'reuse' }[] = [];
  for (const candidate of candidates) {
    const mine = fetcher.listing(candidate);
    const others = counterparties(candidate, mine, system);
    if (others.length > maxCounterparties) {
      // Too many to read in a run; such a wallet is a hub by degree anyway. Its own transfers stay read in full.
      log(`explorer: ${candidate} has ${others.length} counterparties, more than ${maxCounterparties}, so they are not read`);
      finished();
      continue;
    }
    if (others.length === 0) {
      finished();
      continue;
    }
    left.set(candidate, others.length);
    for (const other of others) {
      // A copy that lacks any transfer the candidate has with it (a new one, or a copy that was never complete) is
      // read again; otherwise it is reused.
      const known = fetcher.knownIds(other);
      const missing = mine.some((t) => (t.from === other || t.to === other) && !known.has(t.id));
      reads.push({ candidate, other, mode: missing ? 'renew' : 'reuse' });
    }
  }
  await eachInParallel(reads, parallel, async ({ candidate, other, mode }) => {
    if (!(await fetcher.transfers(other, mode)).ok) stale.add(candidate);
    const remaining = left.get(candidate)! - 1;
    left.set(candidate, remaining);
    if (remaining === 0) finished();
  });
  return stale;
}

/**
 * The carry a wallet could have had at activation, from the explorer, for when the node no longer serves that
 * block's state: FLOP received before activation less the escrow of channels opened before activation, never below 0.
 */
export function explorerCarry(address: Address, transfers: Transfer[], channels: Channel[], rules: Rules): Planck {
  const activation = Date.parse(rules.activation.at);
  const received = transfers.filter((t) => t.to === address && t.from !== address && t.at < activation).reduce((sum, t) => sum + t.amount, 0n);
  const escrow = channels.filter((c) => c.agent === address && c.openedAt < activation).reduce((sum, c) => sum + c.escrow, 0n);
  return received > escrow ? received - escrow : 0n;
}

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The batch calls that run a list of calls as their signer. */
const BATCHES: ReadonlySet<string> = new Set(['batch', 'batchAll', 'forceBatch']);

/** The recipient of a `ledger.transfer(instrument, to, units, proof)`, from named or positional arguments. */
function ledgerRecipient(args: unknown): Address | undefined {
  if (isObject(args)) return normaliseAddress(args.to ?? args.dest);
  return Array.isArray(args) ? normaliseAddress(args[1]) : undefined;
}

/** The `ledger.transfer` calls in a batch's call list (batches inside batches too), as their arguments. */
function ledgerCalls(calls: unknown, depth = 0): unknown[] {
  if (!Array.isArray(calls) || depth > 3) return [];
  return calls.flatMap((call: unknown) => {
    if (!isObject(call)) return [];
    if (call.section === 'ledger' && call.method === 'transfer') return [call.args];
    if (call.section === 'utility' && typeof call.method === 'string' && BATCHES.has(call.method)) {
      return ledgerCalls(isObject(call.args) ? call.args.calls : undefined, depth + 1);
    }
    return [];
  });
}

/**
 * Whether `agent` sent vouchers itself from `since` up to `until` (ms, default no end): its newest successful
 * `ledger.transfer` in that window, on its own or inside a `utility` batch. Returns `{ to }` with the recipient, or
 * `{ to: undefined }` when the recipient cannot be read (still a move), or undefined if it sent none. A drain checked
 * on a later run passes the time of the run that saw the fall as `until`, so a move made after it does not count.
 * Rejects if the explorer fails, so a drain is never judged on part of the list.
 */
export async function movedVouchersTo(
  explorer: ExplorerClient,
  agent: Address,
  since: number,
  until = Number.POSITIVE_INFINITY,
): Promise<{ to: Address | undefined } | undefined> {
  const time = (item: unknown): number => (isObject(item) ? Number(item.timestamp) : Number.NaN);
  const items = await explorer.paged<unknown>(`/accounts/${agent}/transactions`, (item) => time(item) < since);
  for (const item of items) {
    if (!isObject(item) || item.success !== true || normaliseAddress(item.sender) !== agent || time(item) > until) continue;
    let transfers: unknown[] = [];
    if (item.section === 'ledger' && item.method === 'transfer') transfers = [item.params];
    else if (item.section === 'utility' && typeof item.method === 'string' && BATCHES.has(item.method)) {
      transfers = ledgerCalls(Array.isArray(item.params) ? item.params[0] : undefined);
    }
    for (const args of transfers) {
      const to = ledgerRecipient(args);
      if (to !== agent) return { to };
    }
  }
  return undefined;
}
