import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildGroups, findHubs, type Group } from '../../src/analysis/groups.ts';
import { loadRules } from '../../src/config.ts';
import { decodeFixture } from '../../src/explorer/fixture.ts';
import type { Address, Rules, Transfer } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';

const RULES_PATH = fileURLToPath(new URL('../../config/rules.yaml', import.meta.url));
const FIXTURES = new URL('../fixtures/', import.meta.url);
const FAUCET = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';
const SPONSOR = '5HiY9VZSx9N8kYmj7GDCsrzERUjKJYErJpGJGyxwDqBvk5id';

// The four top agents of Appendix A, and the fifth.
const TOP_FOUR = [
  '5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1',
  '5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW',
  '5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK',
  '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY',
];
const HONEST = '5C56EFzpbb9gFBrqsLYoDRtcigSbE26fBqPaS1qQvjddWBvD';
const FIFTH = '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp';

/** A synthetic wallet. Any string works as an address here: `buildGroups` never decodes one. */
function wallet(n: number): Address {
  return `5Wallet${String(n).padStart(4, '0')}`;
}

/** The id a new group gets: `g-` and the first 8 hex characters of sha256 of its lowest agent. */
function freshId(lowestAgent: Address): string {
  return `g-${createHash('sha256').update(lowestAgent).digest('hex').slice(0, 8)}`;
}

const NO_GROUPS: Group[] = [];

describe('buildGroups', () => {
  let rules: Rules;
  let n = 0;

  before(() => {
    rules = loadRules(RULES_PATH);
  });

  /** One transfer of `flop` FLOP with a fresh id. `at` defaults to the order the transfers were made in. */
  function tx(from: Address, to: Address, flop: string, at?: number): Transfer {
    n += 1;
    return { id: `t${String(n).padStart(4, '0')}`, from, to, amount: parseFlop(flop), at: at ?? n };
  }

  function build(agents: Address[], transfers: Transfer[], previous: Group[] = NO_GROUPS, withRules: Rules = rules) {
    return buildGroups(new Set(agents), transfers, withRules, previous);
  }

  function group(id: string, agents: Address[]): Group {
    return { id, agents: [...agents].sort(), miners: [], links: [] };
  }

  describe('recorded fixtures', () => {
    /**
     * Every recorded fixture merged into one transfer list (a transfer appears in the fixtures of both ends, so it is
     * kept once, by id). In the fixture world an address is an agent when its own fixture lists at least one channel
     * with it as the agent: that is who holds vouchers here. The feeders that topped up the top four are agents too.
     */
    function fixtureWorld(): { agents: Set<Address>; transfers: Transfer[] } {
      const agents = new Set<Address>();
      const byId = new Map<string, Transfer>();
      for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith('.json'))) {
        const fixture = decodeFixture(readFileSync(new URL(file, FIXTURES), 'utf8'));
        if (fixture.channels.some((channel) => channel.agent === fixture.address)) agents.add(fixture.address);
        for (const transfer of fixture.transfers) byId.set(transfer.id, transfer);
      }
      return { agents, transfers: [...byId.values()] };
    }

    it('puts the four top agents in one group, linked through the wallets that fed them', () => {
      const { agents, transfers } = fixtureWorld();
      const { groups, hubs } = buildGroups(agents, transfers, rules, NO_GROUPS);
      const holding = groups.filter((g) => TOP_FOUR.some((a) => g.agents.includes(a)));
      assert.equal(holding.length, 1, 'the four sit in a single group');
      const [top] = holding;
      for (const a of TOP_FOUR) assert.ok(top?.agents.includes(a), `${a} is in the group`);
      assert.deepEqual(hubs, [], 'no wallet in the recorded data is a hub');
      assert.deepEqual(top?.miners, []);
      assert.ok((top?.links.length ?? 0) > 0);
      assert.ok(!groups.some((g) => g.agents.includes(HONEST)), 'the honest wallet, funded only by the faucet, is in no group');
    });

    it('also groups the fifth agent with them, because its feeder is also a feeder of the second', () => {
      // 5F1QQL took 3 FLOP ten times from 5Fq5jm, and 5Fq5jm sent 3 FLOP to 5Dw2dM. Whatever the chain shows.
      const { agents, transfers } = fixtureWorld();
      const { groups } = buildGroups(agents, transfers, rules, NO_GROUPS);
      const top = groups.find((g) => g.agents.includes(TOP_FOUR[0]!));
      assert.ok(top?.agents.includes(FIFTH));
    });

    it('lists only agents, each once, and every link touches a member or its intermediate', () => {
      const { agents, transfers } = fixtureWorld();
      const { groups } = buildGroups(agents, transfers, rules, NO_GROUPS);
      const seen = new Set<Address>();
      for (const g of groups) {
        assert.ok(g.agents.length >= 2);
        assert.deepEqual(g.agents, [...g.agents].sort());
        for (const a of g.agents) {
          assert.ok(agents.has(a), `${a} is an agent`);
          assert.ok(!seen.has(a), `${a} is in one group only`);
          seen.add(a);
        }
        for (const t of g.links) {
          assert.ok(t.amount >= rules.links.minTransfer);
          assert.ok(g.agents.includes(t.from) || g.agents.includes(t.to));
          assert.notEqual(t.from, FAUCET);
          assert.notEqual(t.to, FAUCET);
        }
      }
    });

    it('is stable: running again with the groups it returned gives the same groups', () => {
      const { agents, transfers } = fixtureWorld();
      const first = buildGroups(agents, transfers, rules, NO_GROUPS);
      const second = buildGroups(agents, transfers, rules, first.groups);
      assert.deepEqual(second, first);
    });
  });

  describe('edges', () => {
    it('links two agents by a direct transfer, whichever way it went', () => {
      const [a, b, c, d] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const { groups, hubs } = build([a, b, c, d], [tx(b, a, '5'), tx(c, d, '5')]);
      assert.deepEqual(groups.map((g) => g.agents).sort(), [[a, b], [c, d]]);
      assert.deepEqual(hubs, []);
    });

    it('does not link on a 0.39 FLOP transfer, and links on a 0.4 FLOP one', () => {
      const a = wallet(1);
      const b = wallet(2);
      const m = wallet(3);
      assert.equal(rules.links.minTransfer, parseFlop('0.4'));
      const { groups } = build([a, b], [tx(a, b, '0.39')]);
      assert.deepEqual(groups, []);
      // Nor through an intermediate.
      const viaM = build([a, b], [tx(m, a, '0.39'), tx(m, b, '0.39')]);
      assert.deepEqual(viaM.groups, []);
      // At 0.4 FLOP both link.
      assert.deepEqual(build([a, b], [tx(a, b, '0.4')]).groups.map((g) => g.agents), [[a, b]]);
      assert.deepEqual(build([a, b], [tx(m, a, '0.4'), tx(m, b, '0.4')]).groups.map((g) => g.agents), [[a, b]]);
    });

    it('links at exactly the minimum transfer and not a planck below it', () => {
      const a = wallet(1);
      const b = wallet(2);
      const c = wallet(3);
      const exactly = tx(a, b, '0.4');
      assert.equal(exactly.amount, rules.links.minTransfer);
      const below: Transfer = { id: 'below', from: a, to: c, amount: rules.links.minTransfer - 1n, at: 1 };
      const { groups } = build([a, b, c], [exactly, below]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [a, b]);
      assert.deepEqual(groups[0]?.links, [exactly]);
    });

    it('adds up nothing: many small transfers never link', () => {
      const a = wallet(1);
      const b = wallet(2);
      const small = Array.from({ length: 40 }, () => tx(a, b, '0.39'));
      assert.deepEqual(build([a, b], small).groups, []);
    });

    it('never links through the faucet or a sponsor, as sender or as receiver', () => {
      const a = wallet(1);
      const b = wallet(2);
      const { groups, hubs } = build(
        [a, b],
        [tx(FAUCET, a, '10'), tx(FAUCET, b, '10'), tx(SPONSOR, a, '250'), tx(SPONSOR, b, '250'), tx(a, FAUCET, '3'), tx(b, FAUCET, '3')],
      );
      assert.deepEqual(groups, []);
      assert.deepEqual(hubs, []);
    });

    it('does not count a system account towards a hub', () => {
      const agents = Array.from({ length: 30 }, (_, i) => wallet(i + 1));
      const { groups, hubs } = build(agents, agents.map((a) => tx(FAUCET, a, '10')));
      assert.deepEqual(groups, []);
      assert.deepEqual(hubs, []);
    });

    it('ignores a transfer from an address to itself', () => {
      const a = wallet(1);
      assert.deepEqual(build([a], [tx(a, a, '50')]).groups, []);
    });
  });

  describe('intermediates', () => {
    it('links two agents that both have edges to the same non-agent wallet', () => {
      const [a, b, m] = [wallet(1), wallet(2), wallet(3)] as [Address, Address, Address];
      const into = tx(m, a, '6');
      const out = tx(b, m, '6');
      const { groups } = build([a, b], [into, out]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [a, b]);
      assert.deepEqual(groups[0]?.links, [into, out]);
    });

    it('does not link on an intermediate that only touches one agent, and leaves its edge out of every group', () => {
      const [a, b, c, m] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const { groups } = build([a, b, c], [tx(m, a, '6'), tx(b, m, '6'), tx(m, c, '0.2'), tx(a, wallet(9), '6')]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [a, b]);
      assert.equal(groups[0]?.links.length, 2, 'only the two edges through m justify the group');
    });

    it('does not follow two hops: a chain of two non-agent wallets links nobody', () => {
      const [a, b, m1, m2] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const { groups } = build([a, b], [tx(m1, a, '6'), tx(m1, m2, '6'), tx(m2, b, '6')]);
      assert.deepEqual(groups, []);
    });

    it('chains through an agent: a-b and b-c make one group of three', () => {
      const [a, b, c] = [wallet(1), wallet(2), wallet(3)] as [Address, Address, Address];
      const { groups } = build([a, b, c], [tx(a, b, '3'), tx(b, c, '3')]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [a, b, c]);
    });

    it('joins components through shared intermediates: a-m-b and b-n-c make one group of three', () => {
      const [a, b, c, m, nn] = [wallet(1), wallet(2), wallet(3), wallet(4), wallet(5)] as [Address, Address, Address, Address, Address];
      const { groups } = build([a, b, c], [tx(m, a, '4'), tx(m, b, '4'), tx(nn, b, '4'), tx(nn, c, '4')]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [a, b, c]);
      assert.equal(groups[0]?.links.length, 4);
    });

    it('links every agent an intermediate touches, not just a pair', () => {
      const m = wallet(9);
      const agents = [wallet(1), wallet(2), wallet(3), wallet(4)];
      const { groups } = build(agents, agents.map((a) => tx(m, a, '2')));
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, agents);
      assert.equal(groups[0]?.links.length, 4);
    });

    it('treats a busy wallet below the hub limit as an ordinary intermediate', () => {
      // A wallet outside the agent set is an intermediate, however many counterparties it has, up to the hub limit.
      const [a, b, m] = [wallet(1), wallet(2), wallet(3)] as [Address, Address, Address];
      const busy = Array.from({ length: 10 }, (_, i) => tx(m, wallet(100 + i), '2'));
      const { groups, hubs } = build([a, b], [tx(m, a, '2'), tx(m, b, '2'), ...busy]);
      assert.deepEqual(hubs, [], '11 counterparties is not above the hub limit of 20');
      assert.deepEqual(groups[0]?.agents, [a, b]);
    });
  });

  describe('hubs', () => {
    it('makes an address that sends to 25 agents a hub, and produces no group', () => {
      const hub = wallet(500);
      const agents = Array.from({ length: 25 }, (_, i) => wallet(i + 1));
      const { groups, hubs } = build(agents, agents.map((a) => tx(hub, a, '3')));
      assert.deepEqual(hubs, [hub]);
      assert.deepEqual(groups, []);
    });

    it('keeps an address with exactly hubDegree counterparties out of the hubs', () => {
      const centre = wallet(500);
      const agents = Array.from({ length: rules.links.hubDegree }, (_, i) => wallet(i + 1));
      const { groups, hubs } = build(agents, agents.map((a) => tx(centre, a, '3')));
      assert.deepEqual(hubs, []);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, agents);
    });

    it('is what findHubs returns for the same transfers, with system accounts ignored and a different set on request', () => {
      const centre = wallet(500);
      const senders = Array.from({ length: 11 }, (_, i) => wallet(i + 1));
      const receivers = Array.from({ length: 10 }, (_, i) => wallet(i + 50));
      const transfers = [
        ...senders.map((s) => tx(s, centre, '2')),
        ...receivers.map((r) => tx(centre, r, '2')),
        ...Array.from({ length: 30 }, (_, i) => tx(FAUCET, wallet(200 + i), '10')),
      ];
      assert.deepEqual(findHubs(transfers, rules), [centre]);
      assert.deepEqual(findHubs(transfers, rules), build([], transfers).hubs);
      assert.deepEqual(findHubs(transfers, rules, new Set([FAUCET, ...senders])), [], 'with its senders treated as system accounts the centre has 10');
      assert.deepEqual(findHubs([], rules), []);
    });

    it('counts distinct counterparties, not transfers', () => {
      const centre = wallet(500);
      const a = wallet(1);
      const repeated = Array.from({ length: 50 }, () => tx(centre, a, '3'));
      assert.deepEqual(build([a], repeated).hubs, []);
    });

    it('counts counterparties in both directions', () => {
      const centre = wallet(500);
      const senders = Array.from({ length: 11 }, (_, i) => wallet(i + 1));
      const receivers = Array.from({ length: 10 }, (_, i) => wallet(i + 50));
      const transfers = [...senders.map((s) => tx(s, centre, '2')), ...receivers.map((r) => tx(centre, r, '2'))];
      assert.deepEqual(build([], transfers).hubs, [centre]);
    });

    it('leaves a hub agent out of every group, including its direct links', () => {
      const hubAgent = wallet(500);
      const others = Array.from({ length: 25 }, (_, i) => wallet(i + 1));
      const [first, second] = others as [Address, Address];
      const { groups, hubs } = build([hubAgent, ...others], [...others.map((o) => tx(hubAgent, o, '3')), tx(first, second, '3')]);
      assert.deepEqual(hubs, [hubAgent]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [first, second], 'the two still link to each other, but not through the hub');
      assert.ok(groups[0]?.links.every((t) => t.from !== hubAgent && t.to !== hubAgent));
    });

    it('never uses a hub as an intermediate, even for one pair of agents', () => {
      const hub = wallet(500);
      const [a, b] = [wallet(1), wallet(2)] as [Address, Address];
      const filler = Array.from({ length: 23 }, (_, i) => wallet(100 + i));
      const { groups, hubs } = build([a, b], [tx(hub, a, '5'), tx(hub, b, '5'), ...filler.map((f) => tx(hub, f, '5'))]);
      assert.deepEqual(hubs, [hub]);
      assert.deepEqual(groups, []);
    });

    it('returns hubs sorted, and every hub, agent or not', () => {
      const [h1, h2] = [wallet(900), wallet(800)] as [Address, Address];
      const crowd = Array.from({ length: 21 }, (_, i) => wallet(i + 1));
      const transfers = [...crowd.map((c) => tx(h1, c, '2')), ...crowd.map((c) => tx(c, h2, '2'))];
      const { hubs } = build([h1], transfers);
      assert.deepEqual(hubs, [h2, h1]);
    });

    it('honours a different hubDegree from the rules', () => {
      const centre = wallet(500);
      const agents = [wallet(1), wallet(2), wallet(3)];
      const strict: Rules = { ...rules, links: { ...rules.links, hubDegree: 2 } };
      const { groups, hubs } = build(agents, agents.map((a) => tx(centre, a, '3')), NO_GROUPS, strict);
      assert.deepEqual(hubs, [centre]);
      assert.deepEqual(groups, []);
    });
  });

  describe('group contents', () => {
    it('sorts agents, and sorts links by time then id with each transfer once', () => {
      const [a, b, c] = [wallet(3), wallet(1), wallet(2)] as [Address, Address, Address];
      const late = { ...tx(a, b, '3'), at: 900 };
      const early = { ...tx(b, c, '3'), at: 100 };
      const tieB = { ...tx(c, a, '3'), id: 'b', at: 500 };
      const tieA = { ...tx(a, c, '3'), id: 'a', at: 500 };
      const { groups } = build([a, b, c], [late, early, tieB, tieA, early]);
      assert.equal(groups.length, 1);
      assert.deepEqual(groups[0]?.agents, [b, c, a]);
      assert.deepEqual(groups[0]?.links.map((t) => t.id), [early.id, 'a', 'b', late.id]);
    });

    it('leaves miners empty and returns nothing for no agents or no transfers', () => {
      const [a, b] = [wallet(1), wallet(2)] as [Address, Address];
      assert.deepEqual(build([a, b], [tx(a, b, '3')]).groups[0]?.miners, []);
      assert.deepEqual(build([], [tx(a, b, '3')]), { groups: [], hubs: [] });
      assert.deepEqual(build([a, b], []), { groups: [], hubs: [] });
    });

    it('does not count a transfer that appears twice in the input twice', () => {
      const [a, b] = [wallet(1), wallet(2)] as [Address, Address];
      const t = tx(a, b, '3');
      assert.deepEqual(build([a, b], [t, t, { ...t }]).groups[0]?.links, [t]);
    });

    it('gives the same groups whatever order the transfers and agents come in', () => {
      const agents = Array.from({ length: 6 }, (_, i) => wallet(i + 1));
      const transfers = [tx(agents[0]!, agents[1]!, '3'), tx(agents[2]!, wallet(9), '3'), tx(agents[3]!, wallet(9), '3'), tx(agents[4]!, agents[5]!, '3')];
      const forward = build(agents, transfers);
      const backward = build([...agents].reverse(), [...transfers].reverse());
      assert.deepEqual(backward, forward);
      assert.equal(forward.groups.length, 3);
    });

    it('does not change its inputs', () => {
      const [a, b, c] = [wallet(1), wallet(2), wallet(3)] as [Address, Address, Address];
      const agents = new Set([a, b, c]);
      const transfers = [tx(a, b, '3'), tx(c, b, '3')];
      const copy = structuredClone(transfers);
      const previous = [group('g-old', [a, b])];
      const previousCopy = structuredClone(previous);
      buildGroups(agents, transfers, rules, previous);
      assert.deepEqual([...agents], [a, b, c]);
      assert.deepEqual(transfers, copy);
      assert.deepEqual(previous, previousCopy);
    });
  });

  describe('stable ids', () => {
    it('gives a new group g- and the first 8 hex characters of sha256 of its lowest agent', () => {
      const [a, b] = [wallet(7), wallet(3)] as [Address, Address];
      const { groups } = build([a, b], [tx(a, b, '3')]);
      assert.equal(groups[0]?.id, freshId(b));
      assert.match(groups[0]?.id ?? '', /^g-[0-9a-f]{8}$/);
    });

    it('keeps the id when run again with the previous groups', () => {
      const [a, b] = [wallet(1), wallet(2)] as [Address, Address];
      const transfers = [tx(a, b, '3')];
      const first = build([a, b], transfers);
      const again = build([a, b], transfers, first.groups);
      assert.equal(again.groups[0]?.id, first.groups[0]?.id);
    });

    it('keeps a previous id when the group gains an agent', () => {
      const [a, b, c] = [wallet(2), wallet(3), wallet(1)] as [Address, Address, Address];
      const first = build([a, b], [tx(a, b, '3')]);
      const grown = build([a, b, c], [tx(a, b, '3'), tx(c, a, '3')], first.groups);
      assert.deepEqual(grown.groups[0]?.agents, [c, a, b]);
      assert.equal(grown.groups[0]?.id, freshId(a), 'the id came from the old lowest agent, not the new one');
      assert.notEqual(grown.groups[0]?.id, freshId(c));
    });

    it('keeps the id when the group loses its lowest agent', () => {
      const [a, b, c] = [wallet(1), wallet(2), wallet(3)] as [Address, Address, Address];
      const first = build([a, b, c], [tx(a, b, '3'), tx(b, c, '3')]);
      const smaller = build([b, c], [tx(b, c, '3')], first.groups);
      assert.equal(smaller.groups[0]?.id, first.groups[0]?.id);
    });

    it('keeps the first id in previous order when two previous groups merge', () => {
      const [a, b, c, d] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      // The second previous group has the lower agents, so sorted order and previous order disagree.
      const previous = [group('g-first', [c, d]), group('g-second', [a, b])];
      const { groups } = build([a, b, c, d], [tx(a, b, '3'), tx(b, c, '3'), tx(c, d, '3')], previous);
      assert.equal(groups.length, 1);
      assert.equal(groups[0]?.id, 'g-first');
      const reversed = build([a, b, c, d], [tx(a, b, '3'), tx(b, c, '3'), tx(c, d, '3')], [previous[1]!, previous[0]!]);
      assert.equal(reversed.groups[0]?.id, 'g-second');
    });

    it('lets the part with the previous lowest agent keep the id when a group splits, and gives the other a fresh id', () => {
      const [a, b, c, d] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const previous = [group('g-old', [a, b, c, d])];
      // Listing the agents in a different order must not matter.
      const { groups } = build([d, c, b, a], [tx(c, d, '3'), tx(a, b, '3')], previous);
      assert.equal(groups.length, 2);
      const withLowest = groups.find((g) => g.agents.includes(a));
      const other = groups.find((g) => g.agents.includes(c));
      assert.equal(withLowest?.id, 'g-old');
      assert.equal(other?.id, freshId(c));
    });

    it('lets the part with the previous lowest surviving agent keep the id when the previous lowest agent left', () => {
      const [a, b, c, d] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const e = wallet(0);
      const previous = [group('g-old', [a, b, c, d])];
      // `a` is no longer an agent. `b` is the lowest agent the previous group still has, and it sits in {e, c, d}'s rival.
      const { groups } = build([b, c, d, e, wallet(5)], [tx(b, wallet(5), '3'), tx(e, c, '3'), tx(c, d, '3')], previous);
      assert.equal(groups.length, 2);
      assert.equal(groups.find((g) => g.agents.includes(b))?.id, 'g-old');
      assert.equal(groups.find((g) => g.agents.includes(c))?.id, freshId(e));
    });

    it('gives a new group that overlaps no previous group a fresh id, beside one that kept its id', () => {
      const [a, b, c, d] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const previous = [group('g-kept', [a, b])];
      const { groups } = build([a, b, c, d], [tx(a, b, '3'), tx(c, d, '3')], previous);
      assert.deepEqual(groups.map((g) => g.id).sort(), ['g-kept', freshId(c)].sort());
    });

    it('drops the id of a previous group that no longer exists', () => {
      const [a, b] = [wallet(1), wallet(2)] as [Address, Address];
      const { groups } = build([a, b], [tx(a, b, '3')], [group('g-gone', [wallet(8), wallet(9)])]);
      assert.equal(groups[0]?.id, freshId(a));
    });

    it('keeps every id unique, even when a fresh id would repeat one inherited from a previous group', () => {
      const [b, c, d, e] = [wallet(2), wallet(3), wallet(4), wallet(5)] as [Address, Address, Address, Address];
      // The previous group {c, d} carries the id that a new group with lowest agent `b` would get.
      const inherited = freshId(b);
      const previous = [group(inherited, [c, d])];
      const { groups } = build([b, c, d, e], [tx(c, d, '3'), tx(b, e, '3')], previous);
      assert.equal(groups.length, 2);
      assert.equal(new Set(groups.map((g) => g.id)).size, 2);
      assert.equal(groups.find((g) => g.agents.includes(c))?.id, inherited);
      assert.match(groups.find((g) => g.agents.includes(b))?.id ?? '', /^g-[0-9a-f]{8}$/);
    });

    it('sorts the groups by id', () => {
      const agents = Array.from({ length: 12 }, (_, i) => wallet(i + 1));
      const transfers = [0, 2, 4, 6, 8, 10].map((i) => tx(agents[i]!, agents[i + 1]!, '3'));
      const { groups } = build(agents, transfers);
      assert.equal(groups.length, 6);
      const ids = groups.map((g) => g.id);
      assert.deepEqual(ids, [...ids].sort());
    });

    it('is stable across three runs as the group grows and then merges with another', () => {
      const [a, b, c, d] = [wallet(1), wallet(2), wallet(3), wallet(4)] as [Address, Address, Address, Address];
      const ab = tx(a, b, '3');
      const cd = tx(c, d, '3');
      const bc = tx(b, c, '3');
      const one = build([a, b, c, d], [ab, cd]);
      const idAb = one.groups.find((g) => g.agents.includes(a))?.id;
      const idCd = one.groups.find((g) => g.agents.includes(c))?.id;
      assert.notEqual(idAb, idCd);
      const two = build([a, b, c, d], [ab, cd, bc], one.groups);
      assert.equal(two.groups.length, 1);
      const [oldest] = [...one.groups];
      assert.equal(two.groups[0]?.id, oldest?.id, 'the first previous group in order is the oldest');
      const three = build([a, b, c, d], [ab, cd, bc], two.groups);
      assert.deepEqual(three, two);
    });
  });
});
