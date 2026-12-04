import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiPromise } from '@polkadot/api';
import { encodeAddress } from '@polkadot/util-crypto';
import { RETRY_WAITS_MS, fromPolkadot, retry } from '../../src/indexer/chain.ts';
import type { Address } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';

/** Stand-ins for polkadot-js codecs: each value only as the decoding reads it (`toString`, `isSome`/`unwrap`, `args`). */
const flop = parseFlop;
const text = (value: bigint | number | string | boolean) => ({ toString: () => String(value) });
const some = <T>(value: T) => ({ isSome: true, unwrap: () => value, toString: () => 'Some' });
const none = { isSome: false, unwrap: () => { throw new Error('None'); }, toString: () => 'None' };
const key = (...args: string[]) => ({ args: args.map(text) });

const M1 = encodeAddress(new Uint8Array(32).fill(31), 42);
const M2 = encodeAddress(new Uint8Array(32).fill(32), 42);
const A1 = encodeAddress(new Uint8Array(32).fill(33), 42);
const A2 = encodeAddress(new Uint8Array(32).fill(34), 42);
const ASSET = `0x${'9e'.repeat(32)}`;
const ID1 = `0x${'ab'.repeat(32)}`;
const ID2 = `0x${'cd'.repeat(32)}`;

interface Calls {
  multi: { item: string; keys: unknown[] }[];
  hashes: number[];
}

/** A stub `ApiPromise` whose storage holds polkadot-shaped values: Options, Vecs of structs, basic enums, double-map keys. */
function stubApi(calls: Calls): ApiPromise {
  const multi = (item: string, answer: (key: unknown) => unknown) => ({
    multi: async (keys: unknown[]) => {
      calls.multi.push({ item, keys });
      return keys.map(answer);
    },
  });
  const query = {
    minerSlashing: {
      slashingHistory: {
        entries: async () => [
          [key(M1), [{ amount: text(flop('12.5')), block: text(650_000), blacklisted: text(true), reason: text('InvalidProof') }, { amount: text(0n), block: text(651_000), blacklisted: text(false) }]],
          [key('not an address'), [{ amount: text(1n), block: text(1), blacklisted: text(false) }]],
        ],
      },
      blacklist: { keys: async () => [key(M2)] },
      totalMinersSlashed: async () => text(3),
    },
    flopPoui: {
      blacklistedMiners: { keys: async () => [key(M1), key(M2)] },
      slashingStats: async () => ({ totalMinersSlashed: text(2), lastSlashBlock: text(700_000), teeViolations: text(0) }),
    },
    minerStaking: {
      miners: multi('miners', (m) => (m === M1 ? some({ selfStake: text(flop('100')), delegatedStake: text(flop('5')) }) : none)),
      sponsoredStakeByMiner: multi('sponsoredStakeByMiner', (m) => text(m === M1 ? flop('35000') : 0n)),
      sponsorPositionsByMiner: multi('sponsorPositionsByMiner', (m) => (m === M1 ? [text(12), text(3)] : [])),
      sponsorPositions: multi('sponsorPositions', (id) =>
        id === '3'
          ? some({ status: text('Slashed'), amount: text(flop('1000')), remainingPrincipal: text(flop('400')) })
          : id === '12'
            ? some({ status: text('Active'), amount: text(flop('50')), remainingPrincipal: text(flop('50')) })
            : none,
      ),
    },
    agentIdentity: {
      agentsByOwner: multi('agentsByOwner', (a) => (a === A1 ? [text(ID1), text(ID2)] : [])),
      agents: multi('agents', (id) => (id === ID1 ? some({ status: text('Revoked'), owner: text(A1) }) : none)),
    },
    assets: { account: multi('assets.account', (k) => ((k as string[])[1] === A1 ? some({ balance: text(5n), status: text('Frozen') }) : none)) },
  };
  const event = (section: string, method: string, names: string[], values: unknown[]) => ({
    event: { section: text(section), method: text(method), data: Object.assign(values.map((v) => text(v as string)), { names }) },
  });
  return {
    query,
    genesisHash: { toHex: () => '0x00' },
    rpc: {
      chain: {
        getBlockHash: async (n: number) => {
          calls.hashes.push(n);
          return { toHex: () => `0xhash${n}` };
        },
      },
    },
    at: async () => ({
      query: {
        system: {
          events: async () => [
            event('balances', 'Transfer', ['from', 'to', 'amount'], [A1, A2, '1']),
            event('flopPoui', 'MinerSlashed', ['miner', 'reason', 'gnWeight', 'slashPercentage'], [M1, 'TeeViolation', '9', '50']),
            event('flopPoui', 'MinerBlacklisted', ['miner', 'reason'], [M2, 'TeeViolation']),
          ],
        },
      },
    }),
    disconnect: async () => {},
  } as unknown as ApiPromise;
}

const quiet = (): void => {};

describe('fromPolkadot: decoding the takedown-check reads', () => {
  it('reads slash records and both blacklists by miner, skipping a key that is not an address', async () => {
    const records = await fromPolkadot(stubApi({ multi: [], hashes: [] }), quiet).minerRecords();
    assert.deepEqual([...records.keys()].sort(), [M1, M2].sort());
    assert.deepEqual(records.get(M1), {
      slashes: [
        { amount: flop('12.5'), block: 650_000, blacklisted: true },
        { amount: 0n, block: 651_000, blacklisted: false },
      ],
      blacklistedBy: ['flopPoui'],
    });
    assert.deepEqual(records.get(M2), { slashes: [], blacklistedBy: ['flopPoui', 'minerSlashing'] });
  });

  it('adds selfStake and sponsored stake, reading a missing miners entry as 0', async () => {
    const stakes = await fromPolkadot(stubApi({ multi: [], hashes: [] }), quiet).minerStakes([M1, M2]);
    assert.deepEqual(stakes, new Map([[M1, flop('35100')], [M2, 0n]]));
  });

  it('reads sponsor positions by miner with their status, principal and what is left', async () => {
    const positions = await fromPolkadot(stubApi({ multi: [], hashes: [] }), quiet).sponsorPositions([M1, M2]);
    assert.deepEqual(positions.get(M1), [
      { id: '12', status: 'Active', amount: flop('50'), remaining: flop('50') },
      { id: '3', status: 'Slashed', amount: flop('1000'), remaining: flop('400') },
    ]);
    assert.deepEqual(positions.get(M2), []);
  });

  it("reads each agent's identities by id (an id with no record left out) and its voucher account status", async () => {
    const calls: Calls = { multi: [], hashes: [] };
    const standings = await fromPolkadot(stubApi(calls), quiet).agentStandings([A1, A2], ASSET);
    assert.deepEqual(standings.get(A1), { identities: { [ID1]: 'Revoked' }, voucher: 'Frozen' });
    assert.deepEqual(standings.get(A2), { identities: {}, voucher: 'none' });
    assert.deepEqual(calls.multi.find((c) => c.item === 'assets.account')?.keys, [[ASSET, A1], [ASSET, A2]], 'a double-map key per agent');
  });

  it('reads the plain slash counters', async () => {
    const counters = await fromPolkadot(stubApi({ multi: [], hashes: [] }), quiet).slashCounters();
    assert.deepEqual(counters, { pouiTotalMinersSlashed: 2, pouiLastSlashBlock: 700_000, minerSlashingTotalMinersSlashed: 3 });
  });

  it('reads the flopPoui.MinerSlashed events of one block, with the miner and slash percentage', async () => {
    const calls: Calls = { multi: [], hashes: [] };
    const events = await fromPolkadot(stubApi(calls), quiet).pouiSlashEvents(700_000);
    assert.deepEqual(events, [{ miner: M1, percentage: 50 }]);
    assert.deepEqual(calls.hashes, [700_000]);
  });

  it('asks multi 256 keys at a time and keeps the order of the answers', async () => {
    const calls: Calls = { multi: [], hashes: [] };
    const many: Address[] = Array.from({ length: 600 }, (_, i) => encodeAddress(new Uint8Array(32).fill(0).map((_, j) => (j < 2 ? (i >> (8 * j)) & 255 : 40)), 42));
    many[599] = M1;
    const stakes = await fromPolkadot(stubApi(calls), quiet).minerStakes(many);
    assert.deepEqual(calls.multi.filter((c) => c.item === 'miners').map((c) => c.keys.length), [256, 256, 88]);
    assert.deepEqual([...stakes.keys()], many);
    assert.equal(stakes.get(M1), flop('35100'));
  });
});

describe('retry: riding out a chain RPC that drops for a few minutes', () => {
  const dropped = (): Error => new Error('disconnected from wss://testnet.flop.network: 1006:: Abnormal Closure');

  it('keeps trying for several minutes, waiting longer each time, and returns the first answer', async () => {
    const waits: number[] = [];
    const lines: string[] = [];
    let calls = 0;
    const answer = await retry(
      'holders page',
      async () => {
        calls += 1;
        if (calls <= RETRY_WAITS_MS.length) throw dropped();
        return 'page';
      },
      (m) => lines.push(m),
      async (ms) => {
        waits.push(ms);
      },
    );
    assert.equal(answer, 'page');
    assert.deepEqual(waits, [...RETRY_WAITS_MS]);
    assert.ok(waits.reduce((a, b) => a + b, 0) >= 5 * 60_000, 'at least 5 minutes in all');
    assert.equal(lines.length, RETRY_WAITS_MS.length);
    assert.match(lines[0]!, /^chain: holders page failed \(attempt 1\): disconnected/);
  });

  it('gives up with the last error once every wait is used', async () => {
    let calls = 0;
    await assert.rejects(
      retry(
        'header',
        async () => {
          calls += 1;
          throw dropped();
        },
        () => {},
        async () => {},
      ),
      /Abnormal Closure/,
    );
    assert.equal(calls, RETRY_WAITS_MS.length + 1);
  });
});
