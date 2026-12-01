import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeAddress } from '@polkadot/util-crypto';
import { carryAtActivation } from '../../src/chain/carry.ts';
import { fetchHolders } from '../../src/chain/holders.ts';
import type { Address } from '../../src/types.ts';

const ASSET = '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee';
const HEAD_HASH = `0x${'ab'.repeat(32)}`;
const ACTIVATION_HASH = `0x${'cd'.repeat(32)}`;
const ONE = 10n ** 18n;

/** A valid prefix-42 address for index `n`. */
function addressOf(n: number): Address {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n + 1);
  return encodeAddress(bytes, 42);
}

/** What the chain gives for an `assets.account` entry holding `balance`. */
function some(balance: string | bigint) {
  return { isSome: true, unwrap: () => ({ balance: { toString: () => balance.toString() } }) };
}

const none = {
  isSome: false,
  unwrap: () => {
    throw new Error('unwrap() called on a None');
  },
};

/** A storage key for (asset, who): the second argument is the holder. */
function keyOf(who: string, index: number) {
  return {
    args: [{ toString: () => ASSET }, { toString: () => who }],
    toHex: () => `0xkey${index.toString(16).padStart(8, '0')}`,
  };
}

type Entry = ReturnType<typeof entry>;
const entry = (who: string, value: ReturnType<typeof some> | typeof none, index: number) =>
  [keyOf(who, index), value] as const;

interface PagedCall {
  args: unknown[];
  pageSize: number;
  startKey: string | undefined;
}

/** A stub api whose `assets.account.entriesPaged` serves `pages` in order and records each request. */
function holdersApi(pages: Entry[][], options: { head?: number; now?: string } = {}) {
  const calls: PagedCall[] = [];
  const atHashes: string[] = [];
  const headerHashes: string[] = [];
  const api = {
    rpc: {
      chain: {
        getFinalizedHead: async () => ({ toHex: () => HEAD_HASH }),
        getHeader: async (hash: string) => {
          headerHashes.push(hash);
          return { number: { toNumber: () => options.head ?? 448_950 } };
        },
      },
    },
    at: async (hash: string) => {
      atHashes.push(hash);
      return {
        query: {
          timestamp: { now: async () => ({ toString: () => options.now ?? '1796100000000' }) },
          assets: {
            account: {
              entriesPaged: async (opts: PagedCall) => {
                calls.push({ args: opts.args, pageSize: opts.pageSize, startKey: opts.startKey });
                return pages[calls.length - 1] ?? [];
              },
            },
          },
        },
      };
    },
  };
  return { api, calls, atHashes, headerHashes };
}

/** `count` entries with index from `from`, each holding (index % 97 + 1) FLOP. */
function manyEntries(count: number, from = 0): Entry[] {
  return Array.from({ length: count }, (_, i) => entry(addressOf(from + i), some(BigInt((from + i) % 97 + 1) * ONE), from + i));
}

describe('fetchHolders', () => {
  it('pages 1,000 at a time and returns every holder, sorted by vouchers descending', async () => {
    const { api, calls } = holdersApi([manyEntries(1000), manyEntries(3, 1000)]);
    const result = await fetchHolders(api, ASSET);
    assert.equal(result.holders.length, 1003);
    assert.equal(calls.length, 2);
    for (let i = 1; i < result.holders.length; i++) {
      const previous = result.holders[i - 1]!.vouchers;
      assert.ok(previous >= result.holders[i]!.vouchers, `row ${i} is out of order`);
    }
    assert.equal(result.holders[0]!.vouchers, 97n * ONE);
    assert.equal(result.holders.at(-1)!.vouchers, ONE);
    assert.equal(new Set(result.holders.map((h) => h.address)).size, 1003);
  });

  it('asks for the asset, a page size of 1,000, and resumes after the last key of the previous page', async () => {
    const first = manyEntries(1000);
    const { api, calls } = holdersApi([first, manyEntries(3, 1000)]);
    await fetchHolders(api, ASSET);
    assert.deepEqual(calls[0], { args: [ASSET], pageSize: 1000, startKey: undefined });
    assert.deepEqual(calls[1], { args: [ASSET], pageSize: 1000, startKey: first[999]![0].toHex() });
  });

  it('reads the finalized head, its block number and its timestamp, all at that one block', async () => {
    const { api, atHashes, headerHashes } = holdersApi([manyEntries(2)], { head: 449_001, now: '1796123456789' });
    const result = await fetchHolders(api, ASSET);
    assert.equal(result.block, 449_001);
    assert.equal(result.at, 1796123456789);
    assert.deepEqual(atHashes, [HEAD_HASH]);
    assert.deepEqual(headerHashes, [HEAD_HASH]);
  });

  it('reads the block it is given instead of the finalized head', async () => {
    const earlier = `0x${'ef'.repeat(32)}`;
    const { api, atHashes, headerHashes } = holdersApi([manyEntries(2)], { head: 448_900, now: '1796000000000' });
    let askedForHead = false;
    api.rpc.chain.getFinalizedHead = async () => {
      askedForHead = true;
      return { toHex: () => HEAD_HASH };
    };
    const result = await fetchHolders(api, ASSET, earlier);
    assert.equal(askedForHead, false);
    assert.deepEqual(atHashes, [earlier]);
    assert.deepEqual(headerHashes, [earlier]);
    assert.equal(result.block, 448_900);
    assert.equal(result.at, 1796000000000);
    assert.equal(result.holders.length, 2);
  });

  it('orders ties by address, ascending', async () => {
    const [a, b, c] = [addressOf(5), addressOf(2), addressOf(9)].sort();
    const { api } = holdersApi([[entry(c!, some(5n * ONE), 0), entry(a!, some(5n * ONE), 1), entry(b!, some(5n * ONE), 2)]]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.deepEqual(
      holders.map((h) => h.address),
      [a, b, c],
    );
  });

  it('sorts by vouchers first and address second', async () => {
    const [low, mid, high] = [addressOf(1), addressOf(2), addressOf(3)].sort();
    const { api } = holdersApi([
      [entry(high!, some(1n), 0), entry(low!, some(7n), 1), entry(mid!, some(7n), 2)],
    ]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.deepEqual(
      holders.map((h) => [h.address, h.vouchers]),
      [
        [low, 7n],
        [mid, 7n],
        [high, 1n],
      ],
    );
  });

  it('skips a None value without ending the paging', async () => {
    const page = manyEntries(1000);
    page[3] = entry(addressOf(3), none, 3);
    page[500] = entry(addressOf(500), none, 500);
    const { api, calls } = holdersApi([page, manyEntries(3, 1000)]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.equal(calls.length, 2, 'a full page is followed by another request even when it holds None values');
    assert.equal(holders.length, 1001);
    assert.ok(!holders.some((h) => h.address === addressOf(3) || h.address === addressOf(500)));
  });

  it('keeps balances above 2^53 exact', async () => {
    const big = 123_456_789_012_345_678_901_234n;
    const { api } = holdersApi([[entry(addressOf(0), some(big.toString()), 0)]]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.equal(holders[0]!.vouchers, big);
  });

  it('writes every holder as a canonical prefix-42 address', async () => {
    const bytes = new Uint8Array(32).fill(7);
    const other = encodeAddress(bytes, 0);
    const { api } = holdersApi([[entry(other, some(ONE), 0)]]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.equal(holders[0]!.address, encodeAddress(bytes, 42));
  });

  it('stops on an empty page after a full one', async () => {
    const { api, calls } = holdersApi([manyEntries(1000), []]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.equal(holders.length, 1000);
    assert.equal(calls.length, 2);
  });

  it('returns no holders when the first page is empty', async () => {
    const { api, calls } = holdersApi([[]]);
    const { holders } = await fetchHolders(api, ASSET);
    assert.deepEqual(holders, []);
    assert.equal(calls.length, 1);
  });

  it('rejects a holder key that is not an address, rather than dropping the holder', async () => {
    const { api } = holdersApi([[entry('not-an-address', some(ONE), 0)]]);
    await assert.rejects(fetchHolders(api, ASSET), /not-an-address/);
  });

  it('rejects a timestamp that is not a number', async () => {
    const { api } = holdersApi([manyEntries(1)], { now: 'soon' });
    await assert.rejects(fetchHolders(api, ASSET), /timestamp/i);
  });
});

/** A stub `system.account` record. */
const account = (free: bigint, reserved: bigint) => ({
  data: { free: { toString: () => free.toString() }, reserved: { toString: () => reserved.toString() } },
});

interface CarryStub {
  blockHashCalls: number[];
  atHashes: string[];
  multiCalls: string[][];
}

/**
 * A stub api for carry. `balances` answers `system.account.multi`; `fail` is thrown from `api.at`, or
 * from the nth `multi` call when `failMulti` is given.
 */
function carryApi(options: {
  balances?: (address: string) => { free: bigint; reserved: bigint };
  failAt?: unknown;
  failMulti?: { call: number; error: unknown };
  hash?: string;
}) {
  const stub: CarryStub = { blockHashCalls: [], atHashes: [], multiCalls: [] };
  const api = {
    rpc: {
      chain: {
        getBlockHash: async (block: number) => {
          stub.blockHashCalls.push(block);
          return { toHex: () => options.hash ?? ACTIVATION_HASH };
        },
      },
    },
    at: async (hash: string) => {
      stub.atHashes.push(hash);
      if (options.failAt !== undefined) throw options.failAt;
      return {
        query: {
          system: {
            account: {
              multi: async (addresses: string[]) => {
                stub.multiCalls.push(addresses);
                if (options.failMulti?.call === stub.multiCalls.length) throw options.failMulti.error;
                return addresses.map((a) => {
                  const b = options.balances?.(a) ?? { free: 0n, reserved: 0n };
                  return account(b.free, b.reserved);
                });
              },
            },
          },
        },
      };
    },
  };
  return { api, stub };
}

const rules = { activation: { at: '2026-11-30T06:51:13Z', block: 448_896 } };

/** A fallback that returns `value` for every address and records who it was asked about. */
function fallback(value: bigint) {
  const asked: Address[] = [];
  return {
    asked,
    fn: async (a: Address) => {
      asked.push(a);
      return value;
    },
  };
}

describe('carryAtActivation', () => {
  it('reads free + reserved at the activation block, as method "state"', async () => {
    const [a, b] = [addressOf(1), addressOf(2)] as const;
    const { api, stub } = carryApi({
      balances: (address) => (address === a ? { free: 3n * ONE, reserved: ONE / 2n } : { free: 0n, reserved: 7n }),
    });
    const fb = fallback(999n);
    const result = await carryAtActivation(api, rules, [a, b], fb.fn);
    assert.deepEqual(stub.blockHashCalls, [448_896]);
    assert.deepEqual(stub.atHashes, [ACTIVATION_HASH]);
    assert.deepEqual(result.get(a), { carry: 3n * ONE + ONE / 2n, method: 'state' });
    assert.deepEqual(result.get(b), { carry: 7n, method: 'state' });
    assert.equal(result.size, 2);
    assert.deepEqual(fb.asked, []);
  });

  it('keeps balances above 2^53 exact', async () => {
    const a = addressOf(1);
    const free = 123_456_789_012_345_678_901_234n;
    const { api } = carryApi({ balances: () => ({ free, reserved: 1n }) });
    const result = await carryAtActivation(api, rules, [a], fallback(0n).fn);
    assert.equal(result.get(a)?.carry, free + 1n);
  });

  it('returns an empty map without touching the chain when there are no addresses', async () => {
    const { api, stub } = carryApi({});
    const result = await carryAtActivation(api, rules, [], fallback(0n).fn);
    assert.equal(result.size, 0);
    assert.deepEqual(stub.blockHashCalls, []);
    assert.deepEqual(stub.atHashes, []);
  });

  it('asks 200 addresses per call', async () => {
    const addrs = Array.from({ length: 450 }, (_, i) => addressOf(i));
    const { api, stub } = carryApi({ balances: (a) => ({ free: BigInt(addrs.indexOf(a)), reserved: 0n }) });
    const result = await carryAtActivation(api, rules, addrs, fallback(0n).fn);
    assert.deepEqual(
      stub.multiCalls.map((c) => c.length),
      [200, 200, 50],
    );
    assert.deepEqual(stub.multiCalls.flat(), addrs);
    assert.equal(result.size, 450);
    assert.equal(result.get(addrs[449]!)?.carry, 449n);
    assert.equal(stub.atHashes.length, 1, 'the block is resolved once');
  });

  it('falls back to the explorer, with method "explorer", when the node has discarded the state', async () => {
    const [a, b] = [addressOf(1), addressOf(2)] as const;
    const { api } = carryApi({ failAt: new Error('4003: State already discarded for BlockId::Hash(0xcdcd)') });
    const fb = fallback(5n * ONE);
    const result = await carryAtActivation(api, rules, [a, b], fb.fn);
    assert.deepEqual(result.get(a), { carry: 5n * ONE, method: 'explorer' });
    assert.deepEqual(result.get(b), { carry: 5n * ONE, method: 'explorer' });
    assert.deepEqual(fb.asked, [a, b]);
  });

  for (const message of ['Unknown block: header not found', 'state is pruned', 'State Already Discarded']) {
    it(`treats "${message}" from the state call as pruned state`, async () => {
      const a = addressOf(1);
      const { api } = carryApi({ failMulti: { call: 1, error: new Error(message) } });
      const fb = fallback(ONE);
      const result = await carryAtActivation(api, rules, [a], fb.fn);
      assert.deepEqual(result.get(a), { carry: ONE, method: 'explorer' });
      assert.deepEqual(fb.asked, [a]);
    });
  }

  it('falls back only for the addresses of the call that failed', async () => {
    const addrs = Array.from({ length: 250 }, (_, i) => addressOf(i));
    const { api } = carryApi({
      balances: () => ({ free: 4n, reserved: 0n }),
      failMulti: { call: 2, error: new Error('State already discarded') },
    });
    const fb = fallback(9n);
    const result = await carryAtActivation(api, rules, addrs, fb.fn);
    assert.deepEqual(result.get(addrs[0]!), { carry: 4n, method: 'state' });
    assert.deepEqual(result.get(addrs[199]!), { carry: 4n, method: 'state' });
    assert.deepEqual(result.get(addrs[200]!), { carry: 9n, method: 'explorer' });
    assert.deepEqual(fb.asked, addrs.slice(200));
  });

  it('lets any other error from the chain through, and does not use the fallback', async () => {
    const { api } = carryApi({ failAt: new Error('connection reset by peer') });
    const fb = fallback(1n);
    await assert.rejects(carryAtActivation(api, rules, [addressOf(1)], fb.fn), /connection reset by peer/);
    assert.deepEqual(fb.asked, []);

    const second = carryApi({ failMulti: { call: 1, error: new Error('Invalid params') } });
    await assert.rejects(carryAtActivation(second.api, rules, [addressOf(1)], fb.fn), /Invalid params/);
    assert.deepEqual(fb.asked, []);
  });

  it('lets an error from the explorer fallback through', async () => {
    const { api } = carryApi({ failAt: new Error('State already discarded') });
    await assert.rejects(
      carryAtActivation(api, rules, [addressOf(1)], async () => {
        throw new Error('explorer is down');
      }),
      /explorer is down/,
    );
  });

  it('rejects when the chain has no block at the activation number, rather than using the fallback', async () => {
    const { api, stub } = carryApi({ hash: `0x${'00'.repeat(32)}` });
    const fb = fallback(1n);
    await assert.rejects(carryAtActivation(api, rules, [addressOf(1)], fb.fn), /448896/);
    assert.deepEqual(stub.atHashes, []);
    assert.deepEqual(fb.asked, []);
  });

  it('rejects when the chain answers with the wrong number of accounts', async () => {
    const { api } = carryApi({});
    const short = {
      ...api,
      at: async () => ({ query: { system: { account: { multi: async () => [] } } } }),
    };
    await assert.rejects(carryAtActivation(short, rules, [addressOf(1)], fallback(0n).fn), /1/);
  });
});
