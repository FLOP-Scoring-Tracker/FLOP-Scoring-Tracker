import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BlockEvents } from '../../src/indexer/chain.ts';
import { SCAN_METHOD, scanSlashes, withGaps } from '../../src/indexer/slashes.ts';

const NAMES = new Set(['minerSlashing.MinerSlashed']);
const quiet = (): void => {};

/** A stub chain whose blocks `bad` cannot be decoded: any `blockEvents` call that includes one fails. */
function chain(bad: number[], events: BlockEvents[] = []) {
  const calls: number[][] = [];
  return {
    calls,
    api: {
      blockEvents: async (blocks: number[]) => {
        calls.push(blocks);
        const hit = blocks.find((b) => bad.includes(b));
        if (hit !== undefined) throw new Error(`Unable to decode Vec<EventRecord> at block ${hit}`);
        return events.filter((e) => blocks.includes(e.block));
      },
    },
  };
}

describe('scanSlashes: a block it cannot decode', () => {
  it('stops at the failing chunk on its first and second run, counting the runs', async () => {
    const { api } = chain([1150]);
    const first = await scanSlashes(api, 1000, 1300, NAMES, () => false, quiet);
    assert.deepEqual(first.scanned, { from: 1000, to: 1099, method: SCAN_METHOD });
    assert.deepEqual(first.gaps, []);
    assert.equal(first.failing?.block, 1100);
    assert.equal(first.failing?.runs, 1);
    assert.match(first.failing?.reason ?? '', /decode/);
    const second = await scanSlashes(api, 1100, 1300, NAMES, () => false, quiet, { failing: first.failing });
    assert.equal(second.scanned, undefined, 'not one chunk was read');
    assert.equal(second.failing?.block, 1100);
    assert.equal(second.failing?.runs, 2);
  });

  it('on the third run reads the chunk block by block, records the blocks it cannot read as a gap, and moves past them', async () => {
    const event: BlockEvents = { block: 1180, at: 5, events: [{ name: 'minerSlashing.MinerSlashed', data: { miner: 'x' } }] };
    const { api } = chain([1150, 1151], [event]);
    const logs: string[] = [];
    const third = await scanSlashes(api, 1100, 1300, NAMES, () => false, (m) => logs.push(m), { failing: { block: 1100, runs: 2, reason: 'decode' } });
    assert.deepEqual(third.scanned, { from: 1100, to: 1300, method: SCAN_METHOD });
    assert.equal(third.failing, undefined);
    assert.equal(third.gaps.length, 1);
    assert.deepEqual({ from: third.gaps[0]?.from, to: third.gaps[0]?.to }, { from: 1150, to: 1151 });
    assert.match(third.gaps[0]?.reason ?? '', /decode/);
    assert.deepEqual(third.blocks, [event], 'the readable blocks of that chunk are still read');
    assert.ok(logs.some((m) => m.includes('could not read blocks 1150–1151')), logs.join('\n'));
  });

  it('starts the count again when the failure is at another block', async () => {
    const { api } = chain([1250]);
    const run = await scanSlashes(api, 1100, 1300, NAMES, () => false, quiet, { failing: { block: 1100, runs: 2, reason: 'old' } });
    assert.deepEqual(run.scanned, { from: 1100, to: 1199, method: SCAN_METHOD });
    assert.equal(run.failing?.block, 1200);
    assert.equal(run.failing?.runs, 1);
  });
});

describe('withGaps', () => {
  it('adds the new gaps to the old ones, keeps at most 50, the newest, and counts the ones left out', () => {
    const gap = (n: number) => ({ from: n, to: n, reason: 'decode' });
    const old = Array.from({ length: 49 }, (_, i) => gap(i));
    const out = withGaps({ gaps: old, gapsDropped: 3 }, [gap(100), gap(101)]);
    assert.equal(out.gaps.length, 50);
    assert.equal(out.gaps[0]?.from, 1);
    assert.equal(out.gaps[49]?.from, 101);
    assert.equal(out.gapsDropped, 4);
    assert.deepEqual(withGaps(undefined, []), { gaps: [], gapsDropped: 0 });
  });
});
