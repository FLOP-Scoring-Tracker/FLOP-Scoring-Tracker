import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import type { KeyringPair } from '@polkadot/keyring/types';
import { u8aToHex, u8aWrapBytes } from '@polkadot/util';
import { cryptoWaitReady, encodeAddress } from '@polkadot/util-crypto';
import { parse } from 'yaml';
import { judgeIssueEvent, runVerifyIssue } from '../../src/appeals/verify-issue.ts';
import { loadAppealDecisions } from '../../src/appeals/decisions.ts';
import { pendingAppealComments, readPostedAppeals, writePostedAppeals } from '../../src/appeals/post.ts';
import { APPEAL_REPO, MAX_BODY_BYTES, appealAddress, appealMessage, verifyAppeal } from '../../src/appeals/verify.ts';
import type { AppealDecision } from '../../src/types.ts';
import { rules as loadTestRules } from '../helpers/world.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GENESIS = loadTestRules().genesis;
const USER = 'octocat';

await cryptoWaitReady();
/** Test keys: derived from public test phrases, never used for anything else. */
const pairOf = (type: 'sr25519' | 'ed25519' | 'ecdsa', uri: string): KeyringPair => new Keyring({ type, ss58Format: 42 }).addFromUri(uri);
const sr = pairOf('sr25519', '//AppealTestOne');
const other = pairOf('sr25519', '//AppealTestTwo');
const ed = pairOf('ed25519', '//AppealTestThree');
const ecdsa = pairOf('ecdsa', '//AppealTestFour');

const sign = (pair: KeyringPair, message: string): string => u8aToHex(pair.sign(message));
const signWrapped = (pair: KeyringPair, message: string): string => u8aToHex(pair.sign(u8aWrapBytes(message)));

/** An issue body as GitHub writes one from `.github/ISSUE_TEMPLATE/appeal.yml`. */
function body(fields: { address?: string; signature?: string; explanation?: string; evidence?: string } = {}): string {
  const sections: string[] = [];
  if (fields.address !== undefined) sections.push(`### Wallet address\n\n${fields.address}`);
  if (fields.signature !== undefined) sections.push(`### Signature\n\n${fields.signature}`);
  if (fields.explanation !== undefined) sections.push(`### Explanation\n\n${fields.explanation}`);
  if (fields.evidence !== undefined) sections.push(`### Evidence links\n\n${fields.evidence}`);
  return sections.join('\n\n');
}

const EXPLANATION = 'The extra FLOP came from my own faucet grants on a second device.';

function signedBody(pair: KeyringPair, user = USER, extra: { signature?: string; explanation?: string; address?: string } = {}): string {
  return body({
    address: extra.address ?? pair.address,
    signature: extra.signature ?? sign(pair, appealMessage(pair.address, user, GENESIS)),
    explanation: extra.explanation ?? EXPLANATION,
    evidence: 'https://example.org/proof',
  });
}

describe('appealMessage', () => {
  it('is exactly "<repo> appeal|<genesis>|<address>|<github user>"', () => {
    assert.equal(APPEAL_REPO, 'flop-scoring-tracker.github.io');
    assert.equal(appealMessage(sr.address, USER, GENESIS), `flop-scoring-tracker.github.io appeal|${GENESIS}|${sr.address}|${USER}`);
  });

  it('takes the genesis from config/rules.yaml when none is given', () => {
    assert.equal(appealMessage(sr.address, USER), appealMessage(sr.address, USER, GENESIS));
    assert.ok(appealMessage(sr.address, USER).includes(`|${GENESIS}|`));
  });
});

describe('verifyAppeal', () => {
  it('accepts a sr25519 signature over the message', () => {
    assert.deepEqual(verifyAppeal(signedBody(sr), USER), { ok: true, address: sr.address });
  });

  it('accepts a signature wrapped in <Bytes>…</Bytes>, as the polkadot.js extension writes it', () => {
    const signature = signWrapped(sr, appealMessage(sr.address, USER, GENESIS));
    assert.deepEqual(verifyAppeal(signedBody(sr, USER, { signature }), USER), { ok: true, address: sr.address });
  });

  it('accepts ed25519 and ecdsa signatures', () => {
    assert.deepEqual(verifyAppeal(signedBody(ed), USER), { ok: true, address: ed.address });
    assert.deepEqual(verifyAppeal(signedBody(ecdsa), USER), { ok: true, address: ecdsa.address });
    const wrapped = signWrapped(ed, appealMessage(ed.address, USER, GENESIS));
    assert.deepEqual(verifyAppeal(signedBody(ed, USER, { signature: wrapped }), USER), { ok: true, address: ed.address });
  });

  it('accepts a signature written without the 0x, with spaces, or in backticks', () => {
    const hex = sign(sr, appealMessage(sr.address, USER, GENESIS));
    for (const signature of [hex.slice(2), `\`${hex}\``, `${hex.slice(0, 40)} ${hex.slice(40)}`, `${hex}\n`]) {
      assert.deepEqual(verifyAppeal(signedBody(sr, USER, { signature }), USER), { ok: true, address: sr.address }, signature);
    }
  });

  it('accepts an address in another SS58 prefix and returns it in the 5... form', () => {
    const polkadotForm = encodeAddress(sr.publicKey, 0);
    assert.notEqual(polkadotForm, sr.address);
    const result = verifyAppeal(signedBody(sr, USER, { address: polkadotForm }), USER);
    assert.deepEqual(result, { ok: true, address: sr.address });
  });

  it('accepts an address pasted in backticks or with blanks around it', () => {
    for (const address of [`\`${sr.address}\``, `  ${sr.address}  `, `"${sr.address}"`]) {
      assert.deepEqual(verifyAppeal(signedBody(sr, USER, { address }), USER), { ok: true, address: sr.address }, address);
    }
  });

  it('reads a body with Windows line endings and with the optional evidence field left empty', () => {
    const text = signedBody(sr).replaceAll('\n', '\r\n').replace('https://example.org/proof', '_No response_');
    assert.deepEqual(verifyAppeal(text, USER), { ok: true, address: sr.address });
  });

  it('fails a signature from another key with "signature does not match address"', () => {
    const forged = sign(other, appealMessage(sr.address, USER, GENESIS));
    assert.deepEqual(verifyAppeal(signedBody(sr, USER, { signature: forged }), USER), { ok: false, reason: 'signature does not match address' });
  });

  it('binds the message to the GitHub user who opened the issue', () => {
    const forUser = signedBody(sr, 'someone-else');
    assert.deepEqual(verifyAppeal(forUser, USER), { ok: false, reason: 'signature does not match address' });
    assert.deepEqual(verifyAppeal(forUser, 'someone-else'), { ok: true, address: sr.address });
  });

  it('binds the message to the address, so a signature for another wallet is no proof', () => {
    const forOther = sign(other, appealMessage(other.address, USER, GENESIS));
    assert.deepEqual(verifyAppeal(signedBody(sr, USER, { signature: forOther }), USER), { ok: false, reason: 'signature does not match address' });
  });

  it('binds the message to the chain, so a signature for another genesis fails', () => {
    const otherChain = sign(sr, appealMessage(sr.address, USER, `0x${'11'.repeat(32)}`));
    assert.deepEqual(verifyAppeal(signedBody(sr, USER, { signature: otherChain }), USER), { ok: false, reason: 'signature does not match address' });
  });

  it('fails a body with no Signature field', () => {
    const text = body({ address: sr.address, explanation: EXPLANATION });
    assert.deepEqual(verifyAppeal(text, USER), { ok: false, reason: 'signature is missing' });
  });

  it('fails a Signature field that is empty or "_No response_"', () => {
    for (const signature of ['', '   ', '_No response_']) {
      assert.deepEqual(verifyAppeal(signedBody(sr, USER, { signature }), USER), { ok: false, reason: 'signature is missing' }, JSON.stringify(signature));
    }
  });

  it('fails text that is not a signature, without throwing', () => {
    const bytes = (n: number): string => u8aToHex(new Uint8Array(n).fill(7));
    for (const signature of ['not a signature', '0xzz', bytes(30), bytes(63), bytes(67), '0x']) {
      const result = verifyAppeal(signedBody(sr, USER, { signature }), USER);
      assert.equal(result.ok, false, signature);
      assert.match((result as { reason: string }).reason, /^signature is not a valid signature/, signature);
    }
  });

  it('fails a body of 70 KB', () => {
    const big = signedBody(sr, USER, { explanation: `${EXPLANATION}\n${'x'.repeat(70 * 1024)}` });
    assert.ok(Buffer.byteLength(big) > 70 * 1024);
    assert.deepEqual(verifyAppeal(big, USER), { ok: false, reason: 'issue is larger than 64 KB' });
  });

  it('counts bytes, not characters, and allows exactly 64 KB', () => {
    assert.equal(MAX_BODY_BYTES, 64 * 1024);
    const fill = (n: number): string => 'é'.repeat(n);
    const at = (size: number): string => {
      const base = signedBody(sr);
      return base + 'a'.repeat(size - Buffer.byteLength(base));
    };
    assert.deepEqual(verifyAppeal(at(MAX_BODY_BYTES), USER), { ok: true, address: sr.address });
    assert.deepEqual(verifyAppeal(at(MAX_BODY_BYTES + 1), USER), { ok: false, reason: 'issue is larger than 64 KB' });
    const twoByte = signedBody(sr, USER, { explanation: fill(MAX_BODY_BYTES / 2 - 20) });
    assert.ok(twoByte.length < MAX_BODY_BYTES && Buffer.byteLength(twoByte) > MAX_BODY_BYTES);
    assert.deepEqual(verifyAppeal(twoByte, USER), { ok: false, reason: 'issue is larger than 64 KB' });
  });

  it('fails an invalid address', () => {
    const signature = sign(sr, appealMessage(sr.address, USER, GENESIS));
    const badChecksum = `${sr.address.slice(0, -1)}${sr.address.endsWith('a') ? 'b' : 'a'}`;
    for (const address of ['not-an-address', badChecksum, '0x1234', '5', '<script>alert(1)</script>']) {
      const result = verifyAppeal(signedBody(sr, USER, { address, signature }), USER);
      assert.deepEqual(result, { ok: false, reason: 'wallet address is not a valid address' }, address);
    }
  });

  it('fails a body with no wallet address, or an empty one', () => {
    const text = body({ signature: sign(sr, 'x'), explanation: EXPLANATION });
    assert.deepEqual(verifyAppeal(text, USER), { ok: false, reason: 'wallet address is missing' });
    assert.deepEqual(verifyAppeal(signedBody(sr, USER, { address: '_No response_' }), USER), { ok: false, reason: 'wallet address is missing' });
  });

  it('fails a body with no explanation', () => {
    const text = body({ address: sr.address, signature: sign(sr, appealMessage(sr.address, USER, GENESIS)) });
    assert.deepEqual(verifyAppeal(text, USER), { ok: false, reason: 'explanation is missing' });
    assert.deepEqual(verifyAppeal(signedBody(sr, USER, { explanation: '_No response_' }), USER), { ok: false, reason: 'explanation is missing' });
  });

  it('fails a body that is empty or not an issue form, and a GitHub user name that cannot be one', () => {
    assert.equal(verifyAppeal('', USER).ok, false);
    assert.equal(verifyAppeal('please unflag me', USER).ok, false);
    for (const user of ['', 'a|b', 'two words', 'new\nline', 'x'.repeat(200)]) {
      assert.deepEqual(verifyAppeal(signedBody(sr), user), { ok: false, reason: 'GitHub user name is not valid' }, JSON.stringify(user));
    }
  });

  it('uses the first Signature section, so text in the explanation cannot replace it', () => {
    const forged = sign(other, appealMessage(sr.address, USER, GENESIS));
    const explanation = `${EXPLANATION}\n\n### Signature\n\n${sign(sr, appealMessage(sr.address, USER, GENESIS))}`;
    const text = signedBody(sr, USER, { signature: forged, explanation });
    assert.deepEqual(verifyAppeal(text, USER), { ok: false, reason: 'signature does not match address' });
  });

  it('never throws, whatever the body holds', () => {
    for (const text of ['\u0000', '### Signature', '### Wallet address\n### Signature\n### Explanation', '\u{1F600}'.repeat(100), `### Signature\n\n0x${'ab'.repeat(64)}`]) {
      assert.doesNotThrow(() => verifyAppeal(text, USER));
    }
  });
});

describe('appealAddress', () => {
  it('returns the address of the form in the 5... form, or undefined when it is missing or not valid', () => {
    assert.equal(appealAddress(signedBody(sr)), sr.address);
    assert.equal(appealAddress(signedBody(sr, USER, { address: encodeAddress(sr.publicKey, 0) })), sr.address);
    assert.equal(appealAddress(signedBody(sr, USER, { address: 'nope' })), undefined);
    assert.equal(appealAddress('nothing here'), undefined);
  });
});

describe('judgeIssueEvent', () => {
  const event = (issueBody: string | null, login = USER) => ({ action: 'opened', issue: { number: 12, body: issueBody, user: { login }, labels: [{ name: 'appeal' }] } });

  it('is verified for a good signature, naming the address', () => {
    const verdict = judgeIssueEvent(event(signedBody(sr)), GENESIS);
    assert.equal(verdict.result, 'verified');
    assert.ok(verdict.comment.startsWith('<!-- appeal-verify -->'));
    assert.ok(verdict.comment.includes('verified'));
    assert.ok(verdict.comment.includes(sr.address));
  });

  it('is unverified for a failure, with the reason, the address and the exact message to sign', () => {
    const verdict = judgeIssueEvent(event(signedBody(sr, USER, { signature: sign(other, 'x') })), GENESIS);
    assert.equal(verdict.result, 'unverified');
    assert.ok(verdict.comment.startsWith('<!-- appeal-verify -->'));
    assert.ok(verdict.comment.includes('signature does not match address'));
    assert.ok(verdict.comment.includes(sr.address));
    assert.ok(verdict.comment.includes(appealMessage(sr.address, USER, GENESIS)));
  });

  it('never echoes what the author wrote: only the fixed reason and a valid address', () => {
    const trap = '<img src=x onerror=alert(1)> @everyone [click](https://example.org/x) ${{ secrets.TOKEN }}';
    for (const text of [
      body({ address: trap, signature: trap, explanation: trap }),
      body({ address: sr.address, signature: trap, explanation: trap }),
      signedBody(sr, USER, { explanation: trap }),
    ]) {
      const { comment } = judgeIssueEvent(event(text), GENESIS);
      for (const piece of ['<img', '@everyone', 'click', 'example.org', 'secrets', 'onerror']) assert.ok(!comment.includes(piece), piece);
    }
  });

  it('does not print a GitHub user name that cannot be one, and does not throw for a missing body or user', () => {
    const weird = judgeIssueEvent(event(signedBody(sr), 'bad|name <b>'), GENESIS);
    assert.equal(weird.result, 'unverified');
    assert.ok(!weird.comment.includes('bad|name'));
    assert.equal(judgeIssueEvent(event(null), GENESIS).result, 'unverified');
    assert.equal(judgeIssueEvent({}, GENESIS).result, 'unverified');
    assert.equal(judgeIssueEvent(null, GENESIS).result, 'unverified');
    assert.equal(judgeIssueEvent({ issue: { body: signedBody(sr), user: 'octocat' } }, GENESIS).result, 'unverified');
  });

  it('uses the author of the issue, not whoever edited it', () => {
    const edited = { action: 'edited', sender: { login: 'a-maintainer' }, issue: { number: 3, body: signedBody(sr), user: { login: USER } } };
    assert.equal(judgeIssueEvent(edited, GENESIS).result, 'verified');
  });
});

describe('runVerifyIssue', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'appeals-run-'));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the event file, writes the comment file and appends the result to the output file', () => {
    const eventPath = join(dir, 'event.json');
    const outputPath = join(dir, 'output');
    const runnerTemp = join(dir, 'temp');
    writeFileSync(eventPath, JSON.stringify({ action: 'opened', issue: { number: 5, body: signedBody(sr), user: { login: USER } } }));
    writeFileSync(outputPath, 'earlier=1\n');
    const verdict = runVerifyIssue({ GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, RUNNER_TEMP: runnerTemp });
    assert.equal(verdict.result, 'verified');
    assert.equal(readFileSync(join(runnerTemp, 'appeal-comment.md'), 'utf8'), verdict.comment);
    assert.equal(readFileSync(outputPath, 'utf8'), 'earlier=1\nresult=verified\n');
  });

  it('writes an unverified result for an event file that is not JSON, and throws when it cannot be read at all', () => {
    const eventPath = join(dir, 'broken.json');
    const outputPath = join(dir, 'output2');
    writeFileSync(eventPath, '{ not json');
    const verdict = runVerifyIssue({ GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, RUNNER_TEMP: join(dir, 'temp2') });
    assert.equal(verdict.result, 'unverified');
    assert.equal(readFileSync(outputPath, 'utf8'), 'result=unverified\n');
    assert.throws(() => runVerifyIssue({ GITHUB_EVENT_PATH: join(dir, 'missing.json'), GITHUB_OUTPUT: outputPath, RUNNER_TEMP: dir }));
    assert.throws(() => runVerifyIssue({ GITHUB_OUTPUT: outputPath, RUNNER_TEMP: dir }));
  });
});

function decision(extra: Partial<AppealDecision> = {}): AppealDecision {
  return { issue: 7, address: sr.address, outcome: 'upheld', reason: 'The FLOP was from its own faucet grants.', decidedBy: 'reviewer-one', decidedAt: '2026-12-05T10:00:00Z', ...extra };
}

describe('pendingAppealComments', () => {
  it('skips the issues already posted and closes the others', () => {
    const decisions = [decision({ issue: 7 }), decision({ issue: 9, outcome: 'rejected' }), decision({ issue: 4 })];
    const pending = pendingAppealComments(decisions, new Set([7]));
    assert.deepEqual(pending.map((p) => p.issue), [4, 9]);
    assert.ok(pending.every((p) => p.close === true));
    assert.deepEqual(pendingAppealComments(decisions, new Set([4, 7, 9])), []);
  });

  it('says "cleared on appeal" with the reason for an upheld appeal', () => {
    const [comment] = pendingAppealComments([decision()], new Set());
    assert.ok(comment !== undefined);
    assert.ok(comment.body.includes('cleared on appeal'));
    assert.ok(comment.body.includes('The FLOP was from its own faucet grants.'));
    assert.ok(comment.body.includes('#7'));
    assert.ok(comment.body.includes(sr.address));
    assert.ok(comment.body.includes('2026-12-05T10:00:00Z'));
  });

  it('says the flag stays for a rejected appeal, with the reason, and not "cleared on appeal"', () => {
    const [comment] = pendingAppealComments([decision({ issue: 9, outcome: 'rejected', reason: 'The loop is still there.' })], new Set());
    assert.ok(comment !== undefined);
    assert.ok(comment.body.includes('rejected'));
    assert.ok(comment.body.includes('The loop is still there.'));
    assert.ok(!comment.body.includes('cleared on appeal'));
  });

  it('does not ping the reviewer: the name is in backticks', () => {
    const [comment] = pendingAppealComments([decision({ decidedBy: '@someone' })], new Set());
    assert.ok(comment !== undefined);
    assert.ok(comment.body.includes('`@someone`'));
  });

  it('posts one comment for an issue that has two decisions, the first in the list', () => {
    const pending = pendingAppealComments([decision({ reason: 'first' }), decision({ reason: 'second' })], new Set());
    assert.equal(pending.length, 1);
    assert.ok(pending[0]?.body.includes('first'));
  });

  it('does not change its arguments', () => {
    const decisions = [decision({ issue: 9 }), decision({ issue: 4 })];
    const posted = new Set([1]);
    pendingAppealComments(decisions, posted);
    assert.deepEqual(decisions.map((d) => d.issue), [9, 4]);
    assert.deepEqual([...posted], [1]);
  });
});

describe('appeals-posted.json', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'appeals-posted-'));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('is empty when the file does not exist', () => {
    assert.deepEqual([...readPostedAppeals(join(dir, 'none.json'))], []);
  });

  it('writes the issue numbers sorted, creating the folder, and reads them back', () => {
    const path = join(dir, 'nested', 'appeals-posted.json');
    writePostedAppeals(new Set([9, 4, 7]), path);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), [4, 7, 9]);
    assert.deepEqual([...readPostedAppeals(path)], [4, 7, 9]);
  });

  it('refuses a file it cannot read, so no comment is posted twice by mistake', () => {
    const path = join(dir, 'broken.json');
    for (const text of ['{ not json', '{"a":1}', '[1, "x"]', '[1.5]', '[-2]']) {
      writeFileSync(path, text);
      assert.throws(() => readPostedAppeals(path), /appeals-posted|broken\.json/, text);
    }
  });
});

describe('loadAppealDecisions', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'appeals-decisions-'));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function load(text: string) {
    const file = join(dir, `a-${Math.random().toString(36).slice(2)}.yaml`);
    writeFileSync(file, text);
    return loadAppealDecisions(file);
  }

  const entry = (extra: Record<string, unknown> = {}, omit: string[] = []): string => {
    const fields: Record<string, unknown> = { issue: 7, address: sr.address, outcome: 'upheld', reason: 'Its own faucet grants.', decidedBy: 'reviewer-one', decidedAt: '2026-12-05T10:00:00Z', ...extra };
    for (const key of omit) delete fields[key];
    const lines = Object.entries(fields).map(([k, v]) => `${k === 'issue' ? '- ' : '  '}${k}: ${JSON.stringify(v)}`);
    return `${lines.join('\n')}\n`;
  };

  it('ships as an empty list that loads without errors', () => {
    const shipped = loadAppealDecisions(join(ROOT, 'decisions', 'appeals.yaml'));
    assert.deepEqual(shipped.errors, []);
    assert.deepEqual(shipped.entries, []);
    assert.ok(readFileSync(join(ROOT, 'decisions', 'appeals.yaml'), 'utf8').includes('decidedBy'), 'the file explains its fields');
  });

  it('reads valid entries as AppealDecisions, in file order', () => {
    const { entries, errors } = load(entry() + entry({ issue: 9, outcome: 'rejected', decidedBy: 'someone else', address: other.address }));
    assert.deepEqual(errors, []);
    assert.deepEqual(entries, [
      { issue: 7, address: sr.address, outcome: 'upheld', reason: 'Its own faucet grants.', decidedBy: 'reviewer-one', decidedAt: '2026-12-05T10:00:00Z' },
      { issue: 9, address: other.address, outcome: 'rejected', reason: 'Its own faucet grants.', decidedBy: 'someone else', decidedAt: '2026-12-05T10:00:00Z' },
    ]);
  });

  it('accepts any reviewer name, and an unquoted time', () => {
    const text = `- issue: 3\n  address: ${sr.address}\n  outcome: rejected\n  reason: "x"\n  decidedBy: A New Reviewer (team)\n  decidedAt: 2026-12-05T10:00:00Z\n`;
    const { entries, errors } = load(text);
    assert.deepEqual(errors, []);
    assert.equal(entries[0]?.decidedBy, 'A New Reviewer (team)');
    assert.equal(entries[0]?.decidedAt, '2026-12-05T10:00:00Z');
  });

  it('writes the address in the 5... form', () => {
    const { entries, errors } = load(entry({ address: encodeAddress(sr.publicKey, 0) }));
    assert.deepEqual(errors, []);
    assert.equal(entries[0]?.address, sr.address);
  });

  it('skips an invalid entry and says which and why, without throwing and without losing the others', () => {
    const bad: [string, string, RegExp][] = [
      ['issue 0', entry({ issue: 0 }), /issue/],
      ['issue negative', entry({ issue: -3 }), /issue/],
      ['issue text', entry({ issue: 'seven' }), /issue/],
      ['issue fraction', entry({ issue: 1.5 }), /issue/],
      ['no issue', `- address: ${sr.address}\n  outcome: upheld\n  reason: x\n  decidedBy: y\n  decidedAt: "2026-12-05T10:00:00Z"\n`, /issue/],
      ['bad address', entry({ address: 'nope' }), /address/],
      ['no address', entry({}, ['address']), /address/],
      ['bad outcome', entry({ outcome: 'maybe' }), /outcome/],
      ['no outcome', entry({}, ['outcome']), /outcome/],
      ['empty reason', entry({ reason: '   ' }), /reason/],
      ['no reason', entry({}, ['reason']), /reason/],
      ['empty decidedBy', entry({ decidedBy: '' }), /decidedBy/],
      ['no decidedBy', entry({}, ['decidedBy']), /decidedBy/],
      ['date not a date', entry({ decidedAt: 'last Tuesday' }), /decidedAt/],
      ['impossible date', entry({ decidedAt: '2026-02-31T10:00:00Z' }), /decidedAt/],
      ['no date', entry({}, ['decidedAt']), /decidedAt/],
      ['date a number', entry({ decidedAt: 20261205 }), /decidedAt/],
    ];
    for (const [name, text, pattern] of bad) {
      const result = load(`${text}${entry({ issue: 99, address: other.address })}`);
      assert.deepEqual(result.entries.map((e) => e.issue), [99], name);
      assert.equal(result.errors.length, 1, name);
      assert.match(result.errors[0] ?? '', /^entry 1:/, name);
      assert.match(result.errors[0] ?? '', pattern, name);
    }
  });

  it('skips an entry that is not a mapping, and an issue listed twice', () => {
    const notMapping = load(`- just text\n- 5\n${entry()}`);
    assert.deepEqual(notMapping.entries.map((e) => e.issue), [7]);
    assert.equal(notMapping.errors.length, 2);
    const twice = load(entry({ reason: 'first' }) + entry({ reason: 'second' }));
    assert.deepEqual(twice.entries.map((e) => e.reason), ['first']);
    assert.equal(twice.errors.length, 1);
    assert.match(twice.errors[0] ?? '', /entry 2.*#?7/);
  });

  it('allows several decisions about one address, from different issues', () => {
    const { entries, errors } = load(entry({ issue: 7 }) + entry({ issue: 8, decidedAt: '2026-12-06T10:00:00Z' }));
    assert.deepEqual(errors, []);
    assert.equal(entries.length, 2);
  });

  it('gives no entries and one error for a missing file, a file that is not YAML, and one that is not a list', () => {
    const missing = loadAppealDecisions(join(dir, 'no-such-file.yaml'));
    assert.deepEqual(missing.entries, []);
    assert.equal(missing.errors.length, 1);
    const notYaml = load('- a: [unclosed\n');
    assert.deepEqual(notYaml.entries, []);
    assert.equal(notYaml.errors.length, 1);
    const notList = load('issue: 7\n');
    assert.deepEqual(notList.entries, []);
    assert.equal(notList.errors.length, 1);
  });

  it('treats an empty file or a file of comments as an empty list', () => {
    for (const text of ['', '# nothing yet\n', '[]\n']) assert.deepEqual(load(text), { entries: [], errors: [] }, JSON.stringify(text));
  });

  it('gives only entries that advanceFlags can read: every decidedAt parses', () => {
    const { entries } = load(entry() + entry({ issue: 8, decidedAt: '2026-12-05T10:00:00.250Z' }));
    for (const e of entries) assert.ok(!Number.isNaN(Date.parse(e.decidedAt)));
  });
});

describe('the appeal issue template', () => {
  const template = parse(readFileSync(join(ROOT, '.github', 'ISSUE_TEMPLATE', 'appeal.yml'), 'utf8')) as {
    name: string;
    description: string;
    labels: string[];
    body: { type: string; id?: string; attributes: { label?: string; value?: string; description?: string; placeholder?: string }; validations?: { required: boolean } }[];
  };
  const text = readFileSync(join(ROOT, '.github', 'ISSUE_TEMPLATE', 'appeal.yml'), 'utf8');

  it('applies the appeal label', () => {
    assert.deepEqual(template.labels, ['appeal']);
  });

  it('has the fields the verifier reads, under the labels it looks for', () => {
    const labels = template.body.filter((b) => b.type !== 'markdown').map((b) => b.attributes.label);
    assert.deepEqual(labels, ['Wallet address', 'Signature', 'Explanation', 'Evidence links']);
    const required = template.body.filter((b) => b.validations?.required === true).map((b) => b.attributes.label);
    assert.deepEqual(required, ['Wallet address', 'Signature', 'Explanation']);
  });

  it('gives the exact message to sign, with this chain\'s genesis, and the starter evidence list', () => {
    assert.ok(text.includes(`${APPEAL_REPO} appeal|${GENESIS}|<your wallet address>|<your GitHub username>`));
    assert.ok(text.includes('where the unexplained FLOP came from'));
    assert.ok(text.includes('proof a linked miner is independently run'));
    assert.ok(text.includes('why a transfer from a miner was not a return of payment'));
    assert.ok(text.includes('<Bytes>'));
  });

  it('says plainly that no seed phrase or private key is wanted', () => {
    assert.match(text, /never (post|paste|share|include)[^\n]*(seed|private key)/i);
  });
});

describe('the verify workflow', () => {
  const path = join(ROOT, '.github', 'workflows', 'appeal-verify.yml');
  const text = readFileSync(path, 'utf8');
  type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; id?: string };
  const workflow = parse(text) as {
    on: { issues: { types: string[] } } & Record<string, unknown>;
    permissions: Record<string, string>;
    concurrency?: { group: string; 'cancel-in-progress'?: boolean };
    jobs: Record<string, { if?: string; permissions?: Record<string, string>; steps: Step[]; env?: Record<string, string> }>;
  };
  const jobs = Object.values(workflow.jobs);
  const steps = jobs.flatMap((j) => j.steps);

  it('runs when an issue is opened or edited, and only for issues', () => {
    assert.deepEqual(Object.keys(workflow.on), ['issues']);
    assert.deepEqual([...workflow.on.issues.types].sort(), ['edited', 'opened']);
  });

  it('runs its job only for an issue with the appeal label', () => {
    assert.equal(jobs.length, 1);
    assert.match(jobs[0]?.if ?? '', /github\.event\.issue\.labels\.\*\.name/);
    assert.match(jobs[0]?.if ?? '', /'appeal'/);
  });

  it('asks for issues: write and contents: read, and nothing else', () => {
    assert.deepEqual(workflow.permissions, { contents: 'read', issues: 'write' });
    for (const job of jobs) assert.ok(job.permissions === undefined || JSON.stringify(job.permissions) === JSON.stringify(workflow.permissions));
  });

  it('never puts a ${{ }} expression inside a run: script, so no issue text reaches a shell', () => {
    const scripts = steps.filter((s) => s.run !== undefined);
    assert.ok(scripts.length >= 3);
    for (const step of scripts) {
      assert.ok(!(step.run as string).includes('${{'), `step "${step.name ?? step.run}" has an expression in run:`);
      assert.ok(!/github\.event/.test(step.run as string), `step "${step.name ?? step.run}" names github.event in run:`);
    }
  });

  it('does not put the issue body, title or user text in any env value or script argument', () => {
    const everything = JSON.stringify([workflow.jobs, workflow.concurrency]);
    for (const field of ['issue.body', 'issue.title', 'issue.user', 'comment.body', 'head_ref', 'sender.login']) {
      assert.ok(!everything.includes(`github.event.${field}`), field);
    }
    // The only expressions the file uses: the token, the issue number, and the result the checker wrote.
    const used = [...text.matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1] as string);
    assert.ok(used.length > 0);
    for (const expression of used) assert.ok(['github.token', 'github.event.issue.number', 'steps.verify.outputs.result'].includes(expression), expression);
  });

  it('gives the token to gh through GH_TOKEN, and reads the issue number from the environment', () => {
    const gh = steps.filter((s) => /\bgh (issue|api|label)\b/.test(s.run ?? ''));
    assert.ok(gh.length > 0);
    for (const step of gh) {
      assert.equal(step.env?.GH_TOKEN, '${{ github.token }}', step.name);
      assert.match(step.env?.ISSUE_NUMBER ?? '', /^\$\{\{ github\.event\.issue\.number \}\}$/, step.name);
    }
  });

  it('uses checkout and setup-node v5 on Node 24 with npm ci, runs the checker from the repository, and keeps no credentials', () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => u !== undefined);
    assert.deepEqual(uses.sort(), ['actions/checkout@v5', 'actions/setup-node@v5']);
    assert.equal(steps.find((s) => s.uses === 'actions/setup-node@v5')?.with?.['node-version'], 24);
    assert.equal(steps.find((s) => s.uses === 'actions/checkout@v5')?.with?.['persist-credentials'], false);
    assert.ok(steps.some((s) => s.run === 'npm ci --ignore-scripts'), 'installs without install scripts, as update.yml does');
    assert.ok(steps.some((s) => s.run?.includes('node src/appeals/verify-issue.ts')));
  });

  it('keeps one bot comment per issue, updated on edit, found by its hidden marker and its author', () => {
    const script = steps.filter((s) => /\bgh (issue|api|label)\b/.test(s.run ?? '')).map((s) => s.run).join('\n');
    assert.ok(script.includes('<!-- appeal-verify -->'));
    assert.match(script, /github-actions\[bot\]/);
    assert.match(script, /PATCH/);
    assert.ok(script.includes('verified') && script.includes('unverified'));
  });

  it('queues runs for one issue, so two quick edits never post two comments', () => {
    assert.match(workflow.concurrency?.group ?? '', /github\.event\.issue\.number/);
    assert.equal(workflow.concurrency?.['cancel-in-progress'], false);
  });
});

describe('wording', () => {
  const BANNED = /cheat|fraud|scam/i;
  it('never uses the banned words in the template, workflow, decisions file, README or sources', () => {
    for (const file of ['.github/ISSUE_TEMPLATE/appeal.yml', '.github/workflows/appeal-verify.yml', 'decisions/appeals.yaml', 'README.md', 'src/appeals/verify.ts', 'src/appeals/post.ts', 'src/appeals/decisions.ts', 'src/appeals/verify-issue.ts']) {
      assert.ok(existsSync(join(ROOT, file)), file);
      assert.doesNotMatch(readFileSync(join(ROOT, file), 'utf8'), BANNED, file);
    }
  });

  it('explains how appeals work in the README, with the exact message and no secret asked for', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes('## How appeals work'));
    assert.ok(!readme.includes('To be added'));
    assert.ok(readme.includes(`${APPEAL_REPO} appeal|${GENESIS}|`));
    assert.ok(readme.includes('decisions/appeals.yaml'));
    assert.match(readme, /never (post|paste|share|include)[^\n]*(seed|private key)/i);
    assert.ok(readme.includes('https://flop-scoring-tracker.github.io/'));
    assert.ok(!readme.includes('FLOP-Scoring-Tracker/FLOP-Scoring-Tracker'));
  });
});
