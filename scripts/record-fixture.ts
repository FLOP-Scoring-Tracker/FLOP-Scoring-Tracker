/**
 * Record explorer data for test fixtures: one file per address, `tests/fixtures/<address>.json`, holding
 * `{ address, transfers, channels }` (see src/explorer/fixture.ts). Run from the repository root:
 *
 *   node scripts/record-fixture.ts [--keep <address,address,...>] [--dir <directory>] <address>...
 *
 * Every successful balances transfer of the address is fetched, with every compute channel it opened as an
 * agent. With --keep, only transfers whose other party is in that comma-separated list are written
 * (a transfer to or from the address itself always stays); that keeps a fixture small when the address
 * has many unrelated counterparties. A file over 5 MB is refused.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadRules } from '../src/config.ts';
import { ExplorerClient } from '../src/explorer/client.ts';
import { encodeFixture, filterTransfers } from '../src/explorer/fixture.ts';
import { fetchChannels, fetchTransfers } from '../src/explorer/fetch.ts';
import type { Address } from '../src/types.ts';
import { normaliseAddress } from '../src/units.ts';

const MAX_FIXTURE_BYTES = 5 * 1024 * 1024;
/**
 * The explorer answers 429 after about two dozen quick requests, and now and then a run of 503s, so this
 * script goes slower than the client's defaults and retries more.
 */
const MIN_GAP_MS = 450;
const RETRIES = 6;

function canonical(raw: string, what: string): Address {
  const address = normaliseAddress(raw);
  if (address === undefined) throw new Error(`${what} is not an address: ${raw}`);
  return address;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      keep: { type: 'string' },
      dir: { type: 'string', default: 'tests/fixtures' },
    },
    allowPositionals: true,
  });
  if (positionals.length === 0) {
    throw new Error('usage: node scripts/record-fixture.ts [--keep <address,address,...>] [--dir <directory>] <address>...');
  }
  const addresses = positionals.map((raw) => canonical(raw, 'argument'));
  const keep =
    values.keep === undefined
      ? undefined
      : new Set(values.keep.split(',').filter((raw) => raw.trim() !== '').map((raw) => canonical(raw.trim(), '--keep entry')));
  const dir = values.dir ?? 'tests/fixtures';

  const client = new ExplorerClient(loadRules().explorer, { minGapMs: MIN_GAP_MS, retries: RETRIES });
  mkdirSync(dir, { recursive: true });
  for (const address of addresses) {
    const all = await fetchTransfers(client, address);
    const transfers = filterTransfers(address, all, keep);
    const channels = await fetchChannels(client, address);
    const text = encodeFixture({ address, transfers, channels });
    const bytes = Buffer.byteLength(text);
    if (bytes >= MAX_FIXTURE_BYTES) {
      throw new Error(`${address}: the fixture would be ${bytes} bytes, over the ${MAX_FIXTURE_BYTES} byte limit; pass --keep`);
    }
    writeFileSync(join(dir, `${address}.json`), text);
    console.log(`${address}: ${transfers.length} of ${all.length} transfers, ${channels.length} channels, ${bytes} bytes`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
