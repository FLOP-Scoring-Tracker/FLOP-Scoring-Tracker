import type { Address, Channel, Planck, Transfer } from '../types.ts';
import { normaliseAddress, parseAmount } from '../units.ts';
import type { ExplorerClient } from './client.ts';

/** Where problems with single explorer entries are reported. The entry is skipped; the fetch carries on. */
export type Logger = (message: string) => void;

export interface FetchOptions {
  /** Receives one message per skipped entry (default: console.warn). */
  log?: Logger;
  /** Runs before each page is asked for; if it throws, the fetch rejects with that error. */
  beforePage?: () => void;
}

export interface SponsorPosition {
  sponsor: Address;
  amount: Planck;
  status: string;
}

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The balances calls that move FLOP from the signer to a recipient, with the recipient and amount in params[0..1]. */
const TRANSFER_METHODS: ReadonlySet<string> = new Set(['transfer', 'transferAllowDeath', 'transferKeepAlive', 'transferAll']);

/** The utility calls that run a list of calls as the signer. The faucet pays its grants in `batchAll`s. */
const BATCH_METHODS: ReadonlySet<string> = new Set(['batch', 'batchAll', 'forceBatch']);

/** How many batches may sit inside one another before the rest is ignored. */
const MAX_BATCH_DEPTH = 3;

/** A millisecond timestamp written as a number or as digits; undefined for anything else. */
function toMillis(raw: unknown): number | undefined {
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const isIndex = (value: unknown): boolean =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) || (typeof value === 'string' && /^\d+$/.test(value));

/** `${blockNumber}-${extrinsicIndex}` when the item has both, else its hash. The live list carries only the hash. */
function transferId(item: Obj): string | undefined {
  if (isIndex(item.blockNumber) && isIndex(item.extrinsicIndex)) return `${item.blockNumber}-${item.extrinsicIndex}`;
  return typeof item.hash === 'string' && item.hash !== '' ? item.hash : undefined;
}

/** The id of the transaction a transfer id belongs to: a call inside a batch is `${transaction id}#${position}`. */
const transactionOf = (transferIdValue: string): string => transferIdValue.split('#', 1)[0] ?? transferIdValue;

function requireAddress(raw: unknown, what: string): Address {
  const address = normaliseAddress(raw);
  if (address === undefined) throw new Error(`${what} is not an address`);
  return address;
}

interface BatchContext {
  /** The id of the transaction that holds the batch. */
  id: string;
  /** The account being fetched: only calls that touch it are kept. */
  account: Address;
  /** Who signed the batch; every call in it moves FLOP from there. */
  sender: Address;
  at: number;
  log: Logger;
}

/** The balances transfers in `calls` (a batch's call list) that touch `ctx.account`. Unreadable ones are logged. */
function unpackBatch(calls: unknown, ctx: BatchContext, path: string, depth: number): Transfer[] {
  const where = path === '' ? '' : ` inside ${path}`;
  if (!Array.isArray(calls)) {
    ctx.log(`explorer: skipped batch ${ctx.id}${where}: its calls are missing`);
    return [];
  }
  const found: Transfer[] = [];
  calls.forEach((call: unknown, index) => {
    if (!isObject(call)) return;
    const label = path === '' ? String(index) : `${path}.${index}`;
    const args = isObject(call.args) ? call.args : {};
    if (call.section === 'utility' && typeof call.method === 'string' && BATCH_METHODS.has(call.method)) {
      if (depth < MAX_BATCH_DEPTH) found.push(...unpackBatch(args.calls, ctx, label, depth + 1));
      return;
    }
    if (call.section !== 'balances' || typeof call.method !== 'string' || !TRANSFER_METHODS.has(call.method)) return;

    const to = normaliseAddress(args.dest);
    if (to === undefined) {
      // A recipient that cannot be read can only be this account's if it signed the batch.
      if (ctx.sender === ctx.account) ctx.log(`explorer: skipped batched ${call.method} ${ctx.id}#${label}: the recipient is not an address`);
      return;
    }
    if (ctx.sender !== ctx.account && to !== ctx.account) return;
    try {
      found.push({ id: `${ctx.id}#${label}`, from: ctx.sender, to, amount: parseAmount(args.value), at: ctx.at });
    } catch (error) {
      const note = call.method === 'transferAll' ? ' (transferAll usually carries no amount)' : '';
      ctx.log(`explorer: skipped batched ${call.method} ${ctx.id}#${label}${note}: ${reason(error)}`);
    }
  });
  return found;
}

/**
 * Every successful `balances` transfer that touches `address` (as signer or recipient), newest first as the
 * explorer lists them, de-duplicated by id (the first copy wins).
 *
 * `transfer`, `transferAllowDeath` and `transferKeepAlive` carry the amount in `params[1]`. `transferAll`
 * usually has no amount (only a keep-alive flag), so it is skipped and logged unless `params[1]` parses as one.
 *
 * Transfers made inside a `utility.batch`, `batchAll` or `forceBatch` are included when they touch `address`:
 * the faucet pays its grants as one `batchAll` of `transferKeepAlive` calls signed by the faucet, which the
 * explorer lists under every recipient. Each such transfer's id is `${transaction id}#${position in the batch}`
 * (`#1.0` for the first call of a batch that is the second call of another). The explorer reports one
 * success flag per batch, so a call that a non-atomic `batch` or `forceBatch` skipped still shows up.
 *
 * Entries whose amount, time or addresses cannot be read are skipped and logged, never fatal.
 *
 * Paging stops at the first transaction that holds a transfer in `knownIds`, so only newer transfers are returned.
 */
export async function fetchTransfers(
  c: ExplorerClient,
  address: Address,
  knownIds?: ReadonlySet<string>,
  opts: FetchOptions = {},
): Promise<Transfer[]> {
  const log = opts.log ?? console.warn;
  const account = requireAddress(address, 'The account');
  let isKnown: ((item: unknown) => boolean) | undefined;
  if (knownIds !== undefined) {
    const knownTransactions = new Set([...knownIds].map(transactionOf));
    isKnown = (item) => {
      const id = isObject(item) ? transferId(item) : undefined;
      return id !== undefined && knownTransactions.has(id);
    };
  }
  const items = await c.paged<unknown>(`/accounts/${account}/transactions`, isKnown, opts.beforePage);

  const seen = new Set<string>();
  const transfers: Transfer[] = [];
  for (const item of items) {
    if (!isObject(item) || item.success !== true) continue;
    const { section, method } = item;
    if (typeof method !== 'string') continue;
    const isTransfer = section === 'balances' && TRANSFER_METHODS.has(method);
    const isBatch = section === 'utility' && BATCH_METHODS.has(method);
    if (!isTransfer && !isBatch) continue;
    const id = transferId(item);
    if (id === undefined) {
      log(`explorer: skipped a ${String(section)}.${method} of ${account} with no hash`);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const params = Array.isArray(item.params) ? (item.params as unknown[]) : [];
      const at = toMillis(item.timestamp);
      if (at === undefined) throw new Error('its timestamp is not a millisecond time');
      const from = requireAddress(item.sender, 'the sender');
      if (isBatch) {
        transfers.push(...unpackBatch(params[0], { id, account, sender: from, at, log }, '', 1));
      } else {
        transfers.push({ id, from, to: requireAddress(params[0], 'the recipient'), amount: parseAmount(params[1]), at });
      }
    } catch (error) {
      const note = method === 'transferAll' ? ' (transferAll usually carries no amount)' : '';
      log(`explorer: skipped ${String(section)}.${method} ${id}${note}: ${reason(error)}`);
    }
  }
  return transfers;
}

/** The time a settled channel settled: `settlement.timestamp`, else `updatedAt` for a channel marked settled. */
function settleTime(item: Obj, status: string): number | undefined {
  const settlement = item.settlement;
  const settled = isObject(settlement) ? toMillis(settlement.timestamp) : undefined;
  if (settled !== undefined) return settled;
  return status === 'settled' ? toMillis(item.updatedAt) : undefined;
}

/**
 * The compute channels `agent` has opened, as the explorer lists them (newest first), de-duplicated by
 * channel id. `settledAt` comes from `settlement.timestamp` and is left out for channels that never
 * settled (timed out, open). `minerPaid` is 0 when the explorer gives none. Entries it cannot read are
 * skipped and logged.
 */
export async function fetchChannels(c: ExplorerClient, agent: Address, opts: FetchOptions = {}): Promise<Channel[]> {
  const log = opts.log ?? console.warn;
  const requested = requireAddress(agent, 'The agent');
  const items = await c.paged<unknown>(`/compute-channels?agent=${requested}`, undefined, opts.beforePage);

  const seen = new Set<string>();
  const channels: Channel[] = [];
  for (const item of items) {
    const id = isObject(item) && typeof item.channelId === 'string' ? item.channelId : undefined;
    if (!isObject(item) || id === undefined || id === '') {
      log(`explorer: skipped a channel of ${requested} with no channelId`);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const status = item.status;
      if (typeof status !== 'string') throw new Error('it has no status');
      const openedAt = toMillis(item.openedAt);
      if (openedAt === undefined) throw new Error('its openedAt is not a millisecond time');
      const channel: Channel = {
        id,
        agent: item.agent === undefined ? requested : requireAddress(item.agent, 'the agent'),
        miner: requireAddress(item.miner, 'the miner'),
        escrow: parseAmount(item.escrow),
        minerPaid: item.minerPaid === undefined || item.minerPaid === null ? 0n : parseAmount(item.minerPaid),
        status,
        openedAt,
      };
      const settledAt = settleTime(item, status);
      if (settledAt !== undefined) channel.settledAt = settledAt;
      channels.push(channel);
    } catch (error) {
      log(`explorer: skipped channel ${id} of ${requested}: ${reason(error)}`);
    }
  }
  return channels;
}

/**
 * Every miner sponsor position (`/sponsor-positions?role=miner`), keyed by the miner (the position's
 * `operator`). A miner with several positions keeps the first active one, else the first. Positions
 * with unreadable addresses or amounts are skipped and logged.
 */
export async function fetchSponsors(c: ExplorerClient, opts: FetchOptions = {}): Promise<Map<Address, SponsorPosition>> {
  const log = opts.log ?? console.warn;
  const items = await c.paged<unknown>('/sponsor-positions?role=miner');

  const sponsors = new Map<Address, SponsorPosition>();
  for (const item of items) {
    try {
      if (!isObject(item)) throw new Error('it is not an object');
      if (typeof item.status !== 'string') throw new Error('it has no status');
      const miner = requireAddress(item.operator, 'the operator');
      const position: SponsorPosition = {
        sponsor: requireAddress(item.sponsor, 'the sponsor'),
        amount: parseAmount(item.amount),
        status: item.status,
      };
      const existing = sponsors.get(miner);
      if (existing === undefined || (existing.status !== 'active' && position.status === 'active')) {
        sponsors.set(miner, position);
      }
    } catch (error) {
      const id = isObject(item) && typeof item.id === 'string' ? ` ${item.id}` : '';
      log(`explorer: skipped sponsor position${id}: ${reason(error)}`);
    }
  }
  return sponsors;
}
