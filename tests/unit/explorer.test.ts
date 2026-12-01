import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExplorerClient, ExplorerError } from '../../src/explorer/client.ts';
import { fetchChannels, fetchSponsors, fetchTransfers } from '../../src/explorer/fetch.ts';
import { normaliseAddress } from '../../src/units.ts';

const BASE = 'https://explorer.test/api';
const FAUCET = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';
/** The faucet account written with SS58 prefix 0. */
const FAUCET_PREFIX_0 = '1YWzQSgMHYK5WkdBx6SCCDYUgDffkoRTr1E42qGyRvQrzDj';
const FAUCET_HEX = '0x18098fdc62cf4e1b65ec830307180bad84e10561e853183f9d48c24c088da625';
const AGENT = '5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp';
const MINER = '5Fj8rM47Et2inbumzi5hJPgx59nzypj6mhTqJfybZTNgLA3f';
const OTHER = '5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY';
const SPONSOR = '5HiY9VZSx9N8kYmj7GDCsrzERUjKJYErJpGJGyxwDqBvk5id';
const ONE = 10n ** 18n;

const hash = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

type Handler = (call: Call, index: number) => Response | Promise<Response>;

/** A fetch that records its calls and answers each one from `handler` (which may also throw). */
function fakeFetch(handler: Handler): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const noSleep = async (): Promise<void> => {};

/** A client with no spacing and no waiting, so tests run instantly. */
function client(fetchFn: typeof fetch, extra: ConstructorParameters<typeof ExplorerClient>[1] = {}): ExplorerClient {
  return new ExplorerClient(BASE, { fetchFn, minGapMs: 0, sleep: noSleep, ...extra });
}

/** A logger that collects messages instead of printing them. */
function collector(): { log: (message: string) => void; messages: string[] } {
  const messages: string[] = [];
  return { log: (message) => void messages.push(message), messages };
}

/** Serve `pages` for a paged path: page n answers the request with offset n * 100. */
function pagesOf(pages: unknown[]): Handler {
  return ({ url }) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    return json(pages[offset / 100] ?? []);
  };
}

describe('normaliseAddress', () => {
  it('returns a canonical prefix-42 string unchanged', () => {
    assert.equal(normaliseAddress(FAUCET), FAUCET);
  });

  it('unwraps { Id } and { id }', () => {
    assert.equal(normaliseAddress({ Id: FAUCET }), FAUCET);
    assert.equal(normaliseAddress({ id: FAUCET }), FAUCET);
  });

  it('re-encodes a prefix-0 address to prefix 42', () => {
    assert.notEqual(FAUCET_PREFIX_0, FAUCET);
    assert.equal(normaliseAddress(FAUCET_PREFIX_0), FAUCET);
    assert.equal(normaliseAddress({ Id: FAUCET_PREFIX_0 }), FAUCET);
  });

  it('accepts a 32-byte hex account id', () => {
    assert.equal(normaliseAddress(FAUCET_HEX), FAUCET);
  });

  it('returns undefined for anything that is not an address', () => {
    assert.equal(normaliseAddress(42), undefined);
    assert.equal(normaliseAddress(undefined), undefined);
    assert.equal(normaliseAddress(null), undefined);
    assert.equal(normaliseAddress(true), undefined);
    assert.equal(normaliseAddress(10n), undefined);
    assert.equal(normaliseAddress([FAUCET]), undefined);
    assert.equal(normaliseAddress({}), undefined);
    assert.equal(normaliseAddress({ Id: 42 }), undefined);
    assert.equal(normaliseAddress({ Id: { Id: FAUCET } }), undefined);
    assert.equal(normaliseAddress(''), undefined);
    assert.equal(normaliseAddress('not an address'), undefined);
  });

  it('returns undefined for a bad checksum, a short hex value and an Ethereum-style address', () => {
    assert.equal(normaliseAddress(`${FAUCET.slice(0, -1)}x`), undefined);
    assert.equal(normaliseAddress('0x00'), undefined);
    assert.equal(normaliseAddress('0x' + 'ab'.repeat(20)), undefined);
  });
});

describe('ExplorerClient.get', () => {
  it('resolves after two 500s and a 200, in three calls', async () => {
    const { fetchFn, calls } = fakeFetch((_call, i) => (i < 2 ? json({ error: 'busy' }, 500) : json({ ok: true })));
    const result = await client(fetchFn).get<{ ok: boolean }>('/stats');
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.url, `${BASE}/stats`);
  });

  it('backs off 1 s, 2 s, 4 s and then gives up with an ExplorerError carrying path and status', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({ error: 'Era-T reader unavailable' }, 503));
    const waits: number[] = [];
    const c = client(fetchFn, { sleep: async (ms) => void waits.push(ms) });
    await assert.rejects(c.get('/accounts/x'), (error: unknown) => {
      assert.ok(error instanceof ExplorerError);
      assert.equal(error.path, '/accounts/x');
      assert.equal(error.status, 503);
      assert.match(error.message, /\/accounts\/x/);
      assert.match(error.message, /503/);
      return true;
    });
    assert.equal(calls.length, 4);
    assert.deepEqual(waits, [1000, 2000, 4000]);
  });

  it('rejects with ExplorerError when every call returns 500', async () => {
    const { fetchFn } = fakeFetch(() => json({}, 500));
    await assert.rejects(client(fetchFn).get('/stats'), ExplorerError);
  });

  it('scales the backoff with backoffMs and honours the retries option', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({}, 502));
    const waits: number[] = [];
    const c = client(fetchFn, { retries: 2, backoffMs: 10, sleep: async (ms) => void waits.push(ms) });
    await assert.rejects(c.get('/stats'), ExplorerError);
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [10, 20]);
  });

  it('retries a 429', async () => {
    const { fetchFn, calls } = fakeFetch((_call, i) => (i === 0 ? json({}, 429) : json({ ok: 1 })));
    assert.deepEqual(await client(fetchFn).get('/stats'), { ok: 1 });
    assert.equal(calls.length, 2);
  });

  it('retries a network error', async () => {
    const { fetchFn, calls } = fakeFetch((_call, i) => {
      if (i === 0) throw new TypeError('fetch failed');
      return json({ ok: 1 });
    });
    assert.deepEqual(await client(fetchFn).get('/stats'), { ok: 1 });
    assert.equal(calls.length, 2);
  });

  it('waits at least as long as the Retry-After header asks, up to a minute', async () => {
    const answer = (retryAfter: string): Response =>
      new Response('{"error":"Testnet reader rate limit reached"}', { status: 429, headers: { 'retry-after': retryAfter } });
    const waitsFor = async (retryAfter: string): Promise<number[]> => {
      const { fetchFn } = fakeFetch((_call, i) => (i === 0 ? answer(retryAfter) : json({ ok: 1 })));
      const waits: number[] = [];
      await client(fetchFn, { sleep: async (ms) => void waits.push(ms) }).get('/stats');
      return waits;
    };
    assert.deepEqual(await waitsFor('10'), [10_000]);
    assert.deepEqual(await waitsFor('0'), [1000], 'a short Retry-After never shortens the backoff');
    assert.deepEqual(await waitsFor('3600'), [60_000], 'a long one is capped');
    assert.deepEqual(await waitsFor('soon'), [1000], 'a Retry-After that is not a number of seconds is ignored');
  });

  it('puts the error message the explorer sent in the ExplorerError', async () => {
    const { fetchFn } = fakeFetch(() => json({ error: 'Testnet reader rate limit reached' }, 429));
    await assert.rejects(client(fetchFn, { retries: 0 }).get('/stats'), /rate limit reached/);
  });

  it('fails at once on a 4xx other than 429', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({ error: 'not found' }, 404));
    await assert.rejects(client(fetchFn).get('/accounts/none'), (error: unknown) => {
      assert.ok(error instanceof ExplorerError);
      assert.equal(error.status, 404);
      assert.equal(error.path, '/accounts/none');
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('times out a request that never answers, passing an abort signal to fetch', async () => {
    const { fetchFn, calls } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const c = client(fetchFn, { retries: 1, timeoutMs: 20 });
    await assert.rejects(c.get('/slow'), (error: unknown) => {
      assert.ok(error instanceof ExplorerError);
      assert.equal(error.path, '/slow');
      assert.equal(error.status, undefined);
      return true;
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0]?.init?.signal instanceof AbortSignal);
  });

  it('accepts a base with a trailing slash', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({}));
    await new ExplorerClient(`${BASE}/`, { fetchFn, minGapMs: 0 }).get('/stats');
    assert.equal(calls[0]?.url, `${BASE}/stats`);
  });

  it('spaces requests by at least minGapMs, even when they are issued together', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({}));
    let clock = 1_000;
    const starts: number[] = [];
    const timed = (async (input: string | URL | Request, init?: RequestInit) => {
      starts.push(clock);
      return fetchFn(input, init);
    }) as typeof fetch;
    const c = new ExplorerClient(BASE, {
      fetchFn: timed,
      minGapMs: 100,
      now: () => clock,
      // the clock moves only when a wait ends, as in real time, not at the moment the wait begins
      sleep: (ms) =>
        new Promise((resolve) =>
          setImmediate(() => {
            clock += ms;
            resolve();
          }),
        ),
    });
    await Promise.all([c.get('/a'), c.get('/b'), c.get('/c')]);
    assert.equal(calls.length, 3);
    assert.deepEqual(starts, [1_000, 1_100, 1_200]);
  });

  it('defaults to a 100 ms gap between requests', async () => {
    const { fetchFn } = fakeFetch(() => json({}));
    let clock = 0;
    const waits: number[] = [];
    const c = new ExplorerClient(BASE, {
      fetchFn,
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    await c.get('/a');
    await c.get('/b');
    assert.deepEqual(waits, [100]);
  });
});

describe('ExplorerClient.paged', () => {
  const item = (n: number): { n: number } => ({ n });
  const range = (from: number, to: number): { n: number }[] =>
    Array.from({ length: to - from }, (_, i) => item(from + i));

  it('walks bare-array pages of 100, 100 and 7 into 207 items', async () => {
    const { fetchFn, calls } = fakeFetch(pagesOf([range(0, 100), range(100, 200), range(200, 207)]));
    const items = await client(fetchFn).paged<{ n: number }>('/accounts/x/transactions');
    assert.equal(items.length, 207);
    assert.deepEqual(items[206], item(206));
    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls.map((c) => c.url),
      [0, 100, 200].map((o) => `${BASE}/accounts/x/transactions?limit=100&offset=${o}`),
    );
  });

  it('keeps an existing query string', async () => {
    const { fetchFn, calls } = fakeFetch(pagesOf([range(0, 3)]));
    await client(fetchFn).paged('/compute-channels?agent=abc');
    assert.equal(calls[0]?.url, `${BASE}/compute-channels?agent=abc&limit=100&offset=0`);
  });

  it('asks for one more page when a bare array holds exactly 100, and stops on the empty one', async () => {
    const { fetchFn, calls } = fakeFetch(pagesOf([range(0, 100)]));
    const items = await client(fetchFn).paged('/x');
    assert.equal(items.length, 100);
    assert.equal(calls.length, 2);
  });

  it('reads { data, pagination } pages and stops when hasMore is false', async () => {
    const { fetchFn, calls } = fakeFetch(
      pagesOf([
        { data: range(0, 100), pagination: { total: 200, hasMore: true } },
        { data: range(100, 200), pagination: { total: 200, hasMore: false } },
      ]),
    );
    const items = await client(fetchFn).paged('/sponsor-positions?role=miner');
    assert.equal(items.length, 200);
    assert.equal(calls.length, 2);
  });

  it('stops on a short { data } page even when hasMore is absent', async () => {
    const { fetchFn, calls } = fakeFetch(pagesOf([{ data: range(0, 100) }, { data: range(100, 130) }]));
    const items = await client(fetchFn).paged('/x');
    assert.equal(items.length, 130);
    assert.equal(calls.length, 2);
  });

  it('never loops on a page that claims hasMore but is empty', async () => {
    const { fetchFn, calls } = fakeFetch(() => json({ data: [], pagination: { hasMore: true } }));
    assert.deepEqual(await client(fetchFn).paged('/x'), []);
    assert.equal(calls.length, 1);
  });

  it('stops at the first item `stop` accepts, returning only the items before it', async () => {
    const { fetchFn, calls } = fakeFetch(pagesOf([range(0, 100), range(100, 200), range(200, 207)]));
    const items = await client(fetchFn).paged<{ n: number }>('/x', (it) => it.n === 120);
    assert.equal(items.length, 120);
    assert.deepEqual(items.at(-1), item(119));
    assert.equal(calls.length, 2);
  });

  it('rejects a page that is neither an array nor { data: [...] }', async () => {
    const { fetchFn } = fakeFetch(() => json({ error: 'odd' }));
    await assert.rejects(client(fetchFn).paged('/x'), (error: unknown) => {
      assert.ok(error instanceof ExplorerError);
      assert.equal(error.path, '/x?limit=100&offset=0');
      return true;
    });
  });

  it('passes a failure on a later page through, not a partial list', async () => {
    const { fetchFn } = fakeFetch(({ url }) =>
      new URL(url).searchParams.get('offset') === '0' ? json(range(0, 100)) : json({}, 404),
    );
    await assert.rejects(client(fetchFn).paged('/x'), ExplorerError);
  });

  describe('when the explorer does not move on', () => {
    it('fails with ExplorerError when a bare array ignores offset and repeats a page', async () => {
      const { fetchFn, calls } = fakeFetch(() => json(range(0, 100)));
      await assert.rejects(client(fetchFn).paged('/x'), (error: unknown) => {
        assert.ok(error instanceof ExplorerError);
        assert.equal(error.path, '/x?limit=100&offset=100');
        assert.match(error.message, /same page|repeat/i);
        return true;
      });
      assert.equal(calls.length, 2, 'stops at the first repeated page');
    });

    it('fails with ExplorerError when a { data, pagination } page ignores offset and claims hasMore', async () => {
      const { fetchFn, calls } = fakeFetch(() =>
        json({ data: range(0, 100), pagination: { total: 100_000, hasMore: true } }),
      );
      await assert.rejects(client(fetchFn).paged('/x'), ExplorerError);
      assert.equal(calls.length, 2);
    });

    it('does not treat a different page that happens to follow a full one as a repeat', async () => {
      const { fetchFn } = fakeFetch(pagesOf([range(0, 100), range(100, 200), range(200, 201)]));
      assert.equal((await client(fetchFn).paged('/x')).length, 201);
    });

    it('caps the number of pages with maxPages, failing with ExplorerError instead of paging forever', async () => {
      const { fetchFn, calls } = fakeFetch(({ url }) => {
        const offset = Number(new URL(url).searchParams.get('offset'));
        return json(range(offset, offset + 100));
      });
      await assert.rejects(client(fetchFn, { maxPages: 3 }).paged('/x'), (error: unknown) => {
        assert.ok(error instanceof ExplorerError);
        assert.match(error.message, /3 pages/);
        assert.equal(error.status, undefined);
        return true;
      });
      assert.equal(calls.length, 3);
    });

    it('lets a list that ends within maxPages through, and has a default cap well above real lists', async () => {
      const { fetchFn } = fakeFetch(pagesOf([range(0, 100), range(100, 200), range(200, 207)]));
      assert.equal((await client(fetchFn, { maxPages: 3 }).paged('/x')).length, 207);

      const endless = fakeFetch(({ url }) => {
        const offset = Number(new URL(url).searchParams.get('offset'));
        return json(range(offset, offset + 100));
      });
      await assert.rejects(client(endless.fetchFn).paged('/x'), ExplorerError);
      assert.ok(endless.calls.length >= 100, `the default cap stopped after only ${endless.calls.length} pages`);
      assert.ok(endless.calls.length <= 10_000, `the default cap let ${endless.calls.length} pages through`);
    });
  });
});

/** An explorer transaction item in the shape the live API returns. */
function tx(
  n: number,
  fields: { section?: string; method?: string; sender?: unknown; params?: unknown[]; success?: boolean; timestamp?: unknown } & Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    hash: hash(n),
    blockHash: hash(1000 + n),
    method: 'transferKeepAlive',
    section: 'balances',
    sender: AGENT,
    params: [{ Id: MINER }, '1,000,000,000,000,000,000'],
    success: true,
    events: [],
    timestamp: 1_796_100_000_000 + n * 1000,
    ...fields,
  };
}

describe('fetchTransfers', () => {
  it('keeps successful balances transfers, with ids, endpoints, amounts and ms timestamps', async () => {
    const page = [
      // miner pays the agent: comma-grouped amount, kept exactly
      tx(1, { sender: MINER, params: [{ Id: AGENT }, '41,324,715,480,570,564,291'] }),
      // transfer with a safe-integer amount and a bare-string recipient
      tx(2, { method: 'transfer', params: [OTHER, 5_000_000] }),
      tx(3, { method: 'transferAllowDeath', params: [{ id: OTHER }, '2000000000000000000'] }),
    ];
    const { fetchFn } = fakeFetch(pagesOf([page]));
    const { log, messages } = collector();
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
    assert.deepEqual(transfers, [
      { id: hash(1), from: MINER, to: AGENT, amount: 41_324_715_480_570_564_291n, at: 1_796_100_001_000 },
      { id: hash(2), from: AGENT, to: OTHER, amount: 5_000_000n, at: 1_796_100_002_000 },
      { id: hash(3), from: AGENT, to: OTHER, amount: 2n * ONE, at: 1_796_100_003_000 },
    ]);
    assert.deepEqual(messages, []);
  });

  it('asks the transactions endpoint for the account, a page at a time', async () => {
    const { fetchFn, calls } = fakeFetch(pagesOf([[]]));
    await fetchTransfers(client(fetchFn), AGENT, undefined, { log: collector().log });
    assert.equal(calls[0]?.url, `${BASE}/accounts/${AGENT}/transactions?limit=100&offset=0`);
  });

  it('drops failed calls, non-balances calls and other balances methods', async () => {
    const page = [
      tx(1, { success: false }),
      tx(2, { section: 'computeChannel', method: 'openChannel', params: [MINER, '0x01', '59,000,000,000,000,000,000'] }),
      tx(3, { method: 'forceTransfer', params: [{ Id: OTHER }, { Id: MINER }, '1,000'] }),
      tx(4, { section: 'utility', method: 'transfer' }),
      tx(5, { method: 'transferAllowDeath' }),
    ];
    const { fetchFn } = fakeFetch(pagesOf([page]));
    const { log, messages } = collector();
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
    assert.deepEqual(
      transfers.map((t) => t.id),
      [hash(5)],
    );
    assert.deepEqual(messages, []);
  });

  it('keeps the first of a transfer that appears more than once, across pages too', async () => {
    const dup = tx(7, { sender: MINER, params: [{ Id: AGENT }, '3,000'] });
    const page0 = [...Array.from({ length: 98 }, (_, i) => tx(100 + i, { section: 'system', method: 'remark' })), dup, dup];
    const page1 = [dup, tx(8, { method: 'transferKeepAlive', params: [{ Id: OTHER }, '4'] })];
    const { fetchFn } = fakeFetch(pagesOf([page0, page1]));
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log: collector().log });
    assert.deepEqual(
      transfers.map((t) => [t.id, t.amount]),
      [
        [hash(7), 3000n],
        [hash(8), 4n],
      ],
    );
  });

  it('uses blockNumber-extrinsicIndex as the id when the explorer sends both, else the hash', async () => {
    const page = [
      tx(1, { blockNumber: 500_675, extrinsicIndex: 2 }),
      tx(2, { blockNumber: 500_675 }),
      tx(3, { extrinsicIndex: 4 }),
    ];
    const { fetchFn } = fakeFetch(pagesOf([page]));
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log: collector().log });
    assert.deepEqual(
      transfers.map((t) => t.id),
      ['500675-2', hash(2), hash(3)],
    );
  });

  it('skips transferAll without a parseable amount and logs it', async () => {
    const page = [
      tx(1, { method: 'transferAll', params: [{ Id: OTHER }, false] }),
      tx(2, { method: 'transferAll', params: [{ Id: OTHER }] }),
      tx(3, { method: 'transferAll', params: [{ Id: OTHER }, '7,000'] }),
    ];
    const { fetchFn } = fakeFetch(pagesOf([page]));
    const { log, messages } = collector();
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
    assert.deepEqual(
      transfers.map((t) => [t.id, t.amount]),
      [[hash(3), 7000n]],
    );
    assert.equal(messages.length, 2);
    assert.match(messages[0] ?? '', /transferAll/);
    assert.ok((messages[0] ?? '').includes(hash(1)));
    assert.ok((messages[1] ?? '').includes(hash(2)));
  });

  it('skips and logs any transfer whose amount cannot be parsed, without failing the fetch', async () => {
    const page = [
      tx(1, { params: [{ Id: OTHER }, 'lots'] }),
      tx(2, { params: [{ Id: OTHER }, 1.5] }),
      tx(3, { params: [{ Id: OTHER }, '12'] }),
    ];
    const { fetchFn } = fakeFetch(pagesOf([page]));
    const { log, messages } = collector();
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
    assert.deepEqual(
      transfers.map((t) => t.id),
      [hash(3)],
    );
    assert.equal(messages.length, 2);
  });

  it('normalises addresses, and drops and logs transfers whose addresses do not normalise', async () => {
    const page = [
      tx(1, { sender: FAUCET_PREFIX_0, params: [{ Id: FAUCET_PREFIX_0 }, '9'] }),
      tx(2, { params: [{ Id: 'nonsense' }, '9'] }),
      tx(3, { sender: null, params: [{ Id: OTHER }, '9'] }),
      tx(4, { params: [{ Id: OTHER }, '9'], timestamp: 'soon' }),
    ];
    const { fetchFn } = fakeFetch(pagesOf([page]));
    const { log, messages } = collector();
    const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
    assert.deepEqual(transfers, [
      { id: hash(1), from: FAUCET, to: FAUCET, amount: 9n, at: 1_796_100_001_000 },
    ]);
    assert.equal(messages.length, 3);
  });

  it('stops paging at the first known id and returns only the newer transfers', async () => {
    const page0 = Array.from({ length: 100 }, (_, i) => tx(i, { params: [{ Id: OTHER }, '1'] }));
    const { fetchFn, calls } = fakeFetch(pagesOf([page0, page0]));
    const transfers = await fetchTransfers(client(fetchFn), AGENT, new Set([hash(40)]), { log: collector().log });
    assert.equal(transfers.length, 40);
    assert.equal(transfers.at(-1)?.id, hash(39));
    assert.equal(calls.length, 1);
  });

  describe('utility batches (how the faucet pays)', () => {
    /** A balances call as it appears inside a batch. */
    const call = (dest: unknown, value: unknown, method = 'transferKeepAlive'): Record<string, unknown> => ({
      args: { dest: { Id: dest }, value },
      method,
      section: 'balances',
    });
    const batch = (n: number, calls: unknown[], fields: Record<string, unknown> = {}): Record<string, unknown> =>
      tx(n, { section: 'utility', method: 'batchAll', sender: FAUCET, params: [calls], ...fields });

    it('unpacks the transfers a batch makes to the account, with an id per call', async () => {
      const page = [
        batch(1, [
          call(OTHER, '1,000,000,000,000,000,000'),
          call(AGENT, '10,000,000,000,000,000,000'),
          call(MINER, '3'),
          call(AGENT, '50,000,000,000,000,000'),
        ]),
      ];
      const { fetchFn } = fakeFetch(pagesOf([page]));
      const { log, messages } = collector();
      const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
      assert.deepEqual(transfers, [
        { id: `${hash(1)}#1`, from: FAUCET, to: AGENT, amount: 10n * ONE, at: 1_796_100_001_000 },
        { id: `${hash(1)}#3`, from: FAUCET, to: AGENT, amount: 50_000_000_000_000_000n, at: 1_796_100_001_000 },
      ]);
      assert.deepEqual(messages, []);
    });

    it('keeps every call of a batch the account itself sends', async () => {
      const page = [batch(1, [call(OTHER, '5'), call(MINER, '6')], { sender: AGENT })];
      const { fetchFn } = fakeFetch(pagesOf([page]));
      const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log: collector().log });
      assert.deepEqual(
        transfers.map((t) => [t.id, t.from, t.to, t.amount]),
        [
          [`${hash(1)}#0`, AGENT, OTHER, 5n],
          [`${hash(1)}#1`, AGENT, MINER, 6n],
        ],
      );
    });

    it('unpacks batch and forceBatch too, and a batch inside a batch', async () => {
      const inner = { section: 'utility', method: 'batch', args: { calls: [call(AGENT, '2')] } };
      const page = [
        batch(1, [call(AGENT, '1')], { method: 'batch' }),
        batch(2, [call(AGENT, '3')], { method: 'forceBatch' }),
        batch(3, [inner]),
      ];
      const { fetchFn } = fakeFetch(pagesOf([page]));
      const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log: collector().log });
      assert.deepEqual(
        transfers.map((t) => [t.id, t.amount]),
        [
          [`${hash(1)}#0`, 1n],
          [`${hash(2)}#0`, 3n],
          [`${hash(3)}#0.0`, 2n],
        ],
      );
    });

    it('drops a failed batch, calls that are not balances transfers, and other batch-like methods', async () => {
      const page = [
        batch(1, [call(AGENT, '1')], { success: false }),
        batch(2, [{ args: { remark: '0x01' }, method: 'remarkWithEvent', section: 'system' }]),
        batch(3, [call(AGENT, '1', 'forceTransfer')]),
        batch(4, [call(AGENT, '1')], { method: 'dispatchAs' }),
      ];
      const { fetchFn } = fakeFetch(pagesOf([page]));
      const { log, messages } = collector();
      assert.deepEqual(await fetchTransfers(client(fetchFn), AGENT, undefined, { log }), []);
      assert.deepEqual(messages, []);
    });

    it('skips and logs a batched call whose amount or recipient cannot be read, and keeps the rest', async () => {
      const page = [
        batch(1, [
          call(AGENT, 'lots'),
          call(AGENT, false, 'transferAll'),
          call('nonsense', '1'),
          call(AGENT, '7'),
        ]),
      ];
      const { fetchFn } = fakeFetch(pagesOf([page]));
      const { log, messages } = collector();
      const transfers = await fetchTransfers(client(fetchFn), AGENT, undefined, { log });
      assert.deepEqual(
        transfers.map((t) => [t.id, t.amount]),
        [[`${hash(1)}#3`, 7n]],
      );
      // the call to 'nonsense' cannot touch the account, so only the two that were meant for it are reported
      assert.equal(messages.length, 2);
      assert.ok(messages.every((m) => m.includes(hash(1))));
    });

    it('logs a batch whose calls are missing', async () => {
      const page = [tx(1, { section: 'utility', method: 'batchAll', sender: FAUCET, params: [] })];
      const { fetchFn } = fakeFetch(pagesOf([page]));
      const { log, messages } = collector();
      assert.deepEqual(await fetchTransfers(client(fetchFn), AGENT, undefined, { log }), []);
      assert.equal(messages.length, 1);
    });

    it('stops at a known batch, by the id of the transaction that holds it', async () => {
      const newer = tx(1, { params: [{ Id: OTHER }, '1'] });
      const known = batch(2, [call(AGENT, '10')]);
      const older = tx(3, { params: [{ Id: OTHER }, '1'] });
      const { fetchFn } = fakeFetch(pagesOf([[newer, known, older]]));
      const transfers = await fetchTransfers(client(fetchFn), AGENT, new Set([`${hash(2)}#0`]), { log: collector().log });
      assert.deepEqual(
        transfers.map((t) => t.id),
        [hash(1)],
      );
    });
  });

  it('defaults to console.warn for its log', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { fetchFn } = fakeFetch(pagesOf([[tx(1, { method: 'transferAll', params: [{ Id: OTHER }, false] })]]));
    assert.deepEqual(await fetchTransfers(client(fetchFn), AGENT), []);
    assert.equal(warn.mock.callCount(), 1);
  });
});

/** An explorer channel in the shape the live API returns (trimmed). */
function channel(n: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channelId: hash(n),
    agent: AGENT,
    miner: MINER,
    escrow: '59000000000000000000',
    status: 'settled',
    paymentStatus: 'PAID',
    minerPaid: '50150000000000000000',
    openedBlock: 500_560,
    statusBlockNumber: 500_675,
    openedAt: 1_796_100_325_000,
    updatedAt: 1_796_100_457_000,
    settlement: {
      kind: 'settled',
      event: 'computeChannel.Settled',
      blockNumber: 500_675,
      timestamp: 1_796_100_457_000,
      extrinsicHash: hash(900 + n),
      extrinsicIndex: 2,
      callSection: 'computeChannel',
      callMethod: 'settle',
    },
    ...fields,
  };
}

describe('fetchChannels', () => {
  it('maps the live fields, taking the settle time from settlement.timestamp', async () => {
    const timedOut = channel(2, {
      status: 'timedout',
      paymentStatus: 'REFUNDED',
      escrow: '5192856634301636330',
      refunded: '5192856634301636330',
      openedAt: 1_796_078_227_000,
      updatedAt: 1_796_080_289_000,
    });
    delete timedOut.settlement;
    delete timedOut.minerPaid;
    const { fetchFn, calls } = fakeFetch(
      pagesOf([{ data: [channel(1), timedOut], pagination: { total: 2, limit: 100, offset: 0, hasMore: false } }]),
    );
    const channels = await fetchChannels(client(fetchFn), AGENT, { log: collector().log });
    assert.equal(calls[0]?.url, `${BASE}/compute-channels?agent=${AGENT}&limit=100&offset=0`);
    assert.deepEqual(channels, [
      {
        id: hash(1),
        agent: AGENT,
        miner: MINER,
        escrow: 59n * ONE,
        minerPaid: 50_150_000_000_000_000_000n,
        status: 'settled',
        openedAt: 1_796_100_325_000,
        settledAt: 1_796_100_457_000,
      },
      {
        id: hash(2),
        agent: AGENT,
        miner: MINER,
        escrow: 5_192_856_634_301_636_330n,
        minerPaid: 0n,
        status: 'timedout',
        openedAt: 1_796_078_227_000,
      },
    ]);
    assert.ok(!('settledAt' in (channels[1] ?? {})), 'a timed-out channel has no settledAt key');
  });

  it('falls back to updatedAt for a settled channel that lacks a settlement record', async () => {
    const bare = channel(1);
    delete bare.settlement;
    const { fetchFn } = fakeFetch(pagesOf([{ data: [bare], pagination: { hasMore: false } }]));
    const [only] = await fetchChannels(client(fetchFn), AGENT, { log: collector().log });
    assert.equal(only?.settledAt, 1_796_100_457_000);
  });

  it('normalises addresses and drops and logs channels it cannot place', async () => {
    const data = [
      channel(1, { miner: FAUCET_PREFIX_0 }),
      channel(2, { miner: 'nonsense' }),
      channel(3, { escrow: 'plenty' }),
      channel(4, { openedAt: null }),
      channel(1),
    ];
    const { fetchFn } = fakeFetch(pagesOf([{ data, pagination: { hasMore: false } }]));
    const { log, messages } = collector();
    const channels = await fetchChannels(client(fetchFn), AGENT, { log });
    assert.deepEqual(
      channels.map((c) => [c.id, c.miner]),
      [[hash(1), FAUCET]],
    );
    assert.equal(messages.length, 3);
  });
});

describe('fetchSponsors', () => {
  it('maps each miner (the operator) to its sponsor, amount and status, across pages', async () => {
    const position = (n: number, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: `miner:${n}`,
      role: 'miner',
      positionId: String(n),
      sponsor: SPONSOR,
      operator: MINER,
      amount: '34999999999408000000000',
      remainingPrincipal: '34999999999408000000000',
      status: 'active',
      rewardPolicy: 'Operator',
      ...fields,
    });
    const first = Array.from({ length: 100 }, (_, i) =>
      position(i, { operator: i === 0 ? MINER : normaliseAddress(`0x${(i + 1).toString(16).padStart(64, '0')}`) }),
    );
    const second = [position(200, { operator: OTHER, sponsor: FAUCET_PREFIX_0, status: 'unbonding', amount: '5' })];
    const { fetchFn, calls } = fakeFetch(
      pagesOf([
        { data: first, pagination: { total: 101, hasMore: true } },
        { data: second, pagination: { total: 101, hasMore: false } },
      ]),
    );
    const sponsors = await fetchSponsors(client(fetchFn), { log: collector().log });
    assert.equal(calls[0]?.url, `${BASE}/sponsor-positions?role=miner&limit=100&offset=0`);
    assert.equal(sponsors.size, 101);
    assert.deepEqual(sponsors.get(MINER), { sponsor: SPONSOR, amount: 34_999_999_999_408_000_000_000n, status: 'active' });
    assert.deepEqual(sponsors.get(OTHER), { sponsor: FAUCET, amount: 5n, status: 'unbonding' });
  });

  it('drops and logs positions with unusable addresses or amounts; an active position wins over another', async () => {
    const data = [
      { operator: MINER, sponsor: SPONSOR, amount: '1', status: 'unbonding' },
      { operator: MINER, sponsor: OTHER, amount: '2', status: 'active' },
      { operator: MINER, sponsor: AGENT, amount: '3', status: 'unbonding' },
      { operator: 'nonsense', sponsor: SPONSOR, amount: '1', status: 'active' },
      { operator: OTHER, sponsor: SPONSOR, amount: 'a lot', status: 'active' },
    ];
    const { fetchFn } = fakeFetch(pagesOf([{ data, pagination: { hasMore: false } }]));
    const { log, messages } = collector();
    const sponsors = await fetchSponsors(client(fetchFn), { log });
    assert.deepEqual([...sponsors.keys()], [MINER]);
    assert.deepEqual(sponsors.get(MINER), { sponsor: OTHER, amount: 2n, status: 'active' });
    assert.equal(messages.length, 2);
  });
});

describe('a failing page makes the whole fetch reject, so the indexer marks the wallet stale rather than using part of it', () => {
  /** Page 0 is full; page 1 fails with a 500 that is not retried. */
  function failingSecondPage(firstPage: unknown): typeof fetch {
    return fakeFetch(({ url }) => (new URL(url).searchParams.get('offset') === '0' ? json(firstPage) : json({ error: 'down' }, 500))).fetchFn;
  }
  const transfer = (n: number) => ({
    hash: hash(n),
    section: 'balances',
    method: 'transferKeepAlive',
    sender: OTHER,
    params: [{ Id: AGENT }, '1000'],
    success: true,
    timestamp: 1_796_000_000_000 - n,
  });
  const channel = (n: number) => ({ channelId: hash(n), agent: AGENT, miner: MINER, escrow: '1', status: 'settled', openedAt: 1 });

  it('fetchTransfers', async () => {
    const page = Array.from({ length: 100 }, (_, n) => transfer(n));
    await assert.rejects(fetchTransfers(client(failingSecondPage(page), { retries: 0 }), AGENT, undefined, { log: collector().log }), ExplorerError);
  });

  it('fetchChannels', async () => {
    const page = { data: Array.from({ length: 100 }, (_, n) => channel(n)), pagination: { hasMore: true } };
    await assert.rejects(fetchChannels(client(failingSecondPage(page), { retries: 0 }), AGENT, { log: collector().log }), ExplorerError);
  });

  it('fetchSponsors', async () => {
    const data = Array.from({ length: 100 }, (_, n) => ({ id: String(n), operator: MINER, sponsor: SPONSOR, amount: '1', status: 'active' }));
    await assert.rejects(fetchSponsors(client(failingSecondPage({ data, pagination: { hasMore: true } }), { retries: 0 }), { log: collector().log }), ExplorerError);
  });
});

describe('beforePage', () => {
  it('runs before every page and ends paging with its error', async () => {
    const { fetchFn, calls } = fakeFetch(({ url }) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return json(Array.from({ length: 100 }, (_, i) => ({ n: offset + i })));
    });
    let pages = 0;
    const stopAtThree = (): void => {
      pages += 1;
      if (pages > 3) throw new Error('deadline');
    };
    await assert.rejects(client(fetchFn).paged('/x', undefined, stopAtThree), /deadline/);
    assert.equal(calls.length, 3);
  });

  it('is passed through by fetchTransfers and fetchChannels', async () => {
    const { fetchFn, calls } = fakeFetch(() => json([]));
    const stop = (): void => {
      throw new Error('deadline');
    };
    await assert.rejects(fetchTransfers(client(fetchFn), AGENT, undefined, { beforePage: stop }), /deadline/);
    await assert.rejects(fetchChannels(client(fetchFn), AGENT, { beforePage: stop }), /deadline/);
    assert.equal(calls.length, 0);
  });
});
