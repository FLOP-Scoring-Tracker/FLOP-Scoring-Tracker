/**
 * Find the first block whose timestamp is at or after `activation.at` in config/rules.yaml, by binary
 * search over block numbers on the chain's RPC. Prints its number and hash; put the number in
 * `activation.block`. Run from the repository root: node scripts/find-activation.ts
 */
import { ApiPromise, WsProvider } from '@polkadot/api';
import { loadRules } from '../src/config.ts';

/** Connecting to this chain's RPC can take around five minutes, so every wait here is generous. */
const REQUEST_TIMEOUT_MS = 10 * 60_000;
const SCRIPT_TIMEOUT_MS = 30 * 60_000;

type Api = Awaited<ReturnType<typeof ApiPromise.create>>;

const iso = (ms: number): string => new Date(ms).toISOString();
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A chain timestamp (a u64 of milliseconds) as a number. */
function millis(value: { toString(): string }): number {
  const ms = Number(value.toString());
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`Not a timestamp: ${value.toString()}`);
  return ms;
}

/** Block timestamp in ms, from the state at that block. Throws if the node no longer holds that state. */
async function timestampFromState(api: Api, hash: string): Promise<number> {
  const at = await api.at(hash);
  return millis(await at.query.timestamp.now());
}

/**
 * Block timestamp in ms, from the block's own `timestamp.set` extrinsic. Needs no historical state.
 * Only the genesis block has none, and it counts as time zero; any other block without one is an error.
 */
async function timestampFromExtrinsic(api: Api, hash: string, number: number): Promise<number> {
  const { block } = await api.rpc.chain.getBlock(hash);
  const set = block.extrinsics.find(({ method }) => method.section === 'timestamp' && method.method === 'set');
  if (set === undefined) {
    if (number === 0) return 0;
    throw new Error(`block #${number} (${hash}) has no timestamp.set extrinsic`);
  }
  const arg = set.method.args[0];
  if (arg === undefined) throw new Error(`timestamp.set in block #${number} has no argument`);
  return millis(arg);
}

const seen = new Map<number, number>();

/** Timestamp of block `number`: from state if the node serves it, else from the extrinsic. Logs which. */
async function timestampAt(api: Api, number: number): Promise<number> {
  const cached = seen.get(number);
  if (cached !== undefined) return cached;

  const hash = (await api.rpc.chain.getBlockHash(number)).toHex();
  let ms: number;
  try {
    ms = await timestampFromState(api, hash);
    console.log(`  #${number} ${iso(ms)} via state`);
  } catch (stateError) {
    try {
      ms = await timestampFromExtrinsic(api, hash, number);
    } catch (extrinsicError) {
      throw new Error(
        `block #${number}: state query failed (${reason(stateError)}); extrinsic read failed (${reason(extrinsicError)})`,
      );
    }
    console.log(`  #${number} ${iso(ms)} via extrinsic (state query failed: ${reason(stateError)})`);
  }
  seen.set(number, ms);
  return ms;
}

/** Run `query` and report "ok" (with its result, if it returns text) or "failed: <reason>". */
async function probe(query: () => Promise<unknown>): Promise<string> {
  try {
    const result = await query();
    return typeof result === 'string' ? `ok: ${result}` : 'ok';
  } catch (error) {
    return `failed: ${reason(error)}`;
  }
}

async function main(): Promise<void> {
  const rules = loadRules();
  const target = Date.parse(rules.activation.at);

  console.log(`connecting to ${rules.rpc} (this can take several minutes)`);
  const api = await ApiPromise.create({
    provider: new WsProvider(rules.rpc, 2500, undefined, REQUEST_TIMEOUT_MS),
    noInitWarn: true,
  });
  try {
    const genesis = api.genesisHash.toHex();
    if (genesis !== rules.genesis) {
      throw new Error(`genesis mismatch: chain has ${genesis}, rules.yaml has ${rules.genesis}`);
    }
    console.log(`genesis hash matches rules.yaml: ${genesis}`);

    const head = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber();
    console.log(`finalized head: #${head}, target time: ${iso(target)}`);
    if ((await timestampAt(api, head)) < target) {
      throw new Error(`the finalized head is before ${iso(target)}: activation has not happened yet`);
    }

    // Timestamps never go backwards, so find the lowest block number whose timestamp is >= target.
    let low = 0;
    let high = head;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((await timestampAt(api, middle)) >= target) high = middle;
      else low = middle + 1;
    }

    const hash = (await api.rpc.chain.getBlockHash(low)).toHex();
    const previous = low === 0 ? undefined : await timestampAt(api, low - 1);
    const system = rules.systemAccounts[0];
    console.log('');
    console.log(`first block at or after ${rules.activation.at}`);
    console.log(`  number:    ${low}`);
    console.log(`  hash:      ${hash}`);
    console.log(`  timestamp: ${iso(await timestampAt(api, low))}`);
    console.log(`  previous block (#${low - 1}) timestamp: ${previous === undefined ? 'none' : iso(previous)}`);
    console.log(`  timestamp.set extrinsic (the pruned-state fallback): ${await probe(async () => iso(await timestampFromExtrinsic(api, hash, low)))}`);
    console.log('state at that block (Task 4 reads balances there):');
    console.log(`  api.at(hash).query.timestamp.now: ${await probe(() => timestampFromState(api, hash))}`);
    if (system !== undefined) {
      console.log(
        `  api.at(hash).query.system.account:  ${await probe(async () => (await api.at(hash)).query.system.account(system.address))}`,
      );
    }
    console.log('');
    console.log(`set activation.block to ${low} in config/rules.yaml`);
  } finally {
    await api.disconnect();
  }
}

const timer = setTimeout(() => {
  console.error(`gave up after ${SCRIPT_TIMEOUT_MS / 60_000} minutes`);
  process.exit(2);
}, SCRIPT_TIMEOUT_MS);

try {
  await main();
} catch (error) {
  console.error(reason(error));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
}
