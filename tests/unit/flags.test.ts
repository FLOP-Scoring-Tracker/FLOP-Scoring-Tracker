import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import {
  advanceFlags,
  backfillSince,
  classify,
  clearedOnAppeal,
  inheritGroupFlags,
  type FlagRecord,
} from '../../src/analysis/flags.ts';
import { estimateAt } from '../../src/analysis/estimate.ts';
import { fundingFor, paidMinersFrom, type Funding, type FundingSource } from '../../src/analysis/funding.ts';
import { buildGroups, type Group } from '../../src/analysis/groups.ts';
import { findLoops, type Loop } from '../../src/analysis/loops.ts';
import type { Address, AppealDecision, Channel, Colour, Rules, Transfer } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';
import { AGENTS, CARRY_AT_ACTIVATION, HONEST, fixtureWorld, load, rules as loadTestRules } from '../helpers/world.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const AMBER_REASON = "Holds more vouchers than the faucet allows. Here's where the extra FLOP came from.";
const RED_REASON = 'Likely acting against FLOP testnet scoring rules';
const GREY_REASON = 'Above the estimate, covered by its own faucet grants and starting balance.';
const UNCLEAR = 'rule unclear: miner- or validator-funded inference';

function wallet(n: number): Address {
  return `5Wallet${String(n).padStart(4, '0')}`;
}

const W = wallet(1);
const MINER = wallet(10);

function flop(text: string): bigint {
  return parseFlop(text);
}

/** JSON of anything, with bigints as decimal strings, to compare a value before and after a call. */
function snapshot(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

/** A funding that explains all but `unexplained` FLOP of the vouchers. */
function funding(unexplained: string, sources: FundingSource[] = []): Funding {
  return {
    vouchers: flop('100'),
    carry: 0n,
    faucetBefore: 0n,
    carryOther: 0n,
    faucetSince: 0n,
    unexplained: flop(unexplained),
    sources,
  };
}

function source(kind: FundingSource['kind'], amount = '50', from: Address = wallet(30)): FundingSource {
  return { from, amount: flop(amount), kind, before: false };
}

describe('classify', () => {
  let rules: Rules;
  let ACT: number;

  before(() => {
    rules = loadTestRules();
    ACT = Date.parse(rules.activation.at);
  });

  function loop(miner: Address = MINER, returned = '10'): Loop {
    const at = ACT + HOUR;
    return { miner, paid: flop('20'), returned: flop(returned), returnedBefore: 0n, firstReturnAt: at, reachedDustAt: at, transfers: [] };
  }

  const estimate = flop('36');

  it('is none at or under the estimate, whatever it is funded by and whatever loops it has', () => {
    for (const vouchers of ['0', '20', '36']) {
      const result = classify(flop(vouchers), estimate, funding('15', [source('miner-paid')]), [loop()], rules);
      assert.equal(result.colour, 'none', `${vouchers} vouchers`);
    }
  });

  it('is grey above the estimate when the wallet\'s own faucet funding covers it', () => {
    const result = classify(flop('50'), estimate, funding('0'), [], rules);
    assert.equal(result.colour, 'grey');
    assert.equal(result.reason, GREY_REASON);
  });

  it('is grey, never red, above the estimate with a loop but nothing unexplained', () => {
    assert.equal(classify(flop('50'), estimate, funding('0'), [loop()], rules).colour, 'grey');
  });

  it('is amber above the estimate with unexplained FLOP and no loop', () => {
    const result = classify(flop('50'), estimate, funding('14', [source('wallet')]), [], rules);
    assert.equal(result.colour, 'amber');
    assert.equal(result.reason, AMBER_REASON);
  });

  it('is amber one planck above the estimate with one planck unexplained', () => {
    const result = classify(estimate + 1n, estimate, { ...funding('0'), unexplained: 1n }, [], rules);
    assert.equal(result.colour, 'amber');
  });

  it('adds "rule unclear" to an amber that miners or validators funded and that has no loop', () => {
    for (const kind of ['miner', 'validator', 'miner-paid'] as const) {
      const result = classify(flop('50'), estimate, funding('14', [source('wallet'), source(kind, '3')]), [], rules);
      assert.equal(result.colour, 'amber', kind);
      assert.ok(result.reason.startsWith(AMBER_REASON), kind);
      assert.ok(result.reason.includes(UNCLEAR), kind);
    }
    const plain = classify(flop('50'), estimate, funding('14', [source('wallet')]), [], rules);
    assert.ok(!plain.reason.includes(UNCLEAR));
  });

  it('is red above the estimate with unexplained FLOP and any loop', () => {
    const result = classify(flop('50'), estimate, funding('14', [source('wallet')]), [loop(wallet(10), '2891')], rules);
    assert.equal(result.colour, 'red');
    assert.ok(result.reason.startsWith(RED_REASON));
    assert.ok(result.reason.includes('5Walle…'), 'names the miner, shortened');
    assert.ok(result.reason.includes('2,891.0 FLOP returned'), result.reason);
    assert.ok(!result.reason.includes(UNCLEAR));
  });

  it('writes a loop amount with one decimal and thousands separators, as the shared FLOP text does', () => {
    const wording = (returned: string) => classify(flop('50'), estimate, funding('14', [source('wallet')]), [loop(wallet(10), returned)], rules).reason;
    assert.ok(wording('0.4').includes(': 0.4 FLOP returned'), wording('0.4'));
    assert.ok(wording('12345.67').includes(': 12,345.6 FLOP returned'), wording('12345.67'));
  });

  it('is red whatever funded the unexplained FLOP, when a loop exists', () => {
    assert.equal(classify(flop('50'), estimate, funding('14', [source('validator')]), [loop()], rules).colour, 'red');
  });

  it('says how many miners when there is more than one loop', () => {
    const result = classify(flop('50'), estimate, funding('14'), [loop(wallet(10), '5'), loop(wallet(11), '2')], rules);
    assert.equal(result.colour, 'red');
    assert.ok(result.reason.startsWith(RED_REASON));
    assert.ok(result.reason.includes('2 miners'), result.reason);
  });

  describe('with loops found from transfers', () => {
    const FRIEND = wallet(40);

    function settledChannel(): Channel {
      return { id: 'c-honest', agent: W, miner: MINER, escrow: flop('50'), minerPaid: 0n, status: 'settled', openedAt: ACT, settledAt: ACT + HOUR };
    }

    function tx(from: Address, to: Address, amount: string, at: number): Transfer {
      return { id: `${from}-${to}-${at}`, from, to, amount: flop(amount), at };
    }

    function classified(transfers: Transfer[]): { colour: Colour; loops: number } {
      const loops = findLoops([W], [settledChannel()], transfers, rules);
      const f = fundingFor(W, flop('50'), 0n, transfers, paidMinersFrom([settledChannel()]), new Set(), rules);
      return { colour: classify(flop('50'), flop('36'), f, loops, rules).colour, loops: loops.length };
    }

    it('stays amber when a friend paid the wallet before the miner ever paid the friend', () => {
      // The friend funded the wallet (unexplained FLOP), and later happened to be paid by the same miner. Not a loop.
      assert.deepEqual(classified([tx(FRIEND, W, '40', ACT + HOUR), tx(MINER, FRIEND, '40', ACT + 2 * HOUR)]), { colour: 'amber', loops: 0 });
    });

    it('is red when the miner paid the friend first and the friend then paid the wallet', () => {
      assert.deepEqual(classified([tx(MINER, FRIEND, '40', ACT + HOUR), tx(FRIEND, W, '40', ACT + 2 * HOUR)]), { colour: 'red', loops: 1 });
    });
  });

  it('never uses the words the site avoids', () => {
    // Written in pieces so that a search of the repo for those words finds none of them, in this guard or elsewhere.
    const banned = new RegExp(['che' + 'at', 'fra' + 'ud', 'sc' + 'am'].join('|'), 'i');
    const reasons = [
      classify(flop('1'), estimate, funding('0'), [], rules).reason,
      classify(flop('50'), estimate, funding('0'), [], rules).reason,
      classify(flop('50'), estimate, funding('14', [source('miner')]), [], rules).reason,
      classify(flop('50'), estimate, funding('14'), [loop()], rules).reason,
    ];
    for (const reason of reasons) assert.doesNotMatch(reason, banned);
  });

  it('is pure: the same inputs give the same answer', () => {
    const f = funding('14', [source('wallet')]);
    assert.deepEqual(classify(flop('50'), estimate, f, [loop()], rules), classify(flop('50'), estimate, f, [loop()], rules));
  });
});

describe('inheritGroupFlags', () => {
  let rules: Rules;
  let n = 0;

  before(() => {
    rules = loadTestRules();
  });

  const G = 'g-test0001';
  const RED = wallet(1);
  const AMBER = wallet(2);
  const FEEDER = wallet(3);
  const OTHER = wallet(4);
  const HUB = wallet(40); // a non-agent intermediate

  function tx(from: Address, to: Address, amount: string): Transfer {
    n += 1;
    return { id: `t${String(n).padStart(4, '0')}`, from, to, amount: flop(amount), at: n };
  }

  /** A transfer of an amount in planck, to sit just under or exactly on `rules.links.minTransfer`. */
  function txp(from: Address, to: Address, amount: bigint): Transfer {
    return { ...tx(from, to, '0'), amount };
  }

  function group(agents: Address[], links: Transfer[], id = G): Group {
    return { id, agents: [...agents].sort(), miners: [], links };
  }

  type Own = Map<Address, { colour: Colour; reason: string }>;

  function ownOf(entries: [Address, Colour][]): Own {
    return new Map(entries.map(([address, colour]) => [address, { colour, reason: `own ${colour}` }]));
  }

  function fundings(entries: [Address, string][]): Map<Address, Funding> {
    return new Map(entries.map(([address, unexplained]) => [address, funding(unexplained)]));
  }

  const SENT_RED = `Sent FLOP to wallets in group ${G}, which is likely acting against FLOP testnet scoring rules.`;
  const SENT_AMBER = `Sent FLOP to wallets in group ${G}, which holds more vouchers than the faucet allows.`;
  const SPENT = `Received FLOP from wallets in group ${G} and spent it on inference.`;

  describe('members cleared on appeal', () => {
    it('gives the group no flag from a cleared member, so FLOP sent to it colours no one', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(FEEDER, RED, '6')])],
        fundings([[FEEDER, '0']]),
        rules,
        new Set([RED]),
      );
      assert.deepEqual(result.get(FEEDER), { colour: 'none', reason: 'own none', group: G, viaGroup: false });
      assert.deepEqual(result.get(RED), { colour: 'red', reason: 'own red', group: G, viaGroup: false }, 'it keeps its own colour, for advanceFlags to clear');
    });

    it('takes the group colour from the members still flagged', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [AMBER, 'amber'], [FEEDER, 'none']]),
        [group([RED, AMBER, FEEDER], [tx(FEEDER, AMBER, '6')])],
        fundings([[FEEDER, '0']]),
        rules,
        new Set([RED]),
      );
      assert.deepEqual(result.get(FEEDER), { colour: 'amber', reason: SENT_AMBER, group: G, viaGroup: true });
    });
  });

  describe('sent into the group', () => {
    it('makes a feeder below the estimate red, via group, when it sent 6 FLOP to a red member', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(FEEDER, RED, '6')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.deepEqual(result.get(FEEDER), { colour: 'red', reason: SENT_RED, group: G, viaGroup: true });
    });

    it('does so for a grey member too, and uses the amber wording for an amber group', () => {
      const result = inheritGroupFlags(
        ownOf([[AMBER, 'amber'], [FEEDER, 'grey']]),
        [group([AMBER, FEEDER], [tx(FEEDER, AMBER, '6')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.deepEqual(result.get(FEEDER), { colour: 'amber', reason: SENT_AMBER, group: G, viaGroup: true });
    });

    it('needs at least links.minTransfer, and counts what was sent to every flagged member together', () => {
      const min = rules.links.minTransfer;
      const half = min / 2n;
      const below = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [txp(FEEDER, RED, min - 1n)])],
        new Map(),
        rules,
      );
      assert.equal(below.get(FEEDER)?.colour, 'none');
      assert.equal(below.get(FEEDER)?.viaGroup, false);
      const together = inheritGroupFlags(
        ownOf([[RED, 'red'], [AMBER, 'amber'], [FEEDER, 'none']]),
        [group([RED, AMBER, FEEDER], [txp(FEEDER, RED, half), txp(FEEDER, AMBER, min - half)])],
        new Map(),
        rules,
      );
      assert.equal(together.get(FEEDER)?.colour, 'red', 'exactly the minimum, in two parts');
      const exact = inheritGroupFlags(ownOf([[RED, 'red'], [FEEDER, 'none']]), [group([RED, FEEDER], [txp(FEEDER, RED, min)])], new Map(), rules);
      assert.equal(exact.get(FEEDER)?.colour, 'red');
    });

    it('does not count FLOP sent to a member that is not flagged', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [OTHER, 'none'], [FEEDER, 'none']]),
        [group([RED, OTHER, FEEDER], [tx(FEEDER, OTHER, '6'), txp(RED, FEEDER, rules.links.minTransfer - 1n)])],
        new Map(),
        rules,
      );
      assert.equal(result.get(FEEDER)?.colour, 'none');
    });

    it('counts FLOP sent through one intermediate, as the smaller of the two legs', () => {
      const inGroup = (second: bigint): ReturnType<typeof inheritGroupFlags> =>
        inheritGroupFlags(
          ownOf([[RED, 'red'], [FEEDER, 'none']]),
          [group([RED, FEEDER], [tx(FEEDER, HUB, '6'), txp(HUB, RED, second)])],
          new Map(),
          rules,
        );
      assert.equal(inGroup(flop('3')).get(FEEDER)?.colour, 'red');
      assert.equal(inGroup(rules.links.minTransfer - 1n).get(FEEDER)?.colour, 'none');
      assert.equal(inGroup(flop('3')).get(HUB), undefined, 'the intermediate is not a member and gets no entry');
    });

    it('ignores what an intermediate got from other members when the legs are measured', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [OTHER, 'none'], [FEEDER, 'none']]),
        [group([RED, OTHER, FEEDER], [tx(OTHER, HUB, '9'), txp(FEEDER, HUB, rules.links.minTransfer - 1n), tx(HUB, RED, '9')])],
        new Map(),
        rules,
      );
      assert.equal(result.get(OTHER)?.colour, 'red');
      assert.equal(result.get(FEEDER)?.colour, 'none', 'its own leg is under the minimum');
    });

    it('counts nothing sent through an intermediate that passed it on to a flagged member before the member sent it anything', () => {
      const early = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(HUB, RED, '6'), tx(FEEDER, HUB, '6')])],
        new Map(),
        rules,
      );
      assert.equal(early.get(FEEDER)?.colour, 'none');
      assert.equal(early.get(FEEDER)?.viaGroup, false);
      const inOrder = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(FEEDER, HUB, '6'), tx(HUB, RED, '6')])],
        new Map(),
        rules,
      );
      assert.equal(inOrder.get(FEEDER)?.colour, 'red');
    });

    it('counts only the part of what an intermediate passed on that the member\'s earlier sends cover', () => {
      const min = rules.links.minTransfer;
      // The go-between paid the red member min - 1 before the member sent anything, and min - 1 after it sent min.
      // Added up that would be 2 x min - 2, enough; in order only min - 1 is covered, one planck short.
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [txp(HUB, RED, min - 1n), txp(FEEDER, HUB, min), txp(HUB, RED, min - 1n)])],
        new Map(),
        rules,
      );
      assert.equal(result.get(FEEDER)?.colour, 'none');
    });

    it('does not use a transfer the other way: being sent FLOP by a flagged member is not sending it', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(RED, FEEDER, '6')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.equal(result.get(FEEDER)?.colour, 'none');
      assert.equal(result.get(FEEDER)?.viaGroup, false);
    });
  });

  describe('received from the group', () => {
    it('makes a member that received 50 FLOP from a red member and has 40 unexplained red, via group', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(RED, FEEDER, '50')])],
        fundings([[FEEDER, '40']]),
        rules,
      );
      assert.deepEqual(result.get(FEEDER), { colour: 'red', reason: SPENT, group: G, viaGroup: true });
    });

    it('marks a member that received 5 FLOP and has nothing unexplained as linked, with no colour', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(RED, FEEDER, '5')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.deepEqual(result.get(FEEDER), {
        colour: 'none',
        reason: 'own none',
        group: G,
        viaGroup: false,
        linked: { group: G, received: flop('5') },
      });
    });

    it('leaves a member that only received FLOP none, even with no funding on record', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(RED, FEEDER, '50')])],
        new Map(),
        rules,
      );
      assert.equal(result.get(FEEDER)?.colour, 'none');
      assert.equal(result.get(FEEDER)?.viaGroup, false);
      assert.equal(result.get(FEEDER)?.linked?.received, flop('50'));
    });

    it('needs the smaller of what it received and what is unexplained to reach links.minTransfer', () => {
      const own = ownOf([[RED, 'red'], [FEEDER, 'none']]);
      const links = [tx(RED, FEEDER, '50')];
      const min = rules.links.minTransfer;
      const withUnexplained = (planck: bigint): Map<Address, Funding> => new Map([[FEEDER, { ...funding('0'), unexplained: planck }]]);
      const tiny = inheritGroupFlags(own, [group([RED, FEEDER], links)], withUnexplained(min - 1n), rules);
      assert.equal(tiny.get(FEEDER)?.colour, 'none', 'unexplained one planck under the minimum');
      assert.ok(tiny.get(FEEDER)?.linked);
      const exact = inheritGroupFlags(own, [group([RED, FEEDER], links)], withUnexplained(min), rules);
      assert.equal(exact.get(FEEDER)?.colour, 'red', 'unexplained exactly the minimum');
      const little = inheritGroupFlags(own, [group([RED, FEEDER], [txp(RED, FEEDER, min - 1n)])], fundings([[FEEDER, '40']]), rules);
      assert.equal(little.get(FEEDER)?.colour, 'none', 'received one planck under the minimum');
      assert.equal(little.get(FEEDER)?.linked, undefined, 'too little to be linked');
    });

    it('is never coloured for being tipped when its own funding covers its vouchers (anti-smear)', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'grey']]),
        [group([RED, FEEDER], [tx(RED, FEEDER, '500')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.equal(result.get(FEEDER)?.colour, 'grey');
      assert.equal(result.get(FEEDER)?.viaGroup, false);
      assert.deepEqual(result.get(FEEDER)?.linked, { group: G, received: flop('500') });
    });

    it('counts FLOP received through one intermediate, from flagged members only', () => {
      const own = ownOf([[RED, 'red'], [OTHER, 'none'], [FEEDER, 'none']]);
      const via = group([RED, OTHER, FEEDER], [tx(RED, HUB, '30'), tx(OTHER, HUB, '100'), tx(HUB, FEEDER, '60')]);
      const result = inheritGroupFlags(own, [via], fundings([[FEEDER, '40']]), rules);
      // The intermediate got 30 from the red member and 100 from an unflagged one: only the 30 counts.
      assert.equal(result.get(FEEDER)?.colour, 'red');
      assert.equal(result.get(FEEDER)?.reason, SPENT);
      const unspent = inheritGroupFlags(own, [via], fundings([[FEEDER, '0']]), rules);
      assert.deepEqual(unspent.get(FEEDER)?.linked, { group: G, received: flop('30') });
    });

    it('counts nothing received through an intermediate that paid the member before a flagged member paid the intermediate', () => {
      const own = ownOf([[RED, 'red'], [FEEDER, 'none']]);
      const early = inheritGroupFlags(own, [group([RED, FEEDER], [tx(HUB, FEEDER, '50'), tx(RED, HUB, '50')])], fundings([[FEEDER, '40']]), rules);
      assert.equal(early.get(FEEDER)?.colour, 'none');
      assert.equal(early.get(FEEDER)?.linked, undefined, 'nothing came from the flagged member');
      const inOrder = inheritGroupFlags(own, [group([RED, FEEDER], [tx(RED, HUB, '50'), tx(HUB, FEEDER, '50')])], fundings([[FEEDER, '40']]), rules);
      assert.equal(inOrder.get(FEEDER)?.colour, 'red');
    });

    it('counts only the part of what the intermediate paid the member that the flagged member\'s earlier sends cover', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(RED, HUB, '30'), tx(HUB, FEEDER, '20'), tx(HUB, FEEDER, '20')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.deepEqual(result.get(FEEDER)?.linked, { group: G, received: flop('30') });
    });

    it('sums direct and indirect receipts', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(RED, FEEDER, '2'), tx(RED, HUB, '3'), tx(HUB, FEEDER, '3')])],
        fundings([[FEEDER, '0']]),
        rules,
      );
      assert.equal(result.get(FEEDER)?.linked?.received, flop('5'));
    });

    it('prefers the sent reason when a member both sent and received', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(FEEDER, RED, '6'), tx(RED, FEEDER, '50')])],
        fundings([[FEEDER, '40']]),
        rules,
      );
      assert.equal(result.get(FEEDER)?.reason, SENT_RED);
      assert.equal(result.get(FEEDER)?.linked, undefined);
    });
  });

  describe('own evidence and the group colour', () => {
    it('keeps a member\'s own red or amber, with viaGroup false and the group set', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [AMBER, 'amber']]),
        [group([RED, AMBER], [tx(AMBER, RED, '9'), tx(RED, AMBER, '9')])],
        fundings([[AMBER, '40']]),
        rules,
      );
      assert.deepEqual(result.get(RED), { colour: 'red', reason: 'own red', group: G, viaGroup: false });
      assert.deepEqual(result.get(AMBER), { colour: 'amber', reason: 'own amber', group: G, viaGroup: false });
    });

    it('takes the most severe colour in the group: red over amber', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'red'], [AMBER, 'amber'], [FEEDER, 'none']]),
        [group([RED, AMBER, FEEDER], [tx(FEEDER, AMBER, '6')])],
        new Map(),
        rules,
      );
      assert.equal(result.get(FEEDER)?.colour, 'red');
      assert.equal(result.get(FEEDER)?.reason, SENT_RED);
    });

    it('gives nothing to anyone in a group where no member is amber or red, but still names the group', () => {
      const result = inheritGroupFlags(
        ownOf([[RED, 'grey'], [FEEDER, 'none']]),
        [group([RED, FEEDER], [tx(FEEDER, RED, '60'), tx(RED, FEEDER, '60')])],
        fundings([[FEEDER, '40']]),
        rules,
      );
      assert.deepEqual(result.get(RED), { colour: 'grey', reason: 'own grey', group: G, viaGroup: false });
      assert.deepEqual(result.get(FEEDER), { colour: 'none', reason: 'own none', group: G, viaGroup: false });
    });

    it('passes an address that is in no group through, with no group', () => {
      const result = inheritGroupFlags(ownOf([[OTHER, 'amber'], [FEEDER, 'none']]), [], new Map(), rules);
      assert.deepEqual(result.get(OTHER), { colour: 'amber', reason: 'own amber', viaGroup: false });
      assert.deepEqual(result.get(FEEDER), { colour: 'none', reason: 'own none', viaGroup: false });
    });

    it('treats a member with no own entry as none, and returns it', () => {
      const result = inheritGroupFlags(ownOf([[RED, 'red']]), [group([RED, FEEDER], [tx(FEEDER, RED, '6')])], new Map(), rules);
      assert.equal(result.get(FEEDER)?.colour, 'red');
      assert.equal(result.get(FEEDER)?.viaGroup, true);
    });

    it('keeps groups apart', () => {
      const other = 'g-test0002';
      const [a, b, c, d] = [wallet(51), wallet(52), wallet(53), wallet(54)] as [Address, Address, Address, Address];
      const result = inheritGroupFlags(
        ownOf([[a, 'red'], [b, 'none'], [c, 'none'], [d, 'none']]),
        [group([a, b], [tx(b, a, '6')]), group([c, d], [tx(c, d, '6')], other)],
        new Map(),
        rules,
      );
      assert.equal(result.get(b)?.group, G);
      assert.equal(result.get(b)?.colour, 'red');
      assert.equal(result.get(c)?.group, other);
      assert.equal(result.get(c)?.colour, 'none');
      assert.equal(result.get(d)?.colour, 'none');
    });

    it('changes none of its arguments', () => {
      const own = ownOf([[RED, 'red'], [FEEDER, 'none']]);
      const groups = [group([RED, FEEDER], [tx(FEEDER, RED, '6')])];
      const before = snapshot([[...own], groups]);
      inheritGroupFlags(own, groups, new Map(), rules);
      assert.equal(snapshot([[...own], groups]), before);
    });
  });
});

describe('advanceFlags', () => {
  const V1 = '2026-12-01.1';
  const V2 = '2026-12-02.1';
  const T0 = Date.parse('2026-12-01T12:00:00Z');
  const T1 = T0 + HOUR;
  const T2 = T0 + 2 * HOUR;
  const never = (): boolean => false;

  type Next = Map<Address, { colour: Colour; reason: string; group?: string; viaGroup?: boolean; linked?: { group: string; received: bigint }; unexplained?: bigint }>;

  function next(colour: Colour, reason = `${colour} now`, address: Address = W): Next {
    return new Map([[address, { colour, reason }]]);
  }

  function decision(outcome: 'upheld' | 'rejected', decidedAt = '2026-12-01T18:30:00Z', issue = 7, address: Address = W): AppealDecision {
    return { issue, address, outcome, reason: 'reviewed', decidedBy: 'owner', decidedAt };
  }

  function run(
    prev: Map<Address, FlagRecord>,
    nextFlags: Next,
    now: number,
    appeals: AppealDecision[] = [],
    evidence: (a: Address, t: number, atDecision: bigint | undefined) => boolean = never,
    version = V1,
  ): Map<Address, FlagRecord> {
    return advanceFlags(prev, nextFlags, now, version, appeals, evidence);
  }

  function record(map: Map<Address, FlagRecord>, address: Address = W): FlagRecord {
    const found = map.get(address);
    assert.ok(found, `no record for ${address}`);
    return found;
  }

  describe('colour changes and since', () => {
    it('creates a record for a wallet that is none, with no history and no since', () => {
      const r = record(run(new Map(), next('none', 'At or under the estimate.'), T0));
      assert.deepEqual(r, { address: W, colour: 'none', since: null, history: [] });
    });

    it('sets since when a wallet goes from none to amber, and logs it', () => {
      const first = run(new Map(), next('none'), T0);
      const r = record(run(first, next('amber', AMBER_REASON), T1));
      assert.equal(r.colour, 'amber');
      assert.equal(r.since, T1);
      assert.deepEqual(r.history, [{ at: T1, from: 'none', to: 'amber', ruleVersion: V1, reason: AMBER_REASON }]);
    });

    it('starts a wallet that is flagged on first sight from none', () => {
      const r = record(run(new Map(), next('red', RED_REASON), T0));
      assert.equal(r.since, T0);
      assert.deepEqual(r.history, [{ at: T0, from: 'none', to: 'red', ruleVersion: V1, reason: RED_REASON }]);
    });

    it('sets since from grey to amber, and not from none to grey', () => {
      const grey = record(run(new Map(), next('grey', GREY_REASON), T0));
      assert.equal(grey.since, null);
      assert.deepEqual(grey.history.map((h) => [h.from, h.to]), [['none', 'grey']]);
      const amber = record(run(new Map([[W, grey]]), next('amber', AMBER_REASON), T1));
      assert.equal(amber.since, T1);
    });

    it('keeps since from amber to red and adds a history entry', () => {
      const amber = run(run(new Map(), next('none'), T0), next('amber', AMBER_REASON), T1);
      const r = record(run(amber, next('red', RED_REASON), T2));
      assert.equal(r.colour, 'red');
      assert.equal(r.since, T1, 'still the time it first went amber');
      assert.equal(r.history.length, 2);
      assert.deepEqual(r.history[1], { at: T2, from: 'amber', to: 'red', ruleVersion: V1, reason: RED_REASON });
    });

    it('adds nothing and keeps since while the colour is unchanged, even if the reason changes', () => {
      const amber = run(new Map(), next('amber', AMBER_REASON), T0);
      const r = record(run(amber, next('amber', `${AMBER_REASON} (${UNCLEAR})`), T2));
      assert.equal(r.since, T0);
      assert.equal(r.history.length, 1);
    });

    it('clears since when a wallet drops to none or grey, and sets it afresh if it returns', () => {
      const red = run(new Map(), next('red', RED_REASON), T0);
      const cleared = record(run(red, next('none', 'At or under the estimate.'), T1));
      assert.equal(cleared.since, null);
      assert.equal(cleared.history.length, 2);
      assert.deepEqual(cleared.history[1], { at: T1, from: 'red', to: 'none', ruleVersion: V1, reason: 'At or under the estimate.' });
      const back = record(run(new Map([[W, cleared]]), next('amber', AMBER_REASON), T2));
      assert.equal(back.since, T2);
      assert.equal(back.history.length, 3);
    });

    it('carries the group, viaGroup and linked marker, and says "via group" in the history', () => {
      const linked = { group: 'g-abcd1234', received: flop('5') };
      const first = run(new Map(), new Map([[W, { colour: 'none', reason: 'own none', group: 'g-abcd1234', viaGroup: false, linked }]]), T0);
      assert.deepEqual(record(first), { address: W, colour: 'none', since: null, group: 'g-abcd1234', viaGroup: false, linked, history: [] });
      const raised = record(
        run(first, new Map([[W, { colour: 'red', reason: 'Sent FLOP to wallets in group g-abcd1234, which is likely acting against FLOP testnet scoring rules.', group: 'g-abcd1234', viaGroup: true }]]), T1),
      );
      assert.equal(raised.viaGroup, true);
      assert.equal(raised.group, 'g-abcd1234');
      assert.equal(raised.linked, undefined);
      assert.ok(raised.history[0]?.reason.includes('via group g-abcd1234'), raised.history[0]?.reason);
      assert.ok(raised.history[0]?.reason.startsWith('Sent FLOP to wallets'));
      const own = record(run(new Map([[W, raised]]), new Map([[W, { colour: 'red', reason: RED_REASON, group: 'g-abcd1234', viaGroup: false }]]), T2));
      assert.equal(own.viaGroup, false, 'it has its own evidence now');
      assert.equal(own.history.length, 1, 'the colour did not change');
    });

    it('keeps the record of a wallet that is missing from the new results', () => {
      const other = wallet(2);
      const prev = run(new Map(), new Map([[W, { colour: 'red' as Colour, reason: RED_REASON }], [other, { colour: 'none' as Colour, reason: '' }]]), T0);
      const after = run(prev, next('none', 'fine', other), T1);
      assert.deepEqual(after.get(W), prev.get(W));
      assert.equal(after.get(other)?.colour, 'none');
    });
  });

  describe('appeals', () => {
    const DECIDED = Date.parse('2026-12-01T18:30:00Z');
    const RAISED = (): Map<Address, FlagRecord> => run(new Map(), next('red', RED_REASON), T0);

    it('clears a flag when an appeal is upheld, as "cleared on appeal"', () => {
      const asked: [Address, number][] = [];
      const r = record(
        run(RAISED(), next('red', RED_REASON), DECIDED + HOUR, [decision('upheld')], (a, t) => (asked.push([a, t]), false)),
      );
      assert.equal(r.colour, 'none');
      assert.equal(r.since, null);
      assert.deepEqual(r.appeal, { issue: 7, outcome: 'upheld', reason: 'reviewed', decidedAt: DECIDED });
      assert.deepEqual(r.history[1], { at: DECIDED + HOUR, from: 'red', to: 'none', ruleVersion: V1, reason: 'cleared on appeal' });
      assert.deepEqual(asked, [[W, DECIDED]], 'asks for new evidence after the decision time, in milliseconds');
    });

    it('keeps a cleared flag cleared on later runs while there is no new evidence', () => {
      const cleared = run(RAISED(), next('red', RED_REASON), DECIDED + HOUR, [decision('upheld')]);
      const later = record(run(cleared, next('red', RED_REASON), DECIDED + 5 * HOUR, [decision('upheld')]));
      assert.equal(later.colour, 'none');
      assert.equal(later.history.length, 2, 'no new entry');
    });

    it('raises the flag again on new evidence after the decision, and logs it', () => {
      const cleared = run(RAISED(), next('red', RED_REASON), DECIDED + HOUR, [decision('upheld')]);
      const now = DECIDED + DAY;
      const r = record(run(cleared, next('red', RED_REASON), now, [decision('upheld')], (a, t) => a === W && t === DECIDED));
      assert.equal(r.colour, 'red');
      assert.equal(r.since, now);
      assert.equal(r.history.length, 3);
      assert.equal(r.history[2]?.from, 'none');
      assert.equal(r.history[2]?.to, 'red');
      assert.ok(r.history[2]?.reason.includes('new evidence'), r.history[2]?.reason);
      assert.ok(r.history[2]?.reason.includes(RED_REASON));
      // And it stays raised on the run after.
      const again = record(run(new Map([[W, r]]), next('red', RED_REASON), now + HOUR, [decision('upheld')], () => true));
      assert.equal(again.colour, 'red');
      assert.equal(again.since, now);
      assert.equal(again.history.length, 3);
    });

    it('does not ask about new evidence when the wallet is not flagged anyway', () => {
      let asked = 0;
      const r = record(run(new Map(), next('none'), T0, [decision('upheld')], () => (asked++, true)));
      assert.equal(r.colour, 'none');
      assert.equal(asked, 0);
      assert.deepEqual(r.appeal, { issue: 7, outcome: 'upheld', reason: 'reviewed', decidedAt: DECIDED });
    });

    it('records a rejected appeal and leaves the colour as computed', () => {
      const r = record(run(RAISED(), next('red', RED_REASON), T1, [decision('rejected')]));
      assert.equal(r.colour, 'red');
      assert.equal(r.since, T0);
      assert.deepEqual(r.appeal, { issue: 7, outcome: 'rejected', reason: 'reviewed', decidedAt: DECIDED });
      assert.equal(r.history.length, 1);
    });

    it('lets the latest decision for a wallet govern', () => {
      const cleared = [decision('upheld', '2026-12-01T18:30:00Z', 7), decision('rejected', '2026-12-03T09:00:00Z', 9)];
      const r = record(run(RAISED(), next('red', RED_REASON), T1 + 3 * DAY, cleared));
      assert.equal(r.colour, 'red', 'the later, rejected appeal does not clear');
      assert.equal(r.appeal?.issue, 9);
      const reversed = record(run(RAISED(), next('red', RED_REASON), T1 + 3 * DAY, [...cleared].reverse()));
      assert.deepEqual(reversed, r, 'the order of the list does not matter');
    });

    it('ignores a decision about an address that has no record', () => {
      const out = run(new Map(), next('none'), T0, [decision('upheld', undefined, 3, wallet(99))]);
      assert.equal(out.size, 1);
    });

    it('also clears a flag that was inherited from a group', () => {
      const prev = run(new Map(), new Map([[W, { colour: 'red' as Colour, reason: 'Sent FLOP…', group: 'g-1', viaGroup: true }]]), T0);
      const r = record(run(prev, new Map([[W, { colour: 'red' as Colour, reason: 'Sent FLOP…', group: 'g-1', viaGroup: true }]]), T1, [decision('upheld')]));
      assert.equal(r.colour, 'none');
      assert.equal(r.group, 'g-1');
    });

    it('records the unexplained FLOP when an upheld decision is first applied, and asks about evidence against it', () => {
      const asked: [Address, number, bigint | undefined][] = [];
      const evidence = (a: Address, t: number, at: bigint | undefined): boolean => (asked.push([a, t, at]), false);
      const withUnexplained = (amount: string): Next => new Map([[W, { colour: 'red' as Colour, reason: RED_REASON, unexplained: flop(amount) }]]);
      const first = run(RAISED(), withUnexplained('40'), DECIDED + HOUR, [decision('upheld')], evidence);
      assert.deepEqual(record(first).appeal, { issue: 7, outcome: 'upheld', reason: 'reviewed', decidedAt: DECIDED, unexplainedAtDecision: flop('40').toString() });
      assert.deepEqual(asked, [[W, DECIDED, flop('40')]]);
      // Later runs keep the value recorded at the decision, whatever the wallet's unexplained FLOP is now.
      const later = run(first, withUnexplained('90'), DECIDED + 5 * HOUR, [decision('upheld')], evidence);
      assert.equal(record(later).appeal?.unexplainedAtDecision, flop('40').toString());
      assert.deepEqual(asked[1], [W, DECIDED, flop('40')]);
      // A new upheld decision records it afresh.
      const again = run(later, withUnexplained('90'), DECIDED + 3 * DAY, [decision('upheld'), decision('upheld', '2026-12-03T09:00:00Z', 9)], evidence);
      assert.equal(record(again).appeal?.unexplainedAtDecision, flop('90').toString());
    });

    it('gives an older upheld record without the value the current one, and keeps it from then on', () => {
      const older = run(RAISED(), next('red', RED_REASON), DECIDED + HOUR, [decision('upheld')]);
      assert.equal(record(older).appeal?.unexplainedAtDecision, undefined);
      const asked: (bigint | undefined)[] = [];
      const now = run(older, new Map([[W, { colour: 'red' as Colour, reason: RED_REASON, unexplained: flop('70') }]]), DECIDED + 2 * HOUR, [decision('upheld')], (_a, _t, at) => (asked.push(at), false));
      assert.equal(record(now).colour, 'none');
      assert.equal(record(now).appeal?.unexplainedAtDecision, flop('70').toString());
      assert.deepEqual(asked, [flop('70')], 'so new inflow raises it again only once it grows');
    });

    it('records no value for a rejected appeal', () => {
      const r = record(run(RAISED(), new Map([[W, { colour: 'red' as Colour, reason: RED_REASON, unexplained: flop('40') }]]), T1, [decision('rejected')]));
      assert.equal(r.appeal?.unexplainedAtDecision, undefined);
    });

    it('lists the flagged wallets an upheld appeal clears this run, for the group flags', () => {
      const other = wallet(2);
      const grey = wallet(3);
      const prev = run(new Map(), new Map([[W, { colour: 'red' as Colour, reason: RED_REASON }], [other, { colour: 'red' as Colour, reason: RED_REASON }]]), T0);
      const own = new Map<Address, { colour: Colour }>([[W, { colour: 'red' }], [other, { colour: 'red' }], [grey, { colour: 'grey' }]]);
      const appeals = [decision('upheld'), decision('upheld', undefined, 8, other), decision('upheld', undefined, 9, grey)];
      const cleared = clearedOnAppeal(prev, own, () => flop('10'), appeals, (a) => a === other);
      assert.deepEqual([...cleared], [W], 'not the wallet with new evidence, nor one that is not flagged');
    });

    it('refuses a decision whose time cannot be read', () => {
      assert.throws(() => run(RAISED(), next('red'), T1, [decision('upheld', 'yesterday')]), /decidedAt/);
    });
  });

  describe('rule versions', () => {
    it('names both versions in the reason when a new version changes the colour', () => {
      const amber = run(new Map(), next('amber', AMBER_REASON), T0, [], never, V1);
      const r = record(run(amber, next('none', 'At or under the estimate.'), T1, [], never, V2));
      assert.equal(r.colour, 'none');
      assert.equal(r.since, null);
      assert.deepEqual(r.history[1], {
        at: T1,
        from: 'amber',
        to: 'none',
        ruleVersion: V2,
        reason: `rules ${V1} → ${V2}: At or under the estimate.`,
      });
      assert.deepEqual(r.history[0]?.ruleVersion, V1, 'old entries are kept as they were');
    });

    it('logs the re-check under a new version even when the colour holds, and keeps since', () => {
      const red = run(new Map(), next('red', RED_REASON), T0, [], never, V1);
      const r = record(run(red, next('red', RED_REASON), T1, [], never, V2));
      assert.equal(r.since, T0);
      assert.equal(r.history.length, 2);
      assert.deepEqual(r.history[1], { at: T1, from: 'red', to: 'red', ruleVersion: V2, reason: `rules ${V1} → ${V2}: ${RED_REASON}` });
      // The next run under V2 finds nothing new to say.
      const again = record(run(new Map([[W, r]]), next('red', RED_REASON), T2, [], never, V2));
      assert.equal(again.history.length, 2);
    });

    it('logs a later colour change under the same version plainly', () => {
      const red = run(new Map(), next('red', RED_REASON), T0, [], never, V1);
      const rechecked = run(red, next('red', RED_REASON), T1, [], never, V2);
      const r = record(run(rechecked, next('amber', AMBER_REASON), T2, [], never, V2));
      assert.equal(r.history[2]?.reason, AMBER_REASON);
    });

    it('does not make a history entry for a wallet that never had one', () => {
      const none = run(new Map(), next('none'), T0, [], never, V1);
      const r = record(run(none, next('none'), T1, [], never, V2));
      assert.deepEqual(r.history, []);
    });
  });

  describe('purity', () => {
    it('does not change the previous records', () => {
      const prev = run(run(new Map(), next('none'), T0), next('amber', AMBER_REASON), T1);
      const before = snapshot([...prev]);
      run(prev, next('red', RED_REASON), T2, [decision('upheld')]);
      assert.equal(snapshot([...prev]), before);
    });

    it('gives the same answer for the same inputs and takes the time only from `now`', () => {
      const prev = run(new Map(), next('amber', AMBER_REASON), T0);
      const a = run(prev, next('red', RED_REASON), T2, [decision('rejected')]);
      const b = run(prev, next('red', RED_REASON), T2, [decision('rejected')]);
      assert.deepEqual(a, b);
      const later = record(run(prev, next('red', RED_REASON), T2 + DAY));
      assert.equal(later.history[1]?.at, T2 + DAY);
    });
  });
});

describe('backfillSince', () => {
  let rules: Rules;
  let ACT: number;
  let c = 0;

  before(() => {
    rules = loadTestRules();
    ACT = Date.parse(rules.activation.at);
  });

  function settled(escrow: string, settledAt: number, status = 'settled'): Channel {
    c += 1;
    const channel: Channel = { id: `c${c}`, agent: W, miner: MINER, escrow: flop(escrow), minerPaid: 0n, status, openedAt: settledAt - 1000 };
    if (status === 'settled') channel.settledAt = settledAt;
    return channel;
  }

  function loopAt(reachedDustAt: number): Loop {
    return { miner: MINER, paid: flop('20'), returned: flop('5'), returnedBefore: 0n, firstReturnAt: reachedDustAt, reachedDustAt, transfers: [] };
  }

  it('is the first settle time at which cumulative settled escrow since activation exceeds the estimate', () => {
    // In the first window the estimate is (11 + 10) x 1.1 + 2 = 25.1 FLOP.
    const channels = [settled('10', ACT + HOUR), settled('10', ACT + 2 * HOUR), settled('6', ACT + 3 * HOUR), settled('5', ACT + 4 * HOUR)];
    assert.equal(estimateAt(rules, ACT + 3 * HOUR), flop('25.1'));
    assert.deepEqual(backfillSince(channels, [], rules), { amberSince: ACT + 3 * HOUR, redSince: null });
  });

  it('needs the total to exceed the estimate, not to equal it', () => {
    const channels = [settled('25.1', ACT + HOUR)];
    assert.equal(backfillSince(channels, [], rules).amberSince, null);
    assert.equal(backfillSince([settled('25.100000000000000001', ACT + HOUR)], [], rules).amberSince, ACT + HOUR);
  });

  it('compares with the estimate at the time of each settlement, which grows with the faucet windows', () => {
    // 30 FLOP is over the first window's 25.1 FLOP, but not over the second window's (11 + 20) x 1.1 + 2 = 36.1 FLOP.
    assert.equal(backfillSince([settled('30', ACT + 25 * HOUR)], [], rules).amberSince, null);
    assert.equal(backfillSince([settled('30', ACT + 23 * HOUR)], [], rules).amberSince, ACT + 23 * HOUR);
  });

  it('counts only channels that settled at or after activation, and only settled ones', () => {
    const channels = [
      settled('500', ACT - HOUR),
      settled('500', ACT + HOUR, 'timedout'),
      { ...settled('500', ACT + HOUR), settledAt: undefined },
    ];
    assert.deepEqual(backfillSince(channels, [], rules), { amberSince: null, redSince: null });
    assert.equal(backfillSince([...channels, settled('30', ACT)], [], rules).amberSince, ACT);
  });

  it('does not depend on the order of the channels', () => {
    const channels = [settled('10', ACT + 3 * HOUR), settled('20', ACT + HOUR), settled('6', ACT + 2 * HOUR)];
    assert.equal(backfillSince(channels, [], rules).amberSince, ACT + 2 * HOUR);
    assert.equal(backfillSince([...channels].reverse(), [], rules).amberSince, ACT + 2 * HOUR);
  });

  it('gives channels that settled together one time', () => {
    assert.equal(backfillSince([settled('20', ACT + HOUR), settled('6', ACT + HOUR)], [], rules).amberSince, ACT + HOUR);
  });

  it('is null for both when the wallet never crosses the estimate', () => {
    assert.deepEqual(backfillSince([settled('5', ACT + HOUR)], [loopAt(ACT)], rules), { amberSince: null, redSince: null });
    assert.deepEqual(backfillSince([], [], rules), { amberSince: null, redSince: null });
  });

  it('puts redSince at the loop time when the loop closed after the wallet crossed the estimate', () => {
    const channels = [settled('40', ACT + HOUR)];
    assert.deepEqual(backfillSince(channels, [loopAt(ACT + 5 * HOUR)], rules), { amberSince: ACT + HOUR, redSince: ACT + 5 * HOUR });
  });

  it('puts redSince at amberSince when the loop closed first, including before activation', () => {
    const channels = [settled('40', ACT + HOUR)];
    assert.deepEqual(backfillSince(channels, [loopAt(ACT + 1)], rules), { amberSince: ACT + HOUR, redSince: ACT + HOUR });
    assert.deepEqual(backfillSince(channels, [loopAt(ACT - 3 * DAY)], rules), { amberSince: ACT + HOUR, redSince: ACT + HOUR });
  });

  it('uses the earliest loop to reach the dust threshold', () => {
    const channels = [settled('40', ACT + HOUR)];
    const result = backfillSince(channels, [loopAt(ACT + 9 * HOUR), loopAt(ACT + 4 * HOUR)], rules);
    assert.equal(result.redSince, ACT + 4 * HOUR);
  });

  it('is amber only, with no redSince, when there is no loop', () => {
    assert.deepEqual(backfillSince([settled('40', ACT + HOUR)], [], rules), { amberSince: ACT + HOUR, redSince: null });
  });
});

describe('recorded fixtures', () => {
  let rules: Rules;
  const NOON = Date.parse('2026-12-01T12:00:00Z');

  before(() => {
    rules = loadTestRules();
  });

  /** The fixture world analysed as the indexer will: groups, group loops, funding, estimate and class for each agent. */
  function analyse() {
    const world = fixtureWorld();
    const { groups, hubs } = buildGroups(world.agents, world.transfers, rules, []);
    const estimate = estimateAt(rules, NOON);
    const group = groups.find((g) => g.agents.includes(AGENTS[0]!.address));
    assert.ok(group, 'the top agents sit in a group');
    for (const agent of AGENTS) assert.ok(group.agents.includes(agent.address), `${agent.address} is in that group`);
    const loops = findLoops(group.agents, world.channels, world.transfers, rules, { hubs: new Set(hubs) });
    return { world, groups, group, loops, estimate };
  }

  for (const agent of AGENTS) {
    it(`classifies ${agent.address.slice(0, 6)} (${agent.vouchers} vouchers) red`, () => {
      const { world, loops, estimate } = analyse();
      const fixture = world.fixtures.get(agent.address)!;
      const f = fundingFor(
        agent.address,
        flop(agent.vouchers),
        CARRY_AT_ACTIVATION[agent.address] ?? 0n,
        fixture.transfers,
        paidMinersFrom(fixture.channels),
        new Set(),
        rules,
      );
      assert.ok(flop(agent.vouchers) > estimate);
      assert.ok(f.unexplained > 0n);
      const result = classify(flop(agent.vouchers), estimate, f, loops, rules);
      assert.equal(result.colour, 'red', result.reason);
      assert.ok(result.reason.startsWith(RED_REASON));
      assert.ok(loops.some((l) => l.miner === agent.miner), 'its paired miner is in the loops');
    });
  }

  it('classifies the honest wallet none at its real vouchers', () => {
    const { world, estimate } = analyse();
    const fixture = world.fixtures.get(HONEST)!;
    const vouchers = flop('19.96');
    const f = fundingFor(HONEST, vouchers, flop('10'), fixture.transfers, paidMinersFrom(fixture.channels), new Set(), rules);
    const loops = findLoops([HONEST], world.channels, world.transfers, rules);
    assert.deepEqual(loops, []);
    const result = classify(vouchers, estimate, f, loops, rules);
    assert.equal(result.colour, 'none');
  });

  it('finds the five agents red and every other member of their group via the group, not on its own', () => {
    const { world, group, loops, estimate } = analyse();
    const own = new Map<Address, { colour: Colour; reason: string }>();
    const fundings = new Map<Address, Funding>();
    const top = new Set(AGENTS.map((a) => a.address));
    for (const address of group.agents) {
      const fixture = world.fixtures.get(address)!;
      // The fixtures hold no voucher balance for the feeders. Assume none: they hold nothing, so they sit below the estimate.
      const vouchers = AGENTS.find((a) => a.address === address)?.vouchers ?? '0';
      const f = fundingFor(
        address,
        flop(vouchers),
        CARRY_AT_ACTIVATION[address] ?? 0n,
        fixture.transfers,
        paidMinersFrom(fixture.channels),
        new Set(),
        rules,
      );
      fundings.set(address, f);
      own.set(address, classify(flop(vouchers), estimate, f, loops, rules));
    }
    const result = inheritGroupFlags(own, [group], fundings, rules);
    for (const address of group.agents) {
      const r = result.get(address)!;
      assert.equal(r.group, group.id);
      if (top.has(address)) {
        assert.equal(r.colour, 'red', address);
        assert.equal(r.viaGroup, false, address);
      } else {
        assert.equal(own.get(address)?.colour, 'none', `${address} is below the estimate on its own`);
      }
    }
    // In the recorded data every one of the 11 feeders sent at least links.minTransfer to a top agent, directly
    // or through a go-between, so each is red through the group and none is red on its own evidence.
    const feeders = group.agents.filter((a) => !top.has(a));
    assert.equal(feeders.length, 11);
    for (const address of feeders) {
      const r = result.get(address)!;
      assert.equal(r.colour, 'red', address);
      assert.equal(r.viaGroup, true, address);
      assert.ok(r.reason.startsWith(`Sent FLOP to wallets in group ${group.id}`), r.reason);
    }
  });

  it('backfills 5F1QQL: it went over the estimate between activation and noon on 1 Dec, and red at the same time', () => {
    const { world, loops } = analyse();
    const address = AGENTS[4]!.address;
    const activation = Date.parse(rules.activation.at);
    const channels = world.fixtures.get(address)!.channels;
    for (const used of [loops, findLoops([address], world.channels, world.transfers, rules)]) {
      const { amberSince, redSince } = backfillSince(channels, used, rules);
      assert.ok(amberSince !== null && amberSince > activation && amberSince < NOON, `amberSince ${amberSince}`);
      assert.ok(channels.some((c) => c.settledAt === amberSince), 'it is the settle time of one of its channels');
      // Every miner it is looped with sent FLOP back before activation, so red begins when amber does.
      assert.equal(redSince, amberSince);
    }
  });
});
