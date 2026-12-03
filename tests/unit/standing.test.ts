import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeAddress } from '@polkadot/util-crypto';
import type { MinerStanding, SlashCounters, Standing } from '../../src/analysis/takedowns.ts';
import type { IndexerApi, MinerRecords, SponsorPositionState } from '../../src/indexer/chain.ts';
import { readStanding } from '../../src/indexer/standing.ts';
import type { Address } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';

const flop = parseFlop;
const M1 = encodeAddress(new Uint8Array(32).fill(21), 42);
const M2 = encodeAddress(new Uint8Array(32).fill(22), 42);
const OTHER = encodeAddress(new Uint8Array(32).fill(23), 42);
const ASSET = `0x${'9e'.repeat(32)}`;

const counters = (overrides: Partial<SlashCounters> = {}): SlashCounters => ({
  pouiTotalMinersSlashed: 0,
  pouiLastSlashBlock: 0,
  minerSlashingTotalMinersSlashed: 0,
  ...overrides,
});

interface Fake {
  records?: Map<Address, MinerRecords>;
  positions?: Map<Address, SponsorPositionState[]>;
  counters?: SlashCounters;
  /** flopPoui.MinerSlashed events by block. */
  events?: Map<number, { miner: Address; percentage: number }[]>;
  eventsFail?: boolean;
  blocksRead?: number[];
}

type StandingApi = Parameters<typeof readStanding>[0];

function fakeApi(fake: Fake = {}): StandingApi {
  return {
    minerRecords: async () => fake.records ?? new Map(),
    minerStakes: async (miners: Address[]) => new Map(miners.map((m) => [m, flop('1000')])),
    sponsorPositions: async (miners: Address[]) => new Map(miners.map((m) => [m, fake.positions?.get(m) ?? []])),
    agentStandings: async (agents: Address[]) => new Map(agents.map((a) => [a, { identities: {}, voucher: 'Liquid' }])),
    slashCounters: async () => fake.counters ?? counters(),
    pouiSlashEvents: async (block: number) => {
      fake.blocksRead?.push(block);
      if (fake.eventsFail === true) throw new Error('Unable to decode Vec<EventRecord>');
      return fake.events?.get(block) ?? [];
    },
  } satisfies Pick<IndexerApi, keyof StandingApi>;
}

const previousWith = (c: SlashCounters | undefined, miners: Record<Address, Partial<MinerStanding>> = {}): Standing => ({
  miners: new Map(
    Object.entries(miners).map(([m, o]) => [
      m,
      { stake: flop('1000'), slashes: 0, lastSlashBlock: 0, slashed: 0n, blacklistedBy: [], sponsorSlashed: {}, pouiSlashes: [], ...o },
    ]),
  ),
  agents: new Map(),
  ...(c === undefined ? {} : { counters: c }),
});

describe('readStanding: sponsor positions', () => {
  it('keeps the Slashed positions of each miner, by id, and leaves the others out', async () => {
    const positions = new Map([
      [
        M1,
        [
          { id: '7', status: 'Slashed', amount: flop('1000'), remaining: flop('400') },
          { id: '8', status: 'Active', amount: flop('50'), remaining: flop('50') },
          { id: '9', status: 'Unbonding', amount: flop('50'), remaining: flop('10') },
        ],
      ],
    ]);
    const standing = await readStanding(fakeApi({ positions }), [M1, M2], [], ASSET, undefined, () => {});
    assert.deepEqual(standing.miners.get(M1)!.sponsorSlashed, { '7': { amount: flop('1000'), remaining: flop('400') } });
    assert.deepEqual(standing.miners.get(M2)!.sponsorSlashed, {});
  });
});

describe('readStanding: flopPoui slashes from the counters', () => {
  it('reads no block while lastSlashBlock is unchanged, and keeps the counters', async () => {
    const blocksRead: number[] = [];
    const c = counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 1, minerSlashingTotalMinersSlashed: 2 });
    const standing = await readStanding(fakeApi({ counters: c, blocksRead }), [M1], [], ASSET, previousWith(c), () => {});
    assert.deepEqual(blocksRead, []);
    assert.deepEqual(standing.counters, c);
  });

  it('reads the one block lastSlashBlock names when it changes, and gives its slashes to the miners asked about', async () => {
    const blocksRead: number[] = [];
    const events = new Map([[700_000, [{ miner: M1, percentage: 50 }, { miner: OTHER, percentage: 10 }]]]);
    const c = counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 2 });
    const lines: string[] = [];
    const standing = await readStanding(fakeApi({ counters: c, events, blocksRead }), [M1, M2], [], ASSET, previousWith(counters()), (m) => lines.push(m));
    assert.deepEqual(blocksRead, [700_000]);
    assert.deepEqual(standing.miners.get(M1)!.pouiSlashes, [{ block: 700_000, percentage: 50 }]);
    assert.deepEqual(standing.miners.get(M2)!.pouiSlashes, []);
    assert.equal(standing.miners.get(OTHER), undefined, 'a miner not asked about is ignored');
    assert.deepEqual(standing.counters, c);
    assert.deepEqual(lines, [], 'both slashes since the last run are in the block');
  });

  it('keeps the flopPoui slashes found on earlier runs', async () => {
    const before = previousWith(counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 1 }), { [M1]: { pouiSlashes: [{ block: 700_000, percentage: 50 }] } });
    const standing = await readStanding(fakeApi({ counters: counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 1 }) }), [M1], [], ASSET, before, () => {});
    assert.deepEqual(standing.miners.get(M1)!.pouiSlashes, [{ block: 700_000, percentage: 50 }]);
  });

  it('logs the slashes since the last run that the block does not account for, and raises nothing from them', async () => {
    const events = new Map([[700_000, [{ miner: M1, percentage: 50 }]]]);
    const lines: string[] = [];
    const standing = await readStanding(
      fakeApi({ counters: counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 4 }), events }),
      [M2],
      [],
      ASSET,
      previousWith(counters({ pouiTotalMinersSlashed: 1 })),
      (m) => lines.push(m),
    );
    assert.deepEqual(lines, ['takedowns: 2 flopPoui slashes since the last run could not be attributed to a miner']);
    assert.deepEqual(standing.miners.get(M2)!.pouiSlashes, []);
  });

  it('reads the block on a first run when lastSlashBlock is set, and logs nothing about counts it cannot compare', async () => {
    const blocksRead: number[] = [];
    const lines: string[] = [];
    const events = new Map([[700_000, [{ miner: M1, percentage: 50 }]]]);
    const c = counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 3 });
    const standing = await readStanding(fakeApi({ counters: c, events, blocksRead }), [M1], [], ASSET, undefined, (m) => lines.push(m));
    assert.deepEqual(blocksRead, [700_000]);
    assert.deepEqual(standing.miners.get(M1)!.pouiSlashes, [{ block: 700_000, percentage: 50 }]);
    assert.deepEqual(lines, []);
    // With no slash yet (block 0) there is nothing to read.
    const none: number[] = [];
    await readStanding(fakeApi({ blocksRead: none }), [M1], [], ASSET, undefined, () => {});
    assert.deepEqual(none, []);
  });

  it('fails softly when the block cannot be read: logs it, keeps the earlier counters so the next run reads it again, and reads the rest', async () => {
    const lines: string[] = [];
    const earlier = counters({ pouiLastSlashBlock: 690_000, pouiTotalMinersSlashed: 1 });
    const records = new Map([[M1, { slashes: [{ amount: flop('3'), block: 700_001, blacklisted: false }], blacklistedBy: [] }]]);
    const standing = await readStanding(
      fakeApi({ counters: counters({ pouiLastSlashBlock: 700_000, pouiTotalMinersSlashed: 2 }), eventsFail: true, records }),
      [M1],
      [],
      ASSET,
      previousWith(earlier),
      (m) => lines.push(m),
    );
    assert.deepEqual(standing.counters, earlier);
    assert.equal(standing.miners.get(M1)!.slashes, 1, 'the other reads still count');
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^takedowns: cannot read the flopPoui slashes in block 700000, so it is read again on the next run: Unable to decode/);
    // With no earlier counters there are none to keep.
    const first = await readStanding(fakeApi({ counters: counters({ pouiLastSlashBlock: 700_000 }), eventsFail: true }), [M1], [], ASSET, undefined, () => {});
    assert.equal(first.counters, undefined);
  });
});
