import type { Takedown } from '../../analysis/takedowns.ts';
import type { SiteData } from '../build.ts';
import { a, esc, groupHref, mono, page, table, utc } from '../html.ts';
import { counterCards } from './home.ts';
import { who } from './wallet.ts';

const DAY_MS = 86_400_000;

const SIGNAL: Record<Takedown['signal'], string> = {
  'vouchers-drained': 'vouchers drained',
  excluded: 'identity revoked or voucher account frozen',
  slashed: 'slashed',
  'sponsor-lost': 'sponsorship ended (may be routine)',
  'flop-announced': 'FLOP announced',
};

/**
 * Whether the tracker had flagged the subject: every signal found on chain is about a flagged wallet or a miner of a
 * flagged group, and an announcement is when its subject is a wallet, group or miner the tracker knows.
 */
function wasFlagged(d: SiteData, t: Takedown): boolean {
  if (t.signal !== 'flop-announced') return true;
  return d.flags.has(t.subject) || d.groupOf.has(t.subject) || d.groups.some((g) => g.miners.includes(t.subject));
}

export function takedownsPage(d: SiteData): string {
  const root = '';
  const rows = [...d.takedowns]
    .sort((x, y) => y.actedAt - x.actedAt || (x.subject < y.subject ? -1 : 1))
    .map((t) => {
      const flagged = wasFlagged(d, t);
      // A sponsorship ending may be routine, so it is not FLOP acting and has no days to act.
      const days = flagged && t.signal !== 'sponsor-lost' && t.actedAt >= t.flaggedSince ? ((t.actedAt - t.flaggedSince) / DAY_MS).toFixed(1) : '–';
      const subject = d.groupOf.has(t.subject) ? a(groupHref(root, t.subject), t.subject, 'mono') : who(d, root, t.subject);
      const detail = t.source === undefined ? esc(t.detail) : `${esc(t.detail)} (${a(t.source, 'announcement')})`;
      return [subject, esc(t.kind), flagged ? mono(utc(t.flaggedSince)) : '<span class="muted">–</span>', mono(utc(t.actedAt)), esc(SIGNAL[t.signal] ?? t.signal), detail, days];
    });
  const body = `<section aria-labelledby="td-h" class="intro">
  <h1 id="td-h">Takedowns</h1>
  <p class="lede">Flagged wallets and miners that FLOP has acted on: vouchers drained, an agent's identity revoked or its voucher account frozen, a miner slashed or blacklisted, or an exclusion FLOP announced. A miner's sponsorship ending is listed too, but it may be routine, so it is not counted as FLOP acting.</p>
</section>

${counterCards(d, root)}

<section aria-labelledby="list-h" class="section">
  <h2 id="list-h">Every takedown</h2>
  ${table(['Subject', 'Kind', 'Flagged since', 'Acted at', 'Signal', 'Detail', 'Days to act'], rows, { numeric: [6] })}
  <p class="small muted">Days to act counts from when the tracker first flagged the subject. It is left blank when the tracker had not flagged the subject, or flagged it only after FLOP acted, and for a sponsorship ending, which is not FLOP acting.</p>
</section>`;
  return page({ title: 'Takedowns', root, name: 'takedowns', lastSuccess: d.meta?.lastSuccess, staleAfterHours: d.rules.staleAfterHours, body });
}
