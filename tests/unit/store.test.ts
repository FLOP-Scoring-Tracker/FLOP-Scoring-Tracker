import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { COUNTER_NAMES, applyProgress, emptyState, filesToRemove, mergeProgress, readProgress, readSnapshot, readState, writeProgress, writeState, type Counters, type Progress } from '../../src/state/store.ts';
import type { Transfer } from '../../src/types.ts';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("writeState and readState: each group's loops file", () => {
  it('round-trips groups/<id>.json unchanged, and removes the file of a group the state no longer has', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
    dirs.push(dir);
    const s = emptyState();
    const loopsA = { id: 'g-aaaa0001', loops: [{ miner: '5Miner', paid: '10', returned: '12', returnedBefore: '0', transfers: [] }] };
    s.groupLoops.set('g-aaaa0001', loopsA);
    s.groupLoops.set('g-bbbb0002', { id: 'g-bbbb0002', loops: [] });
    s.wallets.set('5Wallet', { address: '5Wallet', loopsGroup: 'g-aaaa0001' });
    writeState(s, dir);
    assert.ok(existsSync(join(dir, 'groups', 'g-bbbb0002.json')));
    const read = readState(dir);
    assert.deepEqual(read.groupLoops.get('g-aaaa0001'), loopsA);
    assert.deepEqual([...read.groupLoops.keys()].sort(), ['g-aaaa0001', 'g-bbbb0002']);

    read.groupLoops.delete('g-bbbb0002');
    assert.deepEqual(filesToRemove(read, dir), ['groups/g-bbbb0002.json']);
    writeState(read, dir);
    assert.ok(!existsSync(join(dir, 'groups', 'g-bbbb0002.json')));
    assert.deepEqual([...readState(dir).groupLoops.keys()], ['g-aaaa0001']);
  });

  it('still removes wallet files the state no longer has', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
    dirs.push(dir);
    const s = emptyState();
    s.wallets.set('5Gone', { address: '5Gone' });
    writeState(s, dir);
    s.wallets.clear();
    assert.deepEqual(filesToRemove(s, dir), ['wallets/5Gone.json']);
    writeState(s, dir);
    assert.ok(!existsSync(join(dir, 'wallets', '5Gone.json')));
  });
});

describe('daily snapshots', () => {
  const counters = (): Counters => Object.fromEntries(COUNTER_NAMES.map((name, i) => [name, { value: i, dayAgo: null }])) as Counters;

  it('stores the counters only, not the holder list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
    dirs.push(dir);
    const s = emptyState();
    s.newSnapshot = { date: '2026-12-02', snapshot: { block: 7, at: 1_000, counters: counters() } };
    writeState(s, dir);
    const raw = JSON.parse(readFileSync(join(dir, 'snapshots', '2026-12-02.json'), 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), ['at', 'block', 'counters']);
    assert.deepEqual(readSnapshot('2026-12-02', dir), { block: 7, at: 1_000, counters: counters() });
  });

  it('still reads an older snapshot that has the holder list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'snapshots'));
    const old = { at: 500, block: 6, counters: counters(), holders: [['5Holder', '12000000000000000000']] };
    writeFileSync(join(dir, 'snapshots', '2026-12-01.json'), JSON.stringify(old));
    const read = readSnapshot('2026-12-01', dir);
    assert.equal(read?.at, 500);
    assert.deepEqual(read?.counters, counters());
    assert.deepEqual(read?.holders, [{ address: '5Holder', vouchers: 12_000_000_000_000_000_000n }]);
  });
});

describe('progress.json: explorer reads kept from runs that did not finish', () => {
  const t = (id: string, at = 1): Transfer => ({ id, from: '5From', to: '5To', amount: 10n ** 18n, at });
  const progress = (cursors: [string, number, string[]][], transfers: Transfer[]): Progress => ({
    cursors: new Map(cursors.map(([a, fetchedAt, ids]) => [a, { fetchedAt, ids }])),
    transfers: new Map(transfers.map((x) => [x.id, x])),
  });
  const fresh = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
    dirs.push(dir);
    return dir;
  };

  it('round-trips, with the entry shapes of cursors.json and transfers.json, sorted and one entry a line', () => {
    const dir = fresh();
    const p = progress([['5B', 2, ['0x2', '0x1']], ['5A', 1, []]], [t('0x2', 2), t('0x1')]);
    writeProgress(p, dir);
    const text = readFileSync(join(dir, 'progress.json'), 'utf8');
    assert.equal(
      text,
      [
        '{',
        '  "cursors": {',
        '    "5A": {"fetchedAt":1,"ids":[]},',
        '    "5B": {"fetchedAt":2,"ids":["0x1","0x2"]}',
        '  },',
        '  "transfers": {',
        '    "0x1": {"amount":"1000000000000000000","at":1,"from":"5From","to":"5To"},',
        '    "0x2": {"amount":"1000000000000000000","at":2,"from":"5From","to":"5To"}',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    const read = readProgress(dir);
    assert.deepEqual(read?.cursors.get('5B'), { fetchedAt: 2, ids: ['0x1', '0x2'] });
    assert.deepEqual(read?.transfers.get('0x2'), t('0x2', 2));
  });

  it('reads as undefined when there is none, and throws on one that is not valid', () => {
    const dir = fresh();
    assert.equal(readProgress(dir), undefined);
    writeFileSync(join(dir, 'progress.json'), '{not json');
    assert.throws(() => readProgress(dir), /progress\.json/);
    writeFileSync(join(dir, 'progress.json'), '{"cursors":[],"transfers":{}}');
    assert.throws(() => readProgress(dir), /progress\.json/);
  });

  it('merges per address, the newer read winning, and carries the transfers each kept cursor names', () => {
    const older = progress([['5A', 1, ['0xa']], ['5B', 5, ['0xb2']]], [t('0xa'), t('0xb2')]);
    const newer = progress([['5B', 3, ['0xb1']], ['5C', 3, ['0xc']]], [t('0xb1'), t('0xc')]);
    const merged = mergeProgress(older, newer);
    assert.deepEqual([...merged.cursors].sort(), [
      ['5A', { fetchedAt: 1, ids: ['0xa'] }],
      ['5B', { fetchedAt: 5, ids: ['0xb2'] }],
      ['5C', { fetchedAt: 3, ids: ['0xc'] }],
    ]);
    assert.deepEqual([...merged.transfers.keys()].sort(), ['0xa', '0xb2', '0xc']);
    // On a tie the run's own read wins.
    assert.deepEqual(mergeProgress(progress([['5A', 1, []]], []), progress([['5A', 1, ['0xa']]], [t('0xa')])).cursors.get('5A'), { fetchedAt: 1, ids: ['0xa'] });
  });

  it('never keeps a cursor whose transfers are not all there, falling back to the other copy', () => {
    const older = progress([['5A', 1, ['0xa']]], [t('0xa')]);
    const newer = progress([['5A', 2, ['0xa', '0xgone']], ['5B', 2, ['0xgone']]], [t('0xa')]);
    const merged = mergeProgress(older, newer);
    assert.deepEqual([...merged.cursors], [['5A', { fetchedAt: 1, ids: ['0xa'] }]]);
    assert.deepEqual([...merged.transfers.keys()], ['0xa']);
  });

  it("is overlaid on the state's cursors when its read is at least as new, and adds its transfers", () => {
    const s = emptyState();
    s.cursors.set('5A', { fetchedAt: 5, ids: [] });
    s.cursors.set('5B', { fetchedAt: 5, ids: [] });
    applyProgress(s, progress([['5A', 4, ['0xa']], ['5B', 5, ['0xb']], ['5C', 1, ['0xc']]], [t('0xa'), t('0xb'), t('0xc')]));
    assert.deepEqual(s.cursors.get('5A'), { fetchedAt: 5, ids: [] });
    assert.deepEqual(s.cursors.get('5B'), { fetchedAt: 5, ids: ['0xb'] });
    assert.deepEqual(s.cursors.get('5C'), { fetchedAt: 1, ids: ['0xc'] });
    assert.deepEqual([...s.transfers.keys()].sort(), ['0xa', '0xb', '0xc']);
  });

  it('is removed by writeState, and counted by filesToRemove, as a successful run holds its reads', () => {
    const dir = fresh();
    writeProgress(progress([['5A', 1, []]], []), dir);
    const s = emptyState();
    assert.deepEqual(filesToRemove(s, dir), ['progress.json']);
    writeState(s, dir);
    assert.ok(!existsSync(join(dir, 'progress.json')));
    assert.deepEqual(filesToRemove(s, dir), []);
  });

  it('is not read by readState', () => {
    const dir = fresh();
    writeProgress(progress([['5A', 1, ['0xa']]], [t('0xa')]), dir);
    const s = readState(dir);
    assert.equal(s.cursors.size, 0);
    assert.equal(s.transfers.size, 0);
  });
});
