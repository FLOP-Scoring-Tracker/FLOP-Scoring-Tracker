/**
 * Find out which on-chain signals tell that FLOP acted on a wallet, and whether the voucher asset ever falls
 * for ordinary reasons. Read-only: it only reads the public RPC in config/rules.yaml. It prints:
 *
 *  1. every event in the runtime metadata matching /slash|penal|forfeit|burn|sponsor/i, with its docs line;
 *  2. every call matching /burn|slash|freeze|thaw|forfeit|destroy/i, and which pallets hold voucher balances;
 *  3. a sample of the voucher asset's events over the last SAMPLE_BLOCKS blocks, counted by name;
 *  4. two holder snapshots a day apart (checked against the chain's timestamps), every decrease between them,
 *     the ten largest, and the share that went to zero or absent; and
 *  5. for the largest decreases, the block where the balance fell and the events in that block that mention
 *     the wallet.
 *
 * Run from the repository root; it is slow (about 6 minutes per snapshot): node scripts/probe-takedowns.ts
 * Addresses are printed in full to stdout; it writes no file.
 */
import { decodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { assertGenesis, connect } from '../src/chain/connect.ts';
import { fetchHolders, type HoldersApi } from '../src/chain/holders.ts';
import { storageEntry, type StorageQuery } from '../src/chain/storage.ts';
import { loadRules } from '../src/config.ts';
import type { Address, Planck, Rules } from '../src/types.ts';
import { formatFlop } from '../src/units.ts';

const EVENT_PATTERN = /slash|penal|forfeit|burn|sponsor/i;
const CALL_PATTERN = /burn|slash|freeze|thaw|forfeit|destroy/i;
/** Pallets that handle the voucher asset or the campaign, listed first and marked in the call list. */
const RELEVANT_PALLETS = new Set(['assets', 'campaign', 'airdropVesting', 'computeChannel', 'flopSubsidy']);
const SAMPLE_BLOCKS = 600;
/** How many blocks' events to read at once. */
const SCAN_BATCH = 8;
/** The first guess for the number of blocks in a day; `dayBefore` corrects it from the timestamps. */
const BLOCKS_PER_DAY = 14_400;
const DAY_MS = 86_400_000;
const TOP = 10;
const EXPLAIN = 3;

type Api = Awaited<ReturnType<typeof connect>>;
type Metadata = Record<string, Record<string, { meta: { docs: { toString(): string }[] } }>>;

const RETRIES = 8;

/** The public RPC drops long sessions now and then (the library reconnects); try a failed request again. */
async function retry<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= RETRIES) throw error;
      console.error(`  (request failed, attempt ${attempt}: ${error instanceof Error ? error.message : String(error)})`);
      await new Promise((resolve) => setTimeout(resolve, 5000 * attempt));
    }
  }
}

/** The api that `fetchHolders` reads through, with every request retried. */
function retrying(api: Api): HoldersApi {
  const wrapped = {
    rpc: {
      chain: {
        getFinalizedHead: () => retry(() => api.rpc.chain.getFinalizedHead()),
        getHeader: (hash: string) => retry(() => api.rpc.chain.getHeader(hash)),
      },
    },
    at: async (hash: string) => {
      const query = (await retry(() => api.at(hash))).query as unknown as StorageQuery;
      const now = storageEntry<() => Promise<unknown>>(query, 'timestamp', 'now');
      const account = storageEntry<{ entriesPaged(options: unknown): Promise<unknown> }>(query, 'assets', 'account');
      return {
        query: {
          timestamp: { now: () => retry(() => now()) },
          assets: { account: { entriesPaged: (options: unknown) => retry(() => account.entriesPaged(options)) } },
        },
      };
    },
  };
  return wrapped as unknown as HoldersApi;
}

const flop = (planck: Planck): string => formatFlop(planck, 3);
const short = (address: Address): string => `${address.slice(0, 8)}…${address.slice(-4)}`;

/** The first sentence of a doc comment, on one line. */
function docLine(docs: { toString(): string }[]): string {
  const text = docs.map((d) => d.toString().trim()).filter((d) => d !== '').join(' ');
  return text === '' ? '(no docs)' : text.slice(0, 200);
}

function printMetadata(api: Api): void {
  console.log('\n== 1. Events matching /slash|penal|forfeit|burn|sponsor/i ==');
  const events = api.events as unknown as Metadata;
  let count = 0;
  for (const [section, methods] of Object.entries(events)) {
    for (const [method, event] of Object.entries(methods)) {
      if (!EVENT_PATTERN.test(`${section}.${method}`)) continue;
      count++;
      console.log(`  ${section}.${method}: ${docLine(event.meta.docs)}`);
    }
  }
  console.log(`  (${count} events)`);

  console.log('\n== 2. Calls matching /burn|slash|freeze|thaw|forfeit|destroy/i ==');
  const calls = api.tx as unknown as Metadata;
  let callCount = 0;
  for (const [section, methods] of Object.entries(calls)) {
    for (const [method, call] of Object.entries(methods)) {
      if (!CALL_PATTERN.test(method)) continue;
      callCount++;
      const mark = RELEVANT_PALLETS.has(section) ? '*' : ' ';
      console.log(` ${mark}${section}.${method}: ${docLine(call.meta.docs)}`);
    }
  }
  console.log(`  (${callCount} calls; * = pallet that handles the voucher asset or the campaign)`);
  console.log(`  pallets with calls: ${Object.keys(calls).join(', ')}`);
  const pallets = api.runtimeMetadata.asLatest.pallets;
  for (const name of ['assets', 'holder', 'ledger']) {
    const pallet = pallets.find((p) => p.name.toString().toLowerCase() === name);
    console.log(`  ${name} pallet: ${pallet === undefined ? 'not in the metadata' : pallet.calls.isSome ? 'has calls' : 'has no calls'}`);
  }
  console.log(`  all pallets: ${pallets.map((p) => p.name.toString()).join(', ')}`);
}

interface AssetAccountQuery {
  (asset: string, who: string): Promise<{ isSome: boolean; unwrap(): { balance: { toString(): string } } }>;
}

async function balanceAt(api: Api, hash: string, asset: string, who: string): Promise<Planck> {
  const state = await retry(() => api.at(hash));
  const account = storageEntry<AssetAccountQuery>(state.query as unknown as StorageQuery, 'assets', 'account');
  const value = await retry(() => account(asset, who));
  return value.isSome ? BigInt(value.unwrap().balance.toString()) : 0n;
}

/** Pallets with a `palletId` constant own the account "modl" + id: print those that hold vouchers. */
async function printPalletHolders(api: Api, asset: string): Promise<void> {
  console.log('\n== 2b. Pallet-owned accounts holding the voucher asset (finalized head) ==');
  const head = (await retry(() => api.rpc.chain.getFinalizedHead())).toHex();
  const consts = api.consts as unknown as Record<string, Record<string, { toU8a(): Uint8Array } | undefined>>;
  for (const [section, entries] of Object.entries(consts)) {
    const id = entries.palletId;
    if (id === undefined) continue;
    const account = new Uint8Array(32);
    account.set(new TextEncoder().encode('modl'), 0);
    account.set(id.toU8a().slice(0, 8), 4);
    const hex = u8aToHex(account);
    const balance = await balanceAt(api, head, asset, hex);
    console.log(`  ${section}: ${balance > 0n ? `${flop(balance)} vouchers` : 'none'}`);
  }
}

interface EventRecord {
  event: { section: string; method: string; data: { toJSON(): unknown } };
  phase: { isApplyExtrinsic: boolean; asApplyExtrinsic: { toString(): string } };
}

async function eventsAt(api: Api, hash: string): Promise<EventRecord[]> {
  const state = await retry(() => api.at(hash));
  const events = storageEntry<() => Promise<EventRecord[]>>(state.query as unknown as StorageQuery, 'system', 'events');
  return [...(await retry(() => events()))];
}

const mentions = (record: EventRecord, needles: string[]): boolean => {
  const text = JSON.stringify(record.event.data.toJSON()).toLowerCase();
  return needles.some((needle) => text.includes(needle.toLowerCase()));
};

async function sampleVoucherEvents(api: Api, asset: string, headBlock: number): Promise<void> {
  console.log(`\n== 3. Voucher-asset events in the last ${SAMPLE_BLOCKS} blocks (to #${headBlock}) ==`);
  const counts = new Map<string, number>();
  const examples = new Map<string, string>();
  const first = headBlock - SAMPLE_BLOCKS + 1;
  for (let start = first; start <= headBlock; start += SCAN_BATCH) {
    const numbers = Array.from({ length: Math.min(SCAN_BATCH, headBlock - start + 1) }, (_, i) => start + i);
    const blocks = await Promise.all(
      numbers.map(async (n) => eventsAt(api, (await retry(() => api.rpc.chain.getBlockHash(n))).toHex())),
    );
    for (const records of blocks) {
      for (const record of records) {
        if (!mentions(record, [asset])) continue;
        const name = `${record.event.section}.${record.event.method}`;
        counts.set(name, (counts.get(name) ?? 0) + 1);
        if (!examples.has(name)) examples.set(name, JSON.stringify(record.event.data.toJSON()).slice(0, 300));
      }
    }
  }
  if (counts.size === 0) console.log('  (none)');
  for (const [name, n] of [...counts].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${name}: ${n}  e.g. ${examples.get(name)}`);
  }
}

async function timestampOf(api: Api, hash: string): Promise<number> {
  const state = await retry(() => api.at(hash));
  const now = storageEntry<() => Promise<{ toString(): string }>>(state.query as unknown as StorageQuery, 'timestamp', 'now');
  return Number((await retry(() => now())).toString());
}

/**
 * The block closest to 24 hours before `head`. The block time is not known in advance (it is about 1.3 s here,
 * not 6 s), so each guess is corrected by the block rate measured between it and the head.
 */
async function dayBefore(api: Api, headBlock: number, headTs: number): Promise<{ number: number; hash: string; ts: number }> {
  const wanted = headTs - DAY_MS;
  let number = headBlock - BLOCKS_PER_DAY;
  for (let attempt = 0; attempt < 8; attempt++) {
    const hash = (await retry(() => api.rpc.chain.getBlockHash(number))).toHex();
    const ts = await timestampOf(api, hash);
    const off = ts - wanted;
    const msPerBlock = (headTs - ts) / (headBlock - number);
    console.log(
      `  guess #${number}: ${new Date(ts).toISOString()} (${off >= 0 ? '+' : ''}${(off / 1000).toFixed(1)} s from 24 h before the head; ${msPerBlock.toFixed(0)} ms per block since)`,
    );
    if (Math.abs(off) < 2 * msPerBlock) return { number, hash, ts };
    number = Math.max(0, headBlock - Math.round(DAY_MS / msPerBlock));
  }
  throw new Error('Could not find the block 24 hours before the head');
}

interface Drop {
  address: Address;
  before: Planck;
  after: Planck;
}

async function explain(api: Api, asset: string, drop: Drop, from: { number: number }, to: { number: number }): Promise<void> {
  console.log(`\n  ${short(drop.address)}: ${flop(drop.before)} -> ${flop(drop.after)}`);
  const balanceAtBlock = async (n: number): Promise<Planck> =>
    balanceAt(api, (await retry(() => api.rpc.chain.getBlockHash(n))).toHex(), asset, drop.address);

  // 24 samples to find the interval with the biggest fall, then bisect it to one block.
  const SAMPLES = 24;
  const sample = (i: number): number => from.number + Math.round(((to.number - from.number) * i) / SAMPLES);
  let worst = { lo: from.number, hi: sample(1), fall: 0n };
  let previous = { n: from.number, balance: await balanceAtBlock(from.number) };
  const path: string[] = [`#${previous.n}=${flop(previous.balance)}`];
  for (let i = 1; i <= SAMPLES; i++) {
    const at = sample(i);
    const balance = await balanceAtBlock(at);
    path.push(`#${at}=${flop(balance)}`);
    const fall = previous.balance - balance;
    if (fall > worst.fall) worst = { lo: previous.n, hi: at, fall };
    previous = { n: at, balance };
  }
  console.log(`    path: ${path.join('  ')}`);
  if (worst.fall <= 0n) {
    console.log('    no fall between samples (it rose and fell back, or fell inside one interval)');
    return;
  }
  let { lo, hi } = worst;
  const high = await balanceAtBlock(lo);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await balanceAtBlock(mid)) < high) hi = mid;
    else lo = mid;
  }
  const hash = (await retry(() => api.rpc.chain.getBlockHash(hi))).toHex();
  console.log(`    the largest fall lands in block #${hi}: ${flop(await balanceAtBlock(lo))} -> ${flop(await balanceAtBlock(hi))}`);
  const hex = u8aToHex(decodeAddress(drop.address));
  for (const record of await eventsAt(api, hash)) {
    if (!mentions(record, [drop.address, hex])) continue;
    console.log(`    ${record.event.section}.${record.event.method} ${JSON.stringify(record.event.data.toJSON()).slice(0, 400)}`);
  }
}

async function compareDays(api: Api, asset: string, threshold: Rules['drainThreshold']): Promise<void> {
  console.log('\n== 4. Holder snapshots a day apart ==');
  const headHash = (await retry(() => api.rpc.chain.getFinalizedHead())).toHex();
  const headBlock = (await retry(() => api.rpc.chain.getHeader(headHash))).number.toNumber();
  const headTs = await timestampOf(api, headHash);
  console.log(`  head #${headBlock} ${new Date(headTs).toISOString()}`);
  const earlier = await dayBefore(api, headBlock, headTs);
  console.log(`  earlier #${earlier.number} ${new Date(earlier.ts).toISOString()}; fetching both snapshots (slow)...`);

  const reader = retrying(api);
  const [old, now] = await Promise.all([fetchHolders(reader, asset, earlier.hash), fetchHolders(reader, asset, headHash)]);
  console.log(`  holders: ${old.holders.length} then, ${now.holders.length} now (blocks #${old.block} and #${now.block})`);

  const nowBalances = new Map<Address, Planck>(now.holders.map((h) => [h.address, h.vouchers]));
  const drops: Drop[] = [];
  for (const holder of old.holders) {
    const after = nowBalances.get(holder.address) ?? 0n;
    if (after < holder.vouchers) drops.push({ address: holder.address, before: holder.vouchers, after });
  }
  drops.sort((a, b) => (a.before - a.after > b.before - b.after ? -1 : a.before - a.after < b.before - b.after ? 1 : 0));

  const toZero = drops.filter((d) => d.after === 0n);
  const sum = (list: Drop[]): Planck => list.reduce((total, d) => total + (d.before - d.after), 0n);
  const trips =
    threshold === undefined
      ? []
      : drops.filter((d) => (d.before - d.after) * 100n >= d.before * BigInt(threshold.pct) && d.before - d.after >= threshold.minFlop);
  const risen = now.holders.filter((h) => (old.holders.find((o) => o.address === h.address)?.vouchers ?? 0n) < h.vouchers).length;
  console.log(`  holders whose balance fell: ${drops.length} of ${old.holders.length} (${risen} rose or are new)`);
  console.log(`  total fall: ${flop(sum(drops))}; to zero or absent: ${toZero.length} holders, ${flop(sum(toZero))}`);
  const rule = threshold === undefined ? 'no drainThreshold in the rules' : `>= ${threshold.pct}% and >= ${flop(threshold.minFlop)} FLOP`;
  console.log(`  falls that meet the rules' drain threshold (${rule}): ${trips.length}, ${flop(sum(trips))}`);
  console.log(`  ${TOP} largest falls:`);
  for (const d of drops.slice(0, TOP)) {
    const pct = d.before === 0n ? 0 : Number(((d.before - d.after) * 10_000n) / d.before) / 100;
    console.log(`    ${d.address}  ${flop(d.before)} -> ${flop(d.after)}  (-${flop(d.before - d.after)}, ${pct}%)`);
  }

  console.log(`\n== 5. What explains the ${EXPLAIN} largest falls ==`);
  for (const drop of drops.slice(0, EXPLAIN)) await explain(api, asset, drop, earlier, { number: now.block });
}

async function main(): Promise<void> {
  const rules = loadRules();
  const api = await connect(rules.rpc);
  try {
    assertGenesis(api, rules.genesis);
    printMetadata(api);
    await printPalletHolders(api, rules.voucherAsset);
    const head = (await retry(() => api.rpc.chain.getHeader())).number.toNumber();
    await sampleVoucherEvents(api, rules.voucherAsset, head);
    await compareDays(api, rules.voucherAsset, rules.drainThreshold);
  } finally {
    await api.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
