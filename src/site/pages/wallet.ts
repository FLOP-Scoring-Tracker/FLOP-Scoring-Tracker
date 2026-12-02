import type { FlagHistoryEntry, FlagRecord } from '../../analysis/flags.ts';
import type { Group } from '../../analysis/groups.ts';
import { USER_PLACEHOLDER, appealMessage } from '../../appeals/verify.ts';
import { flopAmount, flopText } from '../../format.ts';
import type { Json } from '../../state/store.ts';
import type { Address, Colour } from '../../types.ts';
import type { SiteData } from '../build.ts';
import {
  APPEAL_FORM_URL,
  GROUP_RULE,
  REPOSITORY,
  RULES_URL,
  WORDING,
  a,
  accountLink,
  accountUrl,
  esc,
  groupHref,
  mono,
  page,
  pill,
  table,
  txLink,
  utc,
  walletHref,
} from '../html.ts';

// --- reading a wallet record (`wallets/<address>.json`) and a group's loops (`groups/<id>.json`) ----------------

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const big = (v: unknown): bigint => (typeof v === 'string' && /^-?\d+$/.test(v) ? BigInt(v) : 0n);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export interface TransferView {
  id: string;
  from: Address;
  to: Address;
  amount: bigint;
  at: number;
}

export interface LoopView {
  miner: Address;
  paid: bigint;
  returned: bigint;
  returnedBefore: bigint;
  via?: Address;
  firstReturnAt?: number;
  transfers: TransferView[];
}

const transferOf = (raw: unknown): TransferView => {
  const t = obj(raw);
  return { id: String(t.id), from: String(t.from), to: String(t.to), amount: big(t.amount), at: num(t.at) ?? 0 };
};

export function loopsOf(raw: unknown): LoopView[] {
  return list(raw).map((item) => {
    const l = obj(item);
    const via = str(l.via);
    const firstReturnAt = num(l.firstReturnAt);
    return {
      miner: String(l.miner),
      paid: big(l.paid),
      returned: big(l.returned),
      returnedBefore: big(l.returnedBefore),
      ...(via === undefined ? {} : { via }),
      ...(firstReturnAt === undefined ? {} : { firstReturnAt }),
      transfers: list(l.transfers).map(transferOf),
    };
  });
}

/** The loops stored once for group `id`, or undefined when its file is missing. */
export function groupLoops(d: SiteData, id: string): LoopView[] | undefined {
  const file = d.groupLoops.get(id);
  return file === undefined ? undefined : loopsOf(obj(file).loops);
}

// --- shared pieces --------------------------------------------------------------------------------------------

/** A wallet: "This wallet", a link to its page here, or a link to the explorer. */
export function who(d: SiteData, root: string, address: Address, self?: Address): string {
  if (address === self) return '<span class="muted">This wallet</span>';
  return d.walletPages.has(address) ? a(walletHref(root, address), address, 'mono') : accountLink(address);
}

/** Share returned, one decimal, not capped: a miner can send back more than it was paid. */
export function share(returned: bigint, paid: bigint): string {
  if (paid <= 0n) return 'n/a';
  return `${(Number((returned * 1000n) / paid) / 10).toFixed(1)}%`;
}

export function transfersTable(d: SiteData, root: string, transfers: TransferView[], self?: Address, caption?: string): string {
  const rows = [...transfers]
    .sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1))
    .map((t) => [mono(utc(t.at)), who(d, root, t.from, self), who(d, root, t.to, self), mono(flopAmount(t.amount)), txLink(t.id)]);
  return table(['Time (UTC)', 'From', 'To', 'FLOP', 'Transaction'], rows, { numeric: [3], ...(caption === undefined ? {} : { caption }) });
}

/**
 * The loops section, for a wallet's page (`self` set) or a group's page. On a group member's page the loops are the
 * group's, and each lists only the transfers that touch the wallet; the group page lists them all.
 */
export function loopsSection(d: SiteData, root: string, loops: LoopView[] | undefined, opts: { self?: Address; group?: string }): string {
  const { self, group } = opts;
  const groupLink = group === undefined ? '' : a(groupHref(root, group), group, 'mono');
  const intro =
    group !== undefined && self !== undefined
      ? `<p class="lede">FLOP that members of group ${groupLink} paid to a miner through channels, and that the miner sent back to them. In a group the loops are the group's: they count for every member.</p>`
      : `<p class="lede">FLOP paid to a miner through channels that the miner sent back. Every transfer links to the explorer.</p>`;
  if (loops === undefined) return `<section aria-labelledby="loop-h" class="section"><h2 id="loop-h">Circular flows</h2>${intro}<p class="muted">The loops of this group are not in this update.</p></section>`;
  if (loops.length === 0) return `<section aria-labelledby="loop-h" class="section"><h2 id="loop-h">Circular flows</h2>${intro}<p class="muted">No loops found.</p></section>`;

  const sorted = [...loops].sort((x, y) => (x.returned > y.returned ? -1 : x.returned < y.returned ? 1 : 0));
  const withBefore = sorted.some((l) => l.returnedBefore > 0n);
  const head = ['Miner', 'Paid to miner', 'Returned', 'Share returned', ...(withBefore ? ['Returned before activation'] : []), 'Through', 'First return (UTC)'];
  const rows = sorted.map((l) => [
    who(d, root, l.miner, self),
    mono(flopAmount(l.paid)),
    mono(flopAmount(l.returned)),
    mono(share(l.returned, l.paid)),
    ...(withBefore ? [l.returnedBefore > 0n ? mono(flopAmount(l.returnedBefore)) : '<span class="muted">–</span>'] : []),
    l.via === undefined ? '<span class="muted">direct</span>' : who(d, root, l.via, self),
    l.firstReturnAt === undefined ? '<span class="muted">–</span>' : mono(utc(l.firstReturnAt)),
  ]);
  const numeric = withBefore ? [1, 2, 3, 4] : [1, 2, 3];

  const [largest] = sorted;
  const source = self === undefined || group !== undefined ? 'Group members' : 'This wallet';
  const steps =
    largest === undefined
      ? ''
      : `<h3>Largest loop</h3>
<ol class="steps" aria-label="Loop steps">
  <li class="step">${source}</li><li class="arrow" aria-hidden="true">→</li>
  <li class="step"><span class="muted">paid</span> ${mono(`${flopAmount(largest.paid)} FLOP`)}</li><li class="arrow" aria-hidden="true">→</li>
  <li class="step">Miner ${mono(largest.miner)}</li><li class="arrow" aria-hidden="true">→</li>
  <li class="step"><span class="muted">returned${largest.via === undefined ? '' : ' through'}</span> ${largest.via === undefined ? '' : `${mono(largest.via)} `}${mono(`${flopAmount(largest.returned)} FLOP`)}</li><li class="arrow" aria-hidden="true">→</li>
  <li class="step">${source}</li>
</ol>
<p class="small muted">Share returned ${mono(share(largest.returned, largest.paid))} (${esc(flopAmount(largest.returned))} ÷ ${esc(flopAmount(largest.paid))})</p>`;

  const details = sorted
    .map((l) => {
      const mine = self === undefined || group === undefined ? l.transfers : l.transfers.filter((t) => t.from === self || t.to === self);
      const label =
        mine.length === l.transfers.length
          ? `Transfers in the loop with miner ${l.miner} (${l.transfers.length})`
          : `Transfers in the loop with miner ${l.miner} that involve this wallet (${mine.length} of ${l.transfers.length})`;
      const more = mine.length === l.transfers.length ? '' : `<p class="small muted">All ${l.transfers.length} transfers of this loop are on the page of group ${groupLink}.</p>`;
      const body = mine.length === 0 ? '' : transfersTable(d, root, mine, self);
      return `<details class="loop"><summary>${esc(label)}</summary>${body}${more}</details>`;
    })
    .join('\n');

  return `<section aria-labelledby="loop-h" class="section">
<h2 id="loop-h">Circular flows</h2>
${intro}
${table(head, rows, { numeric })}
<p class="small muted">Each loop is counted on its own: FLOP returned through a shared go-between is credited to each miner it came from, so the loops are not added together.</p>
${steps}
${details}
</section>`;
}

// --- the wallet page --------------------------------------------------------------------------------------------

const KIND: Record<string, string> = { 'miner-paid': 'Miner it paid', miner: 'Miner', validator: 'Validator', wallet: 'Wallet' };
const isFlag = (c: Colour): boolean => c === 'amber' || c === 'red';

/** The fixed wording of a colour, with the detail that follows it in `reason` (and the red wording linked). */
function flagStatement(colour: Colour, reason: string | undefined, linked: FlagRecord['linked'] | undefined, root: string): string {
  if (colour === 'none') {
    const note =
      linked === undefined
        ? ''
        : `<p>Linked to group ${a(groupHref(root, linked.group), linked.group, 'mono')}: received ${mono(flopText(linked.received))} FLOP from members. <span class="muted">No colour: this is a note, not a flag.</span></p>`;
    return `${note}${reason === undefined ? '' : `<p class="muted">${esc(reason)}</p>`}`;
  }
  const wording = WORDING[colour];
  const statement = colour === 'red' ? `<a href="${RULES_URL}">${esc(wording)}</a>` : esc(wording);
  let detail = reason ?? '';
  if (detail.startsWith(wording)) detail = detail.slice(wording.length).replace(/^[.\s]+/, '');
  return `<p class="statement">${statement}</p>${detail === '' ? '' : `<p>${esc(detail)}</p>`}`;
}

function historyTable(history: FlagHistoryEntry[]): string {
  const rows = [...history]
    .sort((x, y) => y.at - x.at)
    .map((h) => [
      mono(utc(h.at)),
      h.from === h.to ? `Re-checked under rules ${mono(h.ruleVersion)}: ${pill(h.to)}` : `${pill(h.from)} <span aria-hidden="true">→</span><span class="sr"> to </span> ${pill(h.to)}`,
      mono(h.ruleVersion),
      esc(h.reason),
    ]);
  return table(['Time (UTC)', 'Change', 'Rules version', 'Reason'], rows);
}

function appealStatus(record: FlagRecord | undefined): string {
  const appeal = record?.appeal;
  if (appeal === undefined) return 'No appeal';
  const outcome = appeal.outcome === 'upheld' ? 'upheld: cleared on appeal' : appeal.outcome === 'rejected' ? 'rejected: the flag stands' : String(appeal.outcome);
  return `<a href="${esc(`${REPOSITORY}/issues/${encodeURIComponent(String(appeal.issue))}`)}">Appeal #${esc(String(appeal.issue))}</a> ${esc(outcome)}, decided ${mono(utc(appeal.decidedAt))}`;
}

/** The reason of the latest appeal decision, when the record has one. */
function appealReason(record: FlagRecord | undefined): string {
  const reason = record?.appeal?.reason;
  return typeof reason === 'string' && reason !== '' ? `<p><span class="muted">Reason:</span> ${esc(reason)}</p>` : '';
}

function fundingSection(d: SiteData, root: string, w: Obj, address: Address): string {
  const f = obj(w.funding);
  if (w.funding === undefined) return '';
  const method = str(f.carryMethod);
  const carryHow =
    method === 'state'
      ? `Carry method: state (read from the chain at block ${d.rules.activation.block})`
      : method === 'explorer'
        ? 'Carry method: explorer (worked out from the explorer, as the node no longer holds that block)'
        : 'Carry method: not recorded';
  const rows = [
    ['Vouchers held', big(f.vouchers), 'On chain at the last update'],
    ['Starting balance at activation (carry)', big(f.carry), carryHow],
    ['Faucet grants before activation', big(f.faucetBefore), 'The part of the starting balance the faucet explains'],
    ['Starting balance sent by other wallets', big(f.carryOther), 'Not explained: only faucet FLOP explains a starting balance'],
    ['Faucet grants since activation', big(f.faucetSince), 'Explained'],
    ['Unexplained', big(f.unexplained), 'Vouchers less the explained starting balance and the grants since activation'],
  ].map(([item, amount, how]) => [`<span class="row-head">${esc(String(item))}</span>`, mono(flopAmount(amount as bigint)), esc(String(how))]);
  const sources = list(f.sources).map(obj);
  const sourceTable = (before: boolean): string =>
    table(
      ['From', 'Kind', 'FLOP'],
      sources.filter((s) => s.before === before).map((s) => [who(d, root, String(s.from), address), esc(KIND[String(s.kind)] ?? String(s.kind)), mono(flopAmount(big(s.amount)))]),
      { numeric: [2], caption: before ? 'Before activation' : 'Since activation' },
    );
  return `<section aria-labelledby="fund-h" class="section">
<h2 id="fund-h">Funding</h2>
<p class="lede">Where this wallet's FLOP came from, counted from chain activation at ${mono(d.rules.activation.at)}. Only faucet FLOP explains a starting balance.</p>
${table(['Item', 'FLOP', 'How it is counted'], rows, { numeric: [1] })}
<h3>FLOP sent to this wallet by other wallets</h3>
<p class="small muted">Transfers from system accounts (the faucet, sponsors and FLOP programme accounts) are left out.</p>
${sourceTable(false)}
${sourceTable(true)}
</section>`;
}

function channelsSection(d: SiteData, root: string, w: Obj): string {
  const rows = list(w.channelsByMiner)
    .map(obj)
    .map((c) => [
      who(d, root, String(c.miner)),
      mono(`${num(c.settled) ?? 0} of ${num(c.channels) ?? 0}`),
      mono(flopAmount(big(c.settledEscrow))),
      mono(flopAmount(big(c.escrow))),
      mono(flopAmount(big(c.minerPaid))),
    ]);
  return `<section aria-labelledby="chan-h" class="section">
<h2 id="chan-h">Channels by miner</h2>
<p class="lede">The compute channels this wallet opened, by miner: what it put in escrow, and what the miners were paid from it.</p>
${table(['Miner', 'Settled channels', 'Escrow, settled', 'Escrow, all', 'Paid to miner'], rows, { numeric: [1, 2, 3, 4] })}
</section>`;
}

function groupSection(d: SiteData, root: string, group: Group | undefined, id: string, address: Address): string {
  if (group === undefined) {
    return `<section aria-labelledby="grp-h" class="section"><h2 id="grp-h">Group</h2><p>Member of ${mono(id)}, which is not in this update.</p></section>`;
  }
  const combined = group.agents.reduce((sum, m) => sum + (d.vouchers.get(m) ?? 0n), 0n);
  const mine = group.links.filter((t) => t.from === address || t.to === address);
  return `<section aria-labelledby="grp-h" class="section">
<h2 id="grp-h">Group</h2>
<div class="card facts-card">
  <p>Member of ${a(groupHref(root, group.id), group.id, 'mono')}</p>
  <dl class="facts">
    <div><dt>Members</dt><dd class="mono">${group.agents.length}</dd></div>
    <div><dt>Vouchers combined</dt><dd class="mono">${esc(flopAmount(combined))}</dd></div>
  </dl>
  <p class="small muted">${esc(GROUP_RULE)}</p>
</div>
<h3>Transfers that link this wallet to the group</h3>
${transfersTable(d, root, mine, address)}
</section>`;
}

export function walletPage(d: SiteData, address: Address): string {
  const root = '../';
  const w = obj(d.wallets.get(address) as Json | undefined);
  const record = d.flags.get(address);
  const colour: Colour = record?.colour ?? ((str(w.colour) as Colour | undefined) ?? 'none');
  const reason = str(w.reason) ?? record?.history[record.history.length - 1]?.reason;
  const groupId = record?.group ?? str(w.group);
  const viaGroup = record?.viaGroup === true;
  const rank = d.rank.get(address);
  const vouchers = d.vouchers.get(address) ?? (w.vouchers === undefined ? undefined : big(w.vouchers));
  const estimate = w.estimate === undefined ? undefined : big(w.estimate);
  const since = record?.since ?? null;
  const notes = list(w.notes).map(String);
  const stale = (d.meta?.staleWallets ?? []).includes(address);
  const group = groupId === undefined ? undefined : d.groupOf.get(groupId);

  const loopsGroup = str(w.loopsGroup);
  const loops = loopsGroup !== undefined ? groupLoops(d, loopsGroup) : w.loops === undefined ? undefined : loopsOf(w.loops);

  const via = viaGroup && groupId !== undefined ? `<p class="via">via group ${a(groupHref(root, groupId), groupId, 'mono')}</p>` : '';
  const body = `<nav aria-label="Breadcrumb" class="crumbs"><a href="${root}index.html">Leaderboard</a> <span aria-hidden="true">/</span> <span>Wallet</span></nav>

<section aria-labelledby="addr-h" class="intro">
  <p class="muted small">${rank === undefined ? 'Wallet, not among the voucher holders at the last update' : `Wallet, rank ${mono(String(rank))} by vouchers`}</p>
  <div class="address-row">
    <h1 id="addr-h" class="mono address">${esc(address)}</h1>
    <button type="button" class="copy" data-copy="${esc(address)}">Copy address</button>
    <a href="${esc(accountUrl(address))}">View on testnet.flopscan.io</a>
  </div>
</section>
${stale ? '<p class="note">The explorer could not be read for this wallet in the last update, so it shows the record from an earlier one.</p>' : ''}
<section aria-labelledby="flag-h" class="section">
  <h2 id="flag-h">Flag</h2>
  <div class="flag-line">${pill(colour, record?.linked !== undefined)}${via}</div>
  ${flagStatement(colour, reason, record?.linked, root)}
  <dl class="facts">
    <div><dt>Vouchers</dt><dd class="mono">${vouchers === undefined ? 'n/a' : esc(flopAmount(vouchers))}</dd></div>
    <div><dt>Estimated maximum at the last update</dt><dd class="mono">${estimate === undefined ? 'n/a' : esc(flopText(estimate))}</dd></div>
    <div><dt>Flagged since</dt><dd class="mono">${since === null || !isFlag(colour) ? '–' : esc(utc(since))}</dd></div>
    <div><dt>Group</dt><dd>${groupId === undefined ? '<span class="muted">–</span>' : a(groupHref(root, groupId), groupId, 'mono')}</dd></div>
    <div><dt>Appeal</dt><dd>${appealStatus(record)}</dd></div>
  </dl>
  ${notes.length === 0 ? '' : `<h3>Notes</h3><ul class="notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`}
</section>
${d.wallets.has(address) ? '' : '<p class="note">No detailed record of this wallet is in this update: only its flag and its history.</p>'}
${fundingSection(d, root, w, address)}
${w.channelsByMiner === undefined ? '' : channelsSection(d, root, w)}
${loopsGroup === undefined && w.loops === undefined ? '' : loopsSection(d, root, loops, { self: address, ...(loopsGroup === undefined ? {} : { group: loopsGroup }) })}
${groupId === undefined ? '' : groupSection(d, root, group, groupId, address)}
<section aria-labelledby="hist-h" class="section">
  <h2 id="hist-h">Flag history</h2>
  ${historyTable(record?.history ?? [])}
</section>

<section aria-labelledby="app-h" class="section">
  <h2 id="app-h">Appeal</h2>
  <div class="card">
    <p><span class="muted">Status:</span> ${appealStatus(record)}</p>
    ${appealReason(record)}
    <p>If this flag is wrong, you can appeal: open the <a href="${esc(APPEAL_FORM_URL)}">appeal form</a> and prove you hold this wallet by signing this message with its key, with your GitHub username in place of the placeholder. <a href="${root}method.html#appeal">How to appeal</a></p>
    <pre class="formula">${esc(appealMessage(address, USER_PLACEHOLDER, d.rules.genesis))}</pre>
  </div>
</section>`;
  return page({ title: `Wallet ${address}`, root, name: 'wallet', lastSuccess: d.meta?.lastSuccess, staleAfterHours: d.rules.staleAfterHours, body });
}
