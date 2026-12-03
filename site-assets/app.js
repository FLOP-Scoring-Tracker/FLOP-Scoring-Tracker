// The FLOP Scoring Tracker in the browser: the stale banner on every page, the live estimate and the leaderboard on
// the homepage, and the lookup. Plain JavaScript with no build step. Data is put into the page as text or attributes
// through the DOM, never as HTML.
//
// The formatters and the estimate below are copies of src/format.ts and of estimateParts in src/site/pages/home.ts.
// tests/unit/site.test.ts runs the same cases through both, so they cannot drift.

const DECIMALS = 18;
const HOUR_MS = 3_600_000;
const PAGE_SIZE = 100;

// --- formatting (same as src/format.ts) -------------------------------------------------------------------------

/** Planck as FLOP with exactly `dp` decimals, truncated toward zero, no separators, "-" for negatives. */
export function formatFlop(planck, dp = 3) {
  if (!Number.isInteger(dp) || dp < 0 || dp > DECIMALS) {
    throw new RangeError(`dp must be an integer from 0 to ${DECIMALS}, got ${dp}`);
  }
  const negative = planck < 0n;
  const magnitude = negative ? -planck : planck;
  const units = magnitude / 10n ** BigInt(DECIMALS - dp);
  const unitsPerFlop = 10n ** BigInt(dp);
  const whole = units / unitsPerFlop;
  const fraction = dp === 0 ? '' : `.${(units % unitsPerFlop).toString().padStart(dp, '0')}`;
  const sign = negative && units > 0n ? '-' : '';
  return `${sign}${whole}${fraction}`;
}

/** Thousands separators in the whole part: "1234.5" becomes "1,234.5". */
export function groupThousands(text) {
  const [whole = '', fraction] = text.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

/** An amount for a table: "3,121.128". */
export function flopAmount(planck, dp = 3) {
  return groupThousands(formatFlop(planck, dp));
}

/** An amount exactly, with no trailing zeros: "47.1". */
export function flopShort(planck) {
  return groupThousands(formatFlop(planck, DECIMALS).replace(/\.?0+$/, ''));
}

/** An amount for a sentence: "3,121.1", "0" for none, never shown as zero when it is not. */
export function flopText(planck) {
  if (planck === 0n) return '0';
  let text = formatFlop(planck, 1);
  if (text === '0.0' || text === '-0.0') text = formatFlop(planck, 3);
  if (text === '0.000' || text === '-0.000') return planck < 0n ? '>-0.001' : '<0.001';
  return groupThousands(text);
}

/** Epoch ms as UTC to the second: 2026-12-01T12:00:00Z. */
export function utc(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// --- the estimate, from meta.estimate (same as estimateAt in src/analysis/estimate.ts) ---------------------------

/** The estimate at `atMs`, in planck, from `meta.estimate`. */
export function estimateFrom(e, atMs) {
  const activation = Date.parse(e.activation);
  let base = BigInt(e.carryAllowance);
  if (atMs >= activation) {
    const windows = Math.floor((atMs - activation) / (e.windowHours * HOUR_MS)) + 1;
    base += BigInt(e.grant) * BigInt(windows);
  }
  return base + (base * BigInt(e.bufferPct)) / 100n + BigInt(e.bufferFlat);
}

/** When the estimate next steps up after `atMs`: the start of the next faucet window (activation, before it). */
export function nextStepAt(e, atMs) {
  const activation = Date.parse(e.activation);
  if (atMs < activation) return activation;
  const windowMs = e.windowHours * HOUR_MS;
  return activation + (Math.floor((atMs - activation) / windowMs) + 1) * windowMs;
}

const pad = (n) => String(n).padStart(2, '0');

/** The estimate at `at`, worked out, as text (same as estimateParts in src/site/pages/home.ts). */
export function estimateParts(e, at) {
  const activation = Date.parse(e.activation);
  const windowMs = e.windowHours * HOUR_MS;
  const carry = BigInt(e.carryAllowance);
  const grant = BigInt(e.grant);
  const after = at >= activation;
  const k = after ? Math.floor((at - activation) / windowMs) : 0;
  const base = after ? carry + grant * BigInt(k + 1) : carry;
  const value = estimateFrom(e, at);
  const nextAt = nextStepAt(e, at);
  const left = Math.max(0, Math.floor((nextAt - at) / 1000));
  const hours = (Math.floor((at - activation) / (HOUR_MS / 10)) / 10).toFixed(1);
  return {
    value: flopShort(value),
    clock: `${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
    dayIndex: after ? `floor(${hours} h / ${e.windowHours}) = ${k}` : 'before activation',
    base: after ? `${flopShort(carry)} + ${flopShort(grant)} × (${k} + 1) = ${flopShort(base)}` : `${flopShort(carry)} (no grants before activation)`,
    buffer: `${flopShort(base)} + ${e.bufferPct}% + ${flopShort(BigInt(e.bufferFlat))} = ${flopShort(value)}`,
    next: flopShort(estimateFrom(e, nextAt)),
    nextAt: utc(nextAt),
    countdown: `${pad(Math.floor(left / 3600))}:${pad(Math.floor(left / 60) % 60)}:${pad(left % 60)}`,
  };
}

// --- the next refresh -------------------------------------------------------------------------------------------

/** The update workflow's schedule: on the hour, every 6th hour, UTC. Keep in step with src/site/html.ts. */
const REFRESH_EVERY_HOURS = 6;
const REFRESH_MINUTE = 0;

/** The first scheduled refresh strictly after `after` (ms). */
export function nextRefresh(after) {
  const d = new Date(after);
  let slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.floor(d.getUTCHours() / REFRESH_EVERY_HOURS) * REFRESH_EVERY_HOURS, REFRESH_MINUTE);
  while (slot <= after) slot += REFRESH_EVERY_HOURS * HOUR_MS;
  return slot;
}

function nextRefreshNote() {
  const el = document.getElementById('next-refresh');
  if (!el) return;
  const show = () => {
    el.textContent = utc(nextRefresh(Date.now()));
  };
  show();
  setInterval(show, 60_000);
}

// --- the stale banner --------------------------------------------------------------------------------------------

/** The banner's text when the last success is more than `hours` old (or there is none), otherwise null. */
export function staleMessage(lastSuccess, hours, now) {
  if (typeof lastSuccess !== 'number' || !Number.isFinite(lastSuccess)) {
    return 'Data may be out of date: there has been no successful update yet.';
  }
  if (now - lastSuccess <= hours * HOUR_MS) return null;
  return `Data may be out of date. The last successful update was ${utc(lastSuccess)}, more than ${hours} hour${hours === 1 ? '' : 's'} ago.`;
}

// --- the page ------------------------------------------------------------------------------------------------------

const MARKERS = {
  red: '<svg class="marker" aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M5 0.5L9.5 5L5 9.5L0.5 5Z"/></svg>',
  amber: '<svg class="marker" aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M5 1L9.5 9H0.5Z"/></svg>',
  grey: '<svg class="marker" aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3.75"/></svg>',
  linked:
    '<svg class="marker" aria-hidden="true" width="12" height="12" viewBox="0 0 16 16"><path d="M6.5 9.5l3-3"/><path d="M7 4.5l1.2-1.2a2.8 2.8 0 014 4L11 8.5"/><path d="M9 11.5l-1.2 1.2a2.8 2.8 0 01-4-4L5 7.5"/></svg>',
};
const LABEL = { red: 'Red', amber: 'Amber', grey: 'Grey' };

/** An element with a class and text. */
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(href, text, cls) {
  const node = el('a', cls, text);
  node.href = href;
  return node;
}

/** A flag pill, as src/site/html.ts draws it. Only the fixed marker shapes go in as HTML. */
function pill(colour, linked) {
  if (colour === 'red' || colour === 'amber' || colour === 'grey') {
    const node = el('span', `pill pill-${colour}`);
    node.innerHTML = MARKERS[colour];
    node.append(LABEL[colour]);
    return node;
  }
  if (linked) {
    const node = el('span', 'pill pill-linked');
    node.innerHTML = MARKERS.linked;
    node.append('Linked');
    return node;
  }
  return el('span', 'muted', 'Not flagged');
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

const walletHref = (root, address) => `${root}wallet/${encodeURIComponent(address)}.html`;
const groupHref = (root, id) => `${root}group/${encodeURIComponent(id)}.html`;

function staleBanner(body) {
  const banner = document.getElementById('stale-banner');
  if (!banner) return;
  const raw = body.dataset.lastSuccess;
  const lastSuccess = raw === undefined || raw === '' ? undefined : Number(raw);
  const hours = Number(body.dataset.staleAfterHours);
  const check = () => {
    const message = staleMessage(lastSuccess, hours, Date.now());
    banner.hidden = message === null;
    banner.textContent = message ?? '';
  };
  check();
  setInterval(check, 60_000);
}

async function ticker(root) {
  const panel = document.getElementById('estimate');
  if (!panel) return;
  let meta;
  try {
    meta = await getJson(`${root}data/meta.json`);
  } catch {
    return; // the page keeps the estimate at the last update
  }
  const e = meta.estimate;
  if (!e) return;
  const fields = [...panel.querySelectorAll('[data-est]')];
  const label = panel.querySelector('[data-est-label]');
  const tick = () => {
    const parts = estimateParts(e, Date.now());
    for (const field of fields) field.textContent = parts[field.dataset.est] ?? '';
    if (label) label.textContent = 'Now, recomputed every second in your browser:';
  };
  tick();
  setInterval(tick, 1000);
}

/** The holders, highest vouchers first, each with its rank. */
function ranked(holders) {
  return holders
    .map(([address, vouchers]) => ({ address, vouchers: BigInt(vouchers) }))
    .sort((x, y) => (x.vouchers > y.vouchers ? -1 : x.vouchers < y.vouchers ? 1 : 0))
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

async function leaderboard(root) {
  const tbody = document.getElementById('lb-rows');
  if (!tbody) return;
  let rows;
  let flags;
  try {
    const [holders, flagsJson] = await Promise.all([getJson(`${root}data/holders.json`), getJson(`${root}data/flags.json`)]);
    rows = ranked(holders);
    flags = flagsJson;
  } catch {
    tbody.replaceChildren();
    const tr = el('tr');
    const td = el('td', 'muted', 'The leaderboard data could not be loaded.');
    td.colSpan = 6;
    tr.append(td);
    tbody.append(tr);
    return;
  }
  const state = { q: '', colour: 'all', since: 'any', desc: true, page: 0 };
  const search = document.getElementById('q');
  const caption = document.getElementById('lb-caption');
  const range = document.getElementById('lb-range');
  const prev = document.getElementById('lb-prev');
  const next = document.getElementById('lb-next');
  const sort = document.getElementById('lb-sort');
  const arrow = document.getElementById('lb-arrow');

  const colourOf = (address) => flags[address]?.colour ?? 'none';
  const matches = (row, now) => {
    if (state.q !== '' && !row.address.startsWith(state.q)) return false;
    const record = flags[row.address];
    if (state.colour !== 'all' && colourOf(row.address) !== state.colour) return false;
    if (state.since !== 'any') {
      const since = record?.since;
      if (typeof since !== 'number' || now - since > Number(state.since) * HOUR_MS) return false;
    }
    return true;
  };

  const cell = (child, cls) => {
    const td = el('td', cls);
    if (child !== undefined) td.append(child);
    return td;
  };

  const render = () => {
    const now = Date.now();
    const shown = rows.filter((row) => matches(row, now));
    if (!state.desc) shown.reverse();
    const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
    state.page = Math.min(state.page, pages - 1);
    const start = state.page * PAGE_SIZE;
    const slice = shown.slice(start, start + PAGE_SIZE);
    tbody.replaceChildren(
      ...slice.map((row) => {
        const record = flags[row.address];
        const tr = el('tr');
        tr.append(cell(String(row.rank), 'num muted'));
        tr.append(cell(record ? link(walletHref(root, row.address), row.address) : row.address));
        tr.append(cell(flopAmount(row.vouchers), 'num'));
        const flag = cell(undefined, 'sans');
        flag.append(pill(record?.colour, record?.linked !== undefined));
        if (record?.viaGroup === true && record.group) {
          const via = el('span', 'via', 'via group ');
          via.append(link(groupHref(root, record.group), record.group, 'mono'));
          flag.append(via);
        }
        tr.append(flag);
        tr.append(cell(typeof record?.since === 'number' ? utc(record.since) : '–', 'muted'));
        tr.append(cell(record?.group ? link(groupHref(root, record.group), record.group) : '–', 'muted'));
        return tr;
      }),
    );
    if (slice.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted', 'No agents match.');
      td.colSpan = 6;
      tr.append(td);
      tbody.append(tr);
    }
    caption.textContent = `Page ${state.page + 1} of ${pages}, agents ranked by vouchers`;
    range.textContent = shown.length === 0 ? 'No rows' : `Rows ${groupThousands(String(start + 1))}–${groupThousands(String(start + slice.length))} of ${groupThousands(String(shown.length))}`;
    prev.disabled = state.page === 0;
    next.disabled = state.page >= pages - 1;
    sort.closest('th').setAttribute('aria-sort', state.desc ? 'descending' : 'ascending');
    arrow.textContent = state.desc ? '↓' : '↑';
  };

  search.addEventListener('input', () => {
    state.q = search.value.trim();
    state.page = 0;
    render();
  });
  for (const [attr, key] of [
    ['colour', 'colour'],
    ['since', 'since'],
  ]) {
    const buttons = [...document.querySelectorAll(`[data-${attr}]`)];
    for (const button of buttons) {
      button.addEventListener('click', () => {
        state[key] = button.dataset[attr];
        state.page = 0;
        for (const b of buttons) b.setAttribute('aria-pressed', String(b === button));
        render();
      });
    }
  }
  prev.addEventListener('click', () => {
    state.page -= 1;
    render();
  });
  next.addEventListener('click', () => {
    state.page += 1;
    render();
  });
  sort.addEventListener('click', () => {
    state.desc = !state.desc;
    state.page = 0;
    render();
  });
  render();
}

async function lookup(root) {
  const box = document.getElementById('lookup-result');
  const input = document.getElementById('lookup-a');
  if (!box || !input) return;
  const address = (new URLSearchParams(location.search).get('a') ?? '').trim();
  input.value = address;
  if (address === '') return;
  box.hidden = false;
  box.replaceChildren(el('p', 'muted', 'Looking up…'));
  let rows;
  let flags;
  try {
    const [holders, flagsJson] = await Promise.all([getJson(`${root}data/holders.json`), getJson(`${root}data/flags.json`)]);
    rows = ranked(holders);
    flags = flagsJson;
  } catch {
    box.replaceChildren(el('p', 'muted', 'The data could not be loaded.'));
    return;
  }
  const row = rows.find((r) => r.address === address);
  const record = flags[address];
  const parts = [];
  const heading = el('p', 'mono address', address);
  parts.push(heading);
  if (row) {
    const facts = el('dl', 'facts');
    const fact = (term, value) => {
      const div = el('div');
      div.append(el('dt', undefined, term), el('dd', 'mono', value));
      facts.append(div);
    };
    fact('Rank by vouchers', `${groupThousands(String(row.rank))} of ${groupThousands(String(rows.length))}`);
    fact('Vouchers', flopAmount(row.vouchers));
    parts.push(facts);
  } else {
    parts.push(el('p', undefined, 'This address held no vouchers at the last update.'));
  }
  if (record) {
    const line = el('p', 'flag-line');
    line.append(pill(record.colour, record.linked !== undefined), ' ', link(walletHref(root, address), 'Wallet page'));
    parts.push(line);
  } else if (row) {
    parts.push(el('p', 'muted', 'Not flagged.'));
  }
  box.replaceChildren(...parts);
}

function copyButtons() {
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Copy failed';
      }
    });
  }
}

function start() {
  const body = document.body;
  const root = body.dataset.root ?? '';
  staleBanner(body);
  nextRefreshNote();
  copyButtons();
  if (body.dataset.page === 'home') {
    ticker(root);
    leaderboard(root);
  }
  if (body.dataset.page === 'lookup') lookup(root);
}

if (typeof document !== 'undefined') start();
