/**
 * The public comment for each recorded appeal decision, and the record of which ones were posted. This file only
 * works out what is pending and reads and writes `data/appeals-posted.json`; the scheduled workflow that posts the
 * comments and closes the issues uses it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stableJson } from '../state/store.ts';
import type { AppealDecision } from '../types.ts';

/** The issues whose decision comment has been posted, one JSON list of issue numbers. */
export const POSTED_PATH = 'data/appeals-posted.json';

export interface AppealComment {
  issue: number;
  /** What the decision was, for the label the issue gets. */
  outcome: AppealDecision['outcome'];
  body: string;
  close: true;
}

/** The comment for one decision: the outcome, what it does to the flag, the reason and who decided. */
function commentFor(decision: AppealDecision): string {
  const { issue, address, outcome, reason, decidedBy, decidedAt } = decision;
  const decided = `Decided by \`${decidedBy.replaceAll('`', "'")}\` on ${decidedAt}. The decision is recorded in \`decisions/appeals.yaml\` and shown on the wallet's page.`;
  if (outcome === 'upheld') {
    return [
      `Appeal #${issue} is upheld. The flag on \`${address}\` is cleared on appeal.`,
      '',
      `Reason: ${reason}`,
      '',
      `${decided} New evidence after this decision can raise the flag again.`,
    ].join('\n');
  }
  return [`Appeal #${issue} is rejected. The flag on \`${address}\` stays as it is.`, '', `Reason: ${reason}`, '', decided].join('\n');
}

/**
 * A comment for each decision whose issue is not in `posted`, lowest issue number first, each closing its issue. An
 * issue with two decisions gets one comment, from the first in the list. Neither argument is changed.
 */
export function pendingAppealComments(decisions: AppealDecision[], posted: Set<number>): AppealComment[] {
  const firstFor = new Map<number, AppealDecision>();
  for (const decision of decisions) {
    if (!posted.has(decision.issue) && !firstFor.has(decision.issue)) firstFor.set(decision.issue, decision);
  }
  return [...firstFor.values()]
    .sort((a, b) => a.issue - b.issue)
    .map((decision) => ({ issue: decision.issue, outcome: decision.outcome, body: commentFor(decision), close: true }));
}

/**
 * The issue numbers in the posted file; none when there is no file. A file that cannot be read is an error, not an
 * empty list: reading it as empty would post every comment again.
 */
export function readPostedAppeals(path = POSTED_PATH): Set<number> {
  if (!existsSync(path)) return new Set();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!Array.isArray(raw) || !raw.every((n) => Number.isSafeInteger(n) && (n as number) > 0)) {
    throw new Error(`${path} must hold a list of issue numbers`);
  }
  return new Set(raw as number[]);
}

/** Write the posted issue numbers, sorted, through a temporary file so the file is never half-written. */
export function writePostedAppeals(posted: Set<number>, path = POSTED_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, stableJson([...posted].sort((a, b) => a - b)));
  renameSync(temp, path);
}
