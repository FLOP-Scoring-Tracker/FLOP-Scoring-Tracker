/**
 * The checker that `.github/workflows/appeal-verify.yml` runs on an appeal issue:
 *
 *   node src/appeals/verify-issue.ts
 *
 * It reads the issue from the event file GitHub writes (`$GITHUB_EVENT_PATH`), so the issue text never passes through
 * a shell command line or a workflow expression. It writes the comment to `$RUNNER_TEMP/appeal-comment.md` and appends
 * `result=verified` or `result=unverified` to `$GITHUB_OUTPUT`; the workflow's next steps label the issue and post
 * the comment with `gh`.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appealAddress, appealMessage, isGithubLogin, verifyAppeal } from './verify.ts';

/** The first line of the bot's comment. The workflow finds the comment to update by it. */
export const COMMENT_MARKER = '<!-- appeal-verify -->';
export const COMMENT_FILE = 'appeal-comment.md';

export interface IssueVerdict {
  result: 'verified' | 'unverified';
  comment: string;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The issue text and its author's login out of an `issues` event payload; both are undefined when it has none. */
function readEvent(event: unknown): { body: string; login: string | undefined } {
  const issue = typeof event === 'object' && event !== null ? (event as { issue?: unknown }).issue : undefined;
  const fields = typeof issue === 'object' && issue !== null ? (issue as { body?: unknown; user?: unknown }) : {};
  const user = typeof fields.user === 'object' && fields.user !== null ? (fields.user as { login?: unknown }) : {};
  return { body: text(fields.body) ?? '', login: text(user.login) };
}

/**
 * Judge an `issues` event: verified when the issue holds a valid appeal signature, with the comment to post. The
 * comment states the result and one of the fixed reasons of `verifyAppeal`; the only text from the issue it repeats is
 * an address that decoded as one, and the login of its author when it can be one. It does not throw.
 */
export function judgeIssueEvent(event: unknown, genesis?: string): IssueVerdict {
  const { body, login } = readEvent(event);
  const check = verifyAppeal(body, login ?? '', genesis);
  if (check.ok) {
    return {
      result: 'verified',
      comment: [
        COMMENT_MARKER,
        '**Signature check: verified.**',
        '',
        `The signature in this issue is valid for \`${check.address}\`, signed for the GitHub account that opened it. That shows the wallet's key signed the message. It does not decide the appeal: a reviewer does that and records the decision in the repository.`,
        '',
        'If you edit the issue, this comment is updated.',
      ].join('\n'),
    };
  }

  const address = appealAddress(body);
  const lines = [COMMENT_MARKER, `**Signature check: unverified.** Reason: ${check.reason}.`, ''];
  if (address !== undefined) lines.push(`Address read from the issue: \`${address}\``, '');
  if (address !== undefined && isGithubLogin(login)) {
    lines.push(
      "To verify, sign exactly this message with the wallet's key, change nothing in it, paste the signature into the Signature field and edit the issue:",
      '',
      '```',
      appealMessage(address, login, genesis),
      '```',
      '',
    );
  } else {
    lines.push("To verify, fill in the Wallet address and Signature fields as the issue form describes, then edit the issue.", '');
  }
  lines.push('Never post a seed phrase or private key: the signature is all that is needed. This comment is updated when you edit the issue.');
  return { result: 'unverified', comment: lines.join('\n') };
}

/**
 * Run the checker in the workflow: read the event file, write the comment file and the `result` output. An event file
 * that is not JSON counts as an issue with nothing in it; one that cannot be read at all is an error.
 */
export function runVerifyIssue(env: Record<string, string | undefined> = process.env): IssueVerdict {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath === undefined || eventPath === '') throw new Error('GITHUB_EVENT_PATH is not set');
  let event: unknown = null;
  const raw = readFileSync(eventPath, 'utf8');
  try {
    event = JSON.parse(raw);
  } catch {
    // Nothing usable in the payload: judged as an empty issue below.
  }
  const verdict = judgeIssueEvent(event);

  const dir = env.RUNNER_TEMP === undefined || env.RUNNER_TEMP === '' ? tmpdir() : env.RUNNER_TEMP;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, COMMENT_FILE), verdict.comment);
  if (env.GITHUB_OUTPUT !== undefined && env.GITHUB_OUTPUT !== '') appendFileSync(env.GITHUB_OUTPUT, `result=${verdict.result}\n`);
  return verdict;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.error(`appeal check: ${runVerifyIssue().result}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
