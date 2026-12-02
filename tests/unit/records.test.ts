import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeAddress } from '@polkadot/util-crypto';
import type { FlagRecord } from '../../src/analysis/flags.ts';
import { counterValues } from '../../src/indexer/records.ts';
import type { Address, Colour } from '../../src/types.ts';
import { parseFlop } from '../../src/units.ts';

const flop = parseFlop;
const addr = (n: number): Address => encodeAddress(new Uint8Array(32).fill(n), 42);
const ESTIMATE = flop('36.1');

function flag(address: Address, colour: Colour, extra: Partial<FlagRecord> = {}): FlagRecord {
  return { address, colour, since: colour === 'red' || colour === 'amber' ? 1 : null, history: [], ...extra };
}

describe('counterValues', () => {
  const RED = addr(1);
  const FEEDER = addr(2);
  const GREY = addr(3);
  const CLEARED = addr(4);
  const BELOW = addr(5);
  const holders = [
    { address: RED, vouchers: flop('900') },
    { address: FEEDER, vouchers: flop('0.150') },
    { address: GREY, vouchers: flop('40') },
    { address: CLEARED, vouchers: flop('300') },
    { address: BELOW, vouchers: ESTIMATE },
  ];
  const flags = [
    flag(RED, 'red', { group: 'g-1', viaGroup: false }),
    flag(FEEDER, 'red', { group: 'g-1', viaGroup: true }),
    flag(GREY, 'grey'),
    flag(CLEARED, 'none'),
  ];

  it('counts as above the estimate every holder with more vouchers than it, whatever its colour', () => {
    const values = counterValues(holders, ESTIMATE, flags, []);
    // RED, GREY and CLEARED: not the via-group feeder at 0.150, and not a holder exactly at the estimate.
    assert.equal(values.aboveEstimate, 3);
    assert.equal(values.agents, holders.length);
  });

  it('still counts a via-group feeder below the estimate as a bad actor, via group', () => {
    const values = counterValues(holders, ESTIMATE, flags, []);
    assert.equal(values.badActors, 2);
    assert.equal(values.badActorsViaGroup, 1);
    assert.equal(values.badActorGroups, 1);
  });
});
