import { ApiPromise, WsProvider } from '@polkadot/api';

/**
 * How long one request to the node may take. The chain's RPC can be slow to answer its first requests
 * (connecting has taken anywhere from 20 seconds to 5 minutes), so this is far above the library's 60
 * seconds. `connect`'s own timeout still bounds the whole connection.
 */
const REQUEST_TIMEOUT_MS = 10 * 60_000;
/** How soon the provider retries a dropped connection. */
const RECONNECT_MS = 2500;

/** The node did not finish connecting in time. */
export class ChainTimeout extends Error {
  constructor(url: string, timeoutMs: number) {
    super(`No answer from ${url} within ${timeoutMs} ms`);
    this.name = 'ChainTimeout';
  }
}

/**
 * Connect to the chain's RPC and wait until the api is ready. Rejects with `ChainTimeout`, after closing
 * the connection, if that takes longer than `timeoutMs`. It does not check which chain answered: the
 * caller does, with `assertGenesis`.
 */
export async function connect(url: string, timeoutMs = 480_000): Promise<ApiPromise> {
  const provider = new WsProvider(url, RECONNECT_MS, undefined, REQUEST_TIMEOUT_MS);
  const created = ApiPromise.create({ provider, noInitWarn: true });

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new ChainTimeout(url, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([created, timeout]);
  } catch (error) {
    if (timedOut) {
      // The pending create may still settle later: ignore a failure, and close an api it hands back.
      created.then(
        (api) => api.disconnect().catch(() => {}),
        () => {},
      );
    }
    await provider.disconnect().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Throw unless the connected chain has the genesis hash `genesis`: the rules are for that chain only. */
export function assertGenesis(api: { genesisHash: { toHex(): string } }, genesis: string): void {
  const actual = api.genesisHash.toHex();
  if (actual.toLowerCase() !== genesis.toLowerCase()) {
    throw new Error(`Wrong chain: it has genesis hash ${actual}, but the rules are for ${genesis}`);
  }
}
