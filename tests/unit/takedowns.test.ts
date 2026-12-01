import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  detectTakedowns,
  loadManualTakedowns,
  type SlashEvent,
  type Takedown,
} from '../../src/analysis/takedowns.ts';
import type { FlagRecord } from '../../src/analysis/flags.ts';
import type { Group } from '../../src/analysis/groups.ts';
import type { Address, Colour, Planck, Rules } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';
import { AGENTS, rules } from '../helpers/world.ts';

const MANUAL_PATH = fileURLToPath(new URL('../../decisions/takedowns.yaml', import.meta.url));

const [TOP, SECOND, THIRD] = AGENTS;
const A1: Address = TOP!.address; // 3,121.1 vouchers
const M1: Address = TOP!.miner;
const A2: Address = SECOND!.address;
const M2: Address = SECOND!.miner;
const A3: Address = THIRD!.address;
const M3: Address = THIRD!.miner;

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-01T12:00:00Z');
const AT = T0 + 6 * HOUR;

const flop = parseFlop;

/** The drain threshold of the rules file, so that the tests use the value the tracker runs with. */
const THRESHOLD = rules().drainThreshold as NonNullable<Rules['drainThreshold']>;

/** `detectTakedowns` with the rules file's drain threshold, unless a test gives its own. */
function detect(
  prev: Parameters<typeof detectTakedowns>[0],
  now_: Parameters<typeof detectTakedowns>[1],
  flagged: Map<Address, FlagRecord>,
  groups: Group[],
  manual_: Takedown[],
  at: number,
  existing: Takedown[],
  threshold: NonNullable<Rules['drainThreshold']> = THRESHOLD,
): Takedown[] {
  return detectTakedowns(prev, now_, flagged, groups, manual_, at, existing, threshold);
}

const SLASHED = 'minerSlashing.MinerSlashed';
const POUI = 'flopPoui.MinerSlashed';
const BLACKLISTED = 'minerSlashing.MinerBlacklisted';
const SPONSOR_SLASHED = 'minerStaking.SponsorStakeSlashed';

type Side = { holders: Map<Address, Planck>; sponsors: Map<Address, { status: string }> };

function side(holders: Record<Address, string>, sponsors: Record<Address, string> = {}): Side {
  return {
    holders: new Map(Object.entries(holders).map(([address, amount]) => [address, flop(amount)])),
    sponsors: new Map(Object.entries(sponsors).map(([address, status]) => [address, { status }])),
  };
}

function record(address: Address, colour: Colour, since: number | null = T0): FlagRecord {
  return { address, colour, since, history: [] };
}

function flags(...records: FlagRecord[]): Map<Address, FlagRecord> {
  return new Map(records.map((r) => [r.address, r]));
}

function group(id: string, agents: Address[], miners: Address[]): Group {
  return { id, agents: [...agents].sort(), miners: [...miners].sort(), links: [] };
}

const noSlashes: SlashEvent[] = [];

function now(side_: Side, slashEvents = noSlashes) {
  return { ...side_, slashEvents };
}

const manual = (overrides: Partial<Takedown> = {}): Takedown => ({
  subject: A1,
  kind: 'agent',
  signal: 'flop-announced',
  flaggedSince: T0,
  actedAt: T0 + HOUR,
  detail: 'FLOP excluded the wallet from the allocation',
  source: 'https://example.org/announcement',
  ...overrides,
});

describe('detectTakedowns: vouchers drained', () => {
  const prev = side({ [A1]: '3121.1' });

  it('records a flagged agent going from 3,121.1 vouchers to absent', () => {
    const result = detect(prev, now(side({})), flags(record(A1, 'red', T0)), [], [], AT, []);
    assert.deepEqual(result, [
      {
        subject: A1,
        kind: 'agent',
        signal: 'vouchers-drained',
        flaggedSince: T0,
        actedAt: AT,
        detail: 'Vouchers fell from 3,121.1 to 0',
      },
    ]);
  });

  it('treats an explicit zero balance the same as an absent one', () => {
    const result = detect(prev, now(side({ [A1]: '0' })), flags(record(A1, 'amber')), [], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.signal, 'vouchers-drained');
    assert.equal(result[0]!.detail, 'Vouchers fell from 3,121.1 to 0');
  });

  it('adds nothing when `existing` already holds that takedown, and returns the existing one unchanged', () => {
    const existing: Takedown = {
      subject: A1,
      kind: 'agent',
      signal: 'vouchers-drained',
      flaggedSince: T0 - HOUR,
      actedAt: T0 + HOUR,
      detail: 'Vouchers fell from 4,000.0 to 0',
    };
    const result = detect(prev, now(side({})), flags(record(A1, 'red', T0)), [], [], AT, [existing]);
    assert.deepEqual(result, [existing]);
  });

  it('is idempotent: feeding the result back in as `existing` changes nothing', () => {
    const run = (existing: Takedown[]) =>
      detect(prev, now(side({})), flags(record(A1, 'red')), [], [manual({ subject: A2 })], AT, existing);
    const once = run([]);
    const twice = run(once);
    assert.deepEqual(twice, once);
    assert.equal(once.length, 2);
  });

  it('gives nothing for an unflagged agent that drops, whatever its colour record says', () => {
    for (const colour of ['none', 'grey'] as const) {
      const result = detect(prev, now(side({})), flags(record(A1, colour, null)), [], [], AT, []);
      assert.deepEqual(result, [], colour);
    }
    assert.deepEqual(detect(prev, now(side({})), flags(), [], [], AT, []), [], 'no record at all');
  });

  it('counts an agent flagged through its group', () => {
    const viaGroup: FlagRecord = { ...record(A1, 'amber', T0 + HOUR), group: 'g-00000001', viaGroup: true };
    const result = detect(prev, now(side({})), flags(viaGroup), [], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.flaggedSince, T0 + HOUR);
  });

  it('gives nothing for a fall below the threshold', () => {
    // 40% of 100 FLOP: enough FLOP, too small a share.
    const smallShare = detect(side({ [A1]: '100' }), now(side({ [A1]: '60' })), flags(record(A1, 'red')), [], [], AT, []);
    assert.deepEqual(smallShare, []);
    // 90% of 8 FLOP: a big share of too little FLOP.
    const smallAmount = detect(side({ [A1]: '8' }), now(side({ [A1]: '0.8' })), flags(record(A1, 'red')), [], [], AT, []);
    assert.deepEqual(smallAmount, []);
    // No fall, and a rise.
    assert.deepEqual(detect(side({ [A1]: '100' }), now(side({ [A1]: '100' })), flags(record(A1, 'red')), [], [], AT, []), []);
    assert.deepEqual(detect(side({ [A1]: '100' }), now(side({ [A1]: '300' })), flags(record(A1, 'red')), [], [], AT, []), []);
  });

  it('triggers at exactly the threshold: a fall of 50% and 10 FLOP', () => {
    const result = detect(side({ [A1]: '20' }), now(side({ [A1]: '10' })), flags(record(A1, 'red')), [], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.detail, 'Vouchers fell from 20.0 to 10.0');
    const justUnder = detect(side({ [A1]: '20' }), now(side({ [A1]: '10.000000000000000001' })), flags(record(A1, 'red')), [], [], AT, []);
    assert.deepEqual(justUnder, []);
  });

  it('never triggers on an agent that held nothing before', () => {
    const result = detect(side({}), now(side({})), flags(record(A1, 'red')), [], [], AT, []);
    assert.deepEqual(result, []);
    const zeroThreshold = detect(side({}), now(side({})), flags(record(A1, 'red')), [], [], AT, [], { pct: 50, minFlop: 0n });
    assert.deepEqual(zeroThreshold, []);
  });

  it('uses the threshold it is given in place of the default', () => {
    const before = side({ [A1]: '100' });
    const after = now(side({ [A1]: '60' }));
    const strict = { pct: 30, minFlop: flop('5') };
    assert.equal(detect(before, after, flags(record(A1, 'red')), [], [], AT, [], strict).length, 1);
    assert.equal(detect(before, after, flags(record(A1, 'red')), [], [], AT, [], { pct: 30, minFlop: flop('50') }).length, 0);
  });

  it('finds a partial drain (3,121 to 5) with the flags in force at `prev`, which the new run has not reclassified', () => {
    const before = side({ [A1]: '3121' });
    const after = now(side({ [A1]: '5' }));
    const result = detect(before, after, flags(record(A1, 'red', T0)), [], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.signal, 'vouchers-drained');
    assert.equal(result[0]!.flaggedSince, T0);
    assert.equal(result[0]!.detail, 'Vouchers fell from 3,121.0 to 5.0');
    // Once reclassified under this run's balances the agent is no longer over the estimate, and the drain is lost.
    assert.deepEqual(detect(before, after, flags(record(A1, 'none', null)), [], [], AT, []), []);
  });

  it('writes amounts with thousands separators, and does not show a small balance as zero', () => {
    const result = detect(side({ [A1]: '12345.67' }), now(side({ [A1]: '0.04' })), flags(record(A1, 'red')), [], [], AT, []);
    assert.equal(result[0]!.detail, 'Vouchers fell from 12,345.6 to 0.040');
  });
});

describe('detectTakedowns: miner signals', () => {
  const g = group('g-0000aaaa', [A1, A2], [M1, M2]);
  const both = flags(record(A1, 'red', T0 + 2 * HOUR), record(A2, 'amber', T0));

  it('records a sponsor going from active to unbonding as sponsor-lost for the miner', () => {
    const result = detect(
      side({}, { [M1]: 'active' }),
      now(side({}, { [M1]: 'unbonding' })),
      both,
      [g],
      [],
      AT,
      [],
    );
    assert.deepEqual(result, [
      {
        subject: M1,
        kind: 'miner',
        signal: 'sponsor-lost',
        flaggedSince: T0,
        actedAt: AT,
        detail: 'Sponsor status went from active to unbonding',
      },
    ]);
  });

  it('records a sponsor that is no longer listed', () => {
    const result = detect(side({}, { [M2]: 'active' }), now(side({})), both, [g], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.subject, M2);
    assert.equal(result[0]!.signal, 'sponsor-lost');
    assert.equal(result[0]!.detail, 'Sponsor status went from active to missing');
  });

  it('ignores a sponsor that stays active, was never active, or was not seen before', () => {
    assert.deepEqual(detect(side({}, { [M1]: 'active' }), now(side({}, { [M1]: 'active' })), both, [g], [], AT, []), []);
    assert.deepEqual(detect(side({}, { [M1]: 'unbonding' }), now(side({}, { [M1]: 'refunded' })), both, [g], [], AT, []), []);
    assert.deepEqual(detect(side({}), now(side({}, { [M1]: 'unbonding' })), both, [g], [], AT, []), []);
  });

  it('records a slash event on a group miner as slashed, at the time of the event', () => {
    const slash = { who: M1, at: T0 + 3 * HOUR, event: SLASHED, amount: flop('1500.25') };
    const result = detect(side({}), now(side({}), [slash]), both, [g], [], AT, []);
    assert.deepEqual(result, [
      {
        subject: M1,
        kind: 'miner',
        signal: 'slashed',
        flaggedSince: T0,
        actedAt: T0 + 3 * HOUR,
        detail: 'Slashed 1,500.2 FLOP (minerSlashing.MinerSlashed)',
      },
    ]);
  });

  it('turns slashes in two separate incidents into one takedown, at the earliest, with the total', () => {
    const slashes = [
      { who: M1, at: T0 + 5 * HOUR, event: SLASHED, amount: flop('10') },
      { who: M1, at: T0 + 4 * HOUR, event: SLASHED, amount: flop('5') },
    ];
    const result = detect(side({}), now(side({}), slashes), both, [g], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.actedAt, T0 + 4 * HOUR);
    assert.equal(result[0]!.detail, 'Slashed 15.0 FLOP (minerSlashing.MinerSlashed; 2 incidents)');
  });

  it('counts the sponsor share of a slash once: MinerSlashed and SponsorStakeSlashed in one incident', () => {
    const at = T0 + 3 * HOUR;
    const events: SlashEvent[] = [
      { who: M1, at, event: SPONSOR_SLASHED, amount: flop('30') },
      { who: M1, at, event: SLASHED, amount: flop('100') },
    ];
    const result = detect(side({}), now(side({}), events), both, [g], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.detail, 'Slashed 100.0 FLOP (minerSlashing.MinerSlashed)');
    // The order the events arrive in changes nothing.
    assert.deepEqual(detect(side({}), now(side({}), [...events].reverse()), both, [g], [], AT, []), result);
  });

  it('counts a SponsorStakeSlashed on its own, and in a different incident from a MinerSlashed', () => {
    const alone = detect(side({}), now(side({}), [{ who: M1, at: AT, event: SPONSOR_SLASHED, amount: flop('30') }]), both, [g], [], AT, []);
    assert.equal(alone[0]!.detail, 'Slashed 30.0 FLOP (minerStaking.SponsorStakeSlashed)');
    const apart = detect(
      side({}),
      now(side({}), [
        { who: M1, at: T0 + 3 * HOUR, event: SLASHED, amount: flop('100') },
        { who: M1, at: T0 + 4 * HOUR, event: SPONSOR_SLASHED, amount: flop('30') },
      ]),
      both,
      [g],
      [],
      AT,
      [],
    );
    assert.equal(apart[0]!.detail, 'Slashed 130.0 FLOP (minerSlashing.MinerSlashed, minerStaking.SponsorStakeSlashed; 2 incidents)');
  });

  it('never says "Slashed 0 FLOP": a slash without an amount says that none was reported', () => {
    for (const amount of [undefined, 0n]) {
      const slash: SlashEvent = { who: M1, at: AT, event: POUI, ...(amount === undefined ? {} : { amount }) };
      const result = detect(side({}), now(side({}), [slash]), both, [g], [], AT, []);
      assert.equal(result[0]!.signal, 'slashed');
      assert.equal(result[0]!.detail, 'Slashed (flopPoui.MinerSlashed; amount not reported)');
      assert.doesNotMatch(result[0]!.detail, /Slashed 0/);
    }
  });

  it('says "at least" when only some incidents report an amount', () => {
    const events: SlashEvent[] = [
      { who: M1, at: T0 + 3 * HOUR, event: SLASHED, amount: flop('10') },
      { who: M1, at: T0 + 4 * HOUR, event: POUI },
    ];
    const result = detect(side({}), now(side({}), events), both, [g], [], AT, []);
    assert.equal(result[0]!.detail, 'Slashed at least 10.0 FLOP (minerSlashing.MinerSlashed, flopPoui.MinerSlashed; 2 incidents)');
  });

  it('describes a blacklist as one, under the slashed signal', () => {
    const blacklist: SlashEvent = { who: M1, at: T0 + 3 * HOUR, event: BLACKLISTED };
    const result = detect(side({}), now(side({}), [blacklist]), both, [g], [], AT, []);
    assert.deepEqual(result, [
      {
        subject: M1,
        kind: 'miner',
        signal: 'slashed',
        flaggedSince: T0,
        actedAt: T0 + 3 * HOUR,
        detail: 'Blacklisted by FLOP (minerSlashing.MinerBlacklisted)',
      },
    ]);
  });

  it('describes a slash that came with a blacklist as both', () => {
    const at = T0 + 3 * HOUR;
    const events: SlashEvent[] = [
      { who: M1, at, event: SLASHED, amount: flop('100') },
      { who: M1, at, event: BLACKLISTED },
    ];
    const result = detect(side({}), now(side({}), events), both, [g], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(
      result[0]!.detail,
      'Blacklisted by FLOP (minerSlashing.MinerBlacklisted) and slashed 100.0 FLOP (minerSlashing.MinerSlashed)',
    );
  });

  it('ignores a slash on a miner that is in no group, or whose group has no flagged agent', () => {
    const stranger = { who: M3, at: AT, event: SLASHED, amount: flop('100') };
    assert.deepEqual(detect(side({}), now(side({}), [stranger]), both, [g], [], AT, []), []);
    const quiet = flags(record(A1, 'none', null), record(A2, 'grey', null));
    const onM1 = { who: M1, at: AT, event: SLASHED, amount: flop('100') };
    assert.deepEqual(detect(side({}), now(side({}), [onM1]), quiet, [g], [], AT, []), []);
    assert.deepEqual(detect(side({}, { [M1]: 'active' }), now(side({}, { [M1]: 'unbonding' })), quiet, [g], [], AT, []), []);
  });

  it('does not treat a slash on an agent as a takedown', () => {
    const onAgent = { who: A1, at: AT, event: SLASHED, amount: flop('100') };
    assert.deepEqual(detect(side({}), now(side({}), [onAgent]), both, [g], [], AT, []), []);
  });

  it('uses the earliest flag among the flagged agents of every group the miner is in', () => {
    const other = group('g-0000bbbb', [A3], [M1]);
    const all = flags(record(A1, 'red', T0 + 2 * HOUR), record(A3, 'red', T0 - 5 * HOUR));
    const result = detect(side({}, { [M1]: 'active' }), now(side({}, { [M1]: 'unbonding' })), all, [g, other], [], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.flaggedSince, T0 - 5 * HOUR);
  });

  it('keeps one takedown per miner and signal when `existing` has it', () => {
    const existing = detect(side({}, { [M1]: 'active' }), now(side({}, { [M1]: 'unbonding' })), both, [g], [], AT, []);
    const later = detect(side({}, { [M1]: 'active' }), now(side({}, { [M1]: 'unbonding' })), both, [g], [], AT + HOUR, existing);
    assert.deepEqual(later, existing);
  });

  it('gives a miner both signals when it is slashed and loses its sponsor', () => {
    const slash = { who: M1, at: T0 + 3 * HOUR, event: SLASHED, amount: flop('1') };
    const result = detect(side({}, { [M1]: 'active' }), now(side({}, { [M1]: 'unbonding' }), [slash]), both, [g], [], AT, []);
    assert.deepEqual(result.map((t) => t.signal).sort(), ['slashed', 'sponsor-lost']);
  });
});

describe('detectTakedowns: manual entries and ordering', () => {
  it('passes a manual entry through as flop-announced', () => {
    const entry = manual();
    const result = detect(side({}), now(side({})), flags(), [], [entry], AT, []);
    assert.deepEqual(result, [entry]);
  });

  it('forces the signal to flop-announced and fills in the flag time when the wallet is flagged', () => {
    const entry = manual({ signal: 'slashed', flaggedSince: 0, actedAt: T0 + HOUR });
    const result = detect(side({}), now(side({})), flags(record(A1, 'red', T0 - 2 * HOUR)), [], [entry], AT, []);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.signal, 'flop-announced');
    assert.equal(result[0]!.flaggedSince, T0 - 2 * HOUR);
  });

  it('takes a group-id subject its flag time from the earliest flagged agent of that group', () => {
    const g = group('g-0000aaaa', [A1, A2], [M1]);
    const entry = manual({ subject: 'g-0000aaaa', flaggedSince: 0 });
    const result = detect(side({}), now(side({})), flags(record(A1, 'red', T0 + HOUR), record(A2, 'amber', T0)), [g], [entry], AT, []);
    assert.equal(result[0]!.subject, 'g-0000aaaa');
    assert.equal(result[0]!.flaggedSince, T0);
  });

  it('keeps the manual entry as written when nothing says when the subject was flagged', () => {
    const entry = manual({ subject: A3, flaggedSince: T0 + 1234 });
    const result = detect(side({}), now(side({})), flags(), [], [entry], AT, []);
    assert.equal(result[0]!.flaggedSince, T0 + 1234);
  });

  it('keeps a miner that FLOP announced action on as a miner takedown', () => {
    const g = group('g-0000aaaa', [A1, A2], [M1]);
    const entry = manual({ subject: M1, kind: 'miner', flaggedSince: 0, detail: 'FLOP removed the miner' });
    const result = detect(side({}), now(side({})), flags(record(A1, 'red', T0 + HOUR)), [g], [entry], AT, []);
    assert.equal(result[0]!.kind, 'miner');
    assert.equal(result[0]!.flaggedSince, T0 + HOUR);
  });

  it('adds one flop-announced takedown per subject, and keeps the one `existing` already holds', () => {
    const kept = manual({ detail: 'first wording' });
    const result = detect(side({}), now(side({})), flags(), [], [manual({ detail: 'second wording' }), manual({ subject: A2 })], AT, [kept]);
    assert.equal(result.length, 2);
    assert.equal(result.find((t) => t.subject === A1)!.detail, 'first wording');
  });

  it('keeps a drain and an announcement for the same wallet as two takedowns', () => {
    const result = detect(side({ [A1]: '3121.1' }), now(side({})), flags(record(A1, 'red')), [], [manual()], AT, []);
    assert.deepEqual(result.map((t) => t.signal).sort(), ['flop-announced', 'vouchers-drained']);
  });

  it('sorts by actedAt, then subject, then signal', () => {
    const entries = [
      manual({ subject: A3, actedAt: T0 + 2 * HOUR }),
      manual({ subject: A2, actedAt: T0 + 2 * HOUR }),
      manual({ subject: A1, actedAt: T0 + 3 * HOUR }),
      manual({ subject: M3, kind: 'miner', actedAt: T0 + HOUR }),
    ];
    const result = detect(side({}), now(side({})), flags(), [], entries, AT, []);
    assert.deepEqual(
      result.map((t) => t.subject),
      [M3, ...[A2, A3].sort(), A1],
    );
  });

  it('does not change what it is given', () => {
    const p = side({ [A1]: '3121.1' }, { [M1]: 'active' });
    const n = now(side({}, { [M1]: 'unbonding' }), [{ who: M1, at: AT, event: SLASHED, amount: flop('1') }]);
    const f = flags(record(A1, 'red'));
    const groups = [group('g-0000aaaa', [A1, A2], [M1])];
    const manualEntries = [manual({ subject: A3 })];
    const existing = [manual({ subject: A2 })];
    const snapshot = JSON.stringify([p, n, [...f], groups, manualEntries, existing], (_key, v) =>
      typeof v === 'bigint' ? v.toString() : v instanceof Map ? [...v] : v,
    );
    detect(p, n, f, groups, manualEntries, AT, existing);
    const after = JSON.stringify([p, n, [...f], groups, manualEntries, existing], (_key, v) =>
      typeof v === 'bigint' ? v.toString() : v instanceof Map ? [...v] : v,
    );
    assert.equal(after, snapshot);
  });
});

describe('loadManualTakedowns', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'takedowns-test-'));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function load(text: string) {
    const file = join(dir, `t-${Math.random().toString(36).slice(2)}.yaml`);
    writeFileSync(file, text);
    return loadManualTakedowns(file);
  }

  const valid = (subject: string, extra = '') => `
- subject: ${subject}
  kind: agent
  actedAt: "2026-12-03T09:30:00Z"
  detail: "FLOP announced an exclusion"
  source: "https://example.org/post/1"
${extra}`;

  it('reads valid entries as flop-announced takedowns, with the time in milliseconds', () => {
    const { entries, errors } = load(valid(A1));
    assert.deepEqual(errors, []);
    assert.deepEqual(entries, [
      {
        subject: A1,
        kind: 'agent',
        signal: 'flop-announced',
        flaggedSince: Date.parse('2026-12-03T09:30:00Z'),
        actedAt: Date.parse('2026-12-03T09:30:00Z'),
        detail: 'FLOP announced an exclusion',
        source: 'https://example.org/post/1',
      },
    ]);
  });

  it('reads an unquoted UTC time, a miner and a group id', () => {
    const { entries, errors } = load(`
- subject: ${M1}
  kind: miner
  actedAt: 2026-12-03T09:30:00Z
  detail: "d"
  source: "https://example.org/a"
- subject: g-0123abcd
  kind: agent
  actedAt: 2026-12-04T09:30:00Z
  detail: "d"
  source: "https://example.org/b"
`);
    assert.deepEqual(errors, []);
    assert.deepEqual(entries.map((e) => [e.subject, e.kind]), [[M1, 'miner'], ['g-0123abcd', 'agent']]);
  });

  it('accepts an empty list, an empty file and a comments-only file', () => {
    for (const text of ['[]\n', '', '# nothing yet\n', '---\n']) {
      assert.deepEqual(load(text), { entries: [], errors: [] }, JSON.stringify(text));
    }
  });

  it('skips an invalid entry with a reason that names it, and keeps the valid ones', () => {
    const { entries, errors } = load(`
${valid(A1).trim()}
- subject: not-an-address
  kind: agent
  actedAt: "2026-12-03T09:30:00Z"
  detail: "d"
  source: "https://example.org/x"
- subject: ${A2}
  kind: wallet
  actedAt: "2026-12-03T09:30:00Z"
  detail: "d"
  source: "https://example.org/x"
- subject: ${A3}
  kind: agent
  actedAt: "yesterday"
  detail: "d"
  source: "https://example.org/x"
- subject: ${M1}
  kind: miner
  actedAt: "2026-12-03T09:30:00Z"
  detail: ""
  source: "https://example.org/x"
- subject: ${M2}
  kind: miner
  actedAt: "2026-12-03T09:30:00Z"
  detail: "d"
  source: "not a url"
- subject: ${M3}
  kind: miner
  actedAt: "2026-12-03T09:30:00Z"
  detail: "d"
- just a string
`);
    assert.deepEqual(entries.map((e) => e.subject), [A1]);
    assert.equal(errors.length, 7);
    assert.match(errors[0]!, /entry 2.*subject/s);
    assert.match(errors[1]!, /entry 3.*kind/s);
    assert.match(errors[2]!, /entry 4.*actedAt/s);
    assert.match(errors[3]!, /entry 5.*detail/s);
    assert.match(errors[4]!, /entry 6.*source/s);
    assert.match(errors[5]!, /entry 7.*source/s);
    assert.match(errors[6]!, /entry 8/);
  });

  it('rejects an impossible date and a time with an offset or no zone', () => {
    for (const bad of ['2026-02-31T00:00:00Z', '2026-12-03T09:30:00+01:00', '2026-12-03T09:30:00', '2026-12-03']) {
      const { entries, errors } = load(valid(A1).replace('2026-12-03T09:30:00Z', bad));
      assert.deepEqual(entries, [], bad);
      assert.match(errors[0] ?? '', /actedAt/, bad);
    }
  });

  it('keeps the first of two entries for the same subject and reports the second', () => {
    const { entries, errors } = load(`${valid(A1)}${valid(A1).replace('exclusion', 'second')}`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.detail, 'FLOP announced an exclusion');
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /entry 2.*already/s);
  });

  it('reports a file that is missing, is not YAML, or is not a list, without throwing', () => {
    const missing = loadManualTakedowns(join(dir, 'no-such-file.yaml'));
    assert.deepEqual(missing.entries, []);
    assert.equal(missing.errors.length, 1);
    const notYaml = load('- a: [unclosed\n');
    assert.deepEqual(notYaml.entries, []);
    assert.equal(notYaml.errors.length, 1);
    const mapping = load('subject: x\n');
    assert.deepEqual(mapping.entries, []);
    assert.match(mapping.errors[0] ?? '', /list/);
  });

  it('ships an empty list: no entries, no errors, and nothing accusatory in the file', () => {
    const { entries, errors } = loadManualTakedowns(MANUAL_PATH);
    assert.deepEqual(errors, []);
    assert.deepEqual(entries, []);
    const banned = new RegExp(['che' + 'at', 'fra' + 'ud', 'sc' + 'am'].join('|'), 'i');
    assert.doesNotMatch(readFileSync(MANUAL_PATH, 'utf8'), banned);
  });
});
