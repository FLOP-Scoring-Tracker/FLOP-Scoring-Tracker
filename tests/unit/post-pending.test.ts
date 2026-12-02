import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pendingAppealComments, readPostedAppeals, writePostedAppeals } from '../../src/appeals/post.ts';
import { postPendingAppeals, type Gh } from '../../src/appeals/post-pending.ts';
import type { AppealDecision } from '../../src/types.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO = 'FLOP-Scoring-Tracker/flop-scoring-tracker.github.io';
const WALLET = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

function decision(overrides: Partial<AppealDecision> = {}): AppealDecision {
  return {
    issue: 7,
    address: WALLET,
    outcome: 'upheld',
    reason: 'The FLOP was from its own faucet grants.',
    decidedBy: 'reviewer',
    decidedAt: '2026-12-05T10:00:00Z',
    ...overrides,
  };
}

let dir: string;
let postedPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'post-pending-'));
  postedPath = join(dir, 'data', 'appeals-posted.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A `gh` stand-in that records each call (and the body file it was given) and fails when `failOn` says so. */
function stubGh(failOn: (args: string[]) => boolean = () => false): { gh: Gh; calls: string[][]; bodies: Map<string, string>; postedAtCall: Array<number[]> } {
  const calls: string[][] = [];
  const bodies = new Map<string, string>();
  const postedAtCall: Array<number[]> = [];
  const gh: Gh = (args) => {
    calls.push(args);
    postedAtCall.push([...readPostedAppeals(postedPath)]);
    const file = args[args.indexOf('--body-file') + 1];
    if (args.includes('--body-file') && file !== undefined) bodies.set(file, readFileSync(file, 'utf8'));
    if (failOn(args)) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed`);
  };
  return { gh, calls, bodies, postedAtCall };
}

const run = (decisions: AppealDecision[], gh: Gh) => postPendingAppeals({ decisions, postedPath, repo: REPO, tempDir: join(dir, 'tmp'), gh, log: () => {} });
const commandOf = (args: string[]): string => args.slice(0, 2).join(' ');

describe('postPendingAppeals', () => {
  it('does nothing when no decision is pending: no gh call and no posted file', () => {
    const stub = stubGh();
    assert.deepEqual(run([], stub.gh), { posted: [], failed: [] });
    assert.equal(stub.calls.length, 0);
    assert.ok(!existsSync(postedPath));

    writePostedAppeals(new Set([7]), postedPath);
    const before = readFileSync(postedPath, 'utf8');
    assert.deepEqual(run([decision()], stub.gh), { posted: [], failed: [] });
    assert.equal(stub.calls.length, 0);
    assert.equal(readFileSync(postedPath, 'utf8'), before);
  });

  it('labels, closes and comments on each pending issue, lowest number first, and records it', () => {
    const stub = stubGh();
    const result = run([decision({ issue: 9, outcome: 'rejected' }), decision({ issue: 4 })], stub.gh);
    assert.deepEqual(result, { posted: [4, 9], failed: [] });
    assert.deepEqual([...readPostedAppeals(postedPath)], [4, 9]);

    const forIssue = (n: number) => stub.calls.filter((c) => c.includes(String(n)) && c[0] === 'issue');
    assert.deepEqual(forIssue(4).map(commandOf), ['issue edit', 'issue close', 'issue comment']);
    assert.deepEqual(forIssue(9).map(commandOf), ['issue edit', 'issue close', 'issue comment']);
    // Issue 4 is finished before issue 9 starts.
    const order = stub.calls.filter((c) => c[0] === 'issue').map((c) => c[2]);
    assert.deepEqual(order, ['4', '4', '4', '9', '9', '9']);
  });

  it('adds the label that names the outcome, after making sure that label exists', () => {
    const stub = stubGh();
    run([decision({ issue: 4, outcome: 'upheld' }), decision({ issue: 9, outcome: 'rejected' })], stub.gh);
    const creates = stub.calls.filter((c) => c[0] === 'label');
    assert.deepEqual(creates.map((c) => c[2]).sort(), ['rejected', 'upheld']);
    for (const create of creates) {
      assert.deepEqual(create.slice(0, 2), ['label', 'create']);
      assert.ok(create.includes('--force'), 'an existing label is updated, not an error');
      assert.ok(create.includes('--color') && create.includes('--description'));
    }
    const edits = stub.calls.filter((c) => c[0] === 'issue' && c[1] === 'edit');
    assert.deepEqual(edits.map((c) => [c[2], c[c.indexOf('--add-label') + 1]]), [['4', 'upheld'], ['9', 'rejected']]);
    // The label exists before it is used.
    const firstUpheldCreate = stub.calls.findIndex((c) => c[0] === 'label' && c[2] === 'upheld');
    const firstUpheldAdd = stub.calls.findIndex((c) => c[1] === 'edit' && c.includes('upheld'));
    assert.ok(firstUpheldCreate >= 0 && firstUpheldCreate < firstUpheldAdd);
  });

  it('passes the repository to every gh call', () => {
    const stub = stubGh();
    run([decision()], stub.gh);
    assert.ok(stub.calls.length >= 4);
    for (const call of stub.calls) assert.equal(call[call.indexOf('--repo') + 1], REPO, call.join(' '));
  });

  it('posts exactly the comment pendingAppealComments gives, through a file and never through an argument', () => {
    const stub = stubGh();
    const decisions = [decision({ reason: 'A reason with "quotes", $(subshell), `ticks` and a\nnew line.' })];
    run(decisions, stub.gh);
    const comment = stub.calls.find((c) => commandOf(c) === 'issue comment');
    assert.ok(comment !== undefined);
    const file = comment[comment.indexOf('--body-file') + 1] as string;
    assert.equal(stub.bodies.get(file), pendingAppealComments(decisions, new Set())[0]?.body);
    assert.ok(file.startsWith(join(dir, 'tmp')), 'the body file is in the temporary folder');
    for (const call of stub.calls) for (const argument of call) assert.ok(!argument.includes('subshell') && !argument.includes('faucet'), `argument: ${argument}`);
    assert.ok(!comment.includes('--body'), 'the body is never an argument');
  });

  it('passes the issue number as a plain number string', () => {
    const stub = stubGh();
    run([decision({ issue: 12 })], stub.gh);
    for (const call of stub.calls.filter((c) => c[0] === 'issue')) assert.equal(call[2], '12');
  });

  it('records an issue only after its comment is posted, and writes the record as it goes', () => {
    const stub = stubGh();
    run([decision({ issue: 4 }), decision({ issue: 9 })], stub.gh);
    // While issue 4's commands run it is not recorded; while issue 9's run, it is.
    const during = (issue: string) => stub.calls.map((c, i) => [c, stub.postedAtCall[i]] as const).filter(([c]) => c[0] === 'issue' && c[2] === issue).map(([, posted]) => posted);
    for (const posted of during('4')) assert.deepEqual(posted, []);
    for (const posted of during('9')) assert.deepEqual(posted, [4]);
    assert.deepEqual([...readPostedAppeals(postedPath)], [4, 9]);
  });

  it('comments last, so a failed close or label never posts a comment that a retry would repeat', () => {
    for (const failing of ['label create', 'issue edit', 'issue close']) {
      rmSync(postedPath, { force: true });
      const stub = stubGh((args) => commandOf(args) === failing);
      const result = run([decision({ issue: 4 })], stub.gh);
      assert.deepEqual(result.posted, [], failing);
      assert.equal(result.failed.length, 1, failing);
      assert.equal(result.failed[0]?.issue, 4);
      assert.ok(!stub.calls.some((c) => commandOf(c) === 'issue comment'), `${failing}: no comment`);
      assert.ok(!existsSync(postedPath) || !readPostedAppeals(postedPath).has(4), `${failing}: not recorded`);
    }
  });

  it('does not record an issue whose comment failed, and still handles the others', () => {
    const stub = stubGh((args) => commandOf(args) === 'issue comment' && args[2] === '9');
    const result = run([decision({ issue: 4 }), decision({ issue: 9 }), decision({ issue: 12, outcome: 'rejected' })], stub.gh);
    assert.deepEqual(result.posted, [4, 12]);
    assert.deepEqual(result.failed.map((f) => f.issue), [9]);
    assert.match(result.failed[0]?.reason ?? '', /failed/);
    assert.deepEqual([...readPostedAppeals(postedPath)], [4, 12]);
  });

  it('tries an unrecorded issue again on the next run, and only that one', () => {
    let stub = stubGh((args) => commandOf(args) === 'issue comment' && args[2] === '9');
    run([decision({ issue: 4 }), decision({ issue: 9 })], stub.gh);
    stub = stubGh();
    const second = run([decision({ issue: 4 }), decision({ issue: 9 })], stub.gh);
    assert.deepEqual(second, { posted: [9], failed: [] });
    assert.ok(stub.calls.every((c) => c.includes('9') || c[0] === 'label'));
    assert.deepEqual([...readPostedAppeals(postedPath)], [4, 9]);
  });

  it('posts one comment for an issue that has two decisions', () => {
    const stub = stubGh();
    run([decision({ reason: 'first' }), decision({ reason: 'second' })], stub.gh);
    assert.equal(stub.calls.filter((c) => commandOf(c) === 'issue comment').length, 1);
  });

  it('stops without a single gh call when the posted file cannot be read', () => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(postedPath, '{ not json');
    const stub = stubGh();
    assert.throws(() => run([decision()], stub.gh), /not valid JSON/);
    assert.equal(stub.calls.length, 0);
    assert.equal(readFileSync(postedPath, 'utf8'), '{ not json');
  });

  it('refuses a repository that is not owner/name', () => {
    for (const repo of ['', 'owner', 'owner/name/extra', 'owner/na me', '--flag/x', 'a/$(x)']) {
      const stub = stubGh();
      assert.throws(() => postPendingAppeals({ decisions: [decision()], postedPath, repo, tempDir: join(dir, 'tmp'), gh: stub.gh, log: () => {} }), /repository/i, repo);
      assert.equal(stub.calls.length, 0);
    }
  });

  it('does not change the decisions it is given', () => {
    const decisions = [decision({ issue: 9 }), decision({ issue: 4 })];
    run(decisions, stubGh().gh);
    assert.deepEqual(decisions.map((d) => d.issue), [9, 4]);
  });
});

describe('pendingAppealComments outcome', () => {
  it('names the outcome of the decision each comment is for', () => {
    const pending = pendingAppealComments([decision({ issue: 4 }), decision({ issue: 9, outcome: 'rejected' })], new Set());
    assert.deepEqual(pending.map((p) => [p.issue, p.outcome]), [[4, 'upheld'], [9, 'rejected']]);
  });
});

describe('node src/appeals/post-pending.ts', () => {
  /** A folder shaped like the repository root, with a fake `gh` first on the PATH that logs its arguments. */
  function project(entries: string, posted?: number[]): { cwd: string; env: NodeJS.ProcessEnv; log: string } {
    const cwd = join(dir, 'repo');
    const bin = join(dir, 'bin');
    mkdirSync(join(cwd, 'decisions'), { recursive: true });
    mkdirSync(join(cwd, 'data'), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(cwd, 'decisions', 'appeals.yaml'), entries);
    if (posted !== undefined) writeFileSync(join(cwd, 'data', 'appeals-posted.json'), JSON.stringify(posted));
    const log = join(dir, 'gh.log');
    const script = join(bin, 'gh');
    writeFileSync(
      script,
      ['#!/bin/sh', 'printf "%s\\037" "$@" >> "$GH_LOG"', 'printf "\\n" >> "$GH_LOG"', 'if [ -n "${GH_FAIL:-}" ] && [ "$*" != "${*#*$GH_FAIL}" ]; then exit 1; fi', 'exit 0', ''].join('\n'),
    );
    chmodSync(script, 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, GH_LOG: log, GH_TOKEN: 'test-token', GITHUB_REPOSITORY: REPO, RUNNER_TEMP: join(dir, 'runner') };
    return { cwd, env, log };
  }
  const entry = (issue: number, outcome = 'upheld'): string =>
    `- issue: ${issue}\n  address: "${WALLET}"\n  outcome: ${outcome}\n  reason: "A plain reason."\n  decidedBy: "reviewer"\n  decidedAt: "2026-12-05T10:00:00Z"\n`;
  const runCli = (cwd: string, env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [join(ROOT, 'src', 'appeals', 'post-pending.ts')], { cwd, env, encoding: 'utf8' });
  const ghLines = (log: string): string[][] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l !== '').map((l) => l.split('\x1f').filter((s) => s !== '')) : []);

  it('does nothing and exits 0 when the decisions file is empty', () => {
    const { cwd, env, log } = project('[]\n');
    const result = runCli(cwd, env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(ghLines(log), []);
    assert.ok(!existsSync(join(cwd, 'data', 'appeals-posted.json')));
  });

  it('posts a new decision with gh, records it, and exits 0', () => {
    const { cwd, env, log } = project(entry(7) + entry(3, 'rejected'), [3]);
    const result = runCli(cwd, env);
    assert.equal(result.status, 0, result.stderr);
    const lines = ghLines(log);
    assert.deepEqual(lines.filter((l) => l[0] === 'issue').map((l) => `${l[1]} ${l[2]}`), ['edit 7', 'close 7', 'comment 7']);
    const comment = lines.find((l) => l[1] === 'comment') as string[];
    assert.ok(comment.includes('--body-file'));
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'data', 'appeals-posted.json'), 'utf8')), [3, 7]);
    assert.equal(readdirSync(join(dir, 'runner')).length > 0, true, 'the comment file is kept under RUNNER_TEMP');
  });

  it('exits 1 when a comment cannot be posted, and still records the ones that were', () => {
    const { cwd, env, log } = project(entry(4) + entry(9));
    const result = runCli(cwd, { ...env, GH_FAIL: 'comment 9' });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'data', 'appeals-posted.json'), 'utf8')), [4]);
    assert.ok(ghLines(log).length > 0);
    assert.match(result.stderr, /9/);
  });

  it('exits 1 without posting anything when GITHUB_REPOSITORY is missing', () => {
    const { cwd, env, log } = project(entry(7));
    const { GITHUB_REPOSITORY: _unused, ...without } = env;
    const result = runCli(cwd, without);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /GITHUB_REPOSITORY/);
    assert.deepEqual(ghLines(log), []);
  });

  it('skips an entry that is not valid, as the indexer does, and posts the valid ones', () => {
    const { cwd, env, log } = project(entry(7) + '- issue: 8\n  address: "nope"\n  outcome: upheld\n');
    const result = runCli(cwd, env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(ghLines(log).filter((l) => l[1] === 'comment').map((l) => l[2]), ['7']);
    assert.match(result.stderr, /entry 2/);
  });
});

describe('wording', () => {
  it('has none of the banned words in the posting code', () => {
    for (const file of ['src/appeals/post-pending.ts', 'src/appeals/post.ts']) assert.doesNotMatch(readFileSync(join(ROOT, file), 'utf8'), /cheat|fraud|scam/i, file);
  });
});
