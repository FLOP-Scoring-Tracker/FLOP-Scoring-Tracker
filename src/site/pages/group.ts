import type { Group } from '../../analysis/groups.ts';
import { flopAmount } from '../../format.ts';
import type { SiteData } from '../build.ts';
import { GROUP_HEURISTIC, GROUP_RULE, accountLink, esc, mono, page, pill, table, utc } from '../html.ts';
import { groupLoops, loopsSection, transfersTable, who } from './wallet.ts';

export function groupPage(d: SiteData, group: Group): string {
  const root = '../';
  const combined = group.agents.reduce((sum, m) => sum + (d.vouchers.get(m) ?? 0n), 0n);
  const members = [...group.agents]
    .sort((x, y) => {
      const vx = d.vouchers.get(x) ?? 0n;
      const vy = d.vouchers.get(y) ?? 0n;
      return vx > vy ? -1 : vx < vy ? 1 : x < y ? -1 : 1;
    })
    .map((m) => {
      const record = d.flags.get(m);
      const colour = record?.colour ?? 'none';
      const since = record?.since ?? null;
      return [
        who(d, root, m),
        mono(flopAmount(d.vouchers.get(m) ?? 0n)),
        `${pill(colour, record?.linked !== undefined)}${record?.viaGroup === true ? ' <span class="via">via group</span>' : ''}`,
        since === null ? '<span class="muted">–</span>' : mono(utc(since)),
      ];
    });
  // Flagged: amber or red, its own or through the group. A group with neither is still listed, with no flag.
  const flagged = group.agents.some((m) => {
    const colour = d.flags.get(m)?.colour;
    return colour === 'amber' || colour === 'red';
  });
  const miners = group.miners.length === 0 ? '<p class="muted">None.</p>' : `<ul class="plain">${group.miners.map((m) => `<li>${accountLink(m)}</li>`).join('')}</ul>`;

  const body = `<nav aria-label="Breadcrumb" class="crumbs"><a href="${root}index.html">Leaderboard</a> <span aria-hidden="true">/</span> <span>Group</span></nav>

<section aria-labelledby="grp-h" class="intro">
  <p class="muted small">Group of linked wallets</p>
  <h1 id="grp-h" class="mono">${esc(group.id)}</h1>
  <p class="lede">Wallets linked by the transfers below. ${esc(GROUP_HEURISTIC)} Grouping is worked out from the transfers, so the transfers are listed.</p>
  ${flagged ? '' : '<p class="strong">No member of this group is flagged.</p>'}
  <dl class="facts">
    <div><dt>Members</dt><dd class="mono">${group.agents.length}</dd></div>
    <div><dt>Vouchers combined</dt><dd class="mono">${esc(flopAmount(combined))}</dd></div>
    <div><dt>Miners on its loops</dt><dd class="mono">${group.miners.length}</dd></div>
  </dl>
  <p class="small muted">${esc(GROUP_RULE)}</p>
</section>

<section aria-labelledby="mem-h" class="section">
  <h2 id="mem-h">Members</h2>
  ${table(['Address', 'Vouchers', 'Flag', 'Flagged since'], members, { numeric: [1] })}
</section>

<section aria-labelledby="min-h" class="section">
  <h2 id="min-h">Miners</h2>
  ${miners}
</section>

<section aria-labelledby="link-h" class="section">
  <h2 id="link-h">Linking transfers</h2>
  <p class="lede">The transfers that put these wallets together: direct ones between members, and those through one go-between.</p>
  ${transfersTable(d, root, group.links.map((t) => ({ ...t })))}
</section>

${loopsSection(d, root, groupLoops(d, group.id), {})}`;
  return page({ title: `Group ${group.id}`, root, name: 'group', lastSuccess: d.meta?.lastSuccess, staleAfterHours: d.rules.staleAfterHours, body });
}
