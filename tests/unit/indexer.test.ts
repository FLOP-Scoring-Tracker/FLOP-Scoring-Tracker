import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { encodeAddress } from '@polkadot/util-crypto';
import { backfillSince } from '../../src/analysis/flags.ts';
import { buildGroups } from '../../src/analysis/groups.ts';
import { findLoops } from '../../src/analysis/loops.ts';
import { ExplorerClient } from '../../src/explorer/client.ts';
import type { AgentStanding } from '../../src/analysis/takedowns.ts';
import type { IndexerApi, MinerRecords, PouiSlashEvent, SponsorPositionState } from '../../src/indexer/chain.ts';
import type { SlashCounters } from '../../src/analysis/takedowns.ts';
import { runIndex, type IndexerDeps } from '../../src/indexer.ts';
import { DEFAULT_REFRESH, ExplorerDownError, WalletFetcher, movedVouchersTo } from '../../src/indexer/wallets.ts';
import { buildSite } from '../../src/site/build.ts';
import { readState, writeAttempt } from '../../src/state/store.ts';
import type { Address, AppealDecision, Channel, Rules, Transfer } from '../../src/types.ts';
import { flopText, parseFlop } from '../../src/units.ts';
import { AGENTS, CARRY_AT_ACTIVATION, FAUCET, HONEST, SPONSOR, fixtureWorld, rules as loadTestRules } from '../helpers/world.ts';

/** Noon on 1 Dec: 29 h after activation, so the estimate is 36.1 FLOP. */
const NOW = Date.parse('2026-12-01T12:00:00Z');
const HOUR = 3_600_000;
const BLOCK = 520_420;
const BASE = 'https://explorer.test/api';

/** A FLOP programme account from rules.yaml (the labs subsidy), and a sponsor that only the explorer lists. */
const PROGRAMME = '5FBjAPdW3uBt5gg7kojtpDKqpnV957h3QKytcCzGpibcK8gG';
const RUNTIME_SPONSOR = encodeAddress(new Uint8Array(32).fill(7), 42);
/** Synthetic wallets: two candidates funded only by system accounts, a zero-voucher holder, a stray miner. */
const W1 = encodeAddress(new Uint8Array(32).fill(11), 42);
const W2 = encodeAddress(new Uint8Array(32).fill(12), 42);
const ZERO = encodeAddress(new Uint8Array(32).fill(13), 42);
const STRAY_MINER = encodeAddress(new Uint8Array(32).fill(14), 42);
const MOVED_TO = encodeAddress(new Uint8Array(32).fill(15), 42);

const flop = parseFlop;
const ACT = Date.parse('2026-11-30T06:51:13Z');

const world = fixtureWorld();
const TOP = new Set(AGENTS.map((a) => a.address));
const FEEDERS = [...world.agents].filter((a) => !TOP.has(a) && a !== HONEST).sort();

/** Transfers only system accounts make: the programme account and a runtime sponsor fund W1 and W2. */
const SYSTEM_TRANSFERS: Transfer[] = [
  { id: '0xsys1', from: PROGRAMME, to: W1, amount: flop('30'), at: ACT + 2 * HOUR },
  { id: '0xsys2', from: PROGRAMME, to: W2, amount: flop('30'), at: ACT + 3 * HOUR },
  { id: '0xsys3', from: RUNTIME_SPONSOR, to: W1, amount: flop('30'), at: ACT + 4 * HOUR },
  { id: '0xsys4', from: RUNTIME_SPONSOR, to: W2, amount: flop('30'), at: ACT + 5 * HOUR },
  { id: '0xsys5', from: PROGRAMME, to: AGENTS[0]!.address, amount: flop('50'), at: ACT + 6 * HOUR },
];

/** A channel the explorer lists under 5F1QQL that belongs to another agent: it must be dropped. */
const MISMATCHED_CHANNEL: Channel = {
  id: '0xmismatch',
  agent: AGENTS[0]!.address,
  miner: STRAY_MINER,
  escrow: flop('500'),
  minerPaid: flop('400'),
  status: 'settled',
  openedAt: ACT + HOUR,
  settledAt: ACT + 2 * HOUR,
};

function defaultHolders(): Map<Address, bigint> {
  const holders = new Map<Address, bigint>();
  for (const agent of AGENTS) holders.set(agent.address, flop(agent.vouchers));
  for (const feeder of FEEDERS) holders.set(feeder, flop('5'));
  holders.set(HONEST, flop('19.96'));
  holders.set(W1, flop('60'));
  holders.set(W2, flop('60'));
  holders.set(ZERO, 0n);
  return holders;
}

interface FakeChain {
  holders?: Map<Address, bigint>;
  fail?: boolean;
  /** The finalized head (default BLOCK). */
  head?: number;
  /** Slash records and blacklist entries in chain state, by miner (default none). */
  records?: Map<Address, MinerRecords>;
  /** Miners' stakes (default 1,000 FLOP each). */
  stakes?: Map<Address, bigint>;
  /** Agents' identities and voucher accounts (default no identity and a liquid account). */
  standings?: Map<Address, AgentStanding>;
  /** Miners' sponsor positions (default none). */
  positions?: Map<Address, SponsorPositionState[]>;
  /** The plain slash counters (default all 0). */
  counters?: SlashCounters;
  /** flopPoui.MinerSlashed events by block. */
  pouiEvents?: Map<number, PouiSlashEvent[]>;
  /** The takedown-check reads fail, as after their retries. */
  standingFails?: boolean;
  /** The takedown-check reads never answer. */
  standingHangs?: boolean;
  /** Each takedown-check read made, with the accounts it asked about. */
  reads?: { read: string; accounts: Address[] }[];
}

/** A stub chain: holders as given, the recorded carry for the five agents (0 for the rest), no validators. */
function fakeConnect(chain: FakeChain = {}): IndexerDeps['connect'] {
  return async () => {
    if (chain.fail === true) throw new Error('No answer from wss://chain.test within 480000 ms');
    const holders = chain.holders ?? defaultHolders();
    const hashOf = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
    const printable = (value: bigint | number | string) => ({ toString: () => String(value) });
    const entries = [...holders].map(([address, balance]) => [
      { args: [printable('asset'), printable(address)], toHex: () => `0xkey${address}` },
      { isSome: true, unwrap: () => ({ balance: printable(balance) }) },
    ]);
    const api: IndexerApi = {
      genesisHash: { toHex: () => '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' },
      rpc: {
        chain: {
          getFinalizedHead: async () => ({ toHex: () => hashOf(chain.head ?? BLOCK) }),
          getHeader: async () => ({ number: { toNumber: () => chain.head ?? BLOCK } }),
          getBlockHash: async (n: number) => ({ toHex: () => hashOf(n) }),
        },
      },
      at: async () => ({
        query: {
          timestamp: { now: async () => printable(NOW) },
          assets: { account: { entriesPaged: async () => entries } },
          system: {
            account: {
              multi: async (addresses: string[]) =>
                addresses.map((a) => ({ data: { free: printable(CARRY_AT_ACTIVATION[a] ?? 0n), reserved: printable(0) } })),
            },
          },
        },
      }),
      validators: async () => [],
      minerRecords: async () => {
        chain.reads?.push({ read: 'minerRecords', accounts: [] });
        if (chain.standingHangs === true) return new Promise<never>(() => {});
        if (chain.standingFails === true) throw new Error('RPC-CORE: queryStorageAt: -32999 too many requests');
        return chain.records ?? new Map();
      },
      minerStakes: async (miners: Address[]) => {
        chain.reads?.push({ read: 'minerStakes', accounts: miners });
        if (chain.standingFails === true) throw new Error('RPC-CORE: queryStorageAt: -32999 too many requests');
        return new Map(miners.map((m) => [m, chain.stakes?.get(m) ?? flop('1000')]));
      },
      sponsorPositions: async (miners: Address[]) => {
        chain.reads?.push({ read: 'sponsorPositions', accounts: miners });
        return new Map(miners.map((m) => [m, chain.positions?.get(m) ?? []]));
      },
      slashCounters: async () => {
        chain.reads?.push({ read: 'slashCounters', accounts: [] });
        return chain.counters ?? { pouiTotalMinersSlashed: 0, pouiLastSlashBlock: 0, minerSlashingTotalMinersSlashed: 0 };
      },
      pouiSlashEvents: async (block: number) => {
        chain.reads?.push({ read: `pouiSlashEvents ${block}`, accounts: [] });
        return chain.pouiEvents?.get(block) ?? [];
      },
      agentStandings: async (agents: Address[]) => {
        chain.reads?.push({ read: 'agentStandings', accounts: agents });
        if (chain.standingFails === true) throw new Error('RPC-CORE: queryStorageAt: -32999 too many requests');
        return new Map(agents.map((a) => [a, chain.standings?.get(a) ?? { identities: {}, voucher: 'Liquid' }]));
      },
      disconnect: async () => {},
    } as unknown as IndexerApi;
    return api;
  };
}

/** One explorer transaction item for the transfers of one transaction, as the live explorer lists them. */
function transactionItem(hash: string, transfers: Transfer[]): unknown {
  const first = transfers[0]!;
  if (!transfers.some((t) => t.id.includes('#'))) {
    return {
      hash,
      section: 'balances',
      method: 'transferKeepAlive',
      sender: first.from,
      params: [{ Id: first.to }, first.amount.toString()],
      success: true,
      timestamp: first.at,
    };
  }
  const positions = transfers.map((t) => Number(t.id.split('#')[1]));
  const calls: unknown[] = Array.from({ length: Math.max(...positions) + 1 }, () => ({ section: 'system', method: 'remark', args: {} }));
  transfers.forEach((t, i) => {
    calls[positions[i]!] = { section: 'balances', method: 'transferKeepAlive', args: { dest: { Id: t.to }, value: t.amount.toString() } };
  });
  return { hash, section: 'utility', method: 'batchAll', sender: first.from, params: [calls], success: true, timestamp: first.at };
}

interface FakeExplorer {
  /** Requests that fail: `true` answers HTTP 500, a number answers that status, and 'network' fails with no answer. */
  fail?: (path: string) => boolean | number | 'network';
  extraTransfers?: Transfer[];
  /** Channels listed besides the recorded ones. */
  extraChannels?: Channel[];
  /** What `/accounts/<address>` reports as `txCount`, where it is not the number of listed transactions. */
  txCounts?: Map<Address, number>;
  /** An account whose transaction list never ends: every page is 100 new remarks. */
  endless?: Address;
  extraItems?: Map<Address, unknown[]>;
  requests?: string[];
  /** When given, each answer waits a turn of the event loop, so reads can overlap, and this counts them. */
  inFlight?: { now: number; max: number };
}

/** An explorer over the recorded fixtures (plus the synthetic transfers), paged as the live one pages. */
function fakeExplorer(opts: FakeExplorer = {}): ExplorerClient {
  const transfers = [...world.transfers, ...SYSTEM_TRANSFERS, ...(opts.extraTransfers ?? [])];
  const channels = [...world.channels, MISMATCHED_CHANNEL, ...(opts.extraChannels ?? [])];
  const sponsored = AGENTS.map((a) => a.miner);
  const positions = [
    ...sponsored.map((miner, i) => ({ id: `p${i}`, operator: miner, sponsor: SPONSOR, amount: flop('35000').toString(), status: 'active' })),
    { id: 'p9', operator: STRAY_MINER, sponsor: RUNTIME_SPONSOR, amount: flop('35000').toString(), status: 'active' },
  ];
  const page = (items: unknown[], url: URL): unknown[] => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 100);
    return items.slice(offset, offset + limit);
  };
  const answer = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api/, '');
    opts.requests?.push(`${path}${url.search}`);
    const failure = opts.fail?.(`${path}${url.search}`) ?? false;
    if (failure === 'network') throw new TypeError('fetch failed');
    if (failure !== false) return new Response('{"error":"boom"}', { status: failure === true ? 500 : failure });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

    const account = /^\/accounts\/([^/]+)\/transactions$/.exec(path)?.[1];
    if (account !== undefined && account === opts.endless) {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      return json(Array.from({ length: 100 }, (_, i) => ({ hash: `0xendless${offset + i}`, section: 'system', method: 'remark', sender: account, params: [], success: true, timestamp: NOW - offset - i })));
    }
    if (account !== undefined) {
      const byTransaction = new Map<string, Transfer[]>();
      for (const t of transfers) {
        if (t.from !== account && t.to !== account) continue;
        const hash = t.id.split('#')[0]!;
        byTransaction.set(hash, [...(byTransaction.get(hash) ?? []), t]);
      }
      const items = [...byTransaction].map(([hash, list]) => transactionItem(hash, list));
      const all = [...(opts.extraItems?.get(account) ?? []), ...items] as { timestamp: number; hash: string }[];
      all.sort((a, b) => b.timestamp - a.timestamp || (a.hash < b.hash ? -1 : 1));
      return json(page(all, url));
    }
    const summary = /^\/accounts\/([^/]+)$/.exec(path)?.[1];
    if (summary !== undefined) {
      const listed = new Set(transfers.filter((t) => t.from === summary || t.to === summary).map((t) => t.id.split('#')[0]));
      return json({ address: summary, txCount: opts.txCounts?.get(summary) ?? listed.size });
    }
    if (path === '/compute-channels') {
      const agent = url.searchParams.get('agent');
      const listed = channels.filter((c) => (c.id === MISMATCHED_CHANNEL.id ? agent === AGENTS[4]!.address : c.agent === agent));
      const items = listed.map((c) => ({
        channelId: c.id,
        agent: c.agent,
        miner: c.miner,
        escrow: c.escrow.toString(),
        minerPaid: c.minerPaid.toString(),
        status: c.status,
        openedAt: c.openedAt,
        ...(c.settledAt === undefined ? {} : { settlement: { timestamp: c.settledAt } }),
      }));
      const data = page(items, url);
      return json({ data, pagination: { total: items.length, hasMore: false } });
    }
    if (path === '/sponsor-positions') return json({ data: page(positions, url), pagination: { hasMore: false } });
    return new Response('{"error":"not found"}', { status: 404 });
  }) as typeof fetch;
  const counter = opts.inFlight;
  const fetchFn =
    counter === undefined
      ? answer
      : ((async (input: string | URL | Request) => {
          counter.now += 1;
          counter.max = Math.max(counter.max, counter.now);
          try {
            await new Promise((resolve) => setImmediate(resolve));
            return await answer(input);
          } finally {
            counter.now -= 1;
          }
        }) as typeof fetch);
  return new ExplorerClient(BASE, { fetchFn, minGapMs: 0, retries: 0, sleep: async () => {} });
}

const quiet = (): void => {};

let rules: Rules;
const dirs: string[] = [];
let manual: string;

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'indexer-test-'));
  dirs.push(dir);
  return dir;
}

function deps(dir: string, extra: Partial<IndexerDeps> = {}): IndexerDeps {
  return { connect: fakeConnect(), explorer: fakeExplorer(), now: () => NOW, rules, dir, manualTakedownsPath: manual, log: quiet, ...extra };
}

/** Every file under `dir`, by relative path, with its bytes. */
function snapshotFiles(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    files.set(full.slice(dir.length + 1), readFileSync(full, 'utf8'));
  }
  return files;
}

const readJson = (dir: string, path: string): any => JSON.parse(readFileSync(join(dir, path), 'utf8'));

before(() => {
  rules = loadTestRules();
  const manualDir = freshDir();
  manual = join(manualDir, 'takedowns.yaml');
  writeFileSync(manual, '[]\n');
});

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('runIndex: a full first run over the recorded fixtures', () => {
  let dir: string;
  let result: { ok: boolean; changed: boolean };
  const requests: string[] = [];

  before(async () => {
    dir = freshDir();
    result = await runIndex(deps(dir, { explorer: fakeExplorer({ requests }) }));
  });

  it('succeeds and reports a change', () => {
    assert.deepEqual(result, { ok: true, changed: true });
  });

  for (const agent of AGENTS) {
    it(`flags ${agent.address.slice(0, 6)} red on its own evidence`, () => {
      const flags = readJson(dir, 'flags.json');
      assert.equal(flags[agent.address]?.colour, 'red');
      assert.notEqual(flags[agent.address]?.viaGroup, true);
      const wallet = readJson(dir, `wallets/${agent.address}.json`);
      assert.equal(wallet.flag.colour, 'red');
      // A group member's loops are its group's, stored once in groups/<id>.json.
      const loops = readJson(dir, `groups/${wallet.loopsGroup}.json`).loops;
      assert.ok(loops.some((l: { miner: string }) => l.miner === agent.miner), 'its paired miner is in the loops');
    });
  }

  it('does not flag the honest wallet or write a wallet file for it', () => {
    const flags = readJson(dir, 'flags.json');
    assert.ok(flags[HONEST] === undefined || flags[HONEST].colour === 'none', JSON.stringify(flags[HONEST]));
    assert.ok(!snapshotFiles(dir).has(`wallets/${HONEST}.json`));
  });

  it('puts the five agents in one group, with their paired miners, and colours the feeders red via the group', () => {
    const groups = readJson(dir, 'groups.json');
    const group = groups.find((g: { agents: string[] }) => g.agents.includes(AGENTS[0]!.address));
    assert.ok(group);
    for (const agent of AGENTS) {
      assert.ok(group.agents.includes(agent.address));
      assert.ok(group.miners.includes(agent.miner), `${agent.miner} is a miner of the group`);
    }
    const flags = readJson(dir, 'flags.json');
    for (const feeder of FEEDERS) {
      assert.equal(flags[feeder]?.colour, 'red', feeder);
      assert.equal(flags[feeder]?.viaGroup, true, feeder);
    }
  });

  it("stores each group's loops once, in groups/<id>.json, and not in its members' wallet files", () => {
    const groups = readJson(dir, 'groups.json') as { id: string; agents: string[] }[];
    assert.ok(groups.length > 0);
    for (const group of groups) {
      const file = readJson(dir, `groups/${group.id}.json`);
      assert.equal(file.id, group.id);
      assert.ok(Array.isArray(file.loops) && file.loops.length > 0, group.id);
      for (const member of group.agents) {
        if (!snapshotFiles(dir).has(`wallets/${member}.json`)) continue;
        const wallet = readJson(dir, `wallets/${member}.json`);
        assert.equal(wallet.loops, undefined, member);
        assert.equal(wallet.loopsGroup, group.id, member);
        // Evidence keeps the wallet's own funding transfers and links, not the other members' loop transfers.
        for (const t of wallet.evidence as Transfer[]) assert.ok(t.from === member || t.to === member, `${member} ${t.id}`);
      }
    }
    // A wallet outside any group keeps its own loops (here none) in its wallet file.
    assert.deepEqual(readJson(dir, `wallets/${W1}.json`).loops, []);
  });

  it('writes the counters with no day-ago values on the first run', () => {
    const meta = readJson(dir, 'meta.json');
    assert.deepEqual(Object.keys(meta.counters).sort(), [
      'aboveEstimate',
      'agents',
      'badActorGroups',
      'badActors',
      'badActorsViaGroup',
      'dealtWithAgents',
      'dealtWithMiners',
    ]);
    assert.deepEqual(meta.counters.agents, { value: defaultHolders().size - 1, dayAgo: null });
    assert.equal(meta.counters.badActors.value, AGENTS.length + FEEDERS.length);
    assert.equal(meta.counters.badActorsViaGroup.value, FEEDERS.length);
    assert.equal(meta.counters.badActorGroups.value, 1);
    // Holders above the estimate: the five agents, and W1 and W2 (amber). The feeders hold 5 FLOP each, under the
    // estimate, so they are red via the group but not above the estimate.
    assert.equal(meta.counters.aboveEstimate.value, AGENTS.length + 2);
    assert.equal(meta.counters.dealtWithAgents.value, 0);
    assert.equal(meta.counters.dealtWithMiners.value, 0);
    for (const counter of Object.values(meta.counters) as { dayAgo: unknown }[]) assert.equal(counter.dayAgo, null);
  });

  it('writes meta with the block, the rule version, the estimate inputs and the run times', () => {
    const meta = readJson(dir, 'meta.json');
    assert.equal(meta.block, BLOCK);
    assert.equal(meta.ruleVersion, rules.version);
    assert.equal(meta.lastAttempt, NOW);
    assert.equal(meta.lastSuccess, NOW);
    assert.deepEqual(meta.staleWallets, []);
    assert.deepEqual(meta.estimate, {
      activation: '2026-11-30T06:51:13Z',
      activationBlock: 448896,
      bufferFlat: flop('2').toString(),
      bufferPct: 10,
      carryAllowance: flop('11').toString(),
      grant: flop('10').toString(),
      ruleVersion: rules.version,
      windowHours: 24,
    });
  });

  it('records the time of each phase in meta.timings, in seconds', () => {
    const timings = readJson(dir, 'meta.json').timings;
    assert.deepEqual(Object.keys(timings).sort(), ['analysisAndWrite', 'carry', 'connect', 'explorerCandidates', 'explorerOther', 'holders', 'takedownChecks', 'total']);
    for (const [name, value] of Object.entries(timings)) assert.ok(typeof value === 'number' && value >= 0, `${name}: ${value}`);
  });

  it('excludes zero-voucher holders from holders.json and the agents count', () => {
    const holders: [string, string][] = readJson(dir, 'holders.json');
    assert.ok(!holders.some(([a]) => a === ZERO));
    assert.equal(holders.length, defaultHolders().size - 1);
    assert.deepEqual(holders[0], [AGENTS[0]!.address, flop(AGENTS[0]!.vouchers).toString()]);
  });

  it('writes holders.json one compact entry per line and other files with sorted keys and two-space indent', () => {
    const text = readFileSync(join(dir, 'holders.json'), 'utf8');
    assert.equal(text.split('\n')[1], `  ["${AGENTS[0]!.address}","${flop(AGENTS[0]!.vouchers)}"],`);
    const meta = readFileSync(join(dir, 'meta.json'), 'utf8');
    const keys = Object.keys(JSON.parse(meta));
    assert.deepEqual(keys, [...keys].sort());
    assert.match(meta, /^\{\n {2}"aboveEstimate"|^\{\n {2}"block"/);
  });

  it('writes the first snapshot of the UTC day with the counters, and not the holder list', () => {
    const snapshot = readJson(dir, 'snapshots/2026-12-01.json');
    assert.equal(snapshot.block, BLOCK);
    assert.equal(snapshot.at, NOW);
    assert.equal(snapshot.holders, undefined, 'holders.json has the holders; a snapshot repeating them grows the repository daily');
    assert.equal(snapshot.counters.badActors.value, AGENTS.length + FEEDERS.length);
  });

  it('takes `since` for a wallet flagged on the first run from the chain history, not the run time', () => {
    const address = AGENTS[4]!.address;
    const own = world.fixtures.get(address)!.channels;
    const { groups, hubs } = buildGroups(world.agents, world.transfers, rules, []);
    const group = groups.find((g) => g.agents.includes(address))!;
    const loops = findLoops(group.agents, world.channels, world.transfers, rules, { hubs: new Set(hubs) });
    const { redSince } = backfillSince(own, loops, rules);
    assert.ok(redSince !== null && redSince < NOW);
    const flags = readJson(dir, 'flags.json');
    assert.equal(flags[address].since, redSince);
    assert.equal(flags[address].history[0].at, NOW);
  });

  it('never treats a programme account or a runtime sponsor as a funding source, a link or a wallet to fetch', () => {
    for (const address of [W1, W2]) {
      const wallet = readJson(dir, `wallets/${address}.json`);
      assert.equal(wallet.flag.colour, 'amber');
      assert.deepEqual(wallet.funding.sources, []);
      assert.equal(wallet.group, undefined);
    }
    const top = readJson(dir, `wallets/${AGENTS[0]!.address}.json`);
    assert.ok(!top.funding.sources.some((s: { from: string }) => s.from === PROGRAMME));
    for (const group of readJson(dir, 'groups.json') as { agents: string[]; links: Transfer[] }[]) {
      assert.ok(!group.agents.includes(W1) && !group.agents.includes(W2));
      for (const link of group.links) {
        for (const end of [link.from, link.to]) assert.ok(![PROGRAMME, RUNTIME_SPONSOR, FAUCET, SPONSOR].includes(end), end);
      }
    }
    for (const system of [PROGRAMME, RUNTIME_SPONSOR, FAUCET, SPONSOR]) {
      assert.ok(!requests.some((r) => r.startsWith(`/accounts/${system}/`)), `${system} was never fetched`);
    }
  });

  it('drops a channel the explorer lists under the wrong agent', () => {
    const wallet = readJson(dir, `wallets/${AGENTS[4]!.address}.json`);
    assert.ok(!wallet.channelsByMiner.some((c: { miner: string }) => c.miner === STRAY_MINER));
  });

  it('keeps cursors of the known transfer ids for each fetched address, with when it was read', () => {
    const cursors = readJson(dir, 'cursors.json');
    const ids = new Set(world.fixtures.get(AGENTS[4]!.address)!.transfers.map((t) => t.id));
    const cursor = cursors[AGENTS[4]!.address];
    assert.equal(cursor.fetchedAt, NOW);
    assert.ok(cursor.ids.length >= ids.size);
    for (const id of ids) assert.ok(cursor.ids.includes(id));
  });

  it('writes no slash scan in meta, and keeps the standing of the agents it flagged in takedown-state.json', () => {
    assert.equal(readJson(dir, 'meta.json').slashScan, undefined);
    const state = readJson(dir, 'takedown-state.json');
    // The miners of the groups it flags, and the agents it flags, are read as a baseline for the next run.
    assert.ok(state.miners[AGENTS[0]!.miner] !== undefined);
    assert.ok(state.miners[STRAY_MINER] === undefined);
    assert.deepEqual(state.counters, { minerSlashingTotalMinersSlashed: 0, pouiLastSlashBlock: 0, pouiTotalMinersSlashed: 0 });
    const flags = readJson(dir, 'flags.json') as Record<string, { colour: string }>;
    const flagged = Object.keys(flags).filter((a) => flags[a]!.colour === 'amber' || flags[a]!.colour === 'red').sort();
    assert.ok(flagged.length > 0);
    assert.deepEqual(Object.keys(state.agents), flagged);
    assert.deepEqual(state.agents[AGENTS[0]!.address], { identities: {}, voucher: 'Liquid' });
    const text = readFileSync(join(dir, 'takedown-state.json'), 'utf8');
    assert.equal(text.split('\n')[2], `    "${flagged[0]}": {"identities":{},"voucher":"Liquid"},`, 'one entry a line, keys sorted');
  });

  it("builds the site from this run's data: a page for every coloured wallet and every group", () => {
    const site = freshDir();
    buildSite(dir, site, rules);
    const flags = readJson(dir, 'flags.json') as Record<string, { colour: string }>;
    for (const [address, record] of Object.entries(flags)) {
      if (record.colour !== 'none') assert.ok(existsSync(join(site, 'wallet', `${address}.html`)), address);
    }
    for (const group of readJson(dir, 'groups.json') as { id: string }[]) assert.ok(existsSync(join(site, 'group', `${group.id}.html`)), group.id);
    // A member's page shows its group's loops, read from groups/<id>.json.
    const page = readFileSync(join(site, 'wallet', `${AGENTS[4]!.address}.html`), 'utf8');
    for (const agent of AGENTS) assert.ok(page.includes(agent.miner), agent.miner);
  });

  it('reads state back with bigints restored', () => {
    const state = readState(dir);
    assert.equal(state.holders.find((h) => h.address === AGENTS[0]!.address)?.vouchers, flop(AGENTS[0]!.vouchers));
    assert.equal(state.flags.get(AGENTS[0]!.address)?.colour, 'red');
    assert.equal(typeof state.groups[0]?.links[0]?.amount, 'bigint');
    assert.deepEqual([...state.groupLoops.keys()].sort(), state.groups.map((g) => g.id).sort());
    for (const hub of state.hubs) assert.ok(['degree', 'too-large'].includes(hub.reason));
  });
});

describe('runIndex: later runs', () => {
  it('gives changed: false for a run with no new data, and leaves every file as it was', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const first = snapshotFiles(dir);
    const second = await runIndex(deps(dir));
    assert.deepEqual(second, { ok: true, changed: false });
    assert.deepEqual(snapshotFiles(dir), first);
  });

  it('measures the phases with the run clock, logs them, and leaves them out of whether the data changed', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    /** A clock that starts at NOW + 1 h and moves on by `step` ms at each reading. */
    const ticking = (step: number): (() => number) => {
      let t = NOW + HOUR - step;
      return () => (t += step);
    };
    const lines: string[] = [];
    const result = await runIndex(deps(dir, { now: ticking(10), log: (m) => lines.push(m) }));
    assert.equal(result.ok, true);
    const timings = readJson(dir, 'meta.json').timings;
    for (const [name, value] of Object.entries(timings) as [string, number][]) assert.ok(value >= 0, `${name}: ${value}`);
    assert.ok(timings.total > 0);
    const parts = timings.connect + timings.holders + timings.explorerCandidates + timings.explorerOther + timings.takedownChecks + timings.carry + timings.analysisAndWrite;
    assert.ok(parts <= timings.total + 0.5, `${parts} within ${timings.total}`);
    assert.ok(lines.some((l) => l.startsWith('indexer: timings in seconds:') && l.includes('total')), lines.join('\n'));
    // The same run again, only slower: the timings differ, the data does not.
    const again = await runIndex(deps(dir, { now: ticking(20) }));
    assert.notDeepEqual(readJson(dir, 'meta.json').timings, timings);
    assert.deepEqual(again, { ok: true, changed: false });
  });

  it('keeps `since` from the previous run instead of backfilling again', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const since = readJson(dir, 'flags.json')[AGENTS[4]!.address].since;
    await runIndex(deps(dir, { now: () => NOW + 2 * HOUR }));
    assert.equal(readJson(dir, 'flags.json')[AGENTS[4]!.address].since, since);
  });

  it('fills dayAgo from the snapshot about 24 h earlier', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const next = await runIndex(deps(dir, { now: () => NOW + 24 * HOUR }));
    assert.equal(next.ok, true);
    const meta = readJson(dir, 'meta.json');
    assert.equal(meta.counters.badActors.dayAgo, AGENTS.length + FEEDERS.length);
    assert.ok(snapshotFiles(dir).has('snapshots/2026-12-02.json'));
  });

  it('on a connect failure leaves holders.json byte-identical and changes only meta.lastAttempt', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const before = snapshotFiles(dir);
    const later = NOW + HOUR;
    const result = await runIndex(deps(dir, { connect: fakeConnect({ fail: true }), now: () => later }));
    assert.deepEqual(result, { ok: false, changed: false });
    const afterFiles = snapshotFiles(dir);
    assert.equal(afterFiles.get('holders.json'), before.get('holders.json'));
    for (const [path, text] of before) if (path !== 'meta.json') assert.equal(afterFiles.get(path), text, path);
    assert.deepEqual([...afterFiles.keys()].sort(), [...before.keys()].sort());
    const oldMeta = JSON.parse(before.get('meta.json')!);
    const newMeta = JSON.parse(afterFiles.get('meta.json')!);
    assert.equal(newMeta.lastAttempt, later);
    assert.deepEqual({ ...newMeta, lastAttempt: oldMeta.lastAttempt }, oldMeta);
  });

  it('on a connect failure the site still builds from the last good data, and the stale banner shows', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const later = NOW + (rules.staleAfterHours + 1) * HOUR;
    const result = await runIndex(deps(dir, { connect: fakeConnect({ fail: true }), now: () => later }));
    assert.equal(result.ok, false);
    const site = freshDir();
    buildSite(dir, site, rules);
    const pages = readdirSync(site, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.html'));
    assert.ok(pages.length > 4);
    for (const entry of pages) {
      const html = readFileSync(join(entry.parentPath, entry.name), 'utf8');
      assert.ok(html.includes(`data-last-success="${NOW}"`), entry.name);
    }
    assert.ok(readFileSync(join(site, 'index.html'), 'utf8').includes('Agents on chain'));
    assert.ok(existsSync(join(site, 'wallet', `${AGENTS[0]!.address}.html`)));
    const app = await import(new URL('../../site-assets/app.js', import.meta.url).href);
    const lastAttempt = readJson(dir, 'meta.json').lastAttempt;
    assert.equal(lastAttempt, later);
    assert.ok(app.staleMessage(NOW, rules.staleAfterHours, lastAttempt)?.includes('more than'));
  });

  it('with no successful run yet the site builds and says so: no estimate, counters n/a', async () => {
    const dir = freshDir();
    await runIndex(deps(dir, { connect: fakeConnect({ fail: true }) }));
    const site = freshDir();
    buildSite(dir, site, rules);
    const home = readFileSync(join(site, 'index.html'), 'utf8');
    assert.ok(home.includes('data-last-success=""'));
    assert.match(home, /<div id="stale-banner" class="stale" role="status">Data may be out of date: there has been no successful update yet\.<\/div>/);
    assert.ok(home.includes('Data last refreshed <span class="mono strong">never</span>'));
    assert.ok(!home.includes('data-est="value"'), 'no estimate panel values');
    assert.ok(home.includes('Not available until the first successful update.'));
    const counters = home.slice(home.indexOf('aria-label="Headline counts"'), home.indexOf('id="lb-h"'));
    for (const label of ['Agents on chain', 'Above the estimated maximum', 'Bad actors identified', 'Dealt with by FLOP']) assert.ok(counters.includes(label));
    assert.ok(!/<p class="big mono">\d/.test(counters), 'no counter shows a number');
    assert.ok(counters.includes('<p class="big mono">n/a</p>'));
    for (const page of ['takedowns.html', 'method.html', 'lookup.html']) {
      assert.ok(readFileSync(join(site, page), 'utf8').includes('there has been no successful update yet'), page);
    }
    const app = await import(new URL('../../site-assets/app.js', import.meta.url).href);
    assert.ok(app.staleMessage(undefined, rules.staleAfterHours, NOW)?.includes('no successful update'));
  });

  it('on a connect failure with no state writes only meta.lastAttempt', async () => {
    const dir = freshDir();
    const result = await runIndex(deps(dir, { connect: fakeConnect({ fail: true }) }));
    assert.equal(result.ok, false);
    assert.deepEqual([...snapshotFiles(dir).keys()], ['meta.json']);
    assert.deepEqual(readJson(dir, 'meta.json'), { lastAttempt: NOW });
  });

  it('keeps the previous record of a wallet the explorer fails for, and lists it in staleWallets', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const before = snapshotFiles(dir);
    const target = AGENTS[4]!.address;
    const failing = fakeExplorer({ fail: (path) => path.includes(target) });
    const result = await runIndex(deps(dir, { explorer: failing, now: () => NOW + HOUR }));
    assert.equal(result.ok, true);
    const meta = readJson(dir, 'meta.json');
    assert.ok(meta.staleWallets.includes(target));
    assert.deepEqual(readJson(dir, 'flags.json')[target], JSON.parse(before.get('flags.json')!)[target]);
    assert.equal(snapshotFiles(dir).get(`wallets/${target}.json`), before.get(`wallets/${target}.json`));
    // Its group's loops are kept as they were too, as its wallet file refers to them.
    const groupId = readJson(dir, `wallets/${target}.json`).loopsGroup;
    assert.equal(typeof groupId, 'string');
    assert.equal(snapshotFiles(dir).get(`groups/${groupId}.json`), before.get(`groups/${groupId}.json`));
    // Its group shares its stale data, so every member keeps its previous record too.
    const flagsBefore = JSON.parse(before.get('flags.json')!);
    const flagsAfter = readJson(dir, 'flags.json');
    for (const address of meta.staleWallets) assert.deepEqual(flagsAfter[address], flagsBefore[address], address);
  });

  it('aborts cleanly at the run deadline, leaving data/ untouched except meta.lastAttempt', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const before = snapshotFiles(dir);
    const start = NOW + HOUR;
    let calls = 0;
    const clock = (): number => (calls++ === 0 ? start : start + 60 * 60_000);
    const result = await runIndex(deps(dir, { now: clock, deadlineMs: 28 * 60_000 }));
    assert.deepEqual(result, { ok: false, changed: false });
    const afterFiles = snapshotFiles(dir);
    assert.deepEqual([...afterFiles.keys()].sort(), [...before.keys()].sort());
    for (const [path, text] of before) if (path !== 'meta.json') assert.equal(afterFiles.get(path), text, path);
    const oldMeta = JSON.parse(before.get('meta.json')!);
    const newMeta = JSON.parse(afterFiles.get('meta.json')!);
    assert.deepEqual({ ...newMeta, lastAttempt: oldMeta.lastAttempt }, oldMeta);
    assert.equal(newMeta.lastAttempt, start);
  });
});

describe('runIndex: drain checks', () => {
  const ledger = (sender: Address, at: number, params: unknown) => ({
    hash: `0xledger${at}`,
    section: 'ledger',
    method: 'transfer',
    sender,
    params,
    success: true,
    timestamp: at,
  });

  it('keeps the "moved vouchers" note on later runs, and the wallet file while it has notes', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const moved = AGENTS[0]!.address;
    const holders = defaultHolders();
    holders.set(moved, flop('5'));
    const item = ledger(moved, NOW + HOUR - 600_000, ['0x01', { Id: MOVED_TO }, flop('3000').toString(), '0x02']);
    const explorer = fakeExplorer({ extraItems: new Map([[moved, [item]]]) });
    await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => NOW + HOUR }));
    assert.deepEqual(readJson(dir, `wallets/${moved}.json`).notes, [`moved vouchers to ${MOVED_TO}`]);
    for (const later of [NOW + 2 * HOUR, NOW + 30 * HOUR]) {
      await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => later }));
      assert.deepEqual(readJson(dir, `wallets/${moved}.json`).notes, [`moved vouchers to ${MOVED_TO}`], `at ${later}`);
    }
  });

  /** A first run, then a run in which `drained` falls to 5 FLOP and the explorer cannot say whether it moved them. */
  async function pendingDrain(drained: Address): Promise<{ dir: string; since: number; reads: number; ok: boolean }> {
    const dir = freshDir();
    await runIndex(deps(dir));
    const since = readJson(dir, 'flags.json')[drained].since;
    const holders = defaultHolders();
    holders.set(drained, flop('5'));
    let reads = 0;
    const explorer = fakeExplorer({ fail: (path) => path.startsWith(`/accounts/${drained}/transactions`) && ++reads > 1 });
    const result = await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => NOW + HOUR }));
    return { dir, since, reads, ok: result.ok };
  }

  it('keeps a drain the explorer cannot check as pending, records no takedown yet, and still succeeds', async () => {
    const drained = AGENTS[1]!.address;
    const { dir, since, reads, ok } = await pendingDrain(drained);
    assert.equal(ok, true);
    assert.ok(reads > 1, 'the drain check asked the explorer');
    assert.ok(!readJson(dir, 'takedowns.json').some((t: { subject: string }) => t.subject === drained), 'no takedown until the check answers');
    assert.equal(readJson(dir, 'meta.json').counters.dealtWithAgents.value, 0);
    assert.deepEqual(readJson(dir, 'meta.json').pendingDrainChecks, [
      {
        address: drained,
        previousVouchers: flop(AGENTS[1]!.vouchers).toString(),
        firstSeen: NOW + HOUR,
        checkFrom: NOW,
        flaggedSince: since,
        detail: `Vouchers fell from ${flopText(flop(AGENTS[1]!.vouchers))} to 5.0`,
      },
    ]);
  });

  it('records the pending drain on the next run once the explorer answers, dated when it was first seen', async () => {
    const drained = AGENTS[1]!.address;
    const { dir, since } = await pendingDrain(drained);
    const holders = defaultHolders();
    holders.set(drained, flop('5'));
    const result = await runIndex(deps(dir, { connect: fakeConnect({ holders }), now: () => NOW + 2 * HOUR }));
    assert.equal(result.ok, true);
    const takedown = readJson(dir, 'takedowns.json').find((t: { subject: string; signal: string }) => t.subject === drained && t.signal === 'vouchers-drained');
    assert.deepEqual(takedown, {
      subject: drained,
      kind: 'agent',
      signal: 'vouchers-drained',
      flaggedSince: since,
      actedAt: NOW + HOUR,
      detail: `Vouchers fell from ${flopText(flop(AGENTS[1]!.vouchers))} to 5.0`,
    });
    assert.equal(readJson(dir, 'meta.json').pendingDrainChecks, undefined);
    assert.equal(readJson(dir, 'meta.json').counters.dealtWithAgents.value, 1);
  });

  it('drops a pending drain with a note when the explorer then shows the agent moved its vouchers itself', async () => {
    const drained = AGENTS[1]!.address;
    const { dir } = await pendingDrain(drained);
    const holders = defaultHolders();
    holders.set(drained, flop('5'));
    const item = ledger(drained, NOW + HOUR - 600_000, ['0x01', { Id: MOVED_TO }, flop('2500').toString(), '0x02']);
    const explorer = fakeExplorer({ extraItems: new Map([[drained, [item]]]) });
    await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => NOW + 2 * HOUR }));
    assert.ok(!readJson(dir, 'takedowns.json').some((t: { subject: string }) => t.subject === drained));
    assert.equal(readJson(dir, 'meta.json').pendingDrainChecks, undefined);
    assert.deepEqual(readJson(dir, `wallets/${drained}.json`).notes, [`moved vouchers to ${MOVED_TO}`]);
  });

  it('does not count a move the agent made after the run that saw the fall', async () => {
    const drained = AGENTS[1]!.address;
    const { dir, since } = await pendingDrain(drained);
    const holders = defaultHolders();
    holders.set(drained, flop('5'));
    // Sent on a later run, after the fall was first seen at NOW + 1 h: it cannot have been the fall.
    const later = ledger(drained, NOW + HOUR + 30 * 60_000, ['0x01', { Id: MOVED_TO }, flop('1').toString(), '0x02']);
    const explorer = fakeExplorer({ extraItems: new Map([[drained, [later]]]) });
    await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => NOW + 2 * HOUR }));
    const takedown = readJson(dir, 'takedowns.json').find((t: { subject: string; signal: string }) => t.subject === drained && t.signal === 'vouchers-drained');
    assert.ok(takedown, 'the drain is recorded');
    assert.equal(takedown.actedAt, NOW + HOUR);
    assert.equal(takedown.flaggedSince, since);
    assert.ok(!(readJson(dir, `wallets/${drained}.json`).notes ?? []).some((n: string) => n.startsWith('moved vouchers')));
  });

  it('keeps it pending while the explorer still cannot answer', async () => {
    const drained = AGENTS[1]!.address;
    const { dir } = await pendingDrain(drained);
    const pending = readJson(dir, 'meta.json').pendingDrainChecks;
    const holders = defaultHolders();
    holders.set(drained, flop('5'));
    let reads = 0;
    const explorer = fakeExplorer({ fail: (path) => path.startsWith(`/accounts/${drained}/transactions`) && ++reads > 1 });
    const result = await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => NOW + 2 * HOUR }));
    assert.equal(result.ok, true);
    assert.deepEqual(readJson(dir, 'meta.json').pendingDrainChecks, pending);
    assert.ok(!readJson(dir, 'takedowns.json').some((t: { subject: string }) => t.subject === drained));
  });

  it('counts a ledger.transfer inside a batch as a move, and one with no readable recipient too', async () => {
    const explorer = fakeExplorer({
      extraItems: new Map([
        [
          W1,
          [
            {
              hash: '0xbatchledger',
              section: 'utility',
              method: 'batchAll',
              sender: W1,
              params: [[{ section: 'ledger', method: 'transfer', args: { instrument: '0x01', to: { Id: MOVED_TO }, units: '5', proof: '0x02' } }]],
              success: true,
              timestamp: NOW + 10,
            },
          ],
        ],
        [W2, [ledger(W2, NOW + 10, ['0x01', 'not an address', '5', '0x02'])]],
      ]),
    });
    assert.deepEqual(await movedVouchersTo(explorer, W1, NOW), { to: MOVED_TO });
    assert.deepEqual(await movedVouchersTo(explorer, W2, NOW), { to: undefined });
    assert.equal(await movedVouchersTo(explorer, AGENTS[0]!.address, NOW), undefined);
  });
});

describe('runIndex: bounded reads', () => {
  it('stops paging a candidate at the run deadline instead of reading on to the page cap', async () => {
    const dir = freshDir();
    const requests: string[] = [];
    const explorer = fakeExplorer({ requests, endless: W1 });
    const clock = (): number => NOW + requests.length * 60_000;
    const result = await runIndex(deps(dir, { explorer, now: clock, deadlineMs: 28 * 60_000 }));
    assert.deepEqual(result, { ok: false, changed: false });
    assert.ok(requests.filter((r) => r.startsWith(`/accounts/${W1}/transactions`)).length < 40, `${requests.length} requests`);
  });

  it('never writes a cursor for a failed read, so the next run reads that address in full', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const miner = AGENTS[4]!.miner;
    const cursors = readJson(dir, 'cursors.json');
    cursors[miner] = { fetchedAt: NOW, ids: ['0xnot-in-transfers'] };
    writeFileSync(join(dir, 'cursors.json'), JSON.stringify(cursors));
    await runIndex(deps(dir, { explorer: fakeExplorer({ fail: (path) => path.startsWith(`/accounts/${miner}/`) }), now: () => NOW + HOUR }));
    assert.equal(readJson(dir, 'cursors.json')[miner], undefined);
  });

  it('treats a too-large group member as a hub and rebuilds the groups, instead of making the group stale', async () => {
    const dir = freshDir();
    const X = encodeAddress(new Uint8Array(32).fill(31), 42);
    const W3 = encodeAddress(new Uint8Array(32).fill(32), 42);
    const holders = defaultHolders();
    holders.set(W3, flop('5'));
    const extraTransfers: Transfer[] = [
      { id: '0xviax1', from: W1, to: X, amount: flop('5'), at: ACT + 7 * HOUR },
      { id: '0xviax2', from: W3, to: X, amount: flop('5'), at: ACT + 8 * HOUR },
    ];
    // Without the size limit, W1 and W3 form a group through X.
    const control = freshDir();
    await runIndex(deps(control, { connect: fakeConnect({ holders }), explorer: fakeExplorer({ extraTransfers }) }));
    assert.ok((readJson(control, 'groups.json') as { agents: string[] }[]).some((g) => g.agents.includes(W1) && g.agents.includes(W3)));

    const explorer = fakeExplorer({ extraTransfers, txCounts: new Map([[W3, 647_640]]) });
    await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer }));
    const meta = readJson(dir, 'meta.json');
    assert.deepEqual(meta.staleWallets, []);
    assert.ok(!(readJson(dir, 'groups.json') as { agents: string[] }[]).some((g) => g.agents.includes(W3)));
    assert.deepEqual(
      readJson(dir, 'hubs.json').find((h: { address: string }) => h.address === W3),
      { address: W3, reason: 'too-large' },
    );
    assert.equal(readJson(dir, `wallets/${W1}.json`).flag.colour, 'amber');
  });

  it('records why each address is a hub', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    for (const hub of readJson(dir, 'hubs.json') as { address: string; reason: string }[]) {
      assert.ok(['degree', 'too-large'].includes(hub.reason), JSON.stringify(hub));
    }
  });

  it('takes the size limit from rules.hubs.maxTransactions', async () => {
    const dir = freshDir();
    const GIANT = encodeAddress(new Uint8Array(32).fill(21), 42);
    const extraTransfers: Transfer[] = [{ id: '0xgiant1', from: W1, to: GIANT, amount: flop('9'), at: ACT + 7 * HOUR }];
    const requests: string[] = [];
    const roomy: Rules = { ...rules, hubs: { maxTransactions: 1_000_000, maxCounterparties: 500 } };
    await runIndex(deps(dir, { rules: roomy, explorer: fakeExplorer({ requests, extraTransfers, txCounts: new Map([[GIANT, 647_640]]) }) }));
    assert.ok(requests.some((r) => r.startsWith(`/accounts/${GIANT}/transactions`)), 'read under a higher limit');
  });

  it('reads a candidate with more than rules.hubs.maxCounterparties counterparties, but not its counterparties', async () => {
    const dir = freshDir();
    const OTHER = encodeAddress(new Uint8Array(32).fill(22), 42);
    const OTHER2 = encodeAddress(new Uint8Array(32).fill(23), 42);
    const extraTransfers: Transfer[] = [
      { id: '0xwide1', from: OTHER, to: W1, amount: flop('1'), at: ACT + 7 * HOUR },
      { id: '0xwide2', from: OTHER2, to: W1, amount: flop('1'), at: ACT + 8 * HOUR },
    ];
    const requests: string[] = [];
    const logs: string[] = [];
    const narrow: Rules = { ...rules, hubs: { maxTransactions: 2000, maxCounterparties: 1 } };
    await runIndex(deps(dir, { rules: narrow, log: (m: string) => logs.push(m), explorer: fakeExplorer({ requests, extraTransfers }) }));
    assert.ok(requests.some((r) => r.startsWith(`/accounts/${W1}/transactions`)), 'the candidate itself is read');
    assert.ok(!requests.some((r) => r.startsWith(`/accounts/${OTHER}/`) || r.startsWith(`/accounts/${OTHER2}/`)), 'its counterparties are not');
    assert.ok(logs.some((m) => m.includes(W1) && m.includes('more than 1, so they are not read')));
  });
});

describe('runIndex: a corrupt meta.json', () => {
  it('writeAttempt replaces a meta.json it cannot read with one holding only lastAttempt', () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'meta.json'), '{ not json');
    writeAttempt(NOW, dir);
    assert.deepEqual(readJson(dir, 'meta.json'), { lastAttempt: NOW });
  });

  it('resolves { ok: false } and writes a fresh meta with only lastAttempt', async () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'meta.json'), '{ not json');
    const result = await runIndex(deps(dir, { connect: fakeConnect({ fail: true }) }));
    assert.deepEqual(result, { ok: false, changed: false });
    assert.deepEqual(readJson(dir, 'meta.json'), { lastAttempt: NOW });
  });
});

describe('runIndex: reading counterparties again only when needed', () => {
  /** Transaction listings (not channels) the explorer was asked for, by address. */
  const listed = (requests: string[]): Set<string> =>
    new Set(requests.map((r) => /^\/accounts\/([^/]+)\/transactions/.exec(r)?.[1]).filter((a): a is string => a !== undefined));

  it('reuses a counterparty whose transfers with the candidates have not changed, and reads one that has a new one', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const target = AGENTS[4]!.address;
    const miner = AGENTS[4]!.miner;
    const later = NOW + HOUR;
    const fresh = transactionItem('0xnewreturn', [{ id: '0xnewreturn', from: miner, to: target, amount: flop('5'), at: later - 60_000 }]);
    const requests: string[] = [];
    const explorer = fakeExplorer({ requests, extraItems: new Map([[target, [fresh]], [miner, [fresh]]]) });
    const result = await runIndex(deps(dir, { explorer, now: () => later }));
    assert.equal(result.ok, true);
    const asked = listed(requests);
    const candidates = Object.entries(readJson(dir, 'flags.json')).map(([a]) => a);
    for (const candidate of candidates) assert.ok(asked.has(candidate), `candidate ${candidate} is read again`);
    assert.ok(asked.has(miner), 'the miner with a new transfer to a candidate is read again');
    const reused = [...asked].filter((a) => !candidates.includes(a) && a !== miner);
    assert.deepEqual(reused, [], 'no other counterparty is read again');
    assert.ok(readJson(dir, 'cursors.json')[target].ids.includes('0xnewreturn'));
    assert.equal(readJson(dir, 'cursors.json')[miner].fetchedAt, later);
  });

  it('reads counterparties again once their copy is a day old, at most `perRun` a run', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const later = NOW + 25 * HOUR;
    const candidates = Object.keys(readJson(dir, 'flags.json'));
    const counterparties = Object.keys(readJson(dir, 'cursors.json')).filter((a) => !candidates.includes(a));
    assert.ok(counterparties.length > 2);

    const capped: string[] = [];
    await runIndex(deps(dir, { explorer: fakeExplorer({ requests: capped }), now: () => later, refresh: { maxAgeMs: 24 * HOUR, perRun: 2 } }));
    const cappedOthers = [...listed(capped)].filter((a) => !candidates.includes(a));
    assert.equal(cappedOthers.length, 2);

    const dir2 = freshDir();
    await runIndex(deps(dir2));
    const all: string[] = [];
    await runIndex(deps(dir2, { explorer: fakeExplorer({ requests: all }), now: () => later }));
    const allOthers = new Set([...listed(all)].filter((a) => !candidates.includes(a)));
    for (const a of counterparties) assert.ok(allOthers.has(a), `${a} is read again after a day`);
  });

  it('ignores a cursor written as a bare id list, so that address is read again in full', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const path = join(dir, 'cursors.json');
    const cursors = readJson(dir, 'cursors.json') as Record<string, { ids: string[] }>;
    writeFileSync(path, JSON.stringify(Object.fromEntries(Object.entries(cursors).map(([a, c]) => [a, c.ids]))));
    assert.equal(readState(dir).cursors.size, 0);
  });

  it('reads a counterparty again when its copy lacks a transfer a candidate has with it', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const miner = AGENTS[4]!.miner;
    const cursors = readJson(dir, 'cursors.json');
    cursors[miner] = { fetchedAt: NOW, ids: [] };
    writeFileSync(join(dir, 'cursors.json'), JSON.stringify(cursors));
    const requests: string[] = [];
    await runIndex(deps(dir, { explorer: fakeExplorer({ requests }), now: () => NOW + HOUR }));
    assert.ok(listed(requests).has(miner), 'the miner is read again');
    assert.ok(readJson(dir, 'cursors.json')[miner].ids.length > 0);
    assert.equal(readJson(dir, 'flags.json')[AGENTS[4]!.address].colour, 'red');
  });
});

describe('runIndex: an account too large to read', () => {
  const GIANT = encodeAddress(new Uint8Array(32).fill(21), 42);

  it('is not read, is treated as a hub, and links no one', async () => {
    const dir = freshDir();
    const requests: string[] = [];
    const extraTransfers: Transfer[] = [
      { id: '0xgiant1', from: W1, to: GIANT, amount: flop('9'), at: ACT + 7 * HOUR },
      { id: '0xgiant2', from: W2, to: GIANT, amount: flop('9'), at: ACT + 8 * HOUR },
    ];
    const explorer = fakeExplorer({ requests, extraTransfers, txCounts: new Map([[GIANT, 647_640]]) });
    const result = await runIndex(deps(dir, { explorer }));
    assert.equal(result.ok, true);
    assert.ok(!requests.some((r) => r.startsWith(`/accounts/${GIANT}/transactions`)), 'its transactions are never paged');
    assert.deepEqual(
      readJson(dir, 'hubs.json').find((h: { address: string }) => h.address === GIANT),
      { address: GIANT, reason: 'too-large' },
    );
    for (const group of readJson(dir, 'groups.json') as { agents: string[]; links: Transfer[] }[]) {
      assert.ok(!group.agents.includes(W1) && !group.agents.includes(W2), 'W1 and W2 are not grouped through it');
      assert.ok(!group.links.some((t) => t.from === GIANT || t.to === GIANT));
    }
    assert.deepEqual(readJson(dir, 'meta.json').staleWallets, []);
    assert.equal(readJson(dir, `wallets/${W1}.json`).flag.colour, 'amber');
  });

  it('would otherwise join the two wallets through it (the case the rule guards)', async () => {
    const dir = freshDir();
    const extraTransfers: Transfer[] = [
      { id: '0xgiant1', from: W1, to: GIANT, amount: flop('9'), at: ACT + 7 * HOUR },
      { id: '0xgiant2', from: W2, to: GIANT, amount: flop('9'), at: ACT + 8 * HOUR },
    ];
    await runIndex(deps(dir, { explorer: fakeExplorer({ extraTransfers }) }));
    const groups = readJson(dir, 'groups.json') as { agents: string[] }[];
    assert.ok(groups.some((g) => g.agents.includes(W1) && g.agents.includes(W2)));
  });
});

describe('runIndex: takedowns', () => {
  const MINER = AGENTS[0]!.miner;
  const slashRecord = (amount: string, blacklisted = false): Map<Address, MinerRecords> =>
    new Map([[MINER, { slashes: [{ amount: flop(amount), block: BLOCK + 50, blacklisted }], blacklistedBy: [] }]]);
  const later = (hours: number) => () => NOW + hours * HOUR;
  const signals = (dir: string, subject: string): string[] =>
    (readJson(dir, 'takedowns.json') as { subject: string; signal: string }[]).filter((t) => t.subject === subject).map((t) => t.signal);

  it('does not record a slash of a miner whose agent is first flagged in the same run', async () => {
    const dir = freshDir();
    await runIndex(deps(dir, { connect: fakeConnect({ records: slashRecord('100') }) }));
    assert.deepEqual(readJson(dir, 'takedowns.json'), []);
    assert.equal(readJson(dir, 'meta.json').counters.dealtWithMiners.value, 0);
  });

  it('records a miner of a flagged group gaining a slash record, once, with the amount, at the run time', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: later(1) }));
    assert.equal(readJson(dir, 'takedown-state.json').miners[MINER].slashes, 0, 'the miner matters from the second run');
    await runIndex(deps(dir, { connect: fakeConnect({ records: slashRecord('12.5', true) }), now: later(2) }));
    const takedowns = readJson(dir, 'takedowns.json');
    const slashed = takedowns.find((t: { subject: string; signal: string }) => t.subject === MINER && t.signal === 'slashed');
    assert.ok(slashed, JSON.stringify(takedowns));
    assert.equal(slashed.actedAt, NOW + 2 * HOUR);
    assert.equal(slashed.detail, 'Blacklisted by minerSlashing and slashed 12.5 FLOP (minerSlashing)');
    assert.equal(readJson(dir, 'meta.json').counters.dealtWithMiners.value, 1);
    assert.deepEqual(readJson(dir, 'takedown-state.json').miners[MINER], {
      blacklistedBy: ['minerSlashing'],
      lastSlashBlock: BLOCK + 50,
      slashed: flop('12.5').toString(),
      pouiSlashes: [],
      slashes: 1,
      sponsorSlashed: {},
      stake: flop('1000').toString(),
    });
    // The same record on the next run adds nothing.
    await runIndex(deps(dir, { connect: fakeConnect({ records: slashRecord('12.5', true) }), now: later(3) }));
    assert.deepEqual(readJson(dir, 'takedowns.json'), takedowns);
  });

  it('never counts a fall in stake on its own: not with no record, nor with an old one', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: later(1) }));
    const fell = new Map([[MINER, flop('400')]]);
    await runIndex(deps(dir, { connect: fakeConnect({ stakes: fell }), now: later(2) }));
    assert.deepEqual(signals(dir, MINER), []);
    assert.equal(readJson(dir, 'takedown-state.json').miners[MINER].stake, flop('400').toString());
    // A miner whose record is already in the baseline, and whose stake then falls (a sponsor unbonding), raises nothing.
    const old = freshDir();
    const records = slashRecord('40');
    await runIndex(deps(old, { connect: fakeConnect({ records }) }));
    await runIndex(deps(old, { connect: fakeConnect({ records }), now: later(1) }));
    await runIndex(deps(old, { connect: fakeConnect({ records, stakes: fell }), now: later(2) }));
    assert.deepEqual(signals(old, MINER), []);
  });

  it('ignores a slash record on a miner linked to no flagged agent', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const records = new Map([[STRAY_MINER, { slashes: [{ amount: flop('100'), block: BLOCK, blacklisted: false }], blacklistedBy: ['flopPoui'] }]]);
    await runIndex(deps(dir, { connect: fakeConnect({ records }), now: later(1) }));
    assert.deepEqual(signals(dir, STRAY_MINER), []);
    assert.equal(readJson(dir, 'takedown-state.json').miners[STRAY_MINER], undefined);
  });

  it('records a flagged agent whose identity is revoked or whose voucher account is frozen, and no unflagged one', async () => {
    const dir = freshDir();
    const revoked = AGENTS[1]!.address;
    const frozen = AGENTS[2]!.address;
    const id = `0x${'ab'.repeat(32)}`;
    const before = new Map<Address, AgentStanding>([
      [revoked, { identities: { [id]: 'Pending' }, voucher: 'Liquid' }],
      [HONEST, { identities: { [id]: 'Active' }, voucher: 'Liquid' }],
    ]);
    await runIndex(deps(dir, { connect: fakeConnect({ standings: before }) }));
    assert.equal(readJson(dir, 'takedown-state.json').agents[HONEST], undefined, 'an unflagged agent is not read');
    const after = new Map<Address, AgentStanding>([
      [revoked, { identities: { [id]: 'Revoked' }, voucher: 'Liquid' }],
      [frozen, { identities: {}, voucher: 'Frozen' }],
      [HONEST, { identities: { [id]: 'Revoked' }, voucher: 'Frozen' }],
    ]);
    await runIndex(deps(dir, { connect: fakeConnect({ standings: after }), now: later(1) }));
    const takedowns = readJson(dir, 'takedowns.json') as { subject: string; signal: string; detail: string; actedAt: number; kind: string }[];
    const of = (a: string) => takedowns.find((t) => t.subject === a && t.signal === 'excluded');
    assert.equal(of(revoked)?.detail, 'Agent identity revoked');
    assert.equal(of(revoked)?.kind, 'agent');
    assert.equal(of(revoked)?.actedAt, NOW + HOUR);
    assert.equal(of(frozen)?.detail, 'Voucher account frozen');
    assert.equal(of(HONEST), undefined);
    assert.equal(readJson(dir, 'meta.json').counters.dealtWithAgents.value, 2);
    // An agent with no identity before and none now raises nothing.
    assert.equal(of(AGENTS[3]!.address), undefined);
  });

  it('on the first run with no takedown state: records an existing slash record, but no exclusion from what it has not seen change', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: later(1) }));
    rmSync(join(dir, 'takedown-state.json'));
    const standings = new Map<Address, AgentStanding>([[AGENTS[1]!.address, { identities: { [`0x${'ab'.repeat(32)}`]: 'Revoked' }, voucher: 'Frozen' }]]);
    await runIndex(deps(dir, { connect: fakeConnect({ records: slashRecord('5'), standings }), now: later(2) }));
    assert.deepEqual(signals(dir, MINER), ['slashed']);
    assert.ok(!(readJson(dir, 'takedowns.json') as { signal: string }[]).some((t) => t.signal === 'excluded'));
    assert.ok(existsSync(join(dir, 'takedown-state.json')));
  });

  it('reads the state in a few batched calls a run, each with every account it needs', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const reads: { read: string; accounts: Address[] }[] = [];
    await runIndex(deps(dir, { connect: fakeConnect({ reads }), now: later(1) }));
    assert.deepEqual(reads.map((r) => r.read), ['minerRecords', 'minerStakes', 'sponsorPositions', 'agentStandings', 'slashCounters']);
    assert.ok(reads[1]!.accounts.includes(MINER));
    assert.ok(!reads[1]!.accounts.includes(STRAY_MINER));
    assert.deepEqual(reads[2]!.accounts, reads[1]!.accounts);
    assert.ok(reads[3]!.accounts.includes(AGENTS[0]!.address));
    assert.ok(!reads[3]!.accounts.includes(HONEST));
  });

  it('reads the miners of a group in the run that first flags it, so they have a baseline', async () => {
    const dir = freshDir();
    const reads: { read: string; accounts: Address[] }[] = [];
    await runIndex(deps(dir, { connect: fakeConnect({ reads }) }));
    assert.ok(reads.find((r) => r.read === 'minerStakes')?.accounts.includes(MINER));
    assert.ok(readJson(dir, 'takedown-state.json').miners[MINER] !== undefined);
  });

  it('raises nothing for a miner whose group is first flagged on run 2 when its record was there since run 1', async () => {
    const dir = freshDir();
    const quiet = defaultHolders();
    for (const a of AGENTS) quiet.set(a.address, flop('1'));
    const records = slashRecord('40');
    await runIndex(deps(dir, { connect: fakeConnect({ holders: quiet, records }) }));
    assert.ok(!(Object.values(readJson(dir, 'flags.json')) as { colour: string; group?: string }[]).some((r) => r.colour === 'red' && r.group !== undefined), 'no group is flagged on run 1');
    assert.equal(readJson(dir, 'takedown-state.json').miners[MINER], undefined, 'the miner does not matter on run 1');
    await runIndex(deps(dir, { connect: fakeConnect({ records }), now: later(1) }));
    assert.equal(readJson(dir, 'takedown-state.json').miners[MINER]?.slashes, 1, 'run 2 flags the group and keeps a baseline');
    await runIndex(deps(dir, { connect: fakeConnect({ records }), now: later(2) }));
    assert.deepEqual(signals(dir, MINER), []);
  });

  it('records a sponsor position of a miner that matters turning Slashed', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: later(1) }));
    const positions = new Map([[MINER, [{ id: '3057', status: 'Slashed', amount: flop('35000'), remaining: flop('17500') }]]]);
    await runIndex(deps(dir, { connect: fakeConnect({ positions }), now: later(2) }));
    const takedown = (readJson(dir, 'takedowns.json') as { subject: string; detail: string }[]).find((t) => t.subject === MINER);
    assert.equal(takedown?.detail, 'Sponsor stake slashed (principal fell from 35,000.0 to 17,500.0 FLOP)');
  });

  it('records a flopPoui slash of a miner that matters, read from the one block the slash counters name', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: later(1) }));
    const reads: { read: string; accounts: Address[] }[] = [];
    const counters = { pouiTotalMinersSlashed: 1, pouiLastSlashBlock: BLOCK + 7, minerSlashingTotalMinersSlashed: 0 };
    const pouiEvents = new Map([[BLOCK + 7, [{ miner: MINER, percentage: 50 }]]]);
    await runIndex(deps(dir, { connect: fakeConnect({ counters, pouiEvents, reads }), now: later(2) }));
    assert.deepEqual(reads.filter((r) => r.read.startsWith('pouiSlashEvents')).map((r) => r.read), [`pouiSlashEvents ${BLOCK + 7}`]);
    const takedown = (readJson(dir, 'takedowns.json') as { subject: string; detail: string }[]).find((t) => t.subject === MINER);
    assert.equal(takedown?.detail, 'Slashed by flopPoui (slash_percentage 50)');
    assert.deepEqual(readJson(dir, 'takedown-state.json').counters, counters);
    // The next run reads no block, as the counters have not moved.
    const again: { read: string; accounts: Address[] }[] = [];
    await runIndex(deps(dir, { connect: fakeConnect({ counters, pouiEvents, reads: again }), now: later(3) }));
    assert.ok(!again.some((r) => r.read.startsWith('pouiSlashEvents')));
  });

  it('gives up on reads that would run into the deadline reserve, keeps the previous state, and still succeeds', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const state = readFileSync(join(dir, 'takedown-state.json'), 'utf8');
    const lines: string[] = [];
    const result = await runIndex(deps(dir, { connect: fakeConnect({ standingHangs: true }), deadlineMs: 4 * 60_000 + 50, now: later(1), log: (m) => lines.push(m) }));
    assert.equal(result.ok, true);
    assert.equal(readFileSync(join(dir, 'takedown-state.json'), 'utf8'), state);
    assert.ok(lines.some((l) => l.startsWith('takedowns: cannot read the slash, blacklist and identity state') && l.includes('deadline')), lines.join('\n'));
  });

  it('on a failed read: still succeeds, records nothing new, keeps the previous takedown state, and logs it', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: later(1) }));
    const state = readFileSync(join(dir, 'takedown-state.json'), 'utf8');
    const lines: string[] = [];
    const result = await runIndex(deps(dir, { connect: fakeConnect({ standingFails: true, records: slashRecord('100') }), now: later(2), log: (m) => lines.push(m) }));
    assert.equal(result.ok, true);
    assert.deepEqual(readJson(dir, 'takedowns.json'), []);
    assert.equal(readFileSync(join(dir, 'takedown-state.json'), 'utf8'), state);
    assert.ok(lines.some((l) => l.startsWith('takedowns: cannot read the slash, blacklist and identity state') && l.includes('-32999')), lines.join('\n'));
    // Once the reads work again, the record is new against the state kept.
    await runIndex(deps(dir, { connect: fakeConnect({ records: slashRecord('100') }), now: later(3) }));
    assert.deepEqual(signals(dir, MINER), ['slashed']);
  });

  it('reads an older meta.json that has a slashScan, and writes none again', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const meta = readJson(dir, 'meta.json');
    meta.slashScan = { from: 500, to: 900, method: 'rpc-block-scan', gaps: [{ from: 610, to: 612, reason: 'Unable to decode' }] };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    assert.equal(readState(dir).meta?.lastSuccess, NOW);
    assert.equal((readState(dir).meta as Record<string, unknown> | undefined)?.slashScan, undefined);
    const result = await runIndex(deps(dir, { now: later(1) }));
    assert.equal(result.ok, true);
    assert.equal(readJson(dir, 'meta.json').slashScan, undefined);
  });

  it('records drained vouchers, but not for an agent that moved its vouchers itself', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    const later = NOW + HOUR;
    const holders = defaultHolders();
    const moved = AGENTS[0]!.address;
    const drained = AGENTS[1]!.address;
    holders.set(moved, flop('5'));
    holders.set(drained, flop('5'));
    const ledger = {
      hash: '0xledger',
      section: 'ledger',
      method: 'transfer',
      sender: moved,
      params: ['0x01', { Id: MOVED_TO }, flop('3000').toString(), '0x02'],
      success: true,
      timestamp: later - 10 * 60_000,
    };
    const explorer = fakeExplorer({ extraItems: new Map([[moved, [ledger]]]) });
    const result = await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => later }));
    assert.equal(result.ok, true);
    const takedowns = readJson(dir, 'takedowns.json');
    assert.ok(takedowns.some((t: { subject: string; signal: string }) => t.subject === drained && t.signal === 'vouchers-drained'));
    assert.ok(!takedowns.some((t: { subject: string }) => t.subject === moved));
    const wallet = readJson(dir, `wallets/${moved}.json`);
    assert.ok(wallet.notes.includes(`moved vouchers to ${MOVED_TO}`), JSON.stringify(wallet.notes));
    assert.equal(readJson(dir, 'meta.json').counters.dealtWithAgents.value, 1);
  });
});

describe('runIndex: appeals', () => {
  const TOP = AGENTS[0]!;
  const MATE = AGENTS[1]!;
  const STRANGER = encodeAddress(new Uint8Array(32).fill(16), 42);
  /** After the last recorded fixture transfer (15:45 on 1 Dec). */
  const DECIDED = NOW + 4 * HOUR;
  const upheld = (address: Address, issue = 7): AppealDecision => ({
    issue,
    address,
    outcome: 'upheld',
    reason: 'The extra FLOP came from a wallet the owner also runs, before scoring started.',
    decidedBy: 'maintainer',
    decidedAt: new Date(DECIDED).toISOString(),
  });
  const AFTER = DECIDED + 90 * 60_000;

  /** A first run, then a run after the decision that clears `cleared`; returns the data folder. */
  async function clearedRun(cleared: Address[]): Promise<string> {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir, { now: () => DECIDED + HOUR, appeals: cleared.map((a, i) => upheld(a, 7 + i)) }));
    for (const a of cleared) assert.equal(readJson(dir, 'flags.json')[a].colour, 'none', `${a} is cleared on appeal`);
    return dir;
  }

  it('keeps a wallet cleared when a stranger tips it 1 planck after the decision', async () => {
    const dir = await clearedRun([TOP.address]);
    const tip: Transfer = { id: '0xtip', from: STRANGER, to: TOP.address, amount: 1n, at: AFTER };
    await runIndex(deps(dir, { explorer: fakeExplorer({ extraTransfers: [tip] }), now: () => DECIDED + 2 * HOUR, appeals: [upheld(TOP.address)] }));
    const record = readJson(dir, 'flags.json')[TOP.address];
    assert.equal(record.colour, 'none');
    assert.ok(readJson(dir, 'cursors.json')[TOP.address].ids.includes('0xtip'), 'the tip was read');
    // Its page keeps its evidence, and gives the reason for its colour now, not the flag it was cleared of.
    const wallet = readJson(dir, `wallets/${TOP.address}.json`);
    assert.equal(wallet.colour, 'none');
    assert.equal(wallet.reason, 'cleared on appeal');
  });

  it('keeps a wallet cleared when a group-mate closes a loop of its own after the decision', async () => {
    const dir = await clearedRun([TOP.address]);
    const mateLoop: Transfer = { id: '0xmateloop', from: MATE.miner, to: MATE.address, amount: flop('5'), at: AFTER };
    await runIndex(deps(dir, { explorer: fakeExplorer({ extraTransfers: [mateLoop] }), now: () => DECIDED + 2 * HOUR, appeals: [upheld(TOP.address)] }));
    const flags = readJson(dir, 'flags.json');
    assert.equal(flags[TOP.address].colour, 'none');
    assert.equal(flags[MATE.address].colour, 'red', 'the group-mate stays flagged');
    const group = readJson(dir, `groups/${flags[TOP.address].group}.json`);
    assert.ok(group.loops.some((l: { transfers: Transfer[] }) => l.transfers.some((t) => t.id === '0xmateloop')), 'the new transfer is in the group loops');
  });

  /** A run after the decision with the extra transfers and channels; returns TOP's flag record. */
  async function laterRun(dir: string, extraTransfers: Transfer[], extraChannels: Channel[] = []): Promise<{ colour: string; history: { reason: string }[] }> {
    await runIndex(deps(dir, { explorer: fakeExplorer({ extraTransfers, extraChannels }), now: () => DECIDED + 2 * HOUR, appeals: [upheld(TOP.address)] }));
    return readJson(dir, 'flags.json')[TOP.address];
  }
  /** A channel from TOP to its own miner, settled after the decision: its own new act. */
  const newChannel: Channel = {
    id: '0xnewchannel',
    agent: TOP.address,
    miner: TOP.miner,
    escrow: flop('2'),
    minerPaid: flop('2'),
    status: 'settled',
    openedAt: DECIDED + 10 * 60_000,
    settledAt: DECIDED + 20 * 60_000,
  };

  it("keeps a wallet cleared when a group-mate's miner sends it 1 planck after the decision", async () => {
    const dir = await clearedRun([TOP.address]);
    const record = await laterRun(dir, [{ id: '0xmatetip', from: MATE.miner, to: TOP.address, amount: 1n, at: AFTER }]);
    assert.equal(record.colour, 'none');
  });

  it('keeps a wallet cleared when its own miner sends it FLOP after the decision but it opened no new channel', async () => {
    const dir = await clearedRun([TOP.address]);
    const tip = await laterRun(dir, [{ id: '0xowntip', from: TOP.miner, to: TOP.address, amount: 1n, at: AFTER }]);
    assert.equal(tip.colour, 'none');
    const more = await laterRun(dir, [{ id: '0xownmore', from: TOP.miner, to: TOP.address, amount: flop('5'), at: AFTER + 60_000 }]);
    assert.equal(more.colour, 'none', 'a return with no new payment through a channel is not its own act');
  });

  it('raises the flag again on a channel it settled with the miner after the decision and at least dust returned after it', async () => {
    const dir = await clearedRun([TOP.address]);
    const back: Transfer = { id: '0xreturn', from: TOP.miner, to: TOP.address, amount: rules.loops.dust, at: AFTER };
    const record = await laterRun(dir, [back], [newChannel]);
    assert.equal(record.colour, 'red');
    assert.match(record.history.at(-1)!.reason, /^Raised again on new evidence after appeal #7: /);
  });

  it('keeps it cleared on a new channel when less than dust came back after the decision', async () => {
    const dir = await clearedRun([TOP.address]);
    const back: Transfer = { id: '0xsmallreturn', from: TOP.miner, to: TOP.address, amount: flop('0.3'), at: AFTER };
    const record = await laterRun(dir, [back], [newChannel]);
    assert.equal(record.colour, 'none');
  });

  it('records the unexplained FLOP at the decision, and raises again only on new inflow that it was spent', async () => {
    const dir = await clearedRun([TOP.address]);
    const baseline = readJson(dir, 'flags.json')[TOP.address].appeal.unexplainedAtDecision;
    assert.equal(baseline, readJson(dir, `wallets/${TOP.address}.json`).funding.unexplained);
    const inflow: Transfer = { id: '0xinflow', from: STRANGER, to: TOP.address, amount: flop('100'), at: AFTER };
    const explorer = fakeExplorer({ extraTransfers: [inflow] });
    // Received but not spent: the vouchers, and so the unexplained FLOP, did not grow.
    await runIndex(deps(dir, { explorer, now: () => DECIDED + 2 * HOUR, appeals: [upheld(TOP.address)] }));
    assert.equal(readJson(dir, 'flags.json')[TOP.address].colour, 'none');
    // Spent on inference: the vouchers grew by 100 FLOP.
    const holders = defaultHolders();
    holders.set(TOP.address, flop(TOP.vouchers) + flop('100'));
    await runIndex(deps(dir, { connect: fakeConnect({ holders }), explorer, now: () => DECIDED + 3 * HOUR, appeals: [upheld(TOP.address)] }));
    const record = readJson(dir, 'flags.json')[TOP.address];
    assert.equal(record.colour, 'red');
    assert.equal(record.appeal.unexplainedAtDecision, baseline, 'the baseline stays the one recorded at the decision');
  });

  it('does not colour a feeder via the group for FLOP sent to members cleared on appeal', async () => {
    const dir = await clearedRun(AGENTS.map((a) => a.address));
    const flags = readJson(dir, 'flags.json');
    for (const feeder of FEEDERS) assert.ok(flags[feeder] === undefined || flags[feeder].colour === 'none', `${feeder}: ${JSON.stringify(flags[feeder])}`);
    assert.equal(readJson(dir, 'meta.json').counters.badActorsViaGroup.value, 0);
  });
});

describe('runIndex: keeping explorer reads across runs that do not finish', () => {
  /** The candidates of a first run over the default holders: every holder above the estimate. */
  const CANDIDATES = [...AGENTS.map((a) => a.address), W1, W2];
  const DOWN_LINE = 'explorer: 3 reads in a row failed, so the run stops here; completed reads are kept for the next run';
  /** 150 remarks of W1's older than its transfers, so a full read of W1 takes 2 pages and a read up to its cursor 1. */
  const remarks = new Map([[W1, Array.from({ length: 150 }, (_, i) => ({ hash: `0xremark${i}`, section: 'system', method: 'remark', sender: W1, params: [], success: true, timestamp: ACT - (i + 1) * 60_000 }))]]);
  const transactionsOf = (requests: string[], address: Address): number => requests.filter((r) => r.startsWith(`/accounts/${address}/transactions`)).length;
  const asked = (requests: string[], address: Address): boolean => requests.some((r) => r === `/accounts/${address}` || r.startsWith(`/accounts/${address}/`));

  /**
   * A run at `at` that passes its deadline once `extra` explorer requests have been made after the first log line
   * that includes `marker`.
   */
  function cutOff(marker: string, extra: number, at = NOW): { requests: string[]; lines: string[]; extra: Partial<IndexerDeps> } {
    const requests: string[] = [];
    const lines: string[] = [];
    let mark: number | undefined;
    const log = (m: string): void => {
      lines.push(m);
      if (mark === undefined && m.includes(marker)) mark = requests.length;
    };
    const now = (): number => (mark !== undefined && requests.length >= mark + extra ? at + HOUR : at);
    return { requests, lines, extra: { explorer: fakeExplorer({ requests, extraItems: remarks }), now, log } };
  }
  const AFTER_CANDIDATES = 'candidates read; now their counterparties';

  it('a run cut off among the counterparties keeps exactly the reads it completed and their transfers, and changes nothing else', async () => {
    const full = freshDir();
    await runIndex(deps(full, { explorer: fakeExplorer({ extraItems: remarks }) }));
    const fullCursors = readJson(full, 'cursors.json');
    const fullTransfers = readJson(full, 'transfers.json');

    const dir = freshDir();
    // Two counterparties are sized and read (4 requests); the third is sized, then the deadline stops its read.
    const run = cutOff(AFTER_CANDIDATES, 5);
    const result = await runIndex(deps(dir, run.extra));
    assert.deepEqual(result, { ok: false, changed: false });
    assert.deepEqual([...snapshotFiles(dir).keys()].sort(), ['meta.json', 'progress.json']);
    assert.deepEqual(readJson(dir, 'meta.json'), { lastAttempt: NOW });

    const progress = readJson(dir, 'progress.json');
    const kept = Object.keys(progress.cursors);
    const mark = run.lines.findIndex((l) => l.includes(AFTER_CANDIDATES));
    assert.ok(mark >= 0);
    const others = kept.filter((a) => !CANDIDATES.includes(a));
    assert.deepEqual(kept.filter((a) => CANDIDATES.includes(a)).sort(), [...CANDIDATES].sort());
    assert.equal(others.length, 2);
    const sized = run.requests.filter((r) => /^\/accounts\/[^/]+$/.test(r)).map((r) => r.slice('/accounts/'.length));
    assert.equal(sized.length, 3);
    assert.deepEqual(others.sort(), sized.slice(0, 2).sort());
    assert.ok(!kept.includes(sized[2]!), 'the read the deadline stopped is not kept');
    for (const a of kept) assert.deepEqual(progress.cursors[a], fullCursors[a], a);
    const named = [...new Set(kept.flatMap((a) => progress.cursors[a].ids as string[]))].sort();
    assert.deepEqual(Object.keys(progress.transfers).sort(), named);
    for (const id of named) assert.deepEqual(progress.transfers[id], fullTransfers[id], id);
    assert.ok(run.lines.some((l) => l.includes('progress.json')), 'the failure says what it kept');
  });

  it('the next run carries on from it: a kept candidate is read only up to its cursor, a kept counterparty not at all', async () => {
    const dir = freshDir();
    const failed = cutOff(AFTER_CANDIDATES, 5);
    await runIndex(deps(dir, failed.extra));
    assert.equal(transactionsOf(failed.requests, W1), 2, 'W1 read in full takes 2 pages');
    const progress = readJson(dir, 'progress.json');
    const others = Object.keys(progress.cursors).filter((a) => !CANDIDATES.includes(a));
    assert.equal(others.length, 2);

    const later = NOW + 10 * 60_000;
    const requests: string[] = [];
    const lines: string[] = [];
    const result = await runIndex(deps(dir, { explorer: fakeExplorer({ requests, extraItems: remarks }), now: () => later, log: (m) => lines.push(m) }));
    assert.deepEqual(result, { ok: true, changed: true });
    assert.equal(transactionsOf(requests, W1), 1, 'W1 is read only up to its cursor');
    for (const a of others) assert.ok(!asked(requests, a), `${a} is reused with no request`);
    assert.ok(lines.some((l) => l.includes('progress.json')), 'the run says it carries on from progress.json');

    // The kept reads are now in cursors.json and transfers.json, and progress.json is gone.
    assert.ok(!existsSync(join(dir, 'progress.json')));
    const cursors = readJson(dir, 'cursors.json');
    const transfers = readJson(dir, 'transfers.json');
    for (const a of others) assert.deepEqual(cursors[a], progress.cursors[a], a);
    assert.equal(cursors[W1].fetchedAt, later);
    for (const [id, t] of Object.entries(progress.transfers)) assert.deepEqual(transfers[id], t, id);

    // And the result is what a run that read everything at once gives.
    const whole = freshDir();
    await runIndex(deps(whole, { explorer: fakeExplorer({ extraItems: remarks }), now: () => later }));
    for (const file of ['flags.json', 'groups.json', 'cursors.json', 'transfers.json', 'holders.json']) {
      if (file === 'cursors.json') {
        // The reused counterparties keep the time they were read.
        const wholeCursors = readJson(whole, file);
        for (const a of others) wholeCursors[a] = progress.cursors[a];
        assert.deepEqual(cursors, wholeCursors);
      } else assert.equal(readFileSync(join(dir, file), 'utf8'), readFileSync(join(whole, file), 'utf8'), file);
    }
  });

  it('two failed runs in a row add up, and for each address the newer read wins', async () => {
    const dir = freshDir();
    await runIndex(deps(dir, cutOff(AFTER_CANDIDATES, 5).extra));
    const first = readJson(dir, 'progress.json');
    const later = NOW + 10 * 60_000;
    // The second run reads two candidates (transfers and channels each), then passes its deadline.
    const second = cutOff('explorer: reading', 4, later);
    assert.deepEqual(await runIndex(deps(dir, second.extra)), { ok: false, changed: false });
    const merged = readJson(dir, 'progress.json');
    assert.deepEqual(Object.keys(merged.cursors).sort(), Object.keys(first.cursors).sort());
    const renewed = Object.keys(merged.cursors).filter((a) => merged.cursors[a].fetchedAt === later);
    assert.equal(renewed.length, 2);
    for (const a of renewed) assert.ok(CANDIDATES.includes(a));
    for (const a of Object.keys(first.cursors)) if (!renewed.includes(a)) assert.deepEqual(merged.cursors[a], first.cursors[a], a);
    assert.deepEqual(merged.transfers, first.transfers);
  });

  it('reports a change when the only difference is the removal of progress.json', async () => {
    const dir = freshDir();
    await runIndex(deps(dir));
    await runIndex(deps(dir));
    const before = snapshotFiles(dir);
    writeFileSync(join(dir, 'progress.json'), '{"cursors":{},"transfers":{}}\n');
    const result = await runIndex(deps(dir));
    assert.deepEqual(result, { ok: true, changed: true });
    assert.ok(!existsSync(join(dir, 'progress.json')));
    const after = snapshotFiles(dir);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
    for (const [path, text] of before) if (path !== 'meta.json') assert.equal(after.get(path), text, path);
  });

  it('ignores a progress.json it cannot read, with a log line, and removes it on success', async () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'progress.json'), '{not json');
    const lines: string[] = [];
    const result = await runIndex(deps(dir, { log: (m) => lines.push(m) }));
    assert.equal(result.ok, true);
    assert.ok(lines.some((l) => l.includes('progress.json') && l.includes('ignored')), lines.join('\n'));
    assert.ok(!existsSync(join(dir, 'progress.json')));
  });

  it('leaves progress.json as it is when the run fails before it reads the explorer', async () => {
    const dir = freshDir();
    await runIndex(deps(dir, cutOff(AFTER_CANDIDATES, 5).extra));
    const before = readFileSync(join(dir, 'progress.json'), 'utf8');
    const result = await runIndex(deps(dir, { connect: fakeConnect({ fail: true }), now: () => NOW + HOUR }));
    assert.equal(result.ok, false);
    assert.equal(readFileSync(join(dir, 'progress.json'), 'utf8'), before);
  });

  it('is never published by the site', async () => {
    const dir = freshDir();
    await runIndex(deps(dir, cutOff(AFTER_CANDIDATES, 5).extra));
    assert.ok(existsSync(join(dir, 'progress.json')));
    const out = freshDir();
    buildSite(dir, out, rules);
    const published = [...snapshotFiles(out).keys()];
    assert.ok(published.length > 0);
    assert.ok(!published.some((p) => p.includes('progress')), published.join(', '));
  });

  it('stops the run when 3 explorer reads in a row fail, and keeps the reads completed before', async () => {
    const dir = freshDir();
    const requests: string[] = [];
    const lines: string[] = [];
    let down: number | undefined;
    const explorer = fakeExplorer({ requests, fail: () => down !== undefined });
    const log = (m: string): void => {
      lines.push(m);
      if (down === undefined && m.includes(AFTER_CANDIDATES)) down = requests.length;
    };
    const result = await runIndex(deps(dir, { explorer, log }));
    assert.deepEqual(result, { ok: false, changed: false });
    assert.ok(lines.includes(DOWN_LINE), lines.join('\n'));
    assert.equal(requests.length - down!, 3, 'no read is tried after the third failure');
    const progress = readJson(dir, 'progress.json');
    assert.deepEqual(Object.keys(progress.cursors).sort(), [...CANDIDATES].sort());
    assert.deepEqual([...snapshotFiles(dir).keys()].sort(), ['meta.json', 'progress.json']);
  });

  it('reading in parallel, a run cut off among the counterparties keeps only reads that finished, each in full', async () => {
    const full = freshDir();
    await runIndex(deps(full, { explorer: fakeExplorer({ extraItems: remarks }) }));
    const fullCursors = readJson(full, 'cursors.json');
    for (const extra of [1, 3, 5, 8, 13]) {
      const dir = freshDir();
      const run = cutOff(AFTER_CANDIDATES, extra);
      const explorer = fakeExplorer({ requests: run.requests, extraItems: remarks, inFlight: { now: 0, max: 0 } });
      const result = await runIndex(deps(dir, { ...run.extra, explorer, explorerParallel: 4 }));
      assert.deepEqual(result, { ok: false, changed: false });
      assert.deepEqual([...snapshotFiles(dir).keys()].sort(), ['meta.json', 'progress.json']);
      const progress = readJson(dir, 'progress.json');
      for (const [address, cursor] of Object.entries<{ ids: string[] }>(progress.cursors)) {
        assert.deepEqual(cursor.ids, fullCursors[address].ids, `${address} after ${extra} requests`);
        for (const id of cursor.ids) assert.ok(progress.transfers[id] !== undefined, `${id} of ${address}`);
      }
    }
  });

  it('reading in parallel, starts no new read once the explorer is taken to be down, and says so once', async () => {
    const dir = freshDir();
    const requests: string[] = [];
    const lines: string[] = [];
    let down: number | undefined;
    const explorer = fakeExplorer({ requests, inFlight: { now: 0, max: 0 }, fail: () => down !== undefined });
    const log = (m: string): void => {
      lines.push(m);
      if (down === undefined && m.includes(AFTER_CANDIDATES)) down = requests.length;
    };
    const result = await runIndex(deps(dir, { explorer, log, explorerParallel: 4 }));
    assert.deepEqual(result, { ok: false, changed: false });
    assert.equal(lines.filter((l) => l === DOWN_LINE).length, 1, lines.join('\n'));
    // The third failure can find at most 3 other reads already asked for; none starts after them.
    assert.ok(requests.length - down! <= 6, `${requests.length - down!} requests after the explorer went down`);
    const progress = readJson(dir, 'progress.json');
    assert.deepEqual(Object.keys(progress.cursors).sort(), [...CANDIDATES].sort());
  });
});

describe('runIndex: reading the explorer in parallel', () => {
  it('reads up to explorerParallel wallets at once and writes exactly what reading one at a time writes', async () => {
    const one = freshDir();
    const four = freshDir();
    const serial = { now: 0, max: 0 };
    const parallel = { now: 0, max: 0 };
    assert.deepEqual(await runIndex(deps(one, { explorer: fakeExplorer({ inFlight: serial }) })), { ok: true, changed: true });
    assert.deepEqual(await runIndex(deps(four, { explorer: fakeExplorer({ inFlight: parallel }), explorerParallel: 4 })), { ok: true, changed: true });
    assert.equal(serial.max, 1, 'one at a time by default');
    assert.ok(parallel.max > 1 && parallel.max <= 4, `${parallel.max} reads at once`);
    assert.deepEqual(snapshotFiles(four), snapshotFiles(one));
  });

  it('asks the explorer once for a wallet two reads want at the same time', async () => {
    const requests: string[] = [];
    const empty = { cursors: new Map(), transfers: new Map() };
    const fetcher = new WalletFetcher(fakeExplorer({ requests, inFlight: { now: 0, max: 0 } }), empty, quiet, () => {}, NOW);
    const [a, b] = await Promise.all([fetcher.transfers(W1), fetcher.transfers(W1, 'renew')]);
    assert.deepEqual(a, b);
    const [c, d] = await Promise.all([fetcher.channels(W1), fetcher.channels(W1)]);
    assert.deepEqual(c, d);
    assert.equal(requests.filter((r) => r.startsWith(`/accounts/${W1}/transactions`)).length, 1, requests.join('\n'));
    assert.equal(requests.filter((r) => r.startsWith('/compute-channels')).length, 1, requests.join('\n'));
  });
});

describe('WalletFetcher: the explorer-down breaker', () => {
  const A = encodeAddress(new Uint8Array(32).fill(41), 42);
  const B = encodeAddress(new Uint8Array(32).fill(42), 42);
  const C = encodeAddress(new Uint8Array(32).fill(43), 42);
  const D = encodeAddress(new Uint8Array(32).fill(44), 42);
  const E = encodeAddress(new Uint8Array(32).fill(45), 42);
  const bad = [A, B, D, E];
  const explorer = (): ExplorerClient => fakeExplorer({ fail: (path) => bad.some((a) => path.includes(a)) });
  const empty = { cursors: new Map(), transfers: new Map() };

  it('lets 2 failed reads then one that succeeds pass, and counts again from there', async () => {
    const fetcher = new WalletFetcher(explorer(), empty, quiet, () => {}, NOW);
    assert.equal((await fetcher.transfers(A)).ok, false);
    assert.equal((await fetcher.channels(B)).ok, false);
    assert.equal((await fetcher.transfers(C)).ok, true);
    assert.equal((await fetcher.transfers(D)).ok, false);
    assert.equal((await fetcher.channels(D)).ok, false);
    await assert.rejects(fetcher.transfers(E), ExplorerDownError);
  });

  /** An explorer where each address in `statuses` fails with that answer. */
  const failing = (statuses: Map<Address, number | 'network'>): ExplorerClient =>
    fakeExplorer({ fail: (path) => [...statuses].find(([a]) => path.includes(a))?.[1] ?? false });

  it('counts network errors, 5xx and 429 as signs of an outage', async () => {
    const fetcher = new WalletFetcher(failing(new Map<Address, number | 'network'>([[A, 'network'], [B, 429], [D, 503]])), empty, quiet, () => {}, NOW);
    assert.equal((await fetcher.transfers(A)).ok, false);
    assert.equal((await fetcher.transfers(B)).ok, false);
    await assert.rejects(fetcher.transfers(D), ExplorerDownError);
  });

  it("does not count a failure that is one address's own, such as a 404, nor start the count again on it", async () => {
    const fetcher = new WalletFetcher(failing(new Map<Address, number | 'network'>([[A, 404], [B, 404], [D, 500], [E, 500]])), empty, quiet, () => {}, NOW);
    for (const a of [A, B]) {
      assert.equal((await fetcher.transfers(a)).ok, false);
      assert.equal((await fetcher.channels(a)).ok, false);
    }
    assert.equal((await fetcher.transfers(D)).ok, false);
    assert.equal((await fetcher.channels(D)).ok, false);
    assert.equal((await fetcher.transfers(B, 'renew')).ok, false, 'a 404 in between');
    await assert.rejects(fetcher.transfers(E), ExplorerDownError);
  });

  it('leaves the count as it is for a copy reused from the previous run', async () => {
    const previous = { cursors: new Map([[C, { ids: [], fetchedAt: NOW }]]), transfers: new Map() };
    const fetcher = new WalletFetcher(explorer(), previous, quiet, () => {}, NOW);
    assert.equal((await fetcher.transfers(A)).ok, false);
    assert.equal((await fetcher.channels(A)).ok, false);
    assert.equal((await fetcher.transfers(C, 'reuse')).ok, true);
    await assert.rejects(fetcher.transfers(B), ExplorerDownError);
  });

  it('starts the count again on the size answer that makes an address a hub', async () => {
    const fetcher = new WalletFetcher(explorer(), empty, quiet, () => {}, NOW, DEFAULT_REFRESH, 1);
    assert.equal((await fetcher.transfers(A)).ok, false);
    assert.equal((await fetcher.channels(A)).ok, false);
    assert.equal((await fetcher.transfers(W1, 'reuse')).ok, true);
    assert.ok(fetcher.oversized().has(W1));
    assert.equal((await fetcher.transfers(B)).ok, false);
    assert.equal((await fetcher.channels(B)).ok, false);
    await assert.rejects(fetcher.transfers(D), ExplorerDownError);
  });

  it('takes the number of failures as an option', async () => {
    const lines: string[] = [];
    const fetcher = new WalletFetcher(explorer(), empty, (m) => lines.push(m), () => {}, NOW, DEFAULT_REFRESH, Number.POSITIVE_INFINITY, 2);
    assert.equal((await fetcher.transfers(A)).ok, false);
    await assert.rejects(fetcher.channels(A), ExplorerDownError);
    assert.ok(lines.includes('explorer: 2 reads in a row failed, so the run stops here; completed reads are kept for the next run'));
  });
});
