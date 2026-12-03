/**
 * The pieces every page shares: escaping, links, flag pills, the page frame. Every value that comes from data is put
 * into HTML through `esc` (text and attributes) and, in a link, through `encodeURIComponent` first.
 */
import type { Colour } from '../types.ts';

/** HTML-escape `s` for text and for a quoted attribute value. */
export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The explorer's web pages (its JSON API is `rules.explorer`). */
export const EXPLORER = 'https://testnet.flopscan.io';
export const RULES_URL = 'https://flop.finance/testnet/';
export const REPOSITORY = 'https://github.com/FLOP-Scoring-Tracker/flop-scoring-tracker.github.io';
/** The appeal issue form (`.github/ISSUE_TEMPLATE/appeal.yml`). */
export const APPEAL_FORM_URL = `${REPOSITORY}/issues/new?template=appeal.yml`;

/** The stale banner when no run has succeeded yet: the same text as `staleMessage` in site-assets/app.js. */
export const NO_UPDATE_YET = 'Data may be out of date: there has been no successful update yet.';

export const INDEPENDENT = 'Independent community project, not affiliated with or endorsed by FLOP.';

/** The fixed wording of each flag. */
export const WORDING: Record<Exclude<Colour, 'none'>, string> = {
  red: 'Likely acting against FLOP testnet scoring rules',
  amber: "Holds more vouchers than the faucet allows. Here's where the extra FLOP came from.",
  grey: 'Above the estimate, covered by its own faucet grants and starting balance.',
};

/** What a group is: linked wallets treated as one participant. The link is worked out from transfers, so it is a heuristic. */
export const GROUP_HEURISTIC =
  "This tracker treats linked wallets as one participant, following FLOP's common-control rule; the link is a heuristic, not proof of common control.";

export const GROUP_RULE =
  "Members below the estimate take the group's flag if they sent FLOP into the group, or received FLOP from it and spent it on inference. Members that received FLOP but have not spent it are marked linked, not flagged.";

export const accountUrl = (address: string): string => `${EXPLORER}/account/${encodeURIComponent(address)}`;
/** A transfer id is the transaction hash, or `${hash}#${pos}` for a transfer inside a batch: the link takes the hash. */
export const txUrl = (id: string): string => `${EXPLORER}/transactions/${encodeURIComponent(id.split('#')[0] ?? id)}`;
export const blockUrl = (block: number): string => `${EXPLORER}/blocks/${block}`;
export const walletHref = (root: string, address: string): string => `${root}wallet/${encodeURIComponent(address)}.html`;
export const groupHref = (root: string, id: string): string => `${root}group/${encodeURIComponent(id)}.html`;

/** A link, with `href` and the text escaped. */
export function a(href: string, text: string, cls?: string): string {
  return `<a href="${esc(href)}"${cls === undefined ? '' : ` class="${cls}"`}>${esc(text)}</a>`;
}

/** Text in the monospace face, escaped. */
export const mono = (text: string): string => `<span class="mono">${esc(text)}</span>`;

/** An epoch-ms time as UTC, to the second: 2026-12-01T12:00:00Z. */
/** The update workflow's schedule: on the hour, every 6th hour, UTC (the cron line in `.github/workflows/update.yml`). */
export const REFRESH_EVERY_HOURS = 6;
export const REFRESH_MINUTE = 0;

/** The first scheduled refresh strictly after `after` (ms). GitHub may start a scheduled run some minutes late. */
export function nextRefresh(after: number): number {
  const d = new Date(after);
  let slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.floor(d.getUTCHours() / REFRESH_EVERY_HOURS) * REFRESH_EVERY_HOURS, REFRESH_MINUTE);
  while (slot <= after) slot += REFRESH_EVERY_HOURS * 3_600_000;
  return slot;
}

export function utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** An address as a link to its explorer page. */
export const accountLink = (address: string): string => a(accountUrl(address), address, 'mono');

/** A transfer as a link to its transaction on the explorer. */
export const txLink = (id: string): string => a(txUrl(id), id.length > 20 ? `${id.slice(0, 10)}…${id.slice(-8)}` : id, 'mono tx');

const MARKERS: Record<string, string> = {
  red: '<svg class="marker" aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M5 0.5L9.5 5L5 9.5L0.5 5Z"/></svg>',
  amber: '<svg class="marker" aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M5 1L9.5 9H0.5Z"/></svg>',
  grey: '<svg class="marker" aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3.75"/></svg>',
  linked:
    '<svg class="marker" aria-hidden="true" width="12" height="12" viewBox="0 0 16 16"><path d="M6.5 9.5l3-3"/><path d="M7 4.5l1.2-1.2a2.8 2.8 0 014 4L11 8.5"/><path d="M9 11.5l-1.2 1.2a2.8 2.8 0 01-4-4L5 7.5"/></svg>',
};

const LABEL: Record<Colour, string> = { red: 'Red', amber: 'Amber', grey: 'Grey', none: 'Not flagged' };

/** The small marker of a colour (for counters and filter buttons). */
export function marker(colour: 'red' | 'amber' | 'grey'): string {
  return `<span class="mark mark-${colour}">${MARKERS[colour]}</span>`;
}

/** A flag pill: solid red or amber, outlined grey, plain text for none, dashed for linked. */
export function pill(colour: Colour, linked = false): string {
  if (colour !== 'red' && colour !== 'amber' && colour !== 'grey') return linked ? `<span class="pill pill-linked">${MARKERS.linked}Linked</span>` : `<span class="muted">${LABEL.none}</span>`;
  return `<span class="pill pill-${colour}">${MARKERS[colour]}${LABEL[colour]}</span>`;
}

/** A table, scrolling sideways inside its box on a narrow screen. `head` cells are text, `rows` cells are HTML. */
export function table(head: string[], rows: string[][], opts: { caption?: string; numeric?: number[]; cls?: string } = {}): string {
  const numeric = new Set(opts.numeric ?? []);
  const th = head.map((h, i) => `<th scope="col"${numeric.has(i) ? ' class="num"' : ''}>${esc(h)}</th>`).join('');
  const body =
    rows.length === 0
      ? `<tr><td colspan="${head.length}" class="muted">None.</td></tr>`
      : rows.map((r) => `<tr>${r.map((cell, i) => `<td${numeric.has(i) ? ' class="num"' : ''}>${cell}</td>`).join('')}</tr>`).join('\n');
  const caption = opts.caption === undefined ? '' : `<caption>${esc(opts.caption)}</caption>`;
  return `<div class="table-box"><table${opts.cls === undefined ? '' : ` class="${opts.cls}"`}>${caption}<thead><tr>${th}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

export type PageName = 'home' | 'wallet' | 'group' | 'takedowns' | 'method' | 'lookup';

export interface PageInput {
  title: string;
  /** "" for a page at the top, "../" for one in wallet/ or group/. */
  root: string;
  name: PageName;
  /** `meta.lastSuccess`, if any run has succeeded. */
  lastSuccess: number | undefined;
  staleAfterHours: number;
  body: string;
}

const NAV: [PageName, string, string][] = [
  ['home', 'index.html', 'Leaderboard'],
  ['takedowns', 'takedowns.html', 'Takedowns'],
  ['method', 'method.html', 'Method'],
  ['lookup', 'lookup.html', 'Lookup'],
];

/** A whole page: header with the nav and the last-updated time, the stale banner, `body`, and the footer. */
export function page(p: PageInput): string {
  const nav = NAV.map(([name, href, text]) => `<a href="${p.root}${href}"${name === p.name ? ' aria-current="page"' : ''}>${text}</a>`).join('\n          ');
  const updated = p.lastSuccess === undefined ? 'never' : `${utc(p.lastSuccess)}`;
  const lastSuccess = p.lastSuccess === undefined ? '' : String(p.lastSuccess);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)} · FLOP Scoring Tracker</title>
<link rel="stylesheet" href="${p.root}style.css">
<script type="module" src="${p.root}app.js"></script>
</head>
<body data-page="${p.name}" data-root="${p.root}" data-last-success="${lastSuccess}" data-stale-after-hours="${p.staleAfterHours}">
<header class="site-header">
  <div class="wrap header-row">
    <div class="brand-row">
      <a class="brand" href="${p.root}index.html">FLOP Scoring Tracker</a>
      <nav aria-label="Main" class="nav">
          ${nav}
      </nav>
    </div>
    <p class="updated">Data last refreshed <span class="mono strong">${esc(updated)}</span><br>Next refresh about <span id="next-refresh" class="mono strong">${p.lastSuccess === undefined ? 'soon' : esc(utc(nextRefresh(p.lastSuccess)))}</span> <span class="muted">(every ${REFRESH_EVERY_HOURS} hours)</span></p>
  </div>
</header>
<div class="wrap">
  ${p.lastSuccess === undefined ? `<div id="stale-banner" class="stale" role="status">${esc(NO_UPDATE_YET)}</div>` : '<div id="stale-banner" class="stale" role="status" hidden></div>'}
</div>
<main class="wrap">
${p.body}
</main>
<footer class="site-footer">
  <div class="wrap footer-row">
    <div>
      <p>${esc(INDEPENDENT)}</p>
      <p>Chain data from the FLOP testnet. Transfers link to <a href="${EXPLORER}">testnet.flopscan.io</a>.</p>
    </div>
    <nav aria-label="Footer" class="nav">
      <a href="${p.root}method.html">Method</a>
      <a href="${p.root}takedowns.html">Takedowns</a>
      <a href="${p.root}lookup.html">Lookup</a>
      <a href="${REPOSITORY}">Source code</a>
    </nav>
  </div>
</footer>
</body>
</html>
`;
}
