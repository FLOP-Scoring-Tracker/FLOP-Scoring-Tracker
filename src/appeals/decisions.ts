import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { AppealDecision } from '../types.ts';
import { normaliseAddress } from '../units.ts';

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string (got ${describe(value)})`);
  return value;
}

/** One entry of the decisions file, or the first thing wrong with it as an Error. */
function readEntry(raw: unknown): AppealDecision {
  if (!isObject(raw)) throw new Error('is not a mapping');

  const { issue, address, outcome, decidedAt } = raw;
  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1) {
    throw new Error(`issue must be the appeal issue's number, a whole number above 0 (got ${describe(issue)})`);
  }
  const normalised = typeof address === 'string' ? normaliseAddress(address.trim()) : undefined;
  if (normalised === undefined) throw new Error(`address must be a wallet address in the "5..." form (got ${describe(address)})`);
  if (outcome !== 'upheld' && outcome !== 'rejected') throw new Error(`outcome must be "upheld" or "rejected" (got ${describe(outcome)})`);
  const reason = nonEmpty(raw, 'reason');
  const decidedBy = nonEmpty(raw, 'decidedBy');
  if (typeof decidedAt !== 'string' || !UTC_TIMESTAMP.test(decidedAt)) {
    throw new Error(`decidedAt must be a UTC time such as 2026-12-05T10:00:00Z (got ${describe(decidedAt)})`);
  }
  const ms = Date.parse(decidedAt);
  // Date.parse rolls impossible days (such as 31 February) forward; the round trip catches that.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== decidedAt.slice(0, 19)) {
    throw new Error(`decidedAt is not a real date (got ${describe(decidedAt)})`);
  }
  return { issue, address: normalised, outcome, reason: reason.trim(), decidedBy: decidedBy.trim(), decidedAt };
}

/**
 * Read `decisions/appeals.yaml`: the list of appeal decisions that `advanceFlags` applies. An entry that is not valid
 * is skipped with a reason in `errors` ("entry 3: outcome must be ..."), as is a second entry for an issue that has one,
 * so a bad entry never reaches `advanceFlags`, which throws on a date it cannot read. A file that is missing, not YAML
 * or not a list gives no entries and one error; an empty file is an empty list. It never throws.
 */
export function loadAppealDecisions(path = 'decisions/appeals.yaml'): { entries: AppealDecision[]; errors: string[] } {
  const entries: AppealDecision[] = [];
  const errors: string[] = [];

  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return { entries, errors: [`${path} could not be read: ${reason}`] };
  }
  if (raw === null || raw === undefined) return { entries, errors };
  if (!Array.isArray(raw)) return { entries, errors: [`${path} must hold a list of entries`] };

  const firstFor = new Map<number, number>();
  raw.forEach((item: unknown, index) => {
    const number = index + 1;
    try {
      const entry = readEntry(item);
      const earlier = firstFor.get(entry.issue);
      if (earlier !== undefined) {
        errors.push(`entry ${number}: issue ${entry.issue} already has entry ${earlier}; only the first is used`);
        return;
      }
      firstFor.set(entry.issue, number);
      entries.push(entry);
    } catch (error) {
      errors.push(`entry ${number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return { entries, errors };
}
