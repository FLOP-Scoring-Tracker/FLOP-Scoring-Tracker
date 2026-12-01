import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { buildGroups } from '../../src/analysis/groups.ts';
import { findLoops } from '../../src/analysis/loops.ts';
import type { Address, Channel, Rules, Transfer } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';
import { AGENTS, FAUCET, HONEST, SPONSOR, fixtureWorld, rules as loadTestRules } from '../helpers/world.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A synthetic wallet. Any string works as an address here: `findLoops` never decodes one. */
function wallet(n: number): Address {
  return `5Wallet${String(n).padStart(4, '0')}`;
}

const A1 = wallet(1);
const A2 = wallet(2);
const MINER = wallet(10);
const MINER2 = wallet(11);
const X = wallet(20);
const Y = wallet(21);

describe('findLoops', () => {
  let rules: Rules;
  let ACT: number;
  let n = 0;
  let c = 0;

  before(() => {
    rules = loadTestRules();
    ACT = Date.parse(rules.activation.at);
  });

  /** One transfer of `flop` FLOP, with a fresh id. */
  function tx(from: Address, to: Address, flop: string, at: number): Transfer {
    n += 1;
    return { id: `t${String(n).padStart(4, '0')}`, from, to, amount: parseFlop(flop), at };
  }

  /** A channel from `agent` to `miner`, settled by default. */
  function channel(agent: Address, miner: Address, escrow = '5', status = 'settled', settledAt?: number): Channel {
    c += 1;
    const channel: Channel = { id: `c${c}`, agent, miner, escrow: parseFlop(escrow), minerPaid: 0n, status, openedAt: ACT };
    if (status === 'settled') channel.settledAt = settledAt ?? ACT + HOUR;
    return channel;
  }

  describe('the dust threshold', () => {
    it('makes no loop of a miner that returned 0.39 FLOP', () => {
      const loops = findLoops([A1], [channel(A1, MINER)], [tx(MINER, A1, '0.39', ACT + HOUR)], rules);
      assert.deepEqual(loops, []);
    });

    it('makes a loop of a miner that returned 0.4 FLOP', () => {
      const back = tx(MINER, A1, '0.4', ACT + HOUR);
      const loops = findLoops([A1], [channel(A1, MINER)], [back], rules);
      assert.equal(loops.length, 1);
      assert.equal(loops[0]?.miner, MINER);
      assert.equal(loops[0]?.returned, parseFlop('0.4'));
      assert.deepEqual(loops[0]?.transfers, [back]);
    });

    it('is one planck short at 0.4 FLOP minus a planck', () => {
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], [{ ...tx(MINER, A1, '0.4', ACT), amount: parseFlop('0.4') - 1n }], rules), []);
    });

    it('adds up what the miner returned in several transfers', () => {
      const loops = findLoops(
        [A1],
        [channel(A1, MINER)],
        [tx(MINER, A1, '0.2', ACT + HOUR), tx(MINER, A1, '0.1', ACT + 2 * HOUR), tx(MINER, A1, '0.1', ACT + 3 * HOUR)],
        rules,
      );
      assert.equal(loops[0]?.returned, parseFlop('0.4'));
    });

    it('applies the threshold to what comes back through an intermediate, as the smaller of the two legs', () => {
      const into = tx(MINER, X, '5', ACT + HOUR);
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], [into, tx(X, A1, '0.39', ACT + 2 * HOUR)], rules), []);
      assert.equal(findLoops([A1], [channel(A1, MINER)], [into, tx(X, A1, '0.4', ACT + 2 * HOUR)], rules).length, 1);
    });
  });

  describe('which miners count', () => {
    it('needs the miner to have been paid through a settled channel, at any time', () => {
      const back = [tx(MINER, A1, '5', ACT + HOUR)];
      assert.deepEqual(findLoops([A1], [], back, rules), [], 'no channel');
      assert.deepEqual(findLoops([A1], [channel(A1, MINER, '5', 'timedout')], back, rules), [], 'timed out');
      assert.deepEqual(findLoops([A1], [channel(A1, MINER, '0')], back, rules), [], 'nothing escrowed');
      assert.equal(findLoops([A1], [channel(A1, MINER, '5', 'settled', ACT - DAY)], back, rules).length, 1, 'settled before activation');
    });

    it('is satisfied by one planck of escrow', () => {
      const tiny: Channel = { ...channel(A1, MINER), escrow: 1n };
      assert.equal(findLoops([A1], [tiny], [tx(MINER, A1, '5', ACT)], rules).length, 1);
    });

    it('sums the settled escrow of every member into `paid`, and leaves out timed-out and other agents` channels', () => {
      const loops = findLoops(
        [A1, A2],
        [channel(A1, MINER, '5'), channel(A2, MINER, '7.5'), channel(A1, MINER, '100', 'timedout'), channel(wallet(3), MINER, '200')],
        [tx(MINER, A1, '1', ACT)],
        rules,
      );
      assert.equal(loops[0]?.paid, parseFlop('12.5'));
    });

    it('ignores a miner that is itself a member or a system account', () => {
      assert.deepEqual(findLoops([A1, A2], [channel(A1, A2)], [tx(A2, A1, '5', ACT)], rules), []);
      assert.deepEqual(findLoops([A1], [channel(A1, SPONSOR)], [tx(SPONSOR, A1, '5', ACT)], rules), []);
    });

    it('ignores transfers from the faucet and from wallets that no member paid', () => {
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], [tx(FAUCET, A1, '10', ACT), tx(MINER2, A1, '10', ACT)], rules), []);
    });

    it('counts a return to any member, so a group loop closes through a member that never paid the miner', () => {
      const back = [tx(MINER, A2, '3', ACT + HOUR)];
      assert.equal(findLoops([A1, A2], [channel(A1, MINER)], back, rules).length, 1);
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], back, rules), [], 'the wallet alone has no loop');
    });
  });

  describe('timing', () => {
    it('counts what a paid miner returned before activation, and reports that part as `returnedBefore`', () => {
      const early = tx(MINER, A1, '4', ACT - 2 * DAY);
      const later = tx(MINER, A1, '6', ACT + HOUR);
      const [loop] = findLoops([A1], [channel(A1, MINER)], [later, early], rules);
      assert.equal(loop?.returned, parseFlop('10'));
      assert.equal(loop?.returnedBefore, parseFlop('4'));
      assert.equal(loop?.firstReturnAt, early.at);
      assert.deepEqual(loop?.transfers, [early, later], 'oldest first');
    });

    it('counts a return that is wholly before activation, with `returnedBefore` equal to `returned`', () => {
      const [loop] = findLoops([A1], [channel(A1, MINER)], [tx(MINER, A1, '5', ACT - 1)], rules);
      assert.equal(loop?.returnedBefore, loop?.returned);
    });

    it('counts a transfer at exactly the activation time as after it', () => {
      const [loop] = findLoops([A1], [channel(A1, MINER)], [tx(MINER, A1, '5', ACT)], rules);
      assert.equal(loop?.returnedBefore, 0n);
    });

    it('records when the loop first reached the dust threshold', () => {
      const [loop] = findLoops(
        [A1],
        [channel(A1, MINER)],
        [tx(MINER, A1, '0.3', ACT + HOUR), tx(MINER, A1, '0.1', ACT + 2 * HOUR), tx(MINER, A1, '9', ACT + 3 * HOUR)],
        rules,
      );
      assert.equal(loop?.firstReturnAt, ACT + HOUR);
      assert.equal(loop?.reachedDustAt, ACT + 2 * HOUR);
    });

    it('orders transfers that share a time by id, and lists a transfer seen twice once', () => {
      const first = tx(MINER, A1, '1', ACT + HOUR);
      const second = tx(MINER, A1, '2', ACT + HOUR);
      const [loop] = findLoops([A1], [channel(A1, MINER)], [second, first, first], rules);
      assert.deepEqual(loop?.transfers, [first, second]);
      assert.equal(loop?.returned, parseFlop('3'), 'counted once');
    });
  });

  describe('through one intermediate', () => {
    it('counts the smaller of what the miner sent and what the intermediate passed on', () => {
      const out = tx(MINER, X, '10', ACT + HOUR);
      const onward = tx(X, A1, '3', ACT + 2 * HOUR);
      const [loop] = findLoops([A1], [channel(A1, MINER)], [onward, out], rules);
      assert.equal(loop?.returned, parseFlop('3'));
      assert.equal(loop?.via, X);
      assert.equal(loop?.firstReturnAt, onward.at, 'the time the FLOP reached a member');
      assert.deepEqual(loop?.transfers, [out, onward], 'both legs are the evidence');
      const [other] = findLoops([A1], [channel(A1, MINER)], [tx(MINER, X, '3', ACT), tx(X, A1, '10', ACT + HOUR)], rules);
      assert.equal(other?.returned, parseFlop('3'));
    });

    it('adds up several transfers on each leg before taking the smaller', () => {
      const [loop] = findLoops(
        [A1],
        [channel(A1, MINER)],
        [tx(MINER, X, '2', ACT), tx(MINER, X, '2', ACT + HOUR), tx(X, A1, '1.5', ACT + 2 * HOUR), tx(X, A1, '1.5', ACT + 3 * HOUR)],
        rules,
      );
      assert.equal(loop?.returned, parseFlop('3'));
    });

    it('does not use a system account, a hub, a member or the miner as the intermediate', () => {
      const leg = (via: Address): Transfer[] => [tx(MINER, via, '5', ACT), tx(via, A1, '5', ACT + HOUR)];
      const channels = [channel(A1, MINER)];
      assert.deepEqual(findLoops([A1], channels, leg(FAUCET), rules), [], 'the faucet');
      assert.deepEqual(findLoops([A1], channels, leg(SPONSOR), rules), [], 'a sponsor');
      assert.deepEqual(findLoops([A1], channels, leg(X), rules, { hubs: new Set([X]) }), [], 'a hub');
      assert.equal(findLoops([A1], channels, leg(X), rules, { hubs: new Set([Y]) }).length, 1, 'a hub elsewhere changes nothing');
      // A member that receives from the miner is a direct return, never an intermediate.
      const [direct] = findLoops([A1, A2], channels, [tx(MINER, A2, '5', ACT), tx(A2, A1, '5', ACT + HOUR)], rules);
      assert.equal(direct?.returned, parseFlop('5'));
      assert.equal(direct?.via, undefined);
      assert.deepEqual(findLoops([A1], channels, [tx(MINER, MINER, '5', ACT)], rules), [], 'the miner to itself');
    });

    it('lets the caller choose the system accounts', () => {
      const leg = [tx(MINER, X, '5', ACT), tx(X, A1, '5', ACT + HOUR)];
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], leg, rules, { system: new Set([X]) }), []);
    });

    it('goes no further than rules.loops.maxIntermediates allows', () => {
      const leg = [tx(MINER, X, '5', ACT), tx(X, A1, '5', ACT + HOUR)];
      const none: Rules = { ...rules, loops: { ...rules.loops, maxIntermediates: 0 } };
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], leg, none), []);
    });

    it('does not follow a second hop', () => {
      const hops = [tx(MINER, X, '5', ACT), tx(X, Y, '5', ACT + HOUR), tx(Y, A1, '5', ACT + 2 * HOUR)];
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], hops, rules), []);
    });

    it('adds a direct return and several intermediates, naming the largest intermediate as `via`', () => {
      const [loop] = findLoops(
        [A1],
        [channel(A1, MINER)],
        [
          tx(MINER, A1, '1', ACT),
          tx(MINER, X, '2', ACT),
          tx(X, A1, '2', ACT + HOUR),
          tx(MINER, Y, '6', ACT),
          tx(Y, A1, '6', ACT + HOUR),
        ],
        rules,
      );
      assert.equal(loop?.returned, parseFlop('9'));
      assert.equal(loop?.via, Y);
      assert.equal(loop?.transfers.length, 5);
    });

    it('leaves `via` unset when every return was direct', () => {
      const [loop] = findLoops([A1], [channel(A1, MINER)], [tx(MINER, A1, '5', ACT)], rules);
      assert.equal(loop?.via, undefined);
    });

    it('takes the timing of an intermediate return from the leg that reaches a member', () => {
      const [loop] = findLoops(
        [A1],
        [channel(A1, MINER)],
        [tx(MINER, X, '10', ACT - 3 * DAY), tx(X, A1, '4', ACT - 2 * DAY), tx(X, A1, '6', ACT + HOUR)],
        rules,
      );
      assert.equal(loop?.returned, parseFlop('10'));
      assert.equal(loop?.returnedBefore, parseFlop('4'));
      assert.equal(loop?.firstReturnAt, ACT - 2 * DAY);
    });

    it('never counts more as returned before activation than came back in all', () => {
      const [loop] = findLoops([A1], [channel(A1, MINER)], [tx(MINER, X, '3', ACT - DAY), tx(X, A1, '9', ACT - HOUR)], rules);
      assert.equal(loop?.returned, parseFlop('3'));
      assert.equal(loop?.returnedBefore, parseFlop('3'));
    });
  });

  describe('the result', () => {
    it('lists the biggest loop first, then by miner address', () => {
      const channels = [channel(A1, MINER), channel(A1, MINER2), channel(A1, wallet(12)), channel(A1, wallet(13))];
      const loops = findLoops(
        [A1],
        channels,
        [tx(MINER, A1, '2', ACT), tx(MINER2, A1, '9', ACT), tx(wallet(12), A1, '2', ACT), tx(wallet(13), A1, '1', ACT)],
        rules,
      );
      assert.deepEqual(loops.map((l) => l.miner), [MINER2, MINER, wallet(12), wallet(13)]);
    });

    it('is empty when there are no members, channels or transfers', () => {
      assert.deepEqual(findLoops([], [], [], rules), []);
      assert.deepEqual(findLoops([A1], [channel(A1, MINER)], [], rules), []);
    });

    it('changes none of its arguments and gives the same answer twice', () => {
      const members = [A1];
      const channels = [channel(A1, MINER)];
      const transfers = [tx(MINER, A1, '1', ACT + HOUR), tx(MINER, X, '2', ACT), tx(X, A1, '2', ACT + 1)];
      const before = JSON.stringify({ members, channels, transfers }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      const first = findLoops(members, channels, transfers, rules);
      const second = findLoops(members, channels, transfers, rules);
      assert.deepEqual(first, second);
      assert.equal(JSON.stringify({ members, channels, transfers }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), before);
    });
  });

  describe('recorded fixtures', () => {
    it('finds, for the top agent, the loop with its paired miner, including what came back before activation', () => {
      const top = AGENTS[0]!;
      const { agents, transfers, channels } = fixtureWorld();
      const { groups } = buildGroups(agents, transfers, rules, []);
      const group = groups.find((g) => g.agents.includes(top.address));
      assert.ok(group, 'the top agent is in a group');
      const loops = findLoops(group.agents, channels, transfers, rules);
      const loop = loops.find((l) => l.miner === top.miner);
      assert.ok(loop, 'the paired miner closes a loop');
      assert.ok(loop.paid > parseFlop('1000'), `paid ${loop.paid}`);
      assert.ok(loop.returned > parseFlop('1000'), `returned ${loop.returned}`);
      assert.ok(loop.returnedBefore > parseFlop('200'), `returnedBefore ${loop.returnedBefore}`);
      assert.ok(loop.returnedBefore < loop.returned);
      assert.ok(loop.firstReturnAt < ACT);
      assert.ok(loop.reachedDustAt < ACT);
      assert.ok(loop.transfers.every((t) => t.from === top.miner || t.to === top.miner));
      assert.ok(loops.length >= 5, `one loop per paired miner at least, got ${loops.length}`);
      for (let i = 1; i < loops.length; i++) assert.ok(loops[i - 1]!.returned >= loops[i]!.returned);
    });

    it('finds no loop for the honest wallet', () => {
      const { channels, transfers } = fixtureWorld();
      assert.deepEqual(findLoops([HONEST], channels, transfers, rules), []);
    });
  });
});
