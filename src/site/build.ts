/**
 * `npm run build-site`: turn `data/` into the static site in `_site/` for GitHub Pages. The site is a function of
 * `data/` (and of the rules, for the method page) only: it reads no clock and no network.
 *
 *   npm run build-site [-- --data <dir> --out <dir>]
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { FlagRecord } from '../analysis/flags.ts';
import type { Group } from '../analysis/groups.ts';
import type { Takedown } from '../analysis/takedowns.ts';
import { loadRules } from '../config.ts';
import { readState, type Hub, type Json, type Meta } from '../state/store.ts';
import type { Address, Holder, Rules } from '../types.ts';
import { groupPage } from './pages/group.ts';
import { homePage } from './pages/home.ts';
import { lookupPage } from './pages/lookup.ts';
import { methodPage } from './pages/method.ts';
import { takedownsPage } from './pages/takedowns.ts';
import { walletPage } from './pages/wallet.ts';

/** Everything the pages are made from. */
export interface SiteData {
  rules: Rules;
  meta: Meta | undefined;
  /** Highest vouchers first. */
  holders: Holder[];
  rank: Map<Address, number>;
  vouchers: Map<Address, bigint>;
  flags: Map<Address, FlagRecord>;
  groups: Group[];
  groupOf: Map<string, Group>;
  /** `groups/<id>.json`, as written. */
  groupLoops: Map<string, Json>;
  wallets: Map<Address, Json>;
  takedowns: Takedown[];
  hubs: Hub[];
  /** The addresses that have a wallet page. */
  walletPages: Set<Address>;
}

/** Characters an address or group id may have to become a file name; anything else gets no page. */
const SAFE_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{1,64}$/;
const SAFE_GROUP = /^[A-Za-z0-9_-]{1,64}$/;
/** Words no page may use, whatever the data says. */
const BANNED = /cheat|fraud|scam/i;
/**
 * Addresses and hashes, which are not words: anyone can grind an address that spells one of the words above, and a
 * flagged party must not be able to stop the site that way. Whole addresses (40 or more base58 characters), addresses
 * shortened to a prefix and "…" (an address starts with a digit, a word never does), and 0x-hex.
 */
const NOT_WORDS = /[1-9A-HJ-NP-Za-km-z]{40,}|[1-9][1-9A-HJ-NP-Za-km-z]{3,}…|0x[0-9a-fA-F]+/g;
/** The data files the browser reads: the leaderboard, the lookup and the estimate. */
const BROWSER_DATA = ['meta.json', 'holders.json', 'flags.json', 'groups.json'];
const FONTS: [pkg: string, files: string[]][] = [
  ['@fontsource/ibm-plex-sans', ['ibm-plex-sans-latin-400-normal.woff2', 'ibm-plex-sans-latin-500-normal.woff2', 'ibm-plex-sans-latin-600-normal.woff2']],
  ['@fontsource/ibm-plex-mono', ['ibm-plex-mono-latin-400-normal.woff2', 'ibm-plex-mono-latin-500-normal.woff2']],
];

const ASSETS = fileURLToPath(new URL('../../site-assets/', import.meta.url));
const require = createRequire(import.meta.url);

function siteData(dataDir: string, rules: Rules): SiteData {
  const state = readState(dataDir);
  const holders = [...state.holders].sort((x, y) => (x.vouchers > y.vouchers ? -1 : x.vouchers < y.vouchers ? 1 : 0));
  const rank = new Map(holders.map((h, i) => [h.address, i + 1]));
  const vouchers = new Map(holders.map((h) => [h.address, h.vouchers]));
  const walletPages = new Set([...state.flags.keys(), ...state.wallets.keys()].filter((a) => SAFE_ADDRESS.test(a)));
  return {
    rules,
    meta: state.meta,
    holders,
    rank,
    vouchers,
    flags: state.flags,
    groups: state.groups,
    groupOf: new Map(state.groups.map((g) => [g.id, g])),
    groupLoops: state.groupLoops,
    wallets: state.wallets,
    takedowns: state.takedowns,
    hubs: state.hubs,
    walletPages,
  };
}

/** The repository's root folder: the one that holds site-assets/. */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Whether `inner` is `outer` or inside it, after both are resolved. */
function within(inner: string, outer: string): boolean {
  const path = relative(resolve(outer), resolve(inner));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

/**
 * Throw unless `outDir` is safe to replace: `buildSite` removes it whole. It must not be the working folder `cwd`, the
 * repository `repoRoot`, or any folder that holds either of them, and it must not be `dataDir`, inside it, or hold it.
 */
export function assertSafeOutDir(outDir: string, dataDir: string, cwd = process.cwd(), repoRoot = REPO_ROOT): void {
  const out = resolve(cwd, outDir);
  const data = resolve(cwd, dataDir);
  const why =
    within(cwd, out) ? 'is the working folder or holds it'
    : within(repoRoot, out) ? 'is the repository or holds it'
    : within(out, data) ? 'is the data folder or inside it'
    : within(data, out) ? 'holds the data folder'
    : undefined;
  if (why !== undefined) throw new Error(`The output folder ${out} ${why}, and the build replaces it whole, so nothing was built. Pass another --out.`);
}

/**
 * Build the site from `dataDir` into `outDir`, replacing whatever `outDir` held. Every file is made in memory first and
 * checked: if any would show a banned word (outside addresses and hashes), it throws and leaves `outDir` as it was, so
 * the last good site stays up. A takedown's detail is the only text that does not come from this code, the rules or
 * the analysis, and an owner can fix it in decisions/takedowns.yaml. An `outDir` that `assertSafeOutDir` refuses
 * throws before anything is read or written.
 */
export function buildSite(dataDir = 'data', outDir = '_site', rules: Rules): void {
  assertSafeOutDir(outDir, dataDir);
  const data = siteData(dataDir, rules);
  const text = new Map<string, string>();
  const binary = new Map<string, string>();

  text.set('index.html', homePage(data));
  text.set('takedowns.html', takedownsPage(data));
  text.set('method.html', methodPage(data));
  text.set('lookup.html', lookupPage(data));
  for (const address of data.walletPages) text.set(`wallet/${address}.html`, walletPage(data, address));
  for (const group of data.groups) if (SAFE_GROUP.test(group.id)) text.set(`group/${group.id}.html`, groupPage(data, group));
  for (const asset of ['app.js', 'style.css']) text.set(asset, readFileSync(join(ASSETS, asset), 'utf8'));
  for (const [pkg, files] of FONTS) {
    for (const file of files) binary.set(`fonts/${file}`, require.resolve(`${pkg}/files/${file}`));
    text.set(`fonts/OFL-${pkg.split('/')[1]}.txt`, readFileSync(require.resolve(`${pkg}/LICENSE`), 'utf8'));
  }
  for (const name of BROWSER_DATA) {
    const from = join(dataDir, name);
    if (existsSync(from)) text.set(`data/${name}`, readFileSync(from, 'utf8'));
  }

  const banned = [...text].filter(([, content]) => BANNED.test(content.replace(NOT_WORDS, ' '))).map(([path]) => path);
  if (banned.length > 0) {
    throw new Error(`The site would show a banned word, so it was not built and ${outDir} is unchanged. Fix the data in: ${banned.join(', ')}`);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, 'data'), { recursive: true });
  const place = (path: string): string => {
    const full = join(outDir, path);
    mkdirSync(dirname(full), { recursive: true });
    return full;
  };
  for (const [path, content] of text) writeFileSync(place(path), content);
  for (const [path, from] of binary) copyFileSync(from, place(path));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { data: { type: 'string', default: 'data' }, out: { type: 'string', default: '_site' } } });
    buildSite(values.data, values.out, loadRules());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
