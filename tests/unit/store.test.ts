import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { COUNTER_NAMES, emptyState, filesToRemove, readSnapshot, readState, writeState, type Counters } from '../../src/state/store.ts';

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
