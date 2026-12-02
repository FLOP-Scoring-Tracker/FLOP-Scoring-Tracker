import { estimateAt } from '../../analysis/estimate.ts';
import { flopShort } from '../../format.ts';
import type { Counter, CounterName, EstimateInputs } from '../../state/store.ts';
import type { Rules } from '../../types.ts';
import type { SiteData } from '../build.ts';
import { INDEPENDENT, RULES_URL, WORDING, esc, marker, page, pill, utc } from '../html.ts';

const HOUR_MS = 3_600_000;

/** The estimate inputs as the part of `Rules` that `estimateAt` reads. */
function asRules(e: EstimateInputs): Rules {
  return {
    activation: { at: e.activation, block: e.activationBlock },
    faucet: { grant: BigInt(e.grant), windowHours: e.windowHours },
    estimate: { carryAllowance: BigInt(e.carryAllowance), bufferPct: e.bufferPct, bufferFlat: BigInt(e.bufferFlat) },
  } as Rules;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * The estimate at `at`, worked out, as text. site-assets/app.js has the same function (`estimateParts`), which
 * recomputes it every second in the browser; the site test checks that the two agree.
 */
export function estimateParts(e: EstimateInputs, at: number): Record<string, string> {
  const rules = asRules(e);
  const activation = Date.parse(e.activation);
  const windowMs = e.windowHours * HOUR_MS;
  const carry = BigInt(e.carryAllowance);
  const grant = BigInt(e.grant);
  const after = at >= activation;
  const k = after ? Math.floor((at - activation) / windowMs) : 0;
  const base = after ? carry + grant * BigInt(k + 1) : carry;
  const value = estimateAt(rules, at);
  const nextAt = after ? activation + (k + 1) * windowMs : activation;
  const left = Math.max(0, Math.floor((nextAt - at) / 1000));
  const hours = (Math.floor((at - activation) / (HOUR_MS / 10)) / 10).toFixed(1);
  return {
    value: flopShort(value),
    clock: `${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
    dayIndex: after ? `floor(${hours} h / ${e.windowHours}) = ${k}` : 'before activation',
    base: after ? `${flopShort(carry)} + ${flopShort(grant)} × (${k} + 1) = ${flopShort(base)}` : `${flopShort(carry)} (no grants before activation)`,
    buffer: `${flopShort(base)} + ${e.bufferPct}% + ${flopShort(BigInt(e.bufferFlat))} = ${flopShort(value)}`,
    next: flopShort(estimateAt(rules, nextAt)),
    nextAt: utc(nextAt),
    countdown: `${pad(Math.floor(left / 3600))}:${pad(Math.floor(left / 60) % 60)}:${pad(left % 60)}`,
  };
}

/** A counter's change over about 24 h: "+2", "-1", "0", or "n/a" with no value a day ago. */
export function change(counter: Counter | undefined): string {
  if (counter === undefined || counter.dayAgo === null) return 'n/a';
  const d = counter.value - counter.dayAgo;
  return d > 0 ? `+${d}` : String(d);
}

const num = (text: string | number): string => `<span class="mono strong">${esc(String(text))}</span>`;

/** The four headline counters, shared by the homepage and the takedowns page. */
export function counterCards(d: SiteData, root: string): string {
  const c = d.meta?.counters;
  const value = (name: CounterName): string => (c === undefined ? 'n/a' : String(c[name].value));
  const changeOf = (name: CounterName): string => num(change(c?.[name]));
  // The colours of the wallets above the estimate at the last update: a member that is red via its group while
  // holding less is a bad actor (the next card) but not above the estimate.
  const colours = { red: 0, amber: 0, grey: 0 };
  const e = d.meta?.estimate;
  const at = d.meta?.lastSuccess;
  const estimate = e === undefined || at === undefined ? undefined : estimateAt(asRules(e), at);
  for (const record of d.flags.values()) {
    const above = estimate !== undefined && (d.vouchers.get(record.address) ?? 0n) > estimate;
    if (above && (record.colour === 'red' || record.colour === 'amber' || record.colour === 'grey')) colours[record.colour] += 1;
  }
  const groups = c?.badActorGroups.value ?? 0;
  return `<section aria-label="Headline counts" class="counters">
  <div class="card counter">
    <h2>Agents on chain</h2>
    <p class="big mono">${esc(value('agents'))}</p>
    <p class="change">24 h change ${changeOf('agents')}</p>
  </div>
  <div class="card counter">
    <h2>Above the estimated maximum</h2>
    <p class="big mono">${esc(value('aboveEstimate'))}</p>
    <p class="breakdown">${(['red', 'amber', 'grey'] as const).map((k) => `<span>${marker(k)}${num(colours[k])} ${k}</span>`).join(' ')}</p>
    <p class="change">24 h change ${changeOf('aboveEstimate')}</p>
  </div>
  <div class="card counter">
    <h2>Bad actors identified</h2>
    <div class="counter-row">
      <p class="big mono">${esc(value('badActors'))} <span class="unit">red</span> <span class="aside">(${esc(value('badActorsViaGroup'))} via group)</span></p>
      <p class="tag">${num(groups)} linked group${groups === 1 ? '' : 's'}</p>
    </div>
    <p class="change">24 h change ${changeOf('badActors')}</p>
  </div>
  <div class="card counter">
    <h2>Dealt with by FLOP</h2>
    <div class="counter-row">
      <p class="big mono">${esc(value('dealtWithAgents'))} <span class="unit sans">agents</span></p>
      <p class="big mono">${esc(value('dealtWithMiners'))} <span class="unit sans">miners</span></p>
    </div>
    <p class="small"><a href="${root}takedowns.html">Takedowns</a></p>
    <p class="change">24 h change ${changeOf('dealtWithAgents')} agents, ${changeOf('dealtWithMiners')} miners</p>
  </div>
</section>`;
}

function estimatePanel(d: SiteData): string {
  const e = d.meta?.estimate;
  const at = d.meta?.lastSuccess;
  if (e === undefined || at === undefined) {
    return `<section aria-labelledby="est-h" class="card estimate"><h2 id="est-h" class="label">Estimated maximum vouchers per agent</h2><p class="muted">Not available until the first successful update.</p></section>`;
  }
  const p = estimateParts(e, at);
  const field = (name: string): string => `<span class="mono" data-est="${name}">${esc(p[name] ?? '')}</span>`;
  return `<section aria-labelledby="est-h" class="card estimate" id="estimate">
  <div class="est-main">
    <h2 id="est-h" class="label">Estimated maximum vouchers per agent</h2>
    <p class="est-value"><span class="mono" data-est="value">${esc(p.value ?? '')}</span> <span class="mono unit">FLOP</span></p>
    <p class="small muted"><span data-est-label>At the last update</span> ${field('clock')}</p>
  </div>
  <div class="est-next">
    <h3 class="label">Next step</h3>
    <p class="est-next-value"><span class="mono" data-est="next">${esc(p.next ?? '')}</span> <span class="mono unit">FLOP</span></p>
    <p class="muted">in ${field('countdown')}</p>
    <p class="small muted">at ${field('nextAt')}</p>
  </div>
  <div class="est-how">
    <h3 class="label">How it is worked out</h3>
    <dl class="pairs">
      <dt>Activation</dt><dd class="mono">${esc(e.activation)}</dd>
      <dt>Day index</dt><dd>${field('dayIndex')}</dd>
      <dt>Carry allowance + grants</dt><dd>${field('base')}</dd>
      <dt>With buffer</dt><dd>${field('buffer')}</dd>
    </dl>
    <p class="small"><a href="method.html">Full method and sources</a></p>
  </div>
</section>`;
}

const FILTER = (attr: string, items: [string, string][], first: string): string =>
  items.map(([value, label]) => `<button type="button" data-${attr}="${value}" aria-pressed="${value === first}">${label}</button>`).join('');

/** The flag key: the exact wording of each flag. */
export function flagKey(): string {
  return `<dl class="key">
    <dt>${pill('red')}</dt><dd><a href="${RULES_URL}">${esc(WORDING.red)}</a></dd>
    <dt>${pill('amber')}</dt><dd>${esc(WORDING.amber)}</dd>
    <dt>${pill('grey')}</dt><dd>${esc(WORDING.grey)}</dd>
    <dt><span class="via">via group <span class="mono">g-…</span></span></dt><dd>Shown under a flag when the wallet takes its group's flag rather than earning it alone.</dd>
    <dt>${pill('none', true)}</dt><dd>Linked to a group: received FLOP from its members. <span class="muted">No colour: this is a note, not a flag.</span></dd>
  </dl>`;
}

export function homePage(d: SiteData): string {
  const colourButtons = FILTER(
    'colour',
    [
      ['all', 'All'],
      ['red', `${marker('red')}Red`],
      ['amber', `${marker('amber')}Amber`],
      ['grey', `${marker('grey')}Grey`],
      ['none', 'Not flagged'],
    ],
    'all',
  );
  const sinceButtons = FILTER(
    'since',
    [
      ['any', 'Any time'],
      ['24', 'New in 24 h'],
      ['48', '48 h'],
      ['168', '7 d'],
    ],
    'any',
  );
  const body = `<p class="independent">${esc(INDEPENDENT)}</p>

<section aria-labelledby="intro-h" class="intro">
  <h1 id="intro-h">Testnet voucher leaderboard</h1>
  <p class="lede">Agents on the FLOP testnet ranked by vouchers. Wallets holding more than the faucet could have given them are flagged, with the transfers that explain the difference.</p>
</section>

${estimatePanel(d)}

${counterCards(d, '')}

<section aria-labelledby="lb-h" class="section">
  <div class="section-head">
    <h2 id="lb-h">Leaderboard</h2>
    <p class="muted small">Sorted by vouchers, highest first. 100 rows per page.</p>
  </div>
  <div role="search" class="controls">
    <div class="field">
      <label for="q">Search by address prefix</label>
      <input id="q" type="search" autocomplete="off" spellcheck="false" class="mono">
    </div>
    <fieldset>
      <legend>Flag</legend>
      <div class="buttons">${colourButtons}</div>
    </fieldset>
    <fieldset>
      <legend>Newly flagged</legend>
      <div class="buttons">${sinceButtons}</div>
    </fieldset>
  </div>
  <div class="table-box">
    <table id="leaderboard" class="board">
      <caption id="lb-caption">Agents ranked by vouchers</caption>
      <thead><tr>
        <th scope="col" class="num">Rank</th>
        <th scope="col">Address</th>
        <th scope="col" class="num" aria-sort="descending"><button type="button" id="lb-sort" class="sort">Vouchers <span aria-hidden="true" id="lb-arrow">↓</span></button></th>
        <th scope="col">Flag</th>
        <th scope="col">Flagged since</th>
        <th scope="col">Group</th>
      </tr></thead>
      <tbody id="lb-rows" class="mono"><tr><td colspan="6" class="muted">Loading the leaderboard…</td></tr></tbody>
    </table>
  </div>
  <noscript><p class="muted">The leaderboard is drawn in your browser from <a href="data/holders.json">holders.json</a> and <a href="data/flags.json">flags.json</a>, and needs JavaScript.</p></noscript>
  <nav aria-label="Leaderboard pages" class="pager">
    <p id="lb-range" class="muted small"></p>
    <div class="buttons">
      <button type="button" id="lb-prev" disabled>Previous</button>
      <button type="button" id="lb-next" disabled>Next</button>
    </div>
  </nav>
</section>

<section aria-labelledby="key-h" class="section">
  <h2 id="key-h">What the flags mean</h2>
  ${flagKey()}
</section>`;
  return page({ title: 'Leaderboard', root: '', name: 'home', lastSuccess: d.meta?.lastSuccess, staleAfterHours: d.rules.staleAfterHours, body });
}
