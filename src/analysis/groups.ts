import { createHash } from 'node:crypto';
import type { Address, Rules, Transfer } from '../types.ts';

/** Agents that appear to share control, and the transfers that justify putting them together. */
export interface Group {
  /** Stable across runs: see `buildGroups`. */
  id: string;
  /** Sorted. Two or more. */
  agents: Address[];
  /** Filled in from red loops by a later step; `buildGroups` leaves it empty. */
  miners: Address[];
  /** The transfers that link the members: direct agent-to-agent ones, and those to a shared intermediate. Oldest first. */
  links: Transfer[];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Oldest first, then by id, so equal-time transfers have one order. */
function byTimeThenId(a: Transfer, b: Transfer): number {
  return a.at !== b.at ? a.at - b.at : compare(a.id, b.id);
}

/** The addresses of `rules.systemAccounts`. */
function systemOf(rules: Rules): Set<Address> {
  return new Set(rules.systemAccounts.map((account) => account.address));
}

/** The edges that link wallets: each transfer id once, of at least `minTransfer`, between two different non-system addresses. */
function edgesOf(transfers: Transfer[], rules: Rules, system: ReadonlySet<Address>): Map<string, Transfer> {
  const edges = new Map<string, Transfer>();
  for (const t of transfers) {
    if (t.amount < rules.links.minTransfer || t.from === t.to || system.has(t.from) || system.has(t.to)) continue;
    if (!edges.has(t.id)) edges.set(t.id, t);
  }
  return edges;
}

/** Each address's distinct counterparties across `edges`, whichever way the transfer went. */
function counterpartiesOf(edges: ReadonlyMap<string, Transfer>): Map<Address, Set<Address>> {
  const counterparties = new Map<Address, Set<Address>>();
  const meet = (a: Address, b: Address): void => {
    const known = counterparties.get(a);
    if (known === undefined) counterparties.set(a, new Set([b]));
    else known.add(b);
  };
  for (const t of edges.values()) {
    meet(t.from, t.to);
    meet(t.to, t.from);
  }
  return counterparties;
}

/** The addresses with more than `rules.links.hubDegree` distinct counterparties. */
function hubsOf(counterparties: ReadonlyMap<Address, ReadonlySet<Address>>, rules: Rules): Set<Address> {
  const hubs = new Set<Address>();
  for (const [address, others] of counterparties) {
    if (others.size > rules.links.hubDegree) hubs.add(address);
  }
  return hubs;
}

/**
 * The hubs in `transfers`, sorted: the addresses with more than `rules.links.hubDegree` distinct counterparties
 * across the edges that `buildGroups` draws (transfers of at least `rules.links.minTransfer` between two non-system
 * addresses). `buildGroups` returns the same list for the same transfers. `system` is the set of system accounts and
 * defaults to `rules.systemAccounts`; a caller that passes one passes the whole set.
 */
export function findHubs(transfers: Transfer[], rules: Rules, system: ReadonlySet<Address> = systemOf(rules)): Address[] {
  return [...hubsOf(counterpartiesOf(edgesOf(transfers, rules, system)), rules)].sort(compare);
}

/** Union-find over addresses, with path compression. */
class Components {
  private readonly parent = new Map<Address, Address>();

  find(a: Address): Address {
    let root = a;
    for (let up = this.parent.get(root); up !== undefined; up = this.parent.get(root)) root = up;
    for (let node = a; node !== root; ) {
      const next = this.parent.get(node) as Address;
      this.parent.set(node, root);
      node = next;
    }
    return root;
  }

  union(a: Address, b: Address): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

/** `g-` and the first 8 hex characters of sha256 of `seed`. */
function idFor(seed: string): string {
  return `g-${createHash('sha256').update(seed).digest('hex').slice(0, 8)}`;
}

/** A group's id for the first time: from its lowest agent, or from that and a counter if another group already has it. */
function freshId(lowestAgent: Address, taken: ReadonlySet<string>): string {
  let id = idFor(lowestAgent);
  for (let attempt = 1; taken.has(id); attempt += 1) id = idFor(`${lowestAgent}#${attempt}`);
  return id;
}

/**
 * Groups of agents that look to be under common control, from the transfers between them.
 *
 * An edge is a transfer of at least `rules.links.minTransfer` from one address to another where neither is a
 * system account; it counts the same in either direction, and each transfer id counts once. An address with more
 * than `rules.links.hubDegree` distinct edge counterparties is a hub. Hubs are returned (sorted) for review,
 * and are never grouped and never used as an intermediate, so a hub agent is in no group.
 *
 * Two agents are linked by an edge between them, or by both having an edge to the same intermediate: a wallet
 * that is neither an agent, a hub nor a system account. A group is a set of two or more agents joined by such
 * links, directly or through other agents. Its `links` are the edges that justify it: those between two
 * members, and those between a member and an intermediate that touches two or more agents.
 *
 * Ids are stable. A new group is named from its lowest agent: `g-` and the first 8 hex characters of sha256 of
 * that address. A group that shares an agent with a group in `previous` takes the id of the first such group in
 * `previous` order, so on a merge the oldest id survives. If a previous group splits and several groups would
 * take its id, the one holding the previous group's lowest agent keeps it (if that agent is in none of them, the
 * one holding its lowest agent that is) and the rest get new ids. Ids are unique in the result, which is sorted by id.
 *
 * Pure: no I/O, no clock, and it changes none of its arguments.
 */
export function buildGroups(
  agents: Set<Address>,
  transfers: Transfer[],
  rules: Rules,
  previous: Group[],
): { groups: Group[]; hubs: Address[] } {
  const edges = edgesOf(transfers, rules, systemOf(rules));
  const counterparties = counterpartiesOf(edges);
  const hubSet = hubsOf(counterparties, rules);
  const hubs = [...hubSet].sort(compare);

  /** An agent that is not a hub. */
  const groupable = (address: Address): boolean => agents.has(address) && !hubSet.has(address);

  // Direct links: an edge between two groupable agents.
  const direct = [...edges.values()].filter((t) => groupable(t.from) && groupable(t.to));
  // Indirect links: a wallet that is no agent, hub or system account, and has edges to two or more groupable agents.
  const through = new Set<Address>();
  const components = new Components();
  const members = new Set<Address>();
  for (const t of direct) {
    components.union(t.from, t.to);
    members.add(t.from).add(t.to);
  }
  for (const [address, others] of counterparties) {
    if (agents.has(address) || hubSet.has(address)) continue;
    const touched = [...others].filter(groupable);
    if (touched.length < 2) continue;
    through.add(address);
    for (const a of touched) {
      components.union(touched[0] as Address, a);
      members.add(a);
    }
  }

  const byRoot = new Map<Address, { agents: Address[]; links: Transfer[] }>();
  for (const a of members) {
    const root = components.find(a);
    const draft = byRoot.get(root);
    if (draft === undefined) byRoot.set(root, { agents: [a], links: [] });
    else draft.agents.push(a);
  }
  // The edges that justify a group: direct ones, and those from a member to an intermediate that links two or more.
  const viaIntermediate = [...edges.values()].filter(
    (t) => (groupable(t.from) && through.has(t.to)) || (groupable(t.to) && through.has(t.from)),
  );
  for (const t of [...direct, ...viaIntermediate]) {
    byRoot.get(components.find(groupable(t.from) ? t.from : t.to))?.links.push(t);
  }

  const drafts = [...byRoot.values()].filter((draft) => draft.agents.length >= 2);
  for (const draft of drafts) {
    draft.agents.sort(compare);
    draft.links.sort(byTimeThenId);
  }
  drafts.sort((a, b) => compare(a.agents[0] as Address, b.agents[0] as Address));

  // Which previous group each draft would take its id from: the first one it shares an agent with.
  const claimants = new Map<number, number[]>();
  drafts.forEach((draft, index) => {
    const members = new Set(draft.agents);
    const first = previous.findIndex((p) => p.agents.some((a) => members.has(a)));
    if (first === -1) return;
    const list = claimants.get(first);
    if (list === undefined) claimants.set(first, [index]);
    else list.push(index);
  });

  const ids: (string | undefined)[] = drafts.map(() => undefined);
  const taken = new Set<string>();
  for (const [first, claiming] of claimants) {
    const prior = previous[first] as Group;
    let winner = claiming[0] as number;
    if (claiming.length > 1) {
      const holders = [...prior.agents].sort(compare);
      winner = holders
        .map((a) => claiming.find((index) => drafts[index]?.agents.includes(a)))
        .find((index) => index !== undefined) ?? winner;
    }
    if (taken.has(prior.id)) continue; // a malformed `previous` that repeats an id: the second claimant gets a new one
    ids[winner] = prior.id;
    taken.add(prior.id);
  }
  drafts.forEach((draft, index) => {
    if (ids[index] !== undefined) return;
    const id = freshId(draft.agents[0] as Address, taken);
    ids[index] = id;
    taken.add(id);
  });

  const groups = drafts.map((draft, index): Group => ({ id: ids[index] as string, agents: draft.agents, miners: [], links: draft.links }));
  groups.sort((a, b) => compare(a.id, b.id));
  return { groups, hubs };
}
