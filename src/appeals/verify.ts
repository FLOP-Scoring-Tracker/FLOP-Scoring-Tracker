/**
 * Appeal verification. An appeal is a public GitHub issue made from `.github/ISSUE_TEMPLATE/appeal.yml`. The author
 * proves they hold the flagged wallet by signing one fixed message with its key (`appealMessage`), and `verifyAppeal`
 * checks the signature. Nothing here needs a secret, and the issue text only ever reaches this code as data.
 */
import { fileURLToPath } from 'node:url';
import { signatureVerify } from '@polkadot/util-crypto';
import { loadRules } from '../config.ts';
import type { Address } from '../types.ts';
import { normaliseAddress } from '../units.ts';

/** The repository's name: the first words of the message to sign. */
export const APPEAL_REPO = 'flop-scoring-tracker.github.io';

/** An issue body above this many bytes is not read at all. */
export const MAX_BODY_BYTES = 64 * 1024;

/** The stand-ins the template, the README and the site show where the author's own values go in the message. */
export const ADDRESS_PLACEHOLDER = '<your wallet address>';
export const USER_PLACEHOLDER = '<your GitHub username>';

const RULES_PATH = fileURLToPath(new URL('../../config/rules.yaml', import.meta.url));
let rulesGenesis: string | undefined;

/** The genesis hash in config/rules.yaml, read once. */
function genesisFromRules(): string {
  rulesGenesis ??= loadRules(RULES_PATH).genesis;
  return rulesGenesis;
}

/**
 * The text a wallet's owner signs: `<REPO> appeal|<genesis>|<address>|<githubUser>`. It names the chain, the wallet
 * and the GitHub account that opens the issue, so a signature cannot be reused for another wallet or by another
 * person. `genesis` is the one in config/rules.yaml unless given. This only formats; `verifyAppeal` checks the values.
 */
export function appealMessage(address: Address, githubUser: string, genesis: string = genesisFromRules()): string {
  return `${APPEAL_REPO} appeal|${genesis}|${address}|${githubUser}`;
}

export type AppealCheck = { ok: true; address: Address } | { ok: false; reason: string };

/** The reasons an appeal can fail verification. They are the only text a comment about a failure may use. */
export const REASONS = {
  tooLarge: 'issue is larger than 64 KB',
  badUser: 'GitHub user name is not valid',
  noAddress: 'wallet address is missing',
  badAddress: 'wallet address is not a valid address',
  noSignature: 'signature is missing',
  badSignature: 'signature is not a valid signature (expected 0x followed by 128 to 132 hex digits)',
  mismatch: 'signature does not match address',
  noExplanation: 'explanation is missing',
} as const;

/** GitHub logins are letters, digits and hyphens (and underscores for managed accounts). `|` or a space would change the message. */
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NO_RESPONSE = '_No response_';
const SIGNATURE_BYTES = { min: 64, max: 66 } as const;

/** Whether `login` can be put in the message to sign. */
export function isGithubLogin(login: unknown): login is string {
  return typeof login === 'string' && GITHUB_LOGIN.test(login);
}

function tooLarge(issueBody: string): boolean {
  return Buffer.byteLength(issueBody, 'utf8') > MAX_BODY_BYTES;
}

/**
 * The sections of an issue-form body, by heading (`### Wallet address`, then its text). A heading seen twice keeps its
 * first section, so text written under "Explanation" cannot stand in for a field above it.
 */
function sectionsOf(issueBody: string): Map<string, string> {
  const sections = new Map<string, string>();
  let heading: string | undefined;
  let lines: string[] = [];
  const close = (): void => {
    if (heading !== undefined && !sections.has(heading)) sections.set(heading, lines.join('\n').trim());
  };
  for (const line of issueBody.replace(/\r\n?/g, '\n').split('\n')) {
    const match = /^### +(.+?) *$/.exec(line);
    if (match === null) {
      lines.push(line);
      continue;
    }
    close();
    heading = match[1];
    lines = [];
  }
  close();
  return sections;
}

/** A field's text, or undefined when it is empty or GitHub's "no response" placeholder. */
function field(sections: Map<string, string>, name: string): string | undefined {
  const value = sections.get(name);
  return value === undefined || value === '' || value === NO_RESPONSE ? undefined : value;
}

/** A pasted value without the blanks, backticks and quotes around it. */
const unwrapped = (text: string): string => text.replace(/^[\s`'"]+|[\s`'"]+$/g, '');

/** The signature as `0x` hex of 64 to 66 bytes, or undefined. Blanks inside it are dropped, as a wrapped paste has them. */
function readSignature(text: string): string | undefined {
  let hex = unwrapped(text.replace(/\s+/g, ''));
  if (/^0x/i.test(hex)) hex = hex.slice(2);
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return undefined;
  const bytes = hex.length / 2;
  return bytes < SIGNATURE_BYTES.min || bytes > SIGNATURE_BYTES.max ? undefined : `0x${hex}`;
}

/** The wallet address of an appeal form in the canonical `5...` form, or undefined when it is missing or not valid. */
export function appealAddress(issueBody: string): Address | undefined {
  if (tooLarge(issueBody)) return undefined;
  const text = field(sectionsOf(issueBody), 'Wallet address');
  return text === undefined ? undefined : normaliseAddress(unwrapped(text));
}

/**
 * Check an appeal issue. `issueBody` is the issue-form text and `githubUser` the login of the account that opened the
 * issue. The "Signature" field must hold a signature by the "Wallet address" key (sr25519, ed25519 or ecdsa) over
 * `appealMessage`, with or without the `<Bytes>…</Bytes>` wrapping the polkadot.js extension adds; `signatureVerify`
 * tries both. An appeal also needs a non-empty "Explanation". The reason for a failure is one of `REASONS`, never
 * text from the issue. It does not throw.
 */
export function verifyAppeal(issueBody: string, githubUser: string, genesis?: string): AppealCheck {
  if (tooLarge(issueBody)) return { ok: false, reason: REASONS.tooLarge };
  if (!isGithubLogin(githubUser)) return { ok: false, reason: REASONS.badUser };

  const sections = sectionsOf(issueBody);
  const addressText = field(sections, 'Wallet address');
  if (addressText === undefined) return { ok: false, reason: REASONS.noAddress };
  const address = normaliseAddress(unwrapped(addressText));
  if (address === undefined) return { ok: false, reason: REASONS.badAddress };

  const signatureText = field(sections, 'Signature');
  if (signatureText === undefined) return { ok: false, reason: REASONS.noSignature };
  const signature = readSignature(signatureText);
  if (signature === undefined) return { ok: false, reason: REASONS.badSignature };

  try {
    const result = signatureVerify(appealMessage(address, githubUser, genesis), signature, address);
    if (!result.isValid || (result.crypto !== 'sr25519' && result.crypto !== 'ed25519' && result.crypto !== 'ecdsa')) {
      return { ok: false, reason: REASONS.mismatch };
    }
  } catch {
    return { ok: false, reason: REASONS.mismatch };
  }

  if (field(sections, 'Explanation') === undefined) return { ok: false, reason: REASONS.noExplanation };
  return { ok: true, address };
}
