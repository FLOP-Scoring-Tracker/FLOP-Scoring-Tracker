import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { INDEPENDENT } from '../../src/site/html.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKFLOW = join(ROOT, '.github', 'workflows', 'update.yml');
const COMMIT_SCRIPT = join(ROOT, 'scripts', 'commit-data.sh');
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898333+github-actions[bot]@users.noreply.github.com';

type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: boolean;
  'timeout-minutes'?: number;
};
type Job = {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  environment?: { name: string; url: string };
  outputs?: Record<string, string>;
  'timeout-minutes'?: number;
  steps: Step[];
};
type Workflow = {
  name: string;
  on: { schedule: Array<{ cron: string }>; workflow_dispatch: unknown; push: { branches?: string[]; paths: string[] } };
  concurrency: { group: string; 'cancel-in-progress': boolean };
  permissions: Record<string, string>;
  env: Record<string, string>;
  jobs: Record<string, Job>;
};

const text = readFileSync(WORKFLOW, 'utf8');
const workflow = parse(text) as Workflow;
const job = (name: string): Job => {
  const found = workflow.jobs[name];
  assert.ok(found !== undefined, `job ${name}`);
  return found;
};
const stepOf = (name: string, id: string): Step => {
  const found = job(name).steps.find((s) => s.id === id);
  assert.ok(found !== undefined, `step ${id}`);
  return found;
};
const allSteps = Object.values(workflow.jobs).flatMap((j) => j.steps);

describe('update.yml triggers and settings', () => {
  it('runs at 7 and 37 past each hour, on request, and when decisions or config change on main', () => {
    assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'schedule', 'workflow_dispatch']);
    assert.deepEqual(workflow.on.schedule, [{ cron: '0 */6 * * *' }]);
    assert.deepEqual(workflow.on.push.paths, ['decisions/**', 'config/**']);
    assert.deepEqual(workflow.on.push.branches, ['main']);
  });

  it('queues runs one at a time and never cancels one that is running', () => {
    assert.deepEqual(workflow.concurrency, { group: 'update', 'cancel-in-progress': false });
  });

  it('asks for nothing at the top and for the least each job needs', () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(job('index').permissions, { contents: 'write' });
    assert.deepEqual(job('deploy').permissions, { pages: 'write', 'id-token': 'write' });
    assert.deepEqual(job('appeals').permissions, { contents: 'write', issues: 'write' });
    const granted = new Set(Object.values(workflow.jobs).flatMap((j) => Object.entries(j.permissions ?? {}).map(([k, v]) => `${k}: ${v}`)));
    assert.deepEqual([...granted].sort(), ['contents: write', 'id-token: write', 'issues: write', 'pages: write']);
  });

  it('gives the index job 40 minutes and the index step 35, past the 28-minute deadline, and does not stretch it', () => {
    assert.equal(job('index')['timeout-minutes'], 40);
    const index = stepOf('index', 'index');
    assert.equal(index.run, 'npm run index');
    assert.equal(index['continue-on-error'], true);
    assert.equal(index['timeout-minutes'], 35);
    assert.ok(!/--deadline/.test(text));
  });

  it('only runs from the main branch', () => {
    assert.match(job('index').if ?? '', /github\.ref == 'refs\/heads\/main'/);
  });

  it('commits and pushes as the Actions bot, with the identity set once for the whole workflow', () => {
    assert.deepEqual(workflow.env, {
      GIT_AUTHOR_NAME: BOT_NAME,
      GIT_AUTHOR_EMAIL: BOT_EMAIL,
      GIT_COMMITTER_NAME: BOT_NAME,
      GIT_COMMITTER_EMAIL: BOT_EMAIL,
    });
  });
});

describe('update.yml steps', () => {
  it('uses checkout and setup-node v5 on Node 24 with the npm cache, and installs without running scripts', () => {
    for (const name of ['index', 'appeals']) {
      const steps = job(name).steps;
      assert.equal(steps[0]?.uses, 'actions/checkout@v5', name);
      assert.equal(steps[0]?.with?.ref, 'main', `${name} starts from the latest main, not the commit that queued the run`);
      assert.equal(steps[1]?.uses, 'actions/setup-node@v5', name);
      assert.equal(steps[1]?.with?.['node-version'], 24);
      assert.equal(steps[1]?.with?.cache, 'npm');
      assert.ok(steps.some((s) => s.run === 'npm ci --ignore-scripts'), name);
    }
  });

  it('indexes, then commits the data, then builds the site, then uploads it, in that order', () => {
    const steps = job('index').steps;
    const at = (id: string): number => steps.findIndex((s) => s.id === id);
    assert.ok(at('index') >= 0 && at('index') < at('commit') && at('commit') < at('build') && at('build') < at('upload'));
    assert.equal(stepOf('index', 'build').run, 'npm run build-site');
  });

  it('builds and uploads the site even when the index or the push failed, but not when it was cancelled', () => {
    assert.match(stepOf('index', 'commit').if ?? '', /!cancelled\(\)/);
    assert.match(stepOf('index', 'build').if ?? '', /!cancelled\(\)/);
    const upload = stepOf('index', 'upload');
    assert.match(upload.if ?? '', /!cancelled\(\)/);
    assert.match(upload.if ?? '', /steps\.build\.outcome == 'success'/);
    assert.equal(upload.uses, 'actions/upload-pages-artifact@v4');
    assert.equal(upload.with?.path, '_site');
  });

  it('commits through scripts/commit-data.sh, staging data/ only, with the index outcome in the environment', () => {
    const commit = stepOf('index', 'commit');
    assert.equal(commit.env?.INDEX_OUTCOME, '${{ steps.index.outcome }}');
    assert.match(commit.run ?? '', /bash scripts\/commit-data\.sh "\$message" data\/\s*$/);
    assert.match(commit.run ?? '', /data: block/);
  });

  it('deploys the uploaded site to the github-pages environment, after the index job', () => {
    const deploy = job('deploy');
    assert.equal(deploy.needs, 'index');
    assert.match(deploy.if ?? '', /!cancelled\(\)/);
    assert.match(deploy.if ?? '', /needs\.index\.outputs\.site == 'success'/);
    assert.deepEqual(deploy.environment, { name: 'github-pages', url: '${{ steps.deployment.outputs.page_url }}' });
    assert.equal(deploy.steps.length, 1);
    assert.equal(deploy.steps[0]?.uses, 'actions/deploy-pages@v4');
    assert.equal(deploy.steps[0]?.id, 'deployment');
    assert.equal(job('index').outputs?.site, '${{ steps.upload.outcome }}');
  });

  it('posts appeal comments only after an index run that succeeded and a deploy that succeeded', () => {
    const appeals = job('appeals');
    assert.deepEqual(appeals.needs, ['index', 'deploy']);
    assert.match(appeals.if ?? '', /!cancelled\(\)/);
    assert.match(appeals.if ?? '', /needs\.index\.outputs\.indexed == 'success'/);
    assert.match(appeals.if ?? '', /needs\.deploy\.result == 'success'/);
    assert.equal(job('index').outputs?.indexed, '${{ steps.index.outcome }}');
  });

  it('gives the token to gh and the post command only, and commits the record even if a post failed', () => {
    const post = stepOf('appeals', 'post');
    assert.equal(post.run, 'node src/appeals/post-pending.ts');
    assert.equal(post.env?.GH_TOKEN, '${{ github.token }}');
    const withToken = allSteps.filter((s) => s.env?.GH_TOKEN !== undefined);
    assert.deepEqual(withToken.map((s) => s.id), ['post']);
    const record = job('appeals').steps.find((s) => s.run?.includes('commit-data.sh'));
    assert.ok(record !== undefined);
    assert.match(record.if ?? '', /!cancelled\(\)/);
    assert.match(record.run ?? '', /bash scripts\/commit-data\.sh "[^"$]+" data\/appeals-posted\.json\s*$/);
    const steps = job('appeals').steps;
    assert.ok(steps.indexOf(record) > steps.indexOf(post), 'the record is committed after posting');
  });
});

describe('update.yml and injection, loops and secrets', () => {
  it('never puts a ${{ }} expression, or any github.event text, in a run: script', () => {
    const scripts = allSteps.filter((s) => s.run !== undefined);
    assert.ok(scripts.length >= 6);
    for (const step of scripts) {
      assert.ok(!(step.run as string).includes('${{'), `step "${step.name ?? step.run}" has an expression in run:`);
      assert.ok(!/github\.event/.test(step.run as string), `step "${step.name ?? step.run}" names github.event in run:`);
    }
  });

  it('uses only a known set of expressions, none of them event text, and no secret or personal token', () => {
    const used = new Set([...text.matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1] as string));
    const allowed = [
      'github.token',
      'steps.index.outcome',
      'steps.upload.outcome',
      'steps.deployment.outputs.page_url',
      '!cancelled()',
      "!cancelled() && steps.build.outcome == 'success'",
      "!cancelled() && needs.index.outputs.site == 'success'",
      "!cancelled() && needs.index.outputs.indexed == 'success' && needs.deploy.result == 'success'",
      "github.ref == 'refs/heads/main'",
    ];
    for (const expression of used) assert.ok(allowed.includes(expression), `unexpected expression: ${expression}`);
    assert.ok(!/github\.event\./.test([...used].join('\n')));
    assert.ok(!/secrets\./.test(text), 'no secret or personal access token, so a push cannot start another run');
  });

  it('never runs git commit or git push itself: every commit goes through commit-data.sh, with a data/ path', () => {
    for (const step of allSteps.filter((s) => s.run !== undefined)) {
      assert.ok(!/\bgit (commit|push|add)\b/.test(step.run as string), step.name);
    }
    const calls = allSteps.flatMap((s) => (s.run ?? '').split('\n').filter((line) => line.includes('commit-data.sh')));
    assert.equal(calls.length, 2);
    for (const call of calls) assert.match(call, /commit-data\.sh "[^"]*" data\/(appeals-posted\.json)?\s*$/);
  });

  it('keeps the checkout credentials in the two jobs that push, and nowhere else is a checkout made', () => {
    const checkouts = Object.entries(workflow.jobs).flatMap(([name, j]) => j.steps.filter((s) => s.uses?.startsWith('actions/checkout')).map(() => name));
    assert.deepEqual(checkouts.sort(), ['appeals', 'index']);
    for (const step of allSteps.filter((s) => s.uses?.startsWith('actions/checkout'))) assert.notEqual(step.with?.['persist-credentials'], false, 'the push needs them');
  });
});

describe('wording', () => {
  it('has none of the banned words in the workflow, script, posting code, README or CI file', () => {
    for (const file of ['.github/workflows/update.yml', 'scripts/commit-data.sh', 'src/appeals/post-pending.ts', 'README.md', '.github/workflows/ci.yml']) {
      const content = readFileSync(join(ROOT, file), 'utf8');
      assert.doesNotMatch(content, /cheat|fraud|scam/i, file);
    }
  });

  it('describes in the README how the site updates, and keeps the independence line and the appeals section', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const section = readme.slice(readme.indexOf('## How the site updates'), readme.indexOf('## How appeals work'));
    assert.ok(section.length > 0 && readme.indexOf('## How the site updates') < readme.indexOf('## How appeals work'));
    for (const part of ['update.yml', 'every 6 hours', 'github-actions[bot]', 'data/', 'GitHub Pages', 'out-of-date banner', '60 days']) assert.ok(section.includes(part), part);
    assert.ok(!section.includes('PLACEHOLDER'), 'the 60-day sentence is written');
    assert.ok(section.replace(/\s+/g, ' ').includes('To be certain, a maintainer also pushes a small commit to main at least once a month'), 'the monthly commit');
    assert.match(section, /^Last checked: \d{4}-\d{2}-\d{2}$/m, 'the last-checked date the monthly commit updates');
    for (const part of ['gh workflow run update.yml', 'gh workflow enable update.yml', 'Actions → Update → Run workflow', 'Actions → Update → Enable workflow']) assert.ok(section.includes(part), part);
    assert.equal(workflow.name, 'Update', 'the README names the workflow as it appears under Actions');
    assert.ok(readme.replace(/\s+/g, ' ').includes(INDEPENDENT), 'the independence line is in the README as on the site');
    assert.ok(readme.includes('names accounts by address only'));
  });

  it('keeps CI on checkout and setup-node v5', () => {
    const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.ok(ci.includes('actions/checkout@v5') && ci.includes('actions/setup-node@v5'));
    assert.ok(!ci.includes('@v4'));
  });
});

// ---- scripts/commit-data.sh, against real repositories in a temporary folder -------------------------------------

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'commit-data-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BOT_ENV = { GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL };

/** The environment git and the script run in: no user or system configuration, and the given identity. */
function envFor(identity: Record<string, string> | null): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LANG: 'C',
  };
  return identity === null ? base : { ...base, ...identity };
}

function git(cwd: string, args: string[], identity: Record<string, string> | null = { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.org', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.org' }): string {
  return execFileSync('git', args, { cwd, env: envFor(identity), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(root: string, path: string, content: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** A bare origin with one commit on main, and a shallow clone of it (as actions/checkout makes) with the script in place. */
function repos(name = 'r'): { origin: string; work: string; other: () => string } {
  const root = join(dir, name);
  mkdirSync(root);
  const origin = join(root, 'origin.git');
  git(root, ['init', '--bare', '-b', 'main', origin]);
  const seed = join(root, 'seed');
  git(root, ['init', '-b', 'main', seed]);
  write(seed, 'data/a.json', '{"a":1}\n');
  write(seed, 'data/b.json', '{"b":1}\n');
  write(seed, 'data/wallets/x.json', '{"x":1}\n');
  write(seed, 'README.md', 'readme\n');
  write(seed, 'package.json', '{"type":"module"}\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'seed']);
  git(seed, ['push', origin, 'main']);
  const work = join(root, 'work');
  git(root, ['clone', '--depth', '1', '--branch', 'main', `file://${origin}`, work]);
  mkdirSync(join(work, 'scripts'));
  copyFileSync(COMMIT_SCRIPT, join(work, 'scripts', 'commit-data.sh'));
  // The script is a file of the repository, so it is committed there; keep it out of the way of the status.
  writeFileSync(join(work, '.git', 'info', 'exclude'), 'scripts/\n');
  let others = 0;
  return {
    origin,
    work,
    other: () => {
      const path = join(root, `other-${++others}`);
      git(root, ['clone', '--branch', 'main', `file://${origin}`, path]);
      return path;
    },
  };
}

const runScript = (cwd: string, args: string[], identity: Record<string, string> | null = BOT_ENV) =>
  spawnSync('bash', ['scripts/commit-data.sh', ...args], { cwd, env: envFor(identity), encoding: 'utf8' });
const headOf = (repo: string, format: string, ref = 'main'): string => git(repo, ['log', '-1', `--format=${format}`, ref]).trim();
const filesOf = (repo: string, ref = 'main'): string[] => git(repo, ['show', '--name-only', '--format=', ref]).split('\n').filter((l) => l !== '');

describe('scripts/commit-data.sh', () => {
  it('is a file of the repository', () => {
    assert.ok(existsSync(COMMIT_SCRIPT));
    assert.match(readFileSync(COMMIT_SCRIPT, 'utf8'), /^#!\/usr\/bin\/env bash\n/);
  });

  it('commits the changed data as the bot with the given message and pushes it to main', () => {
    const { origin, work } = repos();
    write(work, 'data/a.json', '{"a":2}\n');
    const result = runScript(work, ['data: block 12345', 'data/']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(headOf(origin, '%an|%ae|%cn|%ce|%s'), `${BOT_NAME}|${BOT_EMAIL}|${BOT_NAME}|${BOT_EMAIL}|data: block 12345`);
    assert.deepEqual(filesOf(origin), ['data/a.json']);
  });

  it('commits new and removed data files too', () => {
    const { origin, work } = repos();
    write(work, 'data/new/c.json', '{"c":1}\n');
    rmSync(join(work, 'data', 'wallets', 'x.json'));
    const result = runScript(work, ['data: block 2', 'data/']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(filesOf(origin).sort(), ['data/new/c.json', 'data/wallets/x.json']);
  });

  it('does nothing when data/ has not changed, even if something else has', () => {
    const { origin, work } = repos();
    const before = headOf(origin, '%H');
    write(work, 'README.md', 'changed\n');
    const result = runScript(work, ['data: block 3', 'data/']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(headOf(origin, '%H'), before);
    assert.equal(headOf(work, '%H', 'HEAD'), before, 'no local commit either');
  });

  it('stages only the given path: other changes are not committed', () => {
    const { origin, work } = repos();
    write(work, 'data/a.json', '{"a":3}\n');
    write(work, 'data/b.json', '{"b":3}\n');
    write(work, 'README.md', 'changed\n');
    const result = runScript(work, ['data: appeals', 'data/a.json']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(filesOf(origin), ['data/a.json']);
    assert.match(git(work, ['status', '--porcelain']), /data\/b\.json/);
    assert.match(git(work, ['status', '--porcelain']), /README\.md/);
  });

  it('refuses a path outside data/, and any path that climbs out of it, and commits nothing', () => {
    const { origin, work } = repos();
    const before = headOf(origin, '%H');
    write(work, 'README.md', 'changed\n');
    write(work, 'data/a.json', '{"a":4}\n');
    for (const path of ['README.md', '.', '', 'data/../README.md', '../x', '/etc/passwd', 'datax/', 'scripts/commit-data.sh']) {
      const result = runScript(work, ['data: nope', path]);
      assert.notEqual(result.status, 0, `path ${JSON.stringify(path)}`);
    }
    const none = runScript(work, ['data: nope']);
    assert.notEqual(none.status, 0, 'a path is required');
    assert.equal(headOf(origin, '%H'), before);
    assert.equal(headOf(work, '%H', 'HEAD'), before);
  });

  it('never commits the indexer\'s staging folder or a half-written temporary file, which .gitignore keeps out of data/', () => {
    const { origin, work } = repos();
    copyFileSync(join(ROOT, '.gitignore'), join(work, '.gitignore'));
    write(work, 'data/a.json', '{"a":10}\n');
    // What writeState and writeAtomic leave behind when a step is killed part-way.
    write(work, 'data/.staging/holders.json', '[]\n');
    write(work, 'data/.staging/wallets/x.json', '{}\n');
    write(work, 'data/meta.json.tmp-1234', '{}\n');
    write(work, 'data/wallets/x.json.tmp-99', '{}\n');
    write(work, 'data/appeals-posted.json.tmp-7', '[]\n');
    assert.equal(git(work, ['status', '--porcelain', '--', 'data/']).trim(), 'M data/a.json', 'git does not see the leftovers');
    const result = runScript(work, ['data: block 8', 'data/']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(filesOf(origin), ['data/a.json']);
    // Real data files with similar names are still committed.
    write(work, 'data/snapshots/2026-12-02.json', '{}\n');
    write(work, 'data/tmp-notes.json', '{}\n');
    assert.equal(runScript(work, ['data: block 9', 'data/']).status, 0);
    assert.deepEqual(filesOf(origin).sort(), ['data/snapshots/2026-12-02.json', 'data/tmp-notes.json']);
  });

  it('refuses an empty message', () => {
    const { work } = repos();
    write(work, 'data/a.json', '{"a":5}\n');
    assert.notEqual(runScript(work, ['', 'data/']).status, 0);
  });

  it('refuses to run without the bot identity in the environment', () => {
    const { origin, work } = repos();
    const before = headOf(origin, '%H');
    write(work, 'data/a.json', '{"a":6}\n');
    const result = runScript(work, ['data: block 4', 'data/'], null);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /GIT_AUTHOR_NAME/);
    assert.equal(headOf(origin, '%H'), before);
    assert.equal(headOf(work, '%H', 'HEAD'), before);
  });

  it('after a push race, rebases onto origin/main and pushes once more, keeping both commits in a straight line', () => {
    const { origin, work, other } = repos();
    const racer = other();
    write(racer, 'data/b.json', '{"b":2}\n');
    git(racer, ['commit', '-am', 'someone else changed b']);
    git(racer, ['push', 'origin', 'main']);

    write(work, 'data/a.json', '{"a":7}\n');
    const result = runScript(work, ['data: block 5', 'data/']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(headOf(origin, '%s'), 'data: block 5');
    assert.equal(headOf(origin, '%s', 'main~1'), 'someone else changed b');
    assert.equal(git(origin, ['rev-list', '--merges', 'main']).trim(), '');
    assert.equal(headOf(origin, '%an'), BOT_NAME);
    assert.equal(git(origin, ['show', 'main:data/b.json']), '{"b":2}\n');
    assert.equal(git(origin, ['show', 'main:data/a.json']), '{"a":7}\n');
  });

  it('tries the push only twice: a second rejection fails the step and keeps the commit locally', () => {
    const { origin, work } = repos();
    const hook = join(origin, 'hooks', 'pre-receive');
    const count = join(dir, 'pushes');
    writeFileSync(hook, `#!/bin/sh\necho x >> "${count}"\nexit 1\n`);
    chmodSync(hook, 0o755);

    write(work, 'data/a.json', '{"a":8}\n');
    const result = runScript(work, ['data: block 6', 'data/']);
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(count, 'utf8').trim().split('\n').length, 2, 'one push and one retry');
    assert.equal(headOf(work, '%s', 'HEAD'), 'data: block 6');
    assert.equal(readFileSync(join(work, 'data', 'a.json'), 'utf8'), '{"a":8}\n', 'the data stays on disk for the build');
  });

  it('leaves no half-finished rebase and no conflict markers when the rebase conflicts', () => {
    const { work, other } = repos();
    const racer = other();
    write(racer, 'data/a.json', '{"a":"theirs"}\n');
    git(racer, ['commit', '-am', 'someone else changed a']);
    git(racer, ['push', 'origin', 'main']);

    write(work, 'data/a.json', '{"a":"ours"}\n');
    const result = runScript(work, ['data: block 7', 'data/']);
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(join(work, 'data', 'a.json'), 'utf8'), '{"a":"ours"}\n');
    assert.ok(!existsSync(join(work, '.git', 'rebase-merge')) && !existsSync(join(work, '.git', 'rebase-apply')), 'no rebase in progress');
    assert.equal(git(work, ['diff', '--name-only', '--diff-filter=U']).trim(), '');
  });
});

describe('the "Commit the data" step', () => {
  /** Run the step's own script in a clone, with the index outcome and a data/meta.json that has `block`. */
  function runStep(outcome: string, meta: string | null, name = 'r'): { status: number | null; origin: string; stderr: string } {
    const { origin, work } = repos(name);
    if (meta !== null) write(work, 'data/meta.json', meta);
    write(work, 'data/a.json', '{"a":9}\n');
    const script = stepOf('index', 'commit').run as string;
    const result = spawnSync('bash', ['-e', '-c', script], { cwd: work, env: { ...envFor(BOT_ENV), INDEX_OUTCOME: outcome }, encoding: 'utf8' });
    return { status: result.status, origin, stderr: result.stderr };
  }

  it('says "data: block <n>" with the block from data/meta.json after a run that succeeded', () => {
    const { status, origin, stderr } = runStep('success', '{"block":448901,"lastAttempt":1}\n');
    assert.equal(status, 0, stderr);
    assert.equal(headOf(origin, '%s'), 'data: block 448901');
    assert.equal(headOf(origin, '%an'), BOT_NAME);
  });

  it('says so when the run did not succeed, and which block the data is from', () => {
    const { status, origin, stderr } = runStep('failure', '{"block":448901,"lastAttempt":1}\n');
    assert.equal(status, 0, stderr);
    assert.equal(headOf(origin, '%s'), 'data: index run failed, data is from block 448901');
  });

  it('still commits when meta.json has no block or is missing', () => {
    for (const [i, meta] of ['{"lastAttempt":1}\n', null, 'not json'].entries()) {
      const { status, origin, stderr } = runStep('failure', meta, `m${i}`);
      assert.equal(status, 0, `${meta}: ${stderr}`);
      assert.equal(headOf(origin, '%s'), 'data: index run failed');
    }
  });

  it('does not put anything it read from a file into a ${{ }} expression', () => {
    assert.ok(!(stepOf('index', 'commit').run ?? '').includes('${{'));
  });
});
