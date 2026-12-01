import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, it } from 'node:test';
import { decodeFixture, encodeFixture, filterTransfers, type Fixture } from '../../src/explorer/fixture.ts';

const AGENT = '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp';
const MINER = '5Fj8rM47Et2inbumzi5hJPgx59nzypj6mhTqJfybZTNgLA3f';
const OTHER = '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY';
const FAUCET = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';

const BIG = 41_324_715_480_570_564_291n; // above Number.MAX_SAFE_INTEGER

const sample: Fixture = {
  address: AGENT,
  transfers: [
    { id: '0xaa', from: MINER, to: AGENT, amount: BIG, at: 1_796_100_616_000 },
    { id: '0xbb', from: AGENT, to: OTHER, amount: 0n, at: 1_796_101_851_000 },
  ],
  channels: [
    {
      id: '0xcc',
      agent: AGENT,
      miner: MINER,
      escrow: 59_000_000_000_000_000_000n,
      minerPaid: 50_150_000_000_000_000_000n,
      status: 'settled',
      openedAt: 1_796_100_325_000,
      settledAt: 1_796_100_457_000,
    },
    {
      id: '0xdd',
      agent: AGENT,
      miner: MINER,
      escrow: 5n,
      minerPaid: 0n,
      status: 'timedout',
      openedAt: 1_796_078_227_000,
    },
  ],
};

describe('fixture files', () => {
  it('write bigints as decimal strings and read them back exactly', () => {
    const text = encodeFixture(sample);
    const raw = JSON.parse(text) as { transfers: { amount: unknown }[]; channels: { escrow: unknown; minerPaid: unknown }[] };
    assert.equal(raw.transfers[0]?.amount, '41324715480570564291');
    assert.equal(raw.channels[0]?.escrow, '59000000000000000000');
    assert.deepEqual(decodeFixture(text), sample);
  });

  it('keep an absent settledAt absent', () => {
    const back = decodeFixture(encodeFixture(sample));
    assert.ok(!('settledAt' in (back.channels[1] ?? {})));
  });

  it('round-trip an empty fixture', () => {
    const empty: Fixture = { address: AGENT, transfers: [], channels: [] };
    assert.deepEqual(decodeFixture(encodeFixture(empty)), empty);
  });

  it('put each transfer and channel on its own line, so diffs stay readable', () => {
    const lines = encodeFixture(sample).trimEnd().split('\n');
    assert.ok(lines.length >= 2 + 2 + 2, `got ${lines.length} lines`);
    assert.ok(lines.some((line) => line.includes('"0xaa"') && !line.includes('"0xbb"')));
  });

  it('reject text that is not a fixture', () => {
    assert.throws(() => decodeFixture('[]'), /fixture/i);
    assert.throws(() => decodeFixture('{"address":"nope","transfers":[],"channels":[]}'), /address/);
    assert.throws(
      () => decodeFixture(JSON.stringify({ address: AGENT, transfers: [{ id: 'x', from: AGENT, to: OTHER, amount: 1, at: 1 }], channels: [] })),
      /amount/,
    );
    assert.throws(
      () => decodeFixture(JSON.stringify({ address: AGENT, transfers: [{ id: 'x', from: AGENT, to: OTHER, amount: '-1', at: 1 }], channels: [] })),
      /amount/,
    );
    assert.throws(() => decodeFixture(JSON.stringify({ address: AGENT, transfers: [] })), /channels/);
  });
});

describe('filterTransfers', () => {
  const transfers = [
    { id: '1', from: MINER, to: AGENT, amount: 1n, at: 1 },
    { id: '2', from: AGENT, to: OTHER, amount: 1n, at: 2 },
    { id: '3', from: FAUCET, to: AGENT, amount: 1n, at: 3 },
    { id: '4', from: AGENT, to: AGENT, amount: 1n, at: 4 },
  ];

  it('keeps only transfers whose other party is in the keep set (a self-transfer always stays)', () => {
    assert.deepEqual(
      filterTransfers(AGENT, transfers, new Set([MINER, FAUCET])).map((t) => t.id),
      ['1', '3', '4'],
    );
  });

  it('keeps everything when there is no keep set', () => {
    assert.equal(filterTransfers(AGENT, transfers, undefined).length, 4);
  });
});

describe('recorded fixtures', () => {
  const dir = new URL('../fixtures/', import.meta.url);
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'));

  it('hold one file per address, each under 5 MB', () => {
    assert.ok(files.length >= 6, `expected at least the five agents and an honest wallet, found ${files.length}`);
    for (const name of files) {
      assert.ok(statSync(new URL(name, dir)).size < 5 * 1024 * 1024, `${name} is over 5 MB`);
    }
  });

  for (const name of files) {
    it(`${name} reads back, names its own address, and touches only its own address`, () => {
      const fixture = decodeFixture(readFileSync(new URL(name, dir), 'utf8'));
      assert.equal(name, `${fixture.address}.json`);
      assert.equal(new Set(fixture.transfers.map((t) => t.id)).size, fixture.transfers.length, 'duplicate transfer ids');
      for (const t of fixture.transfers) {
        assert.ok(t.from === fixture.address || t.to === fixture.address, `transfer ${t.id} does not touch ${fixture.address}`);
      }
      assert.equal(new Set(fixture.channels.map((c) => c.id)).size, fixture.channels.length, 'duplicate channel ids');
      for (const c of fixture.channels) assert.equal(c.agent, fixture.address);
    });
  }

  it('include the five agents and their miners from the design notes', () => {
    const present = new Set(files.map((name) => name.replace(/\.json$/, '')));
    const expected = [
      '5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1',
      '5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW',
      '5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK',
      '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY',
      '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp',
    ];
    for (const agent of expected) {
      assert.ok(present.has(agent), `missing fixture for agent ${agent}`);
      const fixture = decodeFixture(readFileSync(new URL(`${agent}.json`, dir), 'utf8'));
      assert.ok(fixture.channels.length > 0, `${agent} has no channels`);
      for (const miner of new Set(fixture.channels.map((c) => c.miner))) {
        assert.ok(present.has(miner), `missing fixture for the miner ${miner} of ${agent}`);
      }
    }
  });

  it('include an honest wallet whose only inbound transfers are from the faucet', () => {
    const honest = decodeFixture(
      readFileSync(new URL('5C56EFzpbb9gFBrqsLYoDRtcigSbE26fBqPaS1qQvjddWBvD.json', dir), 'utf8'),
    );
    const inbound = honest.transfers.filter((t) => t.to === honest.address);
    assert.ok(inbound.length >= 2);
    for (const t of inbound) assert.equal(t.from, FAUCET);
  });
});
