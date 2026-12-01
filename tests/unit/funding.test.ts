import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fundingFor, paidMinersFrom, type Funding } from '../../src/analysis/funding.ts';
import { loadRules } from '../../src/config.ts';
import { decodeFixture, type Fixture } from '../../src/explorer/fixture.ts';
import type { Address, Channel, Rules, Transfer } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';

const RULES_PATH = fileURLToPath(new URL('../../config/rules.yaml', import.meta.url));
const FAUCET = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';
const SPONSOR = '5HiY9VZSx9N8kYmj7GDCsrzERUjKJYErJpGJGyxwDqBvk5id';

const HONEST = '5C56EFzpbb9gFBrqsLYoDRtcigSbE26fBqPaS1qQvjddWBvD';

/** Appendix A of docs/design.md: the five top agents, their vouchers on 1 Dec, and the miner each is paired with. */
const AGENTS = [
  { address: '5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1', vouchers: '3121.1', miner: '5HbvZYmEpNZdiJ35vBj7kVGAMqFBMry28sLfY5sUSrXk3P8A' },
  { address: '5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW', vouchers: '2603.1', miner: '5Fhi3fj1h4fhfLf9NTu3iesAi79F94QCRwBXASb7EdufLeop' },
  { address: '5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK', vouchers: '1777.9', miner: '5EvoKKox6oHfSaJmzNFsgGXnSvYL7c1HBiswinxZ4gZpY1ja' },
  { address: '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY', vouchers: '1195.6', miner: '5GNefLSSb6QjrH2BnV5rcB3Whib2eiQPmqHga7mqzUdotymq' },
  { address: '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp', vouchers: '596.6', miner: '5Fj8rM47Et2inbumzi5hJPgx59nzypj6mhTqJfybZTNgLA3f' },
];

/** Carry at block 448896 (planck), read from the chain's state on 2026-12-01. */
const CARRY_AT_ACTIVATION: Record<Address, bigint> = {
  '5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1': 124_981_148_321_871_456_230n,
  '5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW': 133_675_018_192_220_379_820n,
  '5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK': 134_487_147_890_935_796_704n,
  '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY': 120_805_300_081_585_658_650n,
  '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp': 129_663_640_442_756_806_028n,
};

// Ordinary wallets for the synthetic cases.
const AGENT = '5DSAUbBj1tz67vab5T9C355ZAyQh3vgZ59WS1kWWw3hNwtDr';
const WALLET_A = '5Df3aJ1SfM5VGtNLxDx2AiBNqcYP5vetqZ4H8hWf6ka6CqPh';
const WALLET_B = '5FjKsAMovWpVPFkbqX7sErhxfdhmc1owPuWbGn3Xg7H6Tcie';
const WALLET_C = '5G6Qz4c9mBRdHQnUehqSVXPt3a1NkLDBGhXEizWc83n4zpho';
const WALLET_D = '5Fq5jmD4NVBfVtxwpDtpfsWYLpee7Ww2oJBnVpqRXxKu6hC3';

const NONE = new Set<Address>();
const HOUR = 3_600_000;

function load(address: Address): Fixture {
  return decodeFixture(readFileSync(new URL(`../fixtures/${address}.json`, import.meta.url), 'utf8'));
}

describe('fundingFor', () => {
  let rules: Rules;
  let A: number;
  let n = 0;

  before(() => {
    rules = loadRules(RULES_PATH);
    A = Date.parse(rules.activation.at);
  });

  /** One transfer of `flop` FLOP, with a fresh id. */
  function tx(from: Address, to: Address, flop: string, at: number): Transfer {
    n += 1;
    return { id: `t${n}`, from, to, amount: parseFlop(flop), at };
  }

  function funding(
    vouchers: string,
    carry: string,
    transfers: Transfer[],
    sets: { paid?: Address[]; validators?: Address[]; sponsored?: Address[] } = {},
    address: Address = AGENT,
  ): Funding {
    return fundingFor(
      address,
      parseFlop(vouchers),
      parseFlop(carry),
      transfers,
      new Set(sets.paid ?? []),
      new Set(sets.validators ?? []),
      rules,
      sets.sponsored === undefined ? undefined : new Set(sets.sponsored),
    );
  }

  describe('recorded fixtures', () => {
    it('explains the honest wallet completely: its 10 FLOP carry came from the faucet', () => {
      const fixture = load(HONEST);
      const f = fundingFor(HONEST, parseFlop('19.96'), parseFlop('10'), fixture.transfers, paidMinersFrom(fixture.channels), NONE, rules);
      assert.equal(f.vouchers, parseFlop('19.96'));
      assert.equal(f.carry, parseFlop('10'));
      assert.equal(f.faucetBefore, parseFlop('10'));
      assert.equal(f.carryOther, 0n);
      assert.equal(f.faucetSince, parseFlop('10'));
      assert.equal(f.unexplained, 0n);
      assert.deepEqual(f.sources, []);
    });

    it('leaves the top agent with a large unexplained part, first source its paired miner', () => {
      const top = AGENTS[0]!;
      const fixture = load(top.address);
      const paid = paidMinersFrom(fixture.channels);
      const f = fundingFor(top.address, parseFlop(top.vouchers), CARRY_AT_ACTIVATION[top.address] ?? 0n, fixture.transfers, paid, NONE, rules);
      assert.ok(f.unexplained > parseFlop('2000'), `unexplained ${f.unexplained}`);
      // The faucet sent 10 FLOP before activation; the rest of the carry is covered by what others sent.
      assert.equal(f.faucetBefore, parseFlop('10'));
      assert.equal(f.carryOther, f.carry - f.faucetBefore);
      assert.equal(f.unexplained, f.vouchers - f.faucetBefore - f.faucetSince);
      assert.equal(f.sources[0]?.from, top.miner);
      assert.equal(f.sources[0]?.kind, 'miner-paid');
      assert.ok(paid.has(top.miner));
    });

    for (const agent of AGENTS) {
      it(`${agent.address.slice(0, 6)}: the paired miner is its largest source and most of its vouchers are unexplained`, () => {
        const fixture = load(agent.address);
        const f = fundingFor(
          agent.address,
          parseFlop(agent.vouchers),
          CARRY_AT_ACTIVATION[agent.address] ?? 0n,
          fixture.transfers,
          paidMinersFrom(fixture.channels),
          NONE,
          rules,
        );
        assert.equal(f.sources[0]?.kind, 'miner-paid');
        assert.equal(f.sources[0]?.from, agent.miner);
        assert.ok(f.unexplained > parseFlop(agent.vouchers) / 2n, `unexplained ${f.unexplained} of ${agent.vouchers}`);
        assert.ok(f.unexplained <= f.vouchers);
      });
    }

    it('lists sources largest first, with no system sender among them', () => {
      const top = AGENTS[0]!;
      const f = fundingFor(top.address, parseFlop(top.vouchers), 0n, load(top.address).transfers, NONE, NONE, rules);
      assert.ok(f.sources.length > 1);
      for (let i = 1; i < f.sources.length; i++) assert.ok(f.sources[i - 1]!.amount >= f.sources[i]!.amount);
      assert.ok(f.sources.every((s) => s.from !== FAUCET));
    });
  });

  describe('starting balance', () => {
    it('explains a carry that the faucet paid before activation', () => {
      // Carry 5 is the 5 FLOP the faucet sent; 10 more since activation; 5 + 10 = 15 covers 12 vouchers.
      const f = funding('12', '5', [tx(FAUCET, AGENT, '5', A - HOUR), tx(FAUCET, AGENT, '10', A + HOUR)]);
      assert.equal(f.faucetBefore, parseFlop('5'));
      assert.equal(f.faucetSince, parseFlop('10'));
      assert.equal(f.carryOther, 0n);
      assert.equal(f.unexplained, 0n);
    });

    it('counts the part of the carry that other wallets sent and the faucet cannot cover', () => {
      // The faucet covers 10 of the 100 carry; another wallet sent 95 before activation, so carryOther is
      // min(95, 100 - 10) = 90 and 10 of the carry stays explained. Unexplained: 115 - 10 - 10 (faucet since) = 95.
      const f = funding('115', '100', [
        tx(FAUCET, AGENT, '10', A - 2 * HOUR),
        tx(WALLET_A, AGENT, '95', A - HOUR),
        tx(FAUCET, AGENT, '10', A + HOUR),
      ]);
      assert.equal(f.faucetBefore, parseFlop('10'));
      assert.equal(f.carryOther, parseFlop('90'));
      assert.equal(f.faucetSince, parseFlop('10'));
      assert.equal(f.unexplained, parseFlop('95'));
    });

    it('gives unexplained 85 for the same wallet at 105 vouchers', () => {
      const f = funding('105', '100', [
        tx(FAUCET, AGENT, '10', A - 2 * HOUR),
        tx(WALLET_A, AGENT, '95', A - HOUR),
        tx(FAUCET, AGENT, '10', A + HOUR),
      ]);
      assert.equal(f.carryOther, parseFlop('90'));
      assert.equal(f.unexplained, parseFlop('85'));
    });

    it('keeps a carry of unknown origin explained: no recorded inflow before activation, no carryOther', () => {
      const f = funding('100', '100', [tx(FAUCET, AGENT, '10', A + HOUR)]);
      assert.equal(f.carryOther, 0n);
      assert.equal(f.faucetBefore, 0n);
      assert.equal(f.unexplained, 0n); // 100 - 100 - 10 < 0
      const more = funding('130', '100', [tx(FAUCET, AGENT, '10', A + HOUR)]);
      assert.equal(more.carryOther, 0n);
      assert.equal(more.unexplained, parseFlop('20'));
    });

    it('caps carryOther at what other wallets sent', () => {
      // carry 100, faucet 10: the faucet leaves 90, but only 30 came from an identified wallet.
      const f = funding('150', '100', [tx(FAUCET, AGENT, '10', A - HOUR), tx(WALLET_A, AGENT, '30', A - HOUR)]);
      assert.equal(f.carryOther, parseFlop('30'));
      assert.equal(f.unexplained, parseFlop('80')); // 150 - (100 - 30) - 0
    });

    it('is zero when the faucet alone covers the carry, however much other wallets sent', () => {
      const f = funding('10', '8', [tx(FAUCET, AGENT, '10', A - HOUR), tx(WALLET_A, AGENT, '50', A - HOUR)]);
      assert.equal(f.carryOther, 0n);
    });

    it('sums several faucet grants before activation', () => {
      const f = funding('0', '20', [tx(FAUCET, AGENT, '10', A - 30 * HOUR), tx(FAUCET, AGENT, '10', A - 5 * HOUR)]);
      assert.equal(f.faucetBefore, parseFlop('20'));
      assert.equal(f.carryOther, 0n);
    });

    it('never goes below zero when the explained amounts exceed the vouchers', () => {
      const f = funding('1', '50', [tx(FAUCET, AGENT, '10', A + HOUR)]);
      assert.equal(f.unexplained, 0n);
    });

    it('keeps planck precision', () => {
      const f = funding('0.000000000000000003', '0', []);
      assert.equal(f.unexplained, 3n);
    });
  });

  describe('which transfers count', () => {
    it('splits faucet grants at the activation time: before is earlier, at activation is since', () => {
      const f = funding('0', '0', [tx(FAUCET, AGENT, '1', A - 1), tx(FAUCET, AGENT, '10', A), tx(FAUCET, AGENT, '10', A + 1)]);
      assert.equal(f.faucetBefore, parseFlop('1'));
      assert.equal(f.faucetSince, parseFlop('20'));
    });

    it('puts a non-faucet transfer at the activation time after activation', () => {
      const f = funding('0', '100', [tx(WALLET_A, AGENT, '40', A - 1), tx(WALLET_A, AGENT, '7', A)]);
      assert.deepEqual(
        f.sources.map((s) => [s.amount, s.before]),
        [
          [parseFlop('40'), true],
          [parseFlop('7'), false],
        ],
      );
      assert.equal(f.carryOther, parseFlop('40')); // only the transfer before activation can explain carry
    });

    it('ignores transfers that are not to the wallet, and its own outflows', () => {
      const f = funding('50', '0', [
        tx(AGENT, WALLET_A, '5', A + HOUR),
        tx(WALLET_A, WALLET_B, '9', A + HOUR),
        tx(FAUCET, WALLET_B, '10', A + HOUR),
      ]);
      assert.deepEqual(f.sources, []);
      assert.equal(f.faucetSince, 0n);
      assert.equal(f.unexplained, parseFlop('50'));
    });

    it('ignores a transfer from the wallet to itself', () => {
      const f = funding('10', '0', [tx(AGENT, AGENT, '30', A - HOUR), tx(AGENT, AGENT, '30', A + HOUR)]);
      assert.deepEqual(f.sources, []);
      assert.equal(f.carryOther, 0n);
      assert.equal(f.unexplained, parseFlop('10'));
    });

    it('ignores every system sender other than the faucet: not a source, not a starting balance', () => {
      const f = funding('40', '30', [
        tx(SPONSOR, AGENT, '25', A - HOUR),
        tx(SPONSOR, AGENT, '25', A + HOUR),
        tx(FAUCET, AGENT, '10', A - HOUR),
      ]);
      assert.deepEqual(f.sources, []);
      assert.equal(f.carryOther, 0n);
      assert.equal(f.faucetSince, 0n);
      assert.equal(f.unexplained, parseFlop('10')); // 40 - 30
    });

    it('treats every system account in the rules as a system sender', () => {
      const extra = '5GGckrcCjef7yMrYc8B3mJfq897e3iJdeebD9yjRjyUf2tb4';
      const withExtra: Rules = { ...rules, systemAccounts: [...rules.systemAccounts, { address: extra, label: 'miner sponsor' }] };
      const transfers = [tx(extra, AGENT, '12', A - HOUR), tx(WALLET_A, AGENT, '3', A - HOUR)];
      const f = fundingFor(AGENT, 0n, parseFlop('50'), transfers, NONE, NONE, withExtra);
      assert.deepEqual(f.sources.map((s) => s.from), [WALLET_A]);
      assert.equal(f.carryOther, parseFlop('3'));
      assert.equal(fundingFor(AGENT, 0n, parseFlop('50'), transfers, NONE, NONE, rules).sources.length, 2);
    });

    it('does not mutate its inputs', () => {
      const transfers = [tx(WALLET_A, AGENT, '1', A + HOUR), tx(WALLET_B, AGENT, '5', A + HOUR), tx(FAUCET, AGENT, '10', A + HOUR)];
      const copy = structuredClone(transfers);
      const paid = new Set([WALLET_A]);
      funding('10', '0', transfers);
      fundingFor(AGENT, 10n, 0n, transfers, paid, NONE, rules);
      assert.deepEqual(transfers, copy);
      assert.deepEqual([...paid], [WALLET_A]);
    });
  });

  describe('sources', () => {
    it('groups by sender and by before/since, largest first', () => {
      const f = funding('0', '0', [
        tx(WALLET_A, AGENT, '5', A - 2 * HOUR),
        tx(WALLET_A, AGENT, '7', A - HOUR),
        tx(WALLET_A, AGENT, '30', A + HOUR),
        tx(WALLET_B, AGENT, '20', A + HOUR),
        tx(WALLET_B, AGENT, '1', A + 2 * HOUR),
      ]);
      assert.deepEqual(
        f.sources.map((s) => ({ from: s.from, amount: s.amount, before: s.before })),
        [
          { from: WALLET_A, amount: parseFlop('30'), before: false },
          { from: WALLET_B, amount: parseFlop('21'), before: false },
          { from: WALLET_A, amount: parseFlop('12'), before: true },
        ],
      );
    });

    it('breaks ties by address, then puts the since-activation row first', () => {
      const [first, second] = [WALLET_A, WALLET_B].sort();
      const f = funding('0', '0', [
        tx(second!, AGENT, '4', A + HOUR),
        tx(first!, AGENT, '4', A + HOUR),
        tx(first!, AGENT, '4', A - HOUR),
        tx(second!, AGENT, '9', A - HOUR),
      ]);
      assert.deepEqual(
        f.sources.map((s) => [s.from, s.before]),
        [
          [second, true],
          [first, false],
          [first, true],
          [second, false],
        ],
      );
    });

    it('gives the same answer whatever order the transfers come in', () => {
      const transfers = [
        tx(WALLET_A, AGENT, '4', A + HOUR),
        tx(WALLET_B, AGENT, '4', A + HOUR),
        tx(WALLET_C, AGENT, '4', A - HOUR),
        tx(WALLET_A, AGENT, '4', A - HOUR),
        tx(FAUCET, AGENT, '10', A + HOUR),
      ];
      assert.deepEqual(funding('9', '4', transfers), funding('9', '4', [...transfers].reverse()));
    });

    it('classes a sender: miner-paid, then miner, then validator, then wallet', () => {
      const transfers = [
        tx(WALLET_A, AGENT, '4', A + HOUR),
        tx(WALLET_B, AGENT, '3', A + HOUR),
        tx(WALLET_C, AGENT, '2', A + HOUR),
        tx(WALLET_D, AGENT, '1', A + HOUR),
      ];
      // WALLET_A is in all three sets, WALLET_B in two, WALLET_C in one, WALLET_D in none.
      const f = funding('0', '0', transfers, {
        paid: [WALLET_A],
        sponsored: [WALLET_A, WALLET_B],
        validators: [WALLET_A, WALLET_B, WALLET_C],
      });
      assert.deepEqual(
        f.sources.map((s) => s.kind),
        ['miner-paid', 'miner', 'validator', 'wallet'],
      );
    });

    it('treats a missing sponsoredMiners set as none', () => {
      const f = funding('0', '0', [tx(WALLET_A, AGENT, '1', A + HOUR)]);
      assert.equal(f.sources[0]?.kind, 'wallet');
    });

    it('classes the same sender the same way before and after activation', () => {
      const f = funding('0', '0', [tx(WALLET_A, AGENT, '1', A - HOUR), tx(WALLET_A, AGENT, '2', A + HOUR)], { paid: [WALLET_A] });
      assert.deepEqual(f.sources.map((s) => s.kind), ['miner-paid', 'miner-paid']);
    });
  });
});

describe('paidMinersFrom', () => {
  function channel(miner: Address, status: string, escrow: bigint): Channel {
    return { id: `${miner}-${status}-${escrow}`, agent: 'agent', miner, escrow, minerPaid: 0n, status, openedAt: 0 };
  }

  it('lists the miners of settled channels that held at least one planck', () => {
    const paid = paidMinersFrom([
      channel('m1', 'settled', 1n),
      channel('m2', 'settled', parseFlop('5')),
      channel('m3', 'settled', 0n),
      channel('m4', 'timedout', parseFlop('5')),
      channel('m5', 'open', parseFlop('5')),
    ]);
    assert.deepEqual([...paid].sort(), ['m1', 'm2']);
  });

  it('counts a miner once however many channels it settled', () => {
    const paid = paidMinersFrom([channel('m1', 'settled', 1n), channel('m1', 'settled', 2n)]);
    assert.equal(paid.size, 1);
  });

  it('is empty for no channels', () => {
    assert.equal(paidMinersFrom([]).size, 0);
  });

  it('finds the paired miner of each recorded agent', () => {
    const fixture = decodeFixture(readFileSync(new URL(`../fixtures/${AGENTS[0]!.address}.json`, import.meta.url), 'utf8'));
    assert.ok(paidMinersFrom(fixture.channels).has(AGENTS[0]!.miner));
  });
});
