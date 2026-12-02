/**
 * `npm run build-site`: turn `data/` into the static site in `_site/` for GitHub Pages. The site is a function of
 * `data/` (and of the rules, for the method page) only: it reads no clock and no network.
 *
 *   npm run build-site [-- --data <dir> --out <dir>]
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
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
/** Addresses and hashes, which are not words: a base58 address may spell one of the words above by chance. */
const NOT_WORDS = /[1-9A-HJ-NP-Za-km-z]{40,}|0x[0-9a-fA-F]+/g;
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

function write(outDir: string, path: string, text: string): void {
  const full = join(outDir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

function textFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.endsWith('.woff2'))
    .map((e) => join(e.parentPath, e.name));
}

/**
 * Build the site from `dataDir` into `outDir`, replacing whatever `outDir` held. Throws, and leaves no site, if any
 * file would show a banned word (a takedown's detail is the only text that does not come from this code or the
 * rules, and an owner can fix it in decisions/takedowns.yaml).
 */
export function buildSite(dataDir = 'data', outDir = '_site', rules: Rules): void {
  const data = siteData(dataDir, rules);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  write(outDir, 'index.html', homePage(data));
  write(outDir, 'takedowns.html', takedownsPage(data));
  write(outDir, 'method.html', methodPage(data));
  write(outDir, 'lookup.html', lookupPage(data));
  for (const address of data.walletPages) write(outDir, `wallet/${address}.html`, walletPage(data, address));
  for (const group of data.groups) if (SAFE_GROUP.test(group.id)) write(outDir, `group/${group.id}.html`, groupPage(data, group));

  for (const asset of ['app.js', 'style.css']) copyFileSync(join(ASSETS, asset), join(outDir, asset));
  mkdirSync(join(outDir, 'fonts'), { recursive: true });
  for (const [pkg, files] of FONTS) {
    for (const file of files) copyFileSync(require.resolve(`${pkg}/files/${file}`), join(outDir, 'fonts', file));
    copyFileSync(require.resolve(`${pkg}/LICENSE`), join(outDir, 'fonts', `OFL-${pkg.split('/')[1]}.txt`));
  }
  mkdirSync(join(outDir, 'data'), { recursive: true });
  for (const name of BROWSER_DATA) {
    const from = join(dataDir, name);
    if (existsSync(from)) copyFileSync(from, join(outDir, 'data', name));
  }

  const banned = textFiles(outDir).filter((path) => BANNED.test(readFileSync(path, 'utf8').replace(NOT_WORDS, ' ')));
  if (banned.length > 0) {
    rmSync(outDir, { recursive: true, force: true });
    throw new Error(`The site would show a banned word, so it was not built. Fix the data in: ${banned.map((p) => p.slice(outDir.length + 1)).join(', ')}`);
  }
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
