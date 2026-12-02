/** Items per page: the explorer's maximum `limit`. */
const PAGE_SIZE = 100;
const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF_MS = 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MIN_GAP_MS = 100;
/**
 * Pages `paged` reads before giving up (100 items each). Real lists here are a few dozen pages at most; this
 * only stops an explorer that never says a list has ended.
 */
const DEFAULT_MAX_PAGES = 1000;
/** The longest a `Retry-After` header can make a retry wait. */
const MAX_RETRY_AFTER_MS = 60_000;

/** A failed explorer request: `path` is the request path, `status` the HTTP status when one was received. */
export class ExplorerError extends Error {
  readonly path: string;
  readonly status: number | undefined;

  constructor(path: string, status: number | undefined, detail: string, options?: ErrorOptions) {
    const prefix = status === undefined ? `GET ${path} failed` : `GET ${path} failed with HTTP ${status}`;
    super(detail === '' ? prefix : `${prefix}: ${detail}`, options);
    this.name = 'ExplorerError';
    this.path = path;
    this.status = status;
  }
}

/**
 * Whether `error` is a sign the explorer itself is unwell, not a fault of one request: a request that got no answer
 * (a network error or a timeout), or one answered with a 5xx or 429, after its retries. A 4xx, or a page the client
 * could not use (wrong shape, the same page again, too many pages), is not.
 */
export function isOutage(error: unknown): boolean {
  if (!(error instanceof ExplorerError) || !(error.cause instanceof AttemptFailure)) return false;
  const status = error.cause.status;
  return status === undefined || status >= 500 || status === 429;
}

export interface ExplorerClientOptions {
  /** The fetch to use (default: the global one). Tests pass a fake. */
  fetchFn?: typeof fetch;
  /** Retries after the first attempt, for network errors, timeouts, 5xx and 429 (default 3). */
  retries?: number;
  /** Minimum time between the starts of two requests, in ms (default 100). */
  minGapMs?: number;
  /**
   * Delay before the first retry, in ms; each retry doubles it: 1 s, 2 s, 4 s by default. A `Retry-After`
   * header (seconds) from the explorer lengthens a wait to that time, up to one minute.
   */
  backoffMs?: number;
  /**
   * The most pages `paged` will read for one list (default 1000, so 100 000 items). A list that is still going
   * after that fails with an ExplorerError, so a list that never ends cannot hang or exhaust memory. A list of
   * exactly this many full pages cannot be told from an endless one and fails too.
   */
  maxPages?: number;
  /** Per-request timeout in ms (default 30 000). */
  timeoutMs?: number;
  /** How to wait (default: setTimeout). Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock used for `minGapMs` (default: Date.now). Tests pass a fake. */
  now?: () => number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Why one attempt failed, and whether trying again could help. */
class AttemptFailure extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  /** How long the explorer asked us to wait, in ms, if it said. */
  readonly retryAfterMs: number | undefined;

  constructor(detail: string, status: number | undefined, retryable: boolean, retryAfterMs?: number, options?: ErrorOptions) {
    super(detail, options);
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A polite client for the explorer's JSON API: requests start at least `minGapMs` apart, each has a
 * timeout, and transient failures (network errors, timeouts, 5xx, 429) are retried with exponential backoff.
 */
export class ExplorerClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #retries: number;
  readonly #minGapMs: number;
  readonly #backoffMs: number;
  readonly #timeoutMs: number;
  readonly #maxPages: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  /** Resolves once the most recently queued request has been given its start time. */
  #turn: Promise<void> = Promise.resolve();
  #lastStart: number | undefined;

  constructor(base: string, opts: ExplorerClientOptions = {}) {
    this.#base = base.replace(/\/+$/, '');
    this.#fetch = opts.fetchFn ?? fetch;
    this.#retries = opts.retries ?? DEFAULT_RETRIES;
    this.#minGapMs = opts.minGapMs ?? DEFAULT_MIN_GAP_MS;
    this.#backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
    this.#sleep = opts.sleep ?? realSleep;
    this.#now = opts.now ?? Date.now;
  }

  /** GET `path` (such as "/stats" or "/accounts/5F...?x=1") and parse the JSON body. */
  async get<T>(path: string): Promise<T> {
    let failure: AttemptFailure | undefined;
    for (let attempt = 0; attempt <= this.#retries; attempt++) {
      if (attempt > 0) await this.#sleep(Math.max(this.#backoffMs * 2 ** (attempt - 1), failure?.retryAfterMs ?? 0));
      await this.#waitForTurn();
      try {
        return await this.#attempt<T>(path);
      } catch (error) {
        if (!(error instanceof AttemptFailure)) throw error;
        failure = error;
        if (!error.retryable) break;
      }
    }
    throw new ExplorerError(path, failure?.status, failure?.message ?? 'no attempt was made', { cause: failure });
  }

  /**
   * GET every page of a list endpoint (`limit=100&offset=…` is appended to `path`) and concatenate the items.
   * Pages are either bare arrays or `{ data, pagination }`. Paging ends at a page shorter than 100 items,
   * an empty page, or `pagination.hasMore === false`.
   *
   * With `stop`, paging ends at the first item `stop` accepts: that item and all after it are left out
   * (use it on newest-first lists to fetch only what is new).
   *
   * Fails with an ExplorerError, rather than looping, if the explorer ignores `offset` (a page whose first
   * item is the same as the previous page's) or if the list is still going after `maxPages` pages.
   *
   * `beforePage` runs before each page is asked for; if it throws, paging ends with that error (the indexer uses it
   * to stop at its run deadline).
   */
  async paged<T>(path: string, stop?: (item: T) => boolean, beforePage?: () => void): Promise<T[]> {
    const separator = path.includes('?') ? '&' : '?';
    const items: T[] = [];
    let previousFirst: string | undefined;
    for (let pageNumber = 0; pageNumber < this.#maxPages; pageNumber++) {
      beforePage?.();
      const pagePath = `${path}${separator}limit=${PAGE_SIZE}&offset=${pageNumber * PAGE_SIZE}`;
      const body = await this.get<unknown>(pagePath);
      const page = pageItems<T>(body);
      if (page === undefined) throw new ExplorerError(pagePath, undefined, 'the page is neither an array nor { data: [...] }');
      const first = page.length === 0 ? undefined : JSON.stringify(page[0]);
      if (first !== undefined && first === previousFirst) {
        throw new ExplorerError(pagePath, undefined, 'the explorer returned the same page again, so it is ignoring offset');
      }
      previousFirst = first;
      for (const item of page) {
        if (stop?.(item) === true) return items;
        items.push(item);
      }
      if (page.length < PAGE_SIZE || hasNoMore(body)) return items;
    }
    throw new ExplorerError(
      `${path}${separator}limit=${PAGE_SIZE}&offset=${this.#maxPages * PAGE_SIZE}`,
      undefined,
      `the list is still going after ${this.#maxPages} pages (${items.length} items)`,
    );
  }

  /** Wait until this request may start, keeping starts at least `minGapMs` apart even for concurrent callers. */
  async #waitForTurn(): Promise<void> {
    const previous = this.#turn;
    const mine = (async () => {
      await previous;
      if (this.#lastStart !== undefined) {
        const wait = this.#minGapMs - (this.#now() - this.#lastStart);
        if (wait > 0) await this.#sleep(wait);
      }
      this.#lastStart = this.#now();
    })();
    this.#turn = mine;
    await mine;
  }

  async #attempt<T>(path: string): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, { signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch (error) {
      throw new AttemptFailure(reason(error), undefined, true, undefined, { cause: error });
    }
    if (!response.ok) {
      const retryable = response.status >= 500 || response.status === 429;
      throw new AttemptFailure(await errorDetail(response), response.status, retryable, retryAfter(response));
    }
    try {
      return (await response.json()) as T;
    } catch (error) {
      // A body that stops early or is not JSON is treated like a dropped connection.
      throw new AttemptFailure(`the body is not valid JSON (${reason(error)})`, response.status, true, undefined, { cause: error });
    }
  }
}

function pageItems<T>(body: unknown): T[] | undefined {
  if (Array.isArray(body)) return body as T[];
  if (typeof body === 'object' && body !== null && Array.isArray((body as { data?: unknown }).data)) {
    return (body as { data: T[] }).data;
  }
  return undefined;
}

function hasNoMore(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const pagination = (body as { pagination?: unknown }).pagination;
  return typeof pagination === 'object' && pagination !== null && (pagination as { hasMore?: unknown }).hasMore === false;
}

/** The wait a `Retry-After: <seconds>` header asks for, in ms, capped at a minute; undefined if absent or not a number. */
function retryAfter(response: Response): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
}

/** What the explorer said was wrong: its `{ "error": "…" }` message, else the status text. Never throws. */
async function errorDetail(response: Response): Promise<string> {
  let text = '';
  try {
    text = (await response.text()).trim();
    const parsed: unknown = JSON.parse(text);
    const message = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
    if (typeof message === 'string') text = message;
  } catch {
    // not JSON, or the body could not be read: use what there is
  }
  return (text === '' ? response.statusText : text).slice(0, 200);
}
