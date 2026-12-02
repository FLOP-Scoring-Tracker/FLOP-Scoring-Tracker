import { readFileSync } from 'node:fs';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { parse } from 'yaml';
import type { Planck, Rules } from './types.ts';
import { parseFlop } from './units.ts';

type Obj = Record<string, unknown>;

const HASH = /^0x[0-9a-fA-F]{64}$/;
const SS58_PREFIX = 42;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function fail(field: string, problem: string): never {
  throw new Error(`${field} ${problem}`);
}

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function join(prefix: string, key: string): string {
  return prefix === '' ? key : `${prefix}.${key}`;
}

function section(parent: Obj, key: string, prefix = ''): Obj {
  const value = parent[key];
  if (!isObject(value)) fail(join(prefix, key), 'is missing or not a mapping');
  return value;
}

function text(parent: Obj, key: string, prefix = ''): string {
  const value = parent[key];
  if (typeof value !== 'string' || value.trim() === '') {
    fail(join(prefix, key), 'is missing or not a non-empty string');
  }
  return value;
}

function pattern(parent: Obj, key: string, prefix: string, regex: RegExp, expected: string): string {
  const value = text(parent, key, prefix);
  if (!regex.test(value)) fail(join(prefix, key), `must be ${expected} (got ${describe(value)})`);
  return value;
}

/** A FLOP amount written as a quoted decimal string, such as "0.4". */
function flop(parent: Obj, key: string, prefix: string): Planck {
  const field = join(prefix, key);
  const value = parent[key];
  if (typeof value !== 'string') {
    fail(field, `must be a quoted FLOP string such as "0.4" (got ${describe(value)})`);
  }
  try {
    return parseFlop(value);
  } catch (error) {
    return fail(field, `is not a FLOP amount: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function integer(parent: Obj, key: string, prefix: string, min: number): number {
  const value = parent[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    fail(join(prefix, key), `must be an integer of at least ${min} (got ${describe(value)})`);
  }
  return value;
}

function positiveNumber(parent: Obj, key: string, prefix: string): number {
  const value = parent[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(join(prefix, key), `must be a number above 0 (got ${describe(value)})`);
  }
  return value;
}

function timestamp(parent: Obj, key: string, prefix: string): string {
  const value = pattern(parent, key, prefix, UTC_TIMESTAMP, 'a UTC time such as 2026-11-30T06:51:13Z');
  const ms = Date.parse(value);
  // Date.parse rolls impossible days (such as 31 February) forward; the round trip catches that.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    fail(join(prefix, key), `is not a real date (got ${describe(value)})`);
  }
  return value;
}

const CARRY_METHODS = ['state', 'explorer'] as const;

/** `carryMethod` is optional: absent is allowed, anything present must be one of the known methods. */
function carryMethod(parent: Obj): Rules['carryMethod'] {
  const value = parent.carryMethod;
  if (value === undefined) return undefined;
  const method = CARRY_METHODS.find((known) => known === value);
  if (method === undefined) {
    fail('carryMethod', `must be "state" or "explorer" (got ${describe(value)})`);
  }
  return method;
}

const EVENT_NAME = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

/** `takedownEvents` is optional: absent is allowed, anything present must be a list of distinct `section.method` names. */
function takedownEvents(parent: Obj): string[] | undefined {
  const value = parent.takedownEvents;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail('takedownEvents', `must be a list of section.method names (got ${describe(value)})`);
  const names = value.map((entry: unknown, index) => {
    if (typeof entry !== 'string' || !EVENT_NAME.test(entry)) {
      fail(`takedownEvents[${index}]`, `must be a section.method name such as "balances.Slashed" (got ${describe(entry)})`);
    }
    return entry;
  });
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) fail('takedownEvents', `lists ${repeated} twice`);
  return names;
}

/** `drainThreshold` is optional: absent is allowed, anything present needs a `pct` from 1 to 100 and a `minFlop`. */
function drainThreshold(parent: Obj): Rules['drainThreshold'] {
  if (parent.drainThreshold === undefined) return undefined;
  const entry = section(parent, 'drainThreshold');
  const pct = integer(entry, 'pct', 'drainThreshold', 1);
  if (pct > 100) fail('drainThreshold.pct', `must be at most 100 (got ${pct})`);
  return { pct, minFlop: flop(entry, 'minFlop', 'drainThreshold') };
}

/** Whether `address` is a valid SS58 address written with the prefix-42 ("5...") encoding this chain uses. */
function isCanonicalAddress(address: string): boolean {
  try {
    return encodeAddress(decodeAddress(address), SS58_PREFIX) === address;
  } catch {
    return false;
  }
}

function validate(raw: unknown): Rules {
  if (!isObject(raw)) throw new Error('the file must hold a mapping at the top level');

  const version = text(raw, 'version');
  const genesis = pattern(raw, 'genesis', '', HASH, 'a 0x-prefixed 32-byte hex hash');
  const rpc = pattern(raw, 'rpc', '', /^wss?:\/\/\S+$/, 'a ws:// or wss:// URL');
  const explorer = pattern(raw, 'explorer', '', /^https?:\/\/\S+$/, 'an http:// or https:// URL');
  const voucherAsset = pattern(raw, 'voucherAsset', '', HASH, 'a 0x-prefixed 32-byte hex hash');

  const activation = section(raw, 'activation');
  const faucet = section(raw, 'faucet');
  const estimate = section(raw, 'estimate');
  const loops = section(raw, 'loops');
  const links = section(raw, 'links');
  const hubs = section(raw, 'hubs');

  const method = carryMethod(raw);
  const events = takedownEvents(raw);
  const drain = drainThreshold(raw);

  const rawAccounts = raw.systemAccounts;
  if (!Array.isArray(rawAccounts)) fail('systemAccounts', 'is missing or not a list');
  const systemAccounts = rawAccounts.map((entry: unknown, index) => {
    const prefix = `systemAccounts[${index}]`;
    if (!isObject(entry)) fail(prefix, 'is not a mapping');
    const address = text(entry, 'address', prefix);
    if (!isCanonicalAddress(address)) {
      fail(`${prefix}.address`, `must be a valid SS58 address in the canonical prefix-42 form (got ${describe(address)})`);
    }
    return { address, label: text(entry, 'label', prefix) };
  });

  const rawSources = section(raw, 'sources');
  const sources: Rules['sources'] = {};
  for (const key of Object.keys(rawSources)) {
    const prefix = `sources.${key}`;
    const entry = section(rawSources, key, 'sources');
    const url = pattern(entry, 'url', prefix, /^https:\/\/\S+$/, 'an https:// URL');
    sources[key] = { url, quote: text(entry, 'quote', prefix) };
  }

  return {
    version,
    genesis,
    rpc,
    explorer,
    voucherAsset,
    activation: { at: timestamp(activation, 'at', 'activation'), block: integer(activation, 'block', 'activation', 0) },
    ...(method === undefined ? {} : { carryMethod: method }),
    ...(events === undefined ? {} : { takedownEvents: events }),
    ...(drain === undefined ? {} : { drainThreshold: drain }),
    faucet: { grant: flop(faucet, 'grant', 'faucet'), windowHours: positiveNumber(faucet, 'windowHours', 'faucet') },
    estimate: {
      carryAllowance: flop(estimate, 'carryAllowance', 'estimate'),
      bufferPct: integer(estimate, 'bufferPct', 'estimate', 0),
      bufferFlat: flop(estimate, 'bufferFlat', 'estimate'),
    },
    loops: { dust: flop(loops, 'dust', 'loops'), maxIntermediates: integer(loops, 'maxIntermediates', 'loops', 0) },
    links: { minTransfer: flop(links, 'minTransfer', 'links'), hubDegree: integer(links, 'hubDegree', 'links', 1) },
    hubs: { maxTransactions: integer(hubs, 'maxTransactions', 'hubs', 1), maxCounterparties: integer(hubs, 'maxCounterparties', 'hubs', 1) },
    systemAccounts,
    staleAfterHours: positiveNumber(raw, 'staleAfterHours', ''),
    sources,
  };
}

/**
 * Read and validate the rules file. FLOP amounts are quoted decimal strings in the file and planck
 * bigints in the result. Throws an Error that names the first field that is missing or wrong.
 * Fields it does not know are ignored.
 */
export function loadRules(path = 'config/rules.yaml'): Rules {
  const raw: unknown = parse(readFileSync(path, 'utf8'));
  try {
    return validate(raw);
  } catch (error) {
    throw new Error(`Invalid rules in ${path}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}
