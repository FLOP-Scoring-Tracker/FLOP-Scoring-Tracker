/**
 * Post the public comment for each appeal decision that has none yet, and close its issue. The scheduled update
 * workflow runs this after the site is published (`node src/appeals/post-pending.ts`), with `GH_TOKEN` and
 * `GITHUB_REPOSITORY` in the environment, from the repository root.
 *
 * What is pending comes from `decisions/appeals.yaml` (read as the indexer reads it, so an entry that is not valid is
 * skipped and reported) and `data/appeals-posted.json`. Everything that reaches `gh` is a number from the validated
 * decisions file, a label name this file chooses, or the path of a file this code wrote: the comment is passed as
 * `--body-file`, never as an argument, and no shell is involved.
 *
 * For each issue, lowest number first: make sure the outcome's label exists, add it, close the issue, and last of
 * all post the comment. The comment is last because the issue is only recorded as done once all four succeed; if a
 * step fails, the issue is tried again at the next run, and every step before the comment can be repeated without
 * posting anything twice. An issue is recorded as soon as it is done, so a later failure never loses it. A failed issue
 * does not stop the others, and the process exits 1 when any failed.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadAppealDecisions } from './decisions.ts';
import { pendingAppealComments, POSTED_PATH, readPostedAppeals, writePostedAppeals } from './post.ts';
import type { AppealDecision } from '../types.ts';

/** Run `gh` with these arguments; throws when it fails. */
export type Gh = (args: string[]) => void;

export interface PostPendingOptions {
  decisions: AppealDecision[];
  /** Where the posted issue numbers are kept (`data/appeals-posted.json`). */
  postedPath: string;
  /** `owner/name`, as `GITHUB_REPOSITORY` gives it. */
  repo: string;
  /** A folder for the comment files; made if it is missing. */
  tempDir: string;
  gh: Gh;
  log?: (message: string) => void;
}

export interface PostPendingResult {
  /** The issues commented on, closed and recorded in this run. */
  posted: number[];
  /** The issues that were not finished, with the first line of the error. */
  failed: Array<{ issue: number; reason: string }>;
}

/** The label an issue gets for each outcome: its colour and what it means. */
const LABELS: Record<AppealDecision['outcome'], { color: string; description: string }> = {
  upheld: { color: '1a7f37', description: 'The appeal was upheld: the flag is cleared on appeal' },
  rejected: { color: '6e7781', description: 'The appeal was rejected: the flag stays as it is' },
};

const REPOSITORY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/** Post what is pending (see the file comment). Throws only for a bad repository or a posted file that cannot be read. */
export function postPendingAppeals(options: PostPendingOptions): PostPendingResult {
  const { decisions, postedPath, repo, tempDir, gh } = options;
  const log = options.log ?? ((message: string): void => console.error(message));
  if (!REPOSITORY.test(repo)) throw new Error(`The repository must be owner/name (got ${JSON.stringify(repo)})`);

  const posted = readPostedAppeals(postedPath);
  const pending = pendingAppealComments(decisions, posted);
  const result: PostPendingResult = { posted: [], failed: [] };
  if (pending.length === 0) return result;

  mkdirSync(tempDir, { recursive: true });
  for (const { issue, outcome, body } of pending) {
    const number = String(issue);
    const label = LABELS[outcome];
    const file = join(tempDir, `appeal-comment-${number}.md`);
    try {
      writeFileSync(file, body);
      gh(['label', 'create', outcome, '--repo', repo, '--color', label.color, '--description', label.description, '--force']);
      gh(['issue', 'edit', number, '--repo', repo, '--add-label', outcome]);
      gh(['issue', 'close', number, '--repo', repo]);
      gh(['issue', 'comment', number, '--repo', repo, '--body-file', file]);
      posted.add(issue);
      writePostedAppeals(posted, postedPath);
      result.posted.push(issue);
      log(`appeals: issue #${number} is ${outcome}: commented, labelled and closed`);
    } catch (error) {
      result.failed.push({ issue, reason: firstLine(error) });
      log(`appeals: issue #${number} was not finished and will be tried again: ${firstLine(error)}`);
    }
  }
  return result;
}

/** `gh` itself: no shell, no prompts, no input, and its output goes to the workflow log. */
const runGh: Gh = (args) => {
  execFileSync('gh', args, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeout: 120_000 });
};

/** The exit code: 0 when nothing failed. */
export function runPostPending(env: Record<string, string | undefined> = process.env): number {
  const repo = env.GITHUB_REPOSITORY;
  if (repo === undefined || repo === '') throw new Error('GITHUB_REPOSITORY is not set');
  const { entries, errors } = loadAppealDecisions();
  for (const error of errors) console.error(`appeals: ${error}`);
  const tempDir = env.RUNNER_TEMP === undefined || env.RUNNER_TEMP === '' ? tmpdir() : env.RUNNER_TEMP;
  const result = postPendingAppeals({ decisions: entries, postedPath: POSTED_PATH, repo, tempDir, gh: runGh });
  return result.failed.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runPostPending();
  } catch (error) {
    console.error(firstLine(error));
    process.exitCode = 1;
  }
}
