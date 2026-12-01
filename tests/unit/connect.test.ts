import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { assertGenesis, ChainTimeout, connect } from '../../src/chain/connect.ts';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const OTHER = `0x${'11'.repeat(32)}`;

const chain = (hash: string) => ({ genesisHash: { toHex: () => hash } });

describe('assertGenesis', () => {
  it('accepts the expected genesis hash', () => {
    assert.doesNotThrow(() => assertGenesis(chain(GENESIS), GENESIS));
  });

  it('ignores letter case in the hash', () => {
    assert.doesNotThrow(() => assertGenesis(chain(GENESIS), GENESIS.toUpperCase().replace('0X', '0x')));
  });

  it('throws naming both hashes when the chain is a different one', () => {
    assert.throws(() => assertGenesis(chain(OTHER), GENESIS), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(OTHER));
      assert.ok(error.message.includes(GENESIS));
      return true;
    });
  });
});

describe('ChainTimeout', () => {
  it('is an Error with its own name', () => {
    const error = new ChainTimeout('wss://example.test', 1500);
    assert.ok(error instanceof Error);
    assert.ok(error instanceof ChainTimeout);
    assert.equal(error.name, 'ChainTimeout');
    assert.match(error.message, /wss:\/\/example\.test/);
    assert.match(error.message, /1500/);
  });
});

describe('connect', () => {
  // A local listener that accepts connections and never answers: the handshake cannot finish.
  let server: Server;
  let url: string;
  const sockets = new Set<import('node:net').Socket>();

  before(async () => {
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    url = `ws://127.0.0.1:${address.port}`;
  });

  after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('rejects with ChainTimeout when the chain does not answer in time', async () => {
    const started = Date.now();
    await assert.rejects(connect(url, 300), (error: unknown) => {
      assert.ok(error instanceof ChainTimeout);
      assert.ok(error.message.includes(url));
      return true;
    });
    assert.ok(Date.now() - started < 5000, 'gives up at the timeout');
  });
});
