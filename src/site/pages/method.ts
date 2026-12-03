import { ADDRESS_PLACEHOLDER, USER_PLACEHOLDER, appealMessage } from '../../appeals/verify.ts';
import { flopShort } from '../../format.ts';
import type { SiteData } from '../build.ts';
import { APPEAL_FORM_URL, INDEPENDENT, GROUP_HEURISTIC, GROUP_RULE, REPOSITORY, RULES_URL, WORDING, a, accountLink, blockUrl, esc, mono, page, pill, table, utc } from '../html.ts';

const flop = (planck: bigint): string => `${flopShort(planck)} FLOP`;

/** Each rules.yaml value, with the source it comes from (a key of `rules.sources`), or none for a tracker setting. */
function settingRows(d: SiteData): { name: string; value: string; source?: string; applies?: string; note?: string }[] {
  const r = d.rules;
  return [
    { name: 'version', value: r.version, note: 'Changed whenever a value below changes.' },
    { name: 'genesis', value: r.genesis, source: 'genesis' },
    { name: 'rpc', value: r.rpc, source: 'rpc' },
    { name: 'explorer', value: r.explorer, note: "The base of the explorer's JSON API." },
    { name: 'voucherAsset', value: r.voucherAsset, source: 'voucherAsset' },
    { name: 'activation.at', value: r.activation.at, source: 'activation' },
    { name: 'activation.block', value: String(r.activation.block), source: 'activation' },
    { name: 'carryMethod', value: r.carryMethod ?? 'state', note: "How starting balances are read: from the node's state at the activation block, or from the explorer." },
    {
      name: 'drainThreshold',
      value: r.drainThreshold === undefined ? 'not set' : `${r.drainThreshold.pct}% and ${flop(r.drainThreshold.minFlop)}`,
      note: "A flagged agent's vouchers falling by at least this much count as drained.",
    },
    { name: 'faucet.grant', value: flop(r.faucet.grant), source: 'faucet' },
    { name: 'faucet.windowHours', value: String(r.faucet.windowHours), source: 'faucet' },
    { name: 'estimate.carryAllowance', value: flop(r.estimate.carryAllowance), note: 'One unspent 10 FLOP grant plus the first 1 FLOP grant.', applies: 'faucet' },
    { name: 'estimate.bufferPct', value: `${r.estimate.bufferPct}%`, note: 'Errs high, so an honest wallet is not flagged.' },
    { name: 'estimate.bufferFlat', value: flop(r.estimate.bufferFlat), note: 'Errs high, so an honest wallet is not flagged.' },
    { name: 'loops.dust', value: flop(r.loops.dust), note: 'A miner sending back at least this much to an agent that paid it is a loop.', applies: 'independentDemand' },
    { name: 'loops.maxIntermediates', value: String(r.loops.maxIntermediates), note: 'Go-betweens a loop may pass through.', applies: 'independentDemand' },
    { name: 'links.minTransfer', value: flop(r.links.minTransfer), note: 'A direct transfer of at least this much links two wallets.', applies: 'commonControl' },
    { name: 'links.hubDegree', value: String(r.links.hubDegree), note: 'A wallet linked to more counterparties than this is a hub.', applies: 'commonControl' },
    { name: 'hubs.maxTransactions', value: String(r.hubs.maxTransactions), note: 'A counterparty with more transactions than this is not read, and counts as a hub.' },
    { name: 'hubs.maxCounterparties', value: String(r.hubs.maxCounterparties), note: 'A candidate with more distinct counterparties than this has its own transfers read, but not its counterparties.' },
    { name: 'staleAfterHours', value: String(r.staleAfterHours), note: 'The site warns when the last successful update is older than this.' },
  ];
}

function quote(d: SiteData, key: string): string {
  const source = d.rules.sources[key];
  if (source === undefined) return '';
  return `<blockquote class="quote">“${esc(source.quote)}”</blockquote><p class="small"><a href="${esc(source.url)}">${esc(source.url)}</a></p>`;
}

/** The rule versions seen in the data, each with the first time it appears. */
function versions(d: SiteData): [string, number | undefined][] {
  const first = new Map<string, number>();
  for (const record of d.flags.values()) {
    for (const h of record.history) {
      const known = first.get(h.ruleVersion);
      if (known === undefined || h.at < known) first.set(h.ruleVersion, h.at);
    }
  }
  const all = new Set([...first.keys(), d.rules.version, ...(d.meta?.ruleVersion === undefined ? [] : [d.meta.ruleVersion])]);
  return [...all].sort().map((v) => [v, first.get(v)]);
}

export function methodPage(d: SiteData): string {
  const r = d.rules;
  const settings = settingRows(d).map((s) => [
    mono(s.name),
    `<span class="mono">${esc(s.value)}</span>`,
    s.source !== undefined
      ? quote(d, s.source)
      : `<p>Tracker setting${s.note === undefined ? '' : `: ${esc(s.note)}`}</p>${s.applies === undefined ? '' : `<p class="small muted">Applies:</p>${quote(d, s.applies)}`}`,
  ]);
  const sources = Object.entries(r.sources).map(([key, s]) => [mono(key), `“${esc(s.quote)}”`, `<a href="${esc(s.url)}">${esc(s.url)}</a>`]);
  const system = r.systemAccounts.map((s) => [esc(s.label), accountLink(s.address)]);
  const hubs = d.hubs.map((h) => [accountLink(h.address), h.reason === 'degree' ? `more than ${r.links.hubDegree} counterparties` : `more than ${r.hubs.maxTransactions} transactions, so not read`]);
  const history = versions(d).map(([v, at]) => [mono(v), v === r.version ? 'In force' : 'Earlier', at === undefined ? '<span class="muted">–</span>' : mono(utc(at))]);
  const flags = [
    [pill('none'), 'Vouchers at or under the estimate.', '–'],
    [pill('grey'), 'Above the estimate, and its faucet grants and starting balance explain every voucher.', esc(WORDING.grey)],
    [
      pill('amber'),
      'Above the estimate, with FLOP that its own faucet grants do not explain, and no loop.',
      `${esc(WORDING.amber)}<br><span class="small muted">When some of that FLOP came from a miner or a validator: “rule unclear: miner- or validator-funded inference”, as FLOP's rules do not say whether spending it on inference is allowed.</span>`,
    ],
    [pill('red'), `Above the estimate, with unexplained FLOP, and a loop: a miner it (or its group) paid sent back at least ${esc(flop(r.loops.dust))}.`, `<a href="${RULES_URL}">${esc(WORDING.red)}</a>`],
  ];
  const drain = r.drainThreshold === undefined ? 'the drain threshold' : `${r.drainThreshold.pct}% and at least ${flop(r.drainThreshold.minFlop)}`;
  const activation = `the on-chain <span class="mono">campaign.Activated</span> event in block <a href="${blockUrl(r.activation.block)}" class="mono">${r.activation.block}</a> (${mono(r.activation.at)})`;

  const body = `<section aria-labelledby="m-h" class="intro">
  <h1 id="m-h">Method</h1>
  <p class="independent">${esc(INDEPENDENT)}</p>
  <p class="lede">How the tracker works out the estimate, the flags and the groups, every setting it uses with its source, and how to appeal. Every address is treated by the same rules and named by address only.</p>
</section>

<section aria-labelledby="f-h" class="section">
  <h2 id="f-h">The estimate</h2>
  <p>The faucet limits how much FLOP an agent wallet can receive, so there is an upper bound on the vouchers an honest wallet can hold. Scoring started with ${activation}. The estimate at a moment is</p>
  <pre class="formula">estimate = base + base × bufferPct / 100 + bufferFlat
base     = carryAllowance + grant × (whole windows since activation + 1)</pre>
  <p>with carryAllowance ${mono(flop(r.estimate.carryAllowance))}, grant ${mono(flop(r.faucet.grant))} per ${mono(String(r.faucet.windowHours))} h window, bufferPct ${mono(String(r.estimate.bufferPct))} and bufferFlat ${mono(flop(r.estimate.bufferFlat))}. All amounts are counted exactly, in planck. The buffer errs high, so an honest wallet is not flagged. The homepage recomputes the estimate in your browser every second.</p>
</section>

<section aria-labelledby="fl-h" class="section">
  <h2 id="fl-h">Flags</h2>
  <p>Each wallet above the estimate is checked against its funding: what it held at activation (its starting balance), the faucet grants it received, and the FLOP other wallets sent it. Only faucet FLOP explains a starting balance. A starting balance that other wallets sent before activation is not explained.</p>
  ${table(['Flag', 'When', 'Wording'], flags)}
  <h3>Groups</h3>
  <p>Wallets are linked when FLOP moves between them outside channels and the faucet: a direct transfer of at least ${mono(flop(r.links.minTransfer))}, or one through a single go-between that holds no vouchers. ${esc(GROUP_HEURISTIC)} A group's flag is the most severe of its members' own flags; a group with no amber or red member has no flag, and its page says so.</p>
  <p>${esc(GROUP_RULE)}</p>
  <h3>Hubs</h3>
  <p>A hub never joins a group and never stands between a miner and an agent, so one busy account cannot join unrelated wallets. An address is a hub when it has more than ${mono(String(r.links.hubDegree))} distinct counterparties, or when it has more than ${mono(String(r.hubs.maxTransactions))} transactions: such an account is not read at all and is never linked. A wallet with more than ${mono(String(r.hubs.maxCounterparties))} distinct counterparties has its own transfers read, but not those of its counterparties. That only removes links and loops, so it can leave a wallet unflagged but never flags one.</p>
  ${table(['Hub', 'Why'], hubs)}
  <h3>Loops</h3>
  <p>A loop is FLOP that a wallet or its group paid a miner through settled channels and that the miner sent back, directly or through up to ${mono(String(r.loops.maxIntermediates))} go-between. The share returned can be above 100%. Returns before activation count too. Each loop is shown on its own: FLOP returned through a shared go-between is credited to each miner, so loops are not added together.</p>
  <h3>Flag history and rule changes</h3>
  <p>Each flag keeps when it was first raised, every change of colour, and the rule version in force. When the rules change, every wallet is checked again, and a wallet that keeps its colour gets a re-check entry naming both versions. For wallets already above the estimate on the first run, “flagged since” was worked out from chain history.</p>
</section>

<section aria-labelledby="t-h" class="section">
  <h2 id="t-h">Takedowns</h2>
  <p>A takedown is a sign that FLOP acted on a flagged wallet or on a miner linked to one. Each update compares what it reads with what the last update read, and dates a takedown by the update that first saw it. A subject has at most one takedown per signal.</p>
  <ul>
    <li><strong>Vouchers drained</strong>: a flagged agent's vouchers fell by at least ${esc(drain)} since the last update, and the explorer shows that the agent did not move them itself.</li>
    <li><strong>Identity revoked or voucher account frozen</strong>: for every flagged agent (amber or red, its own flag or its group's), each update reads its agent identity records (${mono('agentIdentity.agentsByOwner')} and ${mono('agentIdentity.agents')}) and the status of its voucher account (${mono('assets.account')}). It counts when an identity the agent held at the last update is now revoked or gone, or when its voucher account is now frozen or blocked. An agent with no identity record does not count, as many agents never register one.</li>
    <li><strong>Slashed</strong>: for every miner linked to a flagged agent or group (a miner of the group, or of one of the agent's loops), each update reads FLOP's slash and blacklist records (${mono('minerSlashing.slashingHistory')}, ${mono('minerSlashing.blacklist')} and ${mono('flopPoui.blacklistedMiners')}), the status of its sponsor positions (${mono('minerStaking.sponsorPositions')}), and its stake (its own stake in ${mono('minerStaking.miners')} plus ${mono('minerStaking.sponsoredStakeByMiner')}). flopPoui keeps no record per miner of a slash that does not blacklist, so each update also reads its counters (${mono('flopPoui.slashingStats')} and ${mono('minerSlashing.totalMinersSlashed')}); when the block of flopPoui's last slash changes, it reads the events of that one block (${mono('system.events')}) and keeps each ${mono('flopPoui.MinerSlashed')} for the miner it names. Slashes the counters show but that block does not name are logged as ones that could not be attributed to a miner, and are not shown here. It counts when the miner has a slash or blacklist record, a sponsor position in the ${mono('Slashed')} status or a flopPoui slash that it did not have at the last update. A fall in stake never counts on its own, even when the miner has an older record, as a sponsor unbonding lowers it too; a fall seen in the same update as a new record is named in its detail. Nor does a record the miner already had when it started to matter: the update that first links it to a flagged agent records it as a starting point.</li>
    <li><strong>Sponsorship ended</strong>: a miner's sponsor position, as the explorer lists it, was active at the last update and is not now. A sponsor may leave for its own reasons, so this is listed but not counted as FLOP acting.</li>
    <li><strong>FLOP announced</strong>: an exclusion FLOP announced off chain, recorded by hand with a link to the announcement.</li>
  </ul>
  <p>The state is read for these accounts only, a few requests per update, and what was read is kept in ${mono('data/takedown-state.json')} for the next comparison. When the reads fail, the update keeps what the last one read and records no slash or exclusion until a later update can read them.</p>
</section>

<section aria-labelledby="s-h" class="section">
  <h2 id="s-h">Every setting</h2>
  <p>From <a href="${REPOSITORY}/blob/main/config/rules.yaml"><span class="mono">config/rules.yaml</span></a>, version ${mono(r.version)}. A value with a source is quoted word for word from it; a tracker setting is this tracker's own choice.</p>
  ${table(['Setting', 'Value', 'Source'], settings, { cls: 'settings' })}
  <h3>System accounts</h3>
  <p>Known FLOP accounts never count as a link, a go-between or a funding source. Every miner sponsor the explorer lists is added at each update.</p>
  ${table(['Label', 'Address'], system)}
</section>

<section aria-labelledby="v-h" class="section">
  <h2 id="v-h">Rule version history</h2>
  <p>The rule versions in the data, with the first time each appears in a flag's history. Each version's settings are in the <a href="${REPOSITORY}/commits/main/config/rules.yaml">history of config/rules.yaml</a>.</p>
  ${table(['Version', 'Status', 'First used (UTC)'], history)}
</section>

<section aria-labelledby="src-h" class="section">
  <h2 id="src-h">Data sources</h2>
  <ul>
    <li>The FLOP testnet chain, at ${mono(r.rpc)}: voucher balances, starting balances at block ${a(blockUrl(r.activation.block), String(r.activation.block), 'mono')}, validators, and the slash, blacklist, stake, identity and voucher account state the takedown checks read.</li>
    <li>The testnet explorer's API, at ${mono(r.explorer)}: transfers, compute channels and miner sponsors. It is a faster index of the chain's history, and may be wrong or down; a wallet it fails for keeps its previous record.</li>
    <li>Takedowns that FLOP announced off chain, recorded by hand with a link to the announcement.</li>
  </ul>
  ${table(['Source', 'Quote', 'Link'], sources)}
  <p>All the data the site shows is committed to the <a href="${REPOSITORY}">repository</a>, and the code that produces it is open source.</p>
</section>

<section aria-labelledby="appeal" class="section" id="appeal">
  <h2>How to appeal</h2>
  <ol>
    <li>Open the <a href="${esc(APPEAL_FORM_URL)}">appeal form</a> on the <a href="${REPOSITORY}/issues">repository</a>. It is a public issue, so name the wallet by its address only.</li>
    <li>Prove that you hold the wallet by signing this exact message with its key, with your wallet address and your GitHub username (the account that opens the issue) in place of the two placeholders, and nothing else changed. Paste the signature into the form. Never paste a seed phrase or a private key: the signature is all that is needed.
      <pre class="formula">${esc(appealMessage(ADDRESS_PLACEHOLDER, USER_PLACEHOLDER, r.genesis))}</pre></li>
    <li>Say why the flag is wrong: for example where the unexplained FLOP came from, proof that a linked miner is independently run, or why a transfer from a miner was not a return of payment.</li>
    <li>A bot checks the signature and labels the issue <span class="mono">verified</span> or <span class="mono">unverified</span>, in one comment that it updates when you edit the issue. It does not decide the appeal.</li>
    <li>A reviewer decides, and the decision is recorded in <a href="${REPOSITORY}/blob/main/decisions/appeals.yaml"><span class="mono">decisions/appeals.yaml</span></a> and shown on the wallet's page. An upheld appeal clears the flag, shown as “cleared on appeal”, and the wallet then gives its group no flag. Only new evidence of the wallet's own after the decision can raise the flag again: a new loop, where the wallet settled a channel with a miner after the decision and that miner sent at least ${mono(flop(r.loops.dust))} back to it after the decision; or new FLOP of at least ${mono(flop(r.links.minTransfer))} it received and spent, so that its unexplained FLOP grew. FLOP a miner sends it with no new payment of its own, a group-mate's loop, or FLOP someone sent it that it has not spent, does not. A rejected appeal is recorded and changes nothing.</li>
  </ol>
</section>`;
  return page({ title: 'Method', root: '', name: 'method', lastSuccess: d.meta?.lastSuccess, staleAfterHours: r.staleAfterHours, body });
}
