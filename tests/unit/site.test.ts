import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeAddress } from '@polkadot/util-crypto';
import { estimateAt } from '../../src/analysis/estimate.ts';
import type { FlagRecord } from '../../src/analysis/flags.ts';
import type { Funding } from '../../src/analysis/funding.ts';
import type { Group } from '../../src/analysis/groups.ts';
import type { Loop } from '../../src/analysis/loops.ts';
import type { Takedown } from '../../src/analysis/takedowns.ts';
import * as format from '../../src/format.ts';
import { groupLoopsRecord, walletRecord } from '../../src/indexer/records.ts';
import { assertSafeOutDir, buildSite } from '../../src/site/build.ts';
import { appealMessage } from '../../src/appeals/verify.ts';
import { NO_UPDATE_YET, REPOSITORY, esc } from '../../src/site/html.ts';
import { emptyState, writeState, type Counters, type State } from '../../src/state/store.ts';
import type { Address, Channel, Colour, Rules, Transfer } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';
import { rules as loadTestRules } from '../helpers/world.ts';

const flop = parseFlop;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ACT = Date.parse('2026-11-30T06:51:13Z');
/** The last successful run: noon on 2 Dec, 53.1 h after activation, so the estimate is 47.1 FLOP. */
const NOW = Date.parse('2026-12-02T12:00:00Z');
const VERSION = '2026-12-01.1';

const addr = (n: number): Address => encodeAddress(new Uint8Array(32).fill(n), 42);
const RED_OWN = addr(21);
const RED_MEMBER = addr(22);
const VIA = addr(23);
const AMBER = addr(24);
const GREY = addr(25);
const LINKED = addr(26);
const DRAINED = addr(27);
const HONEST = addr(28);
const MINER = addr(31);
const MINER2 = addr(32);
const FEEDER = addr(33);
const MOVED_TO = addr(34);
const HUB = addr(35);
const BIG = addr(36);
/** A funding source whose "address" holds HTML, to check that links are encoded and text escaped. */
const ODD = '5Odd<b>"&\'x';
const GROUP = 'g-0a1b2c3d';
const SCRIPT = '<script>alert(1)</script>';
/** The reason of a recorded appeal decision, with HTML in it to check that it is escaped. */
const APPEAL_REASON = 'The FLOP from <b>5Abc</b> & others is not explained.';

const AMBER_REASON = "Holds more vouchers than the faucet allows. Here's where the extra FLOP came from.";
const RED_REASON = 'Likely acting against FLOP testnet scoring rules';
const GREY_REASON = 'Above the estimate, covered by its own faucet grants and starting balance.';

let rules: Rules;
let out: string;
const dirs: string[] = [];

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const t = (id: string, from: Address, to: Address, amount: string, at: number): Transfer => ({ id, from, to, amount: flop(amount), at });

function record(address: Address, colour: Colour, extra: Partial<FlagRecord> = {}): FlagRecord {
  const isFlag = colour === 'amber' || colour === 'red';
  return {
    address,
    colour,
    since: isFlag ? NOW - 30 * HOUR : null,
    history: colour === 'none' ? [] : [{ at: NOW - 30 * HOUR, from: 'none', to: colour, ruleVersion: VERSION, reason: 'first seen' }],
    ...extra,
  };
}

function funding(vouchers: string, extra: Partial<Funding> = {}): Funding {
  return { vouchers: flop(vouchers), carry: 0n, faucetBefore: 0n, carryOther: 0n, faucetSince: 0n, unexplained: flop(vouchers), sources: [], ...extra };
}

const ownLoop: Loop = {
  miner: MINER,
  paid: flop('100'),
  returned: flop('120'),
  returnedBefore: flop('15'),
  firstReturnAt: ACT - HOUR,
  reachedDustAt: ACT - HOUR,
  transfers: [t('0xloop1', MINER, RED_OWN, '15', ACT - HOUR), t('0xbatch#2', MINER, RED_OWN, '105', ACT + HOUR)],
};
const groupLoop: Loop = {
  miner: MINER2,
  paid: flop('50'),
  returned: flop('40'),
  returnedBefore: 0n,
  via: FEEDER,
  firstReturnAt: ACT + 2 * HOUR,
  reachedDustAt: ACT + 2 * HOUR,
  transfers: [t('0xg1', MINER2, FEEDER, '40', ACT + 2 * HOUR), t('0xg2', FEEDER, RED_MEMBER, '40', ACT + 3 * HOUR)],
};
const link = t('0xlink1', VIA, RED_MEMBER, '3', ACT + 4 * HOUR);
const link2 = t('0xlink2', RED_MEMBER, LINKED, '2', ACT + 5 * HOUR);
const group: Group = { id: GROUP, agents: [LINKED, RED_MEMBER, VIA].sort(), miners: [MINER2], links: [link, link2] };

const channel: Channel = { id: '0xc1', agent: RED_OWN, miner: MINER, escrow: flop('100'), minerPaid: flop('95'), status: 'settled', openedAt: ACT, settledAt: ACT + HOUR };

function counters(): Counters {
  return {
    agents: { value: 7, dayAgo: 5 },
    aboveEstimate: { value: 6, dayAgo: null },
    badActors: { value: 3, dayAgo: 3 },
    badActorsViaGroup: { value: 1, dayAgo: null },
    badActorGroups: { value: 1, dayAgo: null },
    dealtWithAgents: { value: 1, dayAgo: 0 },
    dealtWithMiners: { value: 1, dayAgo: null },
  };
}

/** A small data/ directory, written by the indexer's own writer so that its shapes are the real ones. */
function siteState(extra: { takedownDetail?: string; lastSuccess?: number } = {}): State {
  const s = emptyState();
  const lastSuccess = extra.lastSuccess ?? NOW;
  s.meta = {
    lastAttempt: lastSuccess,
    lastSuccess,
    block: 600_000,
    ruleVersion: VERSION,
    staleWallets: [],
    counters: counters(),
    estimate: {
      activation: rules.activation.at,
      activationBlock: rules.activation.block,
      grant: rules.faucet.grant.toString(),
      windowHours: rules.faucet.windowHours,
      carryAllowance: rules.estimate.carryAllowance.toString(),
      bufferPct: rules.estimate.bufferPct,
      bufferFlat: rules.estimate.bufferFlat.toString(),
      ruleVersion: VERSION,
    },
  };
  const vouchers: [Address, string][] = [
    [RED_OWN, '900'],
    [RED_MEMBER, '500'],
    [AMBER, '300'],
    [GREY, '60'],
    [HONEST, '19.96'],
    [VIA, '5'],
    [LINKED, '4'],
  ];
  s.holders = vouchers.map(([address, v]) => ({ address, vouchers: flop(v) }));

  const recheck = { at: NOW - 2 * HOUR, from: 'red' as const, to: 'red' as const, ruleVersion: VERSION, reason: `rules 2026-11-30.1 → ${VERSION}: ${RED_REASON}.` };
  const flags: FlagRecord[] = [
    record(RED_OWN, 'red', {
      history: [
        { at: NOW - 30 * HOUR, from: 'none', to: 'red', ruleVersion: '2026-11-30.1', reason: `${RED_REASON}. Loop with miner 5Gxxxx…: 120.0 FLOP returned.` },
        recheck,
      ],
    }),
    record(RED_MEMBER, 'red', { group: GROUP, viaGroup: false, since: NOW - 3 * DAY }),
    record(VIA, 'red', { group: GROUP, viaGroup: true, since: NOW - 10 * HOUR }),
    record(AMBER, 'amber', { appeal: { issue: 7, outcome: 'rejected', reason: APPEAL_REASON, decidedAt: NOW - 5 * HOUR } }),
    record(GREY, 'grey'),
    record(LINKED, 'none', { group: GROUP, viaGroup: false, linked: { group: GROUP, received: flop('2') } }),
    record(DRAINED, 'none', {
      history: [
        { at: NOW - 40 * HOUR, from: 'none', to: 'red', ruleVersion: VERSION, reason: RED_REASON },
        { at: NOW - 2 * HOUR, from: 'red', to: 'none', ruleVersion: VERSION, reason: 'At or under the estimate.' },
      ],
    }),
  ];
  for (const f of flags) s.flags.set(f.address, f);
  s.groups = [group];
  s.groupLoops.set(GROUP, groupLoopsRecord(GROUP, [groupLoop]));

  const estimate = estimateAt(rules, lastSuccess);
  const system = new Set(rules.systemAccounts.map((a) => a.address));
  const wallet = (address: Address, reason: string, inputs: Partial<Parameters<typeof walletRecord>[0]> = {}): void => {
    const flag = s.flags.get(address) as FlagRecord;
    const v = s.holders.find((h) => h.address === address)?.vouchers ?? 0n;
    const current = { colour: flag.colour, reason, viaGroup: flag.viaGroup === true, ...(flag.group === undefined ? {} : { group: flag.group }) };
    s.wallets.set(
      address,
      walletRecord({
        address,
        vouchers: v,
        estimate,
        flag,
        current,
        funding: funding(format.formatFlop(v, 18)),
        carryMethod: 'state',
        loops: [],
        channels: [],
        transfers: [],
        links: [],
        system,
        notes: [],
        ...inputs,
      }),
    );
  };
  wallet(RED_OWN, `${RED_REASON}. Loop with miner ${MINER.slice(0, 6)}…: 120.0 FLOP returned.`, {
    loops: [ownLoop],
    channels: [channel],
    funding: funding('900', {
      carry: flop('20'),
      faucetBefore: flop('5'),
      carryOther: flop('15'),
      faucetSince: flop('20'),
      unexplained: flop('865'),
      sources: [
        { from: MINER, amount: flop('105'), kind: 'miner-paid', before: false },
        { from: ODD, amount: flop('15'), kind: 'wallet', before: true },
      ],
    }),
    transfers: ownLoop.transfers,
  });
  wallet(RED_MEMBER, `${RED_REASON}. Loop with miner ${MINER2.slice(0, 6)}…: 40.0 FLOP returned.`, {
    loops: [groupLoop],
    loopsGroup: GROUP,
    links: [link, link2],
    transfers: [groupLoop.transfers[1] as Transfer, link],
  });
  wallet(VIA, `Sent FLOP to wallets in group ${GROUP}, which is likely acting against FLOP testnet scoring rules.`, {
    loops: [groupLoop],
    loopsGroup: GROUP,
    links: [link],
  });
  wallet(AMBER, `${AMBER_REASON} ${SCRIPT}`);
  wallet(GREY, GREY_REASON, { funding: funding('60', { carry: flop('30'), faucetSince: flop('30'), unexplained: 0n }) });
  wallet(LINKED, 'At or under the estimate.', { loops: [groupLoop], loopsGroup: GROUP, links: [link2] });
  wallet(DRAINED, 'At or under the estimate.', { notes: [`moved vouchers to ${MOVED_TO}`] });

  const takedowns: Takedown[] = [
    { subject: DRAINED, kind: 'agent', signal: 'vouchers-drained', flaggedSince: NOW - 40 * HOUR, actedAt: NOW - 2 * HOUR, detail: 'Vouchers fell from 800.0 to 0' },
    { subject: MINER, kind: 'miner', signal: 'slashed', flaggedSince: NOW - 3 * DAY, actedAt: NOW - DAY, detail: 'Slashed 10.0 FLOP (minerSlashing.MinerSlashed)' },
    { subject: MINER2, kind: 'miner', signal: 'sponsor-lost', flaggedSince: NOW - 3 * DAY, actedAt: NOW - HOUR, detail: 'Sponsor position no longer active' },
    {
      subject: addr(40),
      kind: 'agent',
      signal: 'flop-announced',
      flaggedSince: NOW - 4 * HOUR,
      actedAt: NOW - 4 * HOUR,
      detail: extra.takedownDetail ?? 'FLOP announced that the wallet is excluded.',
      source: 'https://example.org/announcement',
    },
    { subject: RED_MEMBER, kind: 'agent', signal: 'flop-announced', flaggedSince: NOW - 3 * DAY, actedAt: NOW - 4 * DAY, detail: 'Announced before the flag.', source: 'https://example.org/a2' },
  ];
  s.takedowns = takedowns;
  s.hubs = [
    { address: HUB, reason: 'degree' },
    { address: BIG, reason: 'too-large' },
  ];
  return s;
}

function build(state: State): string {
  const data = freshDir('site-data-');
  writeState(state, data);
  const site = freshDir('site-out-');
  buildSite(data, site, rules);
  return site;
}

/** Every file under `dir`, by path relative to it. */
function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}

const read = (path: string): string => readFileSync(join(out, path), 'utf8');
const pages = (): string[] => filesIn(out).filter((p) => p.endsWith('.html'));

let app: {
  formatFlop: (p: bigint, dp?: number) => string;
  flopAmount: (p: bigint, dp?: number) => string;
  flopText: (p: bigint) => string;
  flopShort: (p: bigint) => string;
  groupThousands: (s: string) => string;
  estimateFrom: (e: unknown, at: number) => bigint;
  nextStepAt: (e: unknown, at: number) => number;
  estimateParts: (e: unknown, at: number) => Record<string, string>;
  staleMessage: (lastSuccess: number | undefined, hours: number, now: number) => string | null;
};

before(async () => {
  rules = loadTestRules();
  out = build(siteState());
  app = await import(new URL('../../site-assets/app.js', import.meta.url).href);
});

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const INDEPENDENT = 'Independent community project, not affiliated with or endorsed by FLOP.';

describe('buildSite: the homepage', () => {
  it('carries the independence line', () => {
    assert.ok(read('index.html').includes('Independent community project, not affiliated with or endorsed by FLOP'));
  });

  it('has the four counter labels, the 24 h changes, and the red count with its groups', () => {
    const html = read('index.html');
    for (const label of ['Agents on chain', 'Above the estimated maximum', 'Bad actors identified', 'Dealt with by FLOP']) assert.ok(html.includes(label), label);
    assert.match(html, /\+2/); // agents 7, a day ago 5
    assert.ok(html.includes('n/a'));
    assert.match(html, /3 <span[^>]*>red<\/span> <span[^>]*>\(1 via group\)<\/span>/);
    assert.match(html, />1<\/span> linked group</);
  });

  it('breaks "above the estimated maximum" down by colour only over wallets above the estimate', () => {
    const html = read('index.html');
    const card = html.slice(html.indexOf('Above the estimated maximum'), html.indexOf('Bad actors identified'));
    // Red: RED_OWN and RED_MEMBER, not VIA (red via group, 5 FLOP, under the estimate of 47.1).
    assert.match(card, />2<\/span> red</);
    assert.match(card, />1<\/span> amber</);
    assert.match(card, />1<\/span> grey</);
  });

  it('shows the estimate at the last update, worked out, for the browser to recompute', () => {
    const html = read('index.html');
    assert.ok(html.includes('47.1'));
    const parts = app.estimateParts(JSON.parse(read('data/meta.json')).estimate, NOW);
    for (const text of Object.values(parts)) assert.ok(html.includes(esc(text)), text);
  });

  it('has the leaderboard controls: search, flag filter, newly flagged filter and paging', () => {
    const html = read('index.html');
    for (const text of ['Search by address prefix', 'New in 24 h', '48 h', '7 d', 'Not flagged', 'id="leaderboard"']) assert.ok(html.includes(text), text);
  });
});

describe('buildSite: wallet pages', () => {
  it('gives every grey, amber or red wallet in flags.json a page, its own colour or via group', () => {
    const flags = JSON.parse(read('data/flags.json')) as Record<string, FlagRecord>;
    const coloured = Object.values(flags).filter((f) => f.colour !== 'none');
    assert.equal(coloured.length, 5);
    for (const f of coloured) assert.ok(existsSync(join(out, 'wallet', `${f.address}.html`)), f.address);
  });

  it('shows a red wallet with the exact wording, linked to the testnet rules', () => {
    const html = read(`wallet/${RED_OWN}.html`);
    assert.ok(html.includes('Likely acting against FLOP testnet scoring rules'));
    assert.ok(html.includes('href="https://flop.finance/testnet/"'));
  });

  it('escapes a reason that holds HTML', () => {
    const html = read(`wallet/${AMBER}.html`);
    assert.ok(html.includes(esc(SCRIPT)));
    assert.ok(!html.includes(SCRIPT));
    assert.ok(html.includes(AMBER_REASON.replace("'", '&#39;')));
  });

  it('encodes addresses in links and escapes them in text', () => {
    const html = read(`wallet/${RED_OWN}.html`);
    assert.ok(html.includes(`https://testnet.flopscan.io/account/${esc(encodeURIComponent(ODD))}`));
    assert.ok(html.includes(esc(ODD)));
    assert.ok(!html.includes(ODD));
  });

  it('links transfers to the explorer, the part before # for a transfer inside a batch', () => {
    const html = read(`wallet/${RED_OWN}.html`);
    assert.ok(html.includes('https://testnet.flopscan.io/transactions/0xloop1"'));
    assert.ok(html.includes('https://testnet.flopscan.io/transactions/0xbatch"'));
    assert.ok(html.includes(`https://testnet.flopscan.io/account/${RED_OWN}`));
  });

  it('shows the funding table with the carry method, and sources before and after activation by kind', () => {
    const html = read(`wallet/${RED_OWN}.html`);
    for (const text of ['Carry method: state', 'Faucet grants before activation', 'Faucet grants since activation', 'Unexplained', '865.000', 'Before activation', 'Since activation', 'Miner it paid', 'Wallet']) {
      assert.ok(html.includes(text), text);
    }
  });

  it('shows each loop with its share returned, uncapped, and what came back before activation', () => {
    const html = read(`wallet/${RED_OWN}.html`);
    assert.ok(html.includes('120.0%'));
    assert.ok(html.includes('15.000'), 'returned before activation');
    assert.ok(html.includes('not added together'));
  });

  it("shows a group member's loops from its group's file, and links the group", () => {
    const html = read(`wallet/${RED_MEMBER}.html`);
    assert.ok(html.includes(MINER2));
    assert.ok(html.includes(`../group/${GROUP}.html`));
    assert.ok(html.includes('https://testnet.flopscan.io/transactions/0xg2"'));
    assert.ok(html.includes('80.0%'));
  });

  it('says "via group <id>" on a via-group page and lists its transfers into the group', () => {
    const html = read(`wallet/${VIA}.html`);
    assert.ok(html.includes(`via group <a href="../group/${GROUP}.html"`));
    assert.ok(html.includes('https://testnet.flopscan.io/transactions/0xlink1"'));
    assert.ok(html.includes("Members below the estimate take the group's flag if they sent FLOP into the group, or received FLOP from it and spent it on inference. Members that received FLOP but have not spent it are marked linked, not flagged.".replaceAll("'", '&#39;')));
  });

  it('marks a linked wallet as linked, not flagged', () => {
    const html = read(`wallet/${LINKED}.html`);
    assert.ok(html.includes('Linked'));
    assert.ok(html.includes('this is a note, not a flag'));
  });

  it('shows the flag history, with a same-colour entry on a rule change as a re-check', () => {
    const html = read(`wallet/${RED_OWN}.html`);
    assert.ok(html.includes('Flag history'));
    assert.ok(html.includes('Re-checked'));
    assert.ok(html.includes('2026-11-30.1'));
  });

  it('shows the flagged-since time, the appeal status and how to appeal', () => {
    const amber = read(`wallet/${AMBER}.html`);
    assert.ok(amber.includes(new Date(NOW - 30 * HOUR).toISOString().replace('.000Z', 'Z')));
    assert.ok(amber.includes('Appeal #7</a> rejected: the flag stands'));
    assert.ok(amber.includes('../method.html#appeal'));
    assert.ok(read(`wallet/${GREY}.html`).includes('No appeal'));
  });

  it('shows the appeal decision: outcome, reason, when it was decided, and the issue, with the reason escaped', () => {
    const amber = read(`wallet/${AMBER}.html`);
    const section = amber.slice(amber.indexOf('<section aria-labelledby="app-h"'));
    assert.ok(section.includes(`href="${REPOSITORY}/issues/7"`));
    assert.ok(section.includes('rejected'));
    assert.ok(section.includes(esc(APPEAL_REASON)), 'the reason, escaped');
    assert.ok(!amber.includes('<b>5Abc</b>'), 'never as HTML');
    assert.ok(section.includes(new Date(NOW - 5 * HOUR).toISOString().replace('.000Z', 'Z')));
  });

  it('shows an upheld appeal as cleared on appeal, with its reason, and a record written before reasons were kept', () => {
    const s = siteState();
    const cleared = addr(41);
    const older = addr(42);
    s.holders.push({ address: cleared, vouchers: flop('80') }, { address: older, vouchers: flop('70') });
    const history = [
      { at: NOW - 30 * HOUR, from: 'none' as const, to: 'red' as const, ruleVersion: VERSION, reason: RED_REASON },
      { at: NOW - HOUR, from: 'red' as const, to: 'none' as const, ruleVersion: VERSION, reason: 'cleared on appeal' },
    ];
    s.flags.set(cleared, record(cleared, 'none', { history, appeal: { issue: 12, outcome: 'upheld', reason: 'The miner is run independently.', decidedAt: NOW - 2 * HOUR } }));
    s.flags.set(older, record(older, 'none', { history, appeal: { issue: 13, outcome: 'upheld', decidedAt: NOW - 2 * HOUR } }));
    const site = build(s);
    const html = readFileSync(join(site, 'wallet', `${cleared}.html`), 'utf8');
    assert.ok(html.includes('cleared on appeal'));
    assert.ok(html.includes('The miner is run independently.'));
    assert.ok(html.includes(`href="${REPOSITORY}/issues/12"`));
    const old = readFileSync(join(site, 'wallet', `${older}.html`), 'utf8');
    assert.ok(old.includes(`href="${REPOSITORY}/issues/13"`) && old.includes('upheld'));
    assert.ok(!old.includes('undefined'));
  });

  it('links the wallet\'s appeal section to the issue form and shows the exact message to sign for that wallet', () => {
    for (const address of [AMBER, RED_OWN, GREY]) {
      const html = read(`wallet/${address}.html`);
      assert.ok(html.includes(`href="${REPOSITORY}/issues/new?template=appeal.yml"`), address);
      assert.ok(html.includes(esc(appealMessage(address, '<your GitHub username>', rules.genesis))), address);
    }
  });

  it('shows a "moved vouchers to" note', () => {
    assert.ok(read(`wallet/${DRAINED}.html`).includes(`moved vouchers to ${MOVED_TO}`));
  });
});

describe('the repository link', () => {
  it('points at the renamed repository, and the footer links to it', () => {
    assert.equal(REPOSITORY, 'https://github.com/FLOP-Scoring-Tracker/flop-scoring-tracker.github.io');
    assert.ok(read('index.html').includes(`href="${REPOSITORY}"`));
    for (const page of pages()) assert.ok(!read(page).includes('FLOP-Scoring-Tracker/FLOP-Scoring-Tracker'), page);
  });
});

describe('buildSite: group, takedowns, method and lookup pages', () => {
  it('gives each group a page with its members, combined vouchers, linking transfers and loops', () => {
    const html = read(`group/${GROUP}.html`);
    for (const member of group.agents) assert.ok(html.includes(`../wallet/${member}.html`), member);
    assert.ok(html.includes('509.000'), 'combined vouchers 500 + 5 + 4');
    assert.ok(html.includes('https://testnet.flopscan.io/transactions/0xlink1"'));
    assert.ok(html.includes('https://testnet.flopscan.io/transactions/0xg1"'));
  });

  it('calls the link a heuristic on the group and method pages, not proof of common control', () => {
    const heuristic = "This tracker treats linked wallets as one participant, following FLOP's common-control rule; the link is a heuristic, not proof of common control.";
    for (const page of [`group/${GROUP}.html`, 'method.html']) {
      const html = read(page);
      assert.ok(html.includes(esc(heuristic)), page);
      assert.ok(!html.includes('count as one participant under'), page);
    }
    assert.ok(!read(`group/${GROUP}.html`).includes('No member of this group is flagged.'), 'this group has flagged members');
  });

  it('says plainly when no member of a group is flagged, and colours nothing', () => {
    const s = siteState();
    const quiet: Group = { id: 'g-00000aaa', agents: [GREY, HONEST].sort(), miners: [], links: [t('0xquiet', GREY, HONEST, '1', ACT + 6 * HOUR)] };
    s.groups = [...s.groups, quiet];
    const site = build(s);
    const html = readFileSync(join(site, 'group', `${quiet.id}.html`), 'utf8');
    const intro = html.slice(html.indexOf('<section aria-labelledby="grp-h"'), html.indexOf('<section aria-labelledby="mem-h"'));
    assert.ok(intro.includes('No member of this group is flagged.'));
    assert.doesNotMatch(html, /pill (red|amber)|class="via"/);
  });

  it('lists the takedowns: sponsorship ending as possibly routine, days to act only where the subject was flagged first', () => {
    const html = read('takedowns.html');
    for (const label of ['Agents on chain', 'Dealt with by FLOP']) assert.ok(html.includes(label));
    assert.ok(html.includes('sponsorship ended (may be routine)'));
    const rows = html.split('<tr').filter((row) => row.includes('<td'));
    const rowOf = (subject: string, signal: string): string => rows.find((row) => row.includes(subject) && row.includes(signal)) ?? '';
    assert.match(rowOf(MINER, 'slashed'), /<td[^>]*>2\.0<\/td>/);
    assert.match(rowOf(DRAINED, 'vouchers drained'), /<td[^>]*>1\.6<\/td>/);
    assert.match(rowOf(addr(40), 'FLOP announced'), /<td[^>]*>–<\/td>/);
    assert.match(rowOf(RED_MEMBER, 'FLOP announced'), /<td[^>]*>–<\/td>/);
    assert.ok(rowOf(addr(40), 'FLOP announced').includes('href="https://example.org/announcement"'));
  });

  it('lists an exclusion under its own label, and says in the lede what it is', () => {
    const s = siteState();
    s.takedowns.push({ subject: DRAINED, kind: 'agent', signal: 'excluded', flaggedSince: NOW - 2 * DAY, actedAt: NOW, detail: 'Agent identity revoked' });
    const html = readFileSync(join(build(s), 'takedowns.html'), 'utf8');
    const row = html.split('<tr').find((r) => r.includes(DRAINED) && r.includes('Agent identity revoked')) ?? '';
    assert.ok(row.includes('identity revoked or voucher account frozen'), row);
    assert.match(row, /<td[^>]*>2\.0<\/td>/);
    assert.ok(html.includes("an agent's identity revoked or its voucher account frozen"));
  });

  it('says nothing about a block scan, even for an older meta.json that still has one', () => {
    const s = siteState();
    s.meta = { ...s.meta!, block: 600_000, slashScan: { from: 500, to: 598_000, method: 'rpc-block-scan', gaps: [{ from: 610, to: 612, reason: 'x' }] } } as typeof s.meta;
    const html = readFileSync(join(build(s), 'takedowns.html'), 'utf8');
    assert.doesNotMatch(html, /could not read blocks|have been read up to block|slash scan/i);
  });

  it('describes the takedown checks on the method page: what is read, for whom, and what counts', () => {
    const html = read('method.html');
    const section = html.slice(html.indexOf('<section aria-labelledby="t-h"'), html.indexOf('<section aria-labelledby="s-h"'));
    for (const text of ['minerSlashing.slashingHistory', 'minerSlashing.blacklist', 'flopPoui.blacklistedMiners', 'minerStaking.sponsoredStakeByMiner', 'agentIdentity.agents', 'assets.account', 'for every flagged agent', 'A fall in stake with no record does not count', 'An agent with no identity record does not count', 'records no slash or exclusion', 'minerStaking.sponsorPositions', 'flopPoui.slashingStats', 'system.events', 'could not be attributed', 'already had when it started to matter']) {
      assert.ok(section.includes(text), text);
    }
    assert.doesNotMatch(html, /takedownEvents|slash scan/);
  });

  it('shows no days to act for a sponsorship ending, as that is not FLOP acting', () => {
    const rows = read('takedowns.html').split('<tr').filter((row) => row.includes('<td'));
    const row = rows.find((r) => r.includes(MINER2) && r.includes('sponsorship ended')) ?? '';
    assert.ok(row !== '', 'the sponsorship row is listed');
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    assert.equal(cells[cells.length - 1], '–');
    assert.ok(cells[2]?.includes(new Date(NOW - 3 * DAY).toISOString().replace('.000Z', 'Z')), 'flagged since is still shown');
  });

  it('documents the method: every rules value and source quote, activation block, flags, hubs, system accounts, appeal anchor', () => {
    const html = read('method.html');
    assert.ok(html.includes(INDEPENDENT));
    assert.ok(html.includes('https://testnet.flopscan.io/blocks/448896'));
    assert.ok(html.includes('campaign.Activated'));
    for (const [key, source] of Object.entries(rules.sources)) {
      assert.ok(html.includes(esc(source.quote)), key);
      assert.ok(html.includes(esc(source.url)), key);
    }
    for (const account of rules.systemAccounts) assert.ok(html.includes(account.address) && html.includes(esc(account.label)), account.label);
    for (const text of [rules.version, rules.genesis, rules.voucherAsset, '0.4', String(rules.links.hubDegree), String(rules.hubs.maxTransactions), String(rules.staleAfterHours)]) {
      assert.ok(html.includes(text), text);
    }
    assert.ok(html.includes('id="appeal"'));
    assert.ok(html.includes(`href="${REPOSITORY}/issues/new?template=appeal.yml"`));
    assert.ok(html.includes(esc(appealMessage('<your wallet address>', '<your GitHub username>', rules.genesis))));
    assert.ok(html.includes('Only faucet FLOP explains a starting balance.'));
    assert.ok(html.includes("Only new evidence of the wallet's own after the decision can raise the flag again"), 'what can undo an upheld appeal');
    assert.ok(html.includes('settled a channel with a miner after the decision'), 'a new loop needs a new payment of its own');
    assert.ok(html.includes(HUB) && html.includes(BIG));
    assert.ok(html.includes(esc(RED_REASON)) && html.includes(esc(AMBER_REASON)) && html.includes(esc(GREY_REASON)));
  });

  it('has a lookup page that reads holders.json in the browser', () => {
    const html = read('lookup.html');
    assert.ok(html.includes('data-page="lookup"'));
    assert.ok(html.includes('name="a"'));
  });
});

describe('buildSite: every page and file', () => {
  it('builds the pages', () => {
    const all = pages();
    for (const page of ['index.html', 'takedowns.html', 'method.html', 'lookup.html', `group/${GROUP}.html`]) assert.ok(all.includes(page), page);
  });

  it('puts the last-updated time, the stale banner and its script, and the independence line on every page', () => {
    for (const page of pages()) {
      const html = read(page);
      const root = page.includes('/') ? '../' : '';
      assert.ok(html.includes('Data last refreshed'), page);
      assert.ok(html.includes('Next refresh about <span id="next-refresh" class="mono strong">2026-12-02T18:00:00Z</span>'), page);
      assert.ok(html.includes('2026-12-02T12:00:00Z'), page);
      assert.ok(html.includes(`<script type="module" src="${root}app.js"></script>`), page);
      assert.ok(html.includes('id="stale-banner"'), page);
      assert.ok(html.includes(`data-last-success="${NOW}"`) && html.includes(`data-stale-after-hours="${rules.staleAfterHours}"`), page);
      assert.ok(html.includes(`<footer`) && html.split('<footer')[1]?.includes(INDEPENDENT), page);
      assert.ok(html.includes(`href="${root}style.css"`), page);
    }
  });

  it('never uses a banned word in any file', () => {
    for (const path of filesIn(out)) {
      if (path.endsWith('.woff2')) continue;
      assert.doesNotMatch(read(path), /cheat|fraud|scam/i, path);
    }
  });

  it('refuses to build a site that would show a banned word, and leaves the previous build in place', () => {
    const site = freshDir('site-out-');
    const good = freshDir('site-data-');
    writeState(siteState(), good);
    buildSite(good, site, rules);
    const before = readFileSync(join(site, 'index.html'), 'utf8');

    const inDetail = freshDir('site-data-');
    writeState(siteState({ takedownDetail: 'FLOP called it a SCAM.' }), inDetail);
    assert.throws(() => buildSite(inDetail, site, rules), /banned word/);
    assert.equal(readFileSync(join(site, 'index.html'), 'utf8'), before, 'the previous output is untouched');

    const inNote = freshDir('site-data-');
    const s = siteState();
    const drained = s.wallets.get(DRAINED) as { notes: string[] };
    drained.notes = ['moved vouchers after a scam…'];
    writeState(s, inNote);
    assert.throws(() => buildSite(inNote, freshDir('site-out-'), rules), /banned word/);

    const inReason = freshDir('site-data-');
    const r = siteState();
    (r.flags.get(AMBER) as FlagRecord).history[0]!.reason = 'Holds more vouchers, Fraud.';
    writeState(r, inReason);
    assert.throws(() => buildSite(inReason, freshDir('site-out-'), rules), /banned word/);
  });

  it('still builds when an address, whole or shortened, happens to spell a banned word', () => {
    // Valid base58 that spells the words: anyone can grind such an address, so it must not stop the site.
    const fraud = `5Fraud${'K'.repeat(42)}`;
    const scam = `5GscaM${'M'.repeat(42)}`;
    const cheat = `5Cheat${'P'.repeat(42)}`;
    const s = siteState();
    const loop: Loop = { ...ownLoop, miner: scam, via: cheat, transfers: [t('0xf1', scam, cheat, '50', ACT + HOUR), t('0xf2', cheat, fraud, '50', ACT + 2 * HOUR)] };
    s.holders.push({ address: fraud, vouchers: flop('700') });
    s.flags.set(fraud, record(fraud, 'red'));
    s.wallets.set(
      fraud,
      walletRecord({
        address: fraud,
        vouchers: flop('700'),
        estimate: estimateAt(rules, NOW),
        flag: s.flags.get(fraud) as FlagRecord,
        current: { colour: 'red', reason: `${RED_REASON}. Loop with miner ${scam.slice(0, 6)}…: 50.0 FLOP returned.`, viaGroup: false },
        funding: funding('700', { sources: [{ from: cheat, amount: flop('50'), kind: 'wallet', before: false }] }),
        carryMethod: 'state',
        loops: [loop],
        channels: [],
        transfers: loop.transfers,
        links: [],
        system: new Set(),
        notes: [`moved vouchers to ${scam}`],
      }),
    );
    s.takedowns.push({ subject: fraud, kind: 'agent', signal: 'vouchers-drained', flaggedSince: NOW - DAY, actedAt: NOW, detail: 'Vouchers fell from 800.0 to 0' });
    s.hubs.push({ address: cheat, reason: 'degree' });
    const site = build(s);
    const html = readFileSync(join(site, 'wallet', `${fraud}.html`), 'utf8');
    assert.ok(html.includes(`${scam.slice(0, 6)}…`));
    assert.ok(html.includes(fraud) && html.includes(scam) && html.includes(cheat));
  });

  it('copies meta, holders, flags and groups to data/ for the browser, unchanged', () => {
    const data = freshDir('site-data-');
    writeState(siteState(), data);
    const site = freshDir('site-out-');
    buildSite(data, site, rules);
    for (const name of ['meta.json', 'holders.json', 'flags.json', 'groups.json']) {
      assert.equal(readFileSync(join(site, 'data', name), 'utf8'), readFileSync(join(data, name), 'utf8'), name);
    }
  });

  it('self-hosts the fonts with their licences and asks no third party for them', () => {
    const files = filesIn(out);
    for (const font of [
      'fonts/ibm-plex-sans-latin-400-normal.woff2',
      'fonts/ibm-plex-sans-latin-500-normal.woff2',
      'fonts/ibm-plex-sans-latin-600-normal.woff2',
      'fonts/ibm-plex-mono-latin-400-normal.woff2',
      'fonts/ibm-plex-mono-latin-500-normal.woff2',
      'fonts/OFL-ibm-plex-sans.txt',
      'fonts/OFL-ibm-plex-mono.txt',
    ]) {
      assert.ok(files.includes(font), font);
    }
    assert.equal(files.filter((f) => f.startsWith('fonts/')).length, 7);
    const css = read('style.css');
    assert.ok(css.includes('url("fonts/ibm-plex-sans-latin-600-normal.woff2")'));
    for (const path of files.filter((f) => !f.endsWith('.woff2'))) assert.ok(!read(path).includes('fonts.googleapis.com'), path);
  });

  it('carries no inline colours in the pages', () => {
    for (const page of pages()) assert.doesNotMatch(read(page), /style="|#[0-9A-Fa-f]{6}\b/, page);
  });

  it('refuses an output folder that is the working folder, the repository, one of their ancestors, or overlaps the data', () => {
    // The guard on its own, so the real working tree is never at stake in a test.
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    const cwd = '/work/tree';
    const data = '/work/tree/data';
    for (const outDir of ['.', cwd, `${cwd}/`, '/work', '/', repo, dirname(repo), data, `${data}/x`, `${data}/../data`]) {
      assert.throws(() => assertSafeOutDir(outDir, data, cwd, repo), /output folder/, outDir);
    }
    for (const outDir of ['_site', '/work/tree/_site', '/elsewhere/site', '/work/tree/data-site']) {
      assert.doesNotThrow(() => assertSafeOutDir(outDir, data, cwd, repo), outDir);
    }
  });

  it('checks the output folder before it writes or removes anything', () => {
    // Everything here is inside one temporary folder: the data, and each output folder tried.
    const root = freshDir('site-guard-');
    const data = join(root, 'data');
    writeState(siteState(), data);
    const before = filesIn(root);
    for (const outDir of [data, join(data, 'site'), root]) {
      assert.throws(() => buildSite(data, outDir, rules), /output folder/, outDir);
    }
    assert.deepEqual(filesIn(root), before, 'nothing was written or removed');
  });

  it('replaces the whole output folder on each build', () => {
    const data = freshDir('site-data-');
    writeState(siteState(), data);
    const site = freshDir('site-out-');
    buildSite(data, site, rules);
    const s = siteState();
    s.flags.delete(GREY);
    s.wallets.delete(GREY);
    writeState(s, data);
    buildSite(data, site, rules);
    assert.ok(!existsSync(join(site, 'wallet', `${GREY}.html`)));
  });
});

describe('site-assets/app.js', () => {
  it('formats FLOP exactly as src/format.ts does', () => {
    const cases = [0n, 1n, -1n, 10n ** 18n - 1n, 10n ** 18n, -1_999_999_999_999_999_999n, flop('3121.128'), flop('0.04'), flop('0.0004'), flop('12345678.5'), -flop('1234.5'), flop('47.1'), flop('0.4')];
    for (const planck of cases) {
      for (const dp of [0, 1, 3, 18]) {
        assert.equal(app.formatFlop(planck, dp), format.formatFlop(planck, dp), `${planck} ${dp}`);
        assert.equal(app.flopAmount(planck, dp), format.flopAmount(planck, dp), `${planck} ${dp}`);
      }
      assert.equal(app.formatFlop(planck), format.formatFlop(planck));
      assert.equal(app.flopText(planck), format.flopText(planck), String(planck));
      assert.equal(app.flopShort(planck), format.flopShort(planck), String(planck));
    }
    assert.equal(app.groupThousands('1234567.1234'), format.groupThousands('1234567.1234'));
    assert.throws(() => app.formatFlop(1n, 19), RangeError);
  });

  it('recomputes the estimate from meta.estimate exactly as estimateAt does, and finds the next step', () => {
    const e = JSON.parse(read('data/meta.json')).estimate;
    for (const at of [ACT - 1, ACT, ACT + 1, ACT + DAY - 1, ACT + DAY, NOW, NOW + 10 * DAY]) {
      assert.equal(app.estimateFrom(e, at), estimateAt(rules, at), String(at));
    }
    assert.equal(app.nextStepAt(e, NOW), Date.parse('2026-12-03T06:51:13Z'));
    assert.equal(app.nextStepAt(e, ACT - 5), ACT);
    assert.equal(app.flopShort(app.estimateFrom(e, NOW)), '47.1');
    assert.equal(app.flopShort(app.estimateFrom(e, app.nextStepAt(e, NOW))), '58.1');
  });

  it('shows the stale banner only when the last success is more than staleAfterHours old', () => {
    assert.equal(app.staleMessage(NOW, 2, NOW + 2 * HOUR), null);
    const message = app.staleMessage(NOW, 2, NOW + 2 * HOUR + 1000);
    assert.ok(message !== null && message.includes('2026-12-02T12:00:00Z') && message.includes('2 hours'));
    assert.equal(app.staleMessage(undefined, 2, NOW), NO_UPDATE_YET, 'the same text the build writes when no run has succeeded');
  });
});

describe('the next-refresh note', () => {
  it('names the first 6-hourly slot (on the hour, UTC) after a time, the same in the page builder, app.js and update.yml', async () => {
    const { nextRefresh, REFRESH_EVERY_HOURS, REFRESH_MINUTE } = await import('../../src/site/html.ts');
    const app = await import(new URL('../../site-assets/app.js', import.meta.url).href);
    const cases: [string, string][] = [
      ['2026-12-02T20:22:52Z', '2026-12-03T00:00:00Z'],
      ['2026-12-01T23:59:59Z', '2026-12-02T00:00:00Z'],
      ['2026-12-02T00:00:00Z', '2026-12-02T06:00:00Z'],
      ['2026-12-31T23:59:00Z', '2027-01-01T00:00:00Z'],
    ];
    for (const [at, next] of cases) {
      assert.equal(new Date(nextRefresh(Date.parse(at))).toISOString(), new Date(next).toISOString(), at);
      assert.equal(app.nextRefresh(Date.parse(at)), Date.parse(next), at);
    }
    const workflow = readFileSync(new URL('../../.github/workflows/update.yml', import.meta.url), 'utf8');
    assert.ok(workflow.includes(`- cron: '${REFRESH_MINUTE} */${REFRESH_EVERY_HOURS} * * *'`));
  });
});
