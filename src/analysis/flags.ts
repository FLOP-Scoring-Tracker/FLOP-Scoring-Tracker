import type { Address, AppealDecision, Channel, Colour, Planck, Rules, Transfer } from '../types.ts';
import { formatFlop } from '../units.ts';
import { estimateAt } from './estimate.ts';
import type { Funding } from './funding.ts';
import type { Group } from './groups.ts';
import { relayed, type Loop } from './loops.ts';

/** The wording of each flag. The fixed sentences come from the design; a short factual detail may follow. */
const NONE_REASON = 'At or under the estimate.';
const GREY_REASON = 'Above the estimate, covered by its own faucet grants and starting balance.';
const AMBER_REASON = "Holds more vouchers than the faucet allows. Here's where the extra FLOP came from.";
const RED_REASON = 'Likely acting against FLOP testnet scoring rules';
const UNCLEAR_RULE = 'rule unclear: miner- or validator-funded inference';
const CLEARED_ON_APPEAL = 'cleared on appeal';

/** A colour that is shown as a flag. */
function isFlag(colour: Colour): boolean {
  return colour === 'amber' || colour === 'red';
}

/** An amount as FLOP with one decimal and thousands separators. It truncates, so it never overstates. */
function flopText(amount: Planck): string {
  const [whole = '0', fraction = '0'] = formatFlop(amount, 1).split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`;
}

function shortAddress(address: Address): string {
  return `${address.slice(0, 6)}…`;
}

/**
 * The colour of one wallet at one moment, from what it holds, what the faucet allows and what its funding explains.
 *
 * | Condition | Colour |
 * | --- | --- |
 * | `vouchers <= estimate` | none |
 * | above the estimate, nothing unexplained | grey |
 * | above the estimate, something unexplained, no loop | amber |
 * | above the estimate, something unexplained, any loop | red |
 *
 * `loops` are those of the wallet or its group (see `findLoops`); a loop below `rules.loops.dust` is not one.
 * An amber whose funding includes a miner or a validator, and that has no loop, adds "rule unclear: miner- or
 * validator-funded inference": FLOP's rules do not say whether spending such FLOP on inference is allowed.
 */
export function classify(
  vouchers: Planck,
  estimate: Planck,
  f: Funding,
  loops: Loop[],
  rules: Rules,
): { colour: Colour; reason: string } {
  if (vouchers <= estimate) return { colour: 'none', reason: NONE_REASON };
  if (f.unexplained <= 0n) return { colour: 'grey', reason: GREY_REASON };

  const real = loops.filter((loop) => loop.returned >= rules.loops.dust);
  const [largest] = [...real].sort((a, b) => (a.returned > b.returned ? -1 : a.returned < b.returned ? 1 : 0));
  if (largest !== undefined) {
    const detail =
      real.length === 1
        ? `Loop with miner ${shortAddress(largest.miner)}: ${flopText(largest.returned)} FLOP returned.`
        : `Loops with ${real.length} miners, the largest ${shortAddress(largest.miner)}: ${flopText(largest.returned)} FLOP returned.`;
    return { colour: 'red', reason: `${RED_REASON}. ${detail}` };
  }

  const minerFunded = f.sources.some((s) => s.amount > 0n && (s.kind === 'miner' || s.kind === 'validator' || s.kind === 'miner-paid'));
  return { colour: 'amber', reason: minerFunded ? `${AMBER_REASON} (${UNCLEAR_RULE})` : AMBER_REASON };
}

/** FLOP that a group's members passed among themselves and kept out of their own colour. */
export interface Linked {
  group: string;
  received: Planck;
}

/** A wallet's colour after its group has been taken into account. */
export interface GroupFlag {
  colour: Colour;
  reason: string;
  /** Set for every address that is in a group. */
  group?: string;
  /** True when the colour comes from the group and not from the wallet's own evidence. */
  viaGroup: boolean;
  /** Set for a member that received FLOP from flagged members but has not spent it: shown, not coloured. */
  linked?: Linked;
}

/** Sum of the transfers' amounts by a key. */
function addTo<K>(map: Map<K, Planck>, key: K, amount: Planck): void {
  map.set(key, (map.get(key) ?? 0n) + amount);
}

/** What each member of one group sent into, and received from, its flagged members, from `group.links` only. */
function flowsOf(group: Group, flagged: ReadonlySet<Address>, system: ReadonlySet<Address>) {
  const members = new Set(group.agents);
  const sent = new Map<Address, Planck>();
  const received = new Map<Address, Planck>();
  // Through a go-between X: what members sent X, and what X sent members.
  const intoX = new Map<Address, Transfer[]>();
  const outOfX = new Map<Address, Transfer[]>();
  const add = (all: Map<Address, Transfer[]>, x: Address, t: Transfer): void => {
    const found = all.get(x);
    if (found === undefined) all.set(x, [t]);
    else found.push(t);
  };

  const seen = new Set<string>();
  for (const t of group.links) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (t.amount < 1n || t.from === t.to || system.has(t.from) || system.has(t.to)) continue;
    const fromMember = members.has(t.from);
    const toMember = members.has(t.to);
    if (fromMember && toMember) {
      if (flagged.has(t.to)) addTo(sent, t.from, t.amount);
      if (flagged.has(t.from)) addTo(received, t.to, t.amount);
    } else if (fromMember) {
      add(intoX, t.to, t);
    } else if (toMember) {
      add(outOfX, t.from, t);
    }
  }

  // Through X, FLOP counts only as X passes it on after it arrived (see `relayed`). A member sent into the flagged
  // members what X passed from its own sends on to flagged members; a member received what X passed to it from
  // what flagged members had sent X.
  const passed = (legIn: Transfer[], legOut: Transfer[]): Planck => relayed(legIn, legOut).reduce((sum, r) => sum + r.amount, 0n);
  for (const [x, outs] of outOfX) {
    const ins = intoX.get(x) ?? [];
    const toFlagged = outs.filter((t) => flagged.has(t.to));
    const fromFlagged = ins.filter((t) => flagged.has(t.from));
    for (const m of new Set(ins.map((t) => t.from))) addTo(sent, m, passed(ins.filter((t) => t.from === m), toFlagged));
    for (const m of new Set(outs.map((t) => t.to))) addTo(received, m, passed(fromFlagged, outs.filter((t) => t.to === m)));
  }
  return { sent, received };
}

/**
 * Carry a group's flag to its members. Under FLOP's common-control rule, linked wallets count as one participant,
 * so a member below the estimate does not escape the flag its group has.
 *
 * A group's colour is the most severe of its members' own colours: red over amber. Grey and none give the group
 * no flag. A member whose own colour is amber or red keeps it (`viaGroup: false`). A member whose own colour
 * is none or grey inherits the group's colour, with `viaGroup: true`, when it
 *
 *  - **sent** at least `rules.links.minTransfer` to members whose own colour is amber or red, or
 *  - **received** at least `minTransfer` from such members and turned it into vouchers: the smaller of what it
 *    received and its `unexplained` funding is at least `minTransfer`.
 *
 * Sent and received are measured from `group.links` only. Through a go-between X, FLOP counts only as X passes it
 * on after it arrived: X's payments to flagged members count as sent by a member only up to what that member had
 * sent X by then, and X's payments to a member count as received only up to what flagged members had sent X by then. A member that received that much but has nothing unexplained gets `linked` and no colour: anyone can
 * send FLOP to any address, so being tipped is not a flag. It is checked again on every run.
 *
 * Every address in `own` is returned, plus every group member that `own` lacks (taken as none). Every address in
 * a group gets `group`. Pure: it changes none of its arguments.
 */
export function inheritGroupFlags(
  own: Map<Address, { colour: Colour; reason: string }>,
  groups: Group[],
  fundings: Map<Address, Funding>,
  rules: Rules,
): Map<Address, GroupFlag> {
  const { minTransfer } = rules.links;
  const system = new Set(rules.systemAccounts.map((account) => account.address));

  const decided = new Map<Address, GroupFlag>();
  const owned = (address: Address): { colour: Colour; reason: string } => own.get(address) ?? { colour: 'none', reason: NONE_REASON };

  for (const group of groups) {
    const members = group.agents.filter((a) => !decided.has(a)); // a member of an earlier group stays there
    const flagged = new Set(members.filter((a) => isFlag(owned(a).colour)));
    const groupColour: Colour | undefined = members.some((a) => owned(a).colour === 'red') ? 'red' : flagged.size > 0 ? 'amber' : undefined;
    const { sent, received } = flowsOf({ ...group, agents: members }, flagged, system);

    for (const address of members) {
      const mine = owned(address);
      const base: GroupFlag = { colour: mine.colour, reason: mine.reason, group: group.id, viaGroup: false };
      if (groupColour === undefined || isFlag(mine.colour)) {
        decided.set(address, base);
        continue;
      }
      const sentIn = sent.get(address) ?? 0n;
      if (sentIn >= minTransfer) {
        const reason =
          groupColour === 'red'
            ? `Sent FLOP to wallets in group ${group.id}, which is likely acting against FLOP testnet scoring rules.`
            : `Sent FLOP to wallets in group ${group.id}, which holds more vouchers than the faucet allows.`;
        decided.set(address, { colour: groupColour, reason, group: group.id, viaGroup: true });
        continue;
      }
      const got = received.get(address) ?? 0n;
      if (got < minTransfer) {
        decided.set(address, base);
        continue;
      }
      const unexplained = fundings.get(address)?.unexplained ?? 0n;
      const spent = got < unexplained ? got : unexplained;
      if (spent >= minTransfer) {
        const reason = `Received FLOP from wallets in group ${group.id} and spent it on inference.`;
        decided.set(address, { colour: groupColour, reason, group: group.id, viaGroup: true });
      } else {
        decided.set(address, { ...base, linked: { group: group.id, received: got } });
      }
    }
  }

  const result = new Map<Address, GroupFlag>();
  for (const [address, mine] of own) {
    result.set(address, decided.get(address) ?? { colour: mine.colour, reason: mine.reason, viaGroup: false });
  }
  for (const [address, flag] of decided) if (!result.has(address)) result.set(address, flag);
  return result;
}

/** One change of colour (or one re-check under a new rule version) in a wallet's flag history. */
export interface FlagHistoryEntry {
  at: number;
  from: Colour;
  to: Colour;
  ruleVersion: string;
  reason: string;
}

/** The latest appeal decision about a wallet. */
export interface FlagAppeal {
  issue: number;
  outcome: 'upheld' | 'rejected';
  /** Epoch milliseconds. */
  decidedAt: number;
}

/** What the tracker has recorded about one wallet's flag. */
export interface FlagRecord {
  address: Address;
  colour: Colour;
  /** When the wallet last went from none or grey to amber or red; null while it is neither. */
  since: number | null;
  group?: string;
  /** True when the colour comes from the wallet's group, not from its own evidence. */
  viaGroup?: boolean;
  linked?: Linked;
  history: FlagHistoryEntry[];
  appeal?: FlagAppeal;
}

/** One wallet's colour this run: what `classify` or `inheritGroupFlags` returned for it. */
export interface NextFlag {
  colour: Colour;
  reason: string;
  group?: string;
  viaGroup?: boolean;
  linked?: Linked;
}

/** The latest decision for each address: the latest `decidedAt`, then the higher issue number. */
function latestDecisions(appeals: AppealDecision[]): Map<Address, FlagAppeal> {
  const latest = new Map<Address, FlagAppeal>();
  for (const decision of appeals) {
    const decidedAt = Date.parse(decision.decidedAt);
    if (Number.isNaN(decidedAt)) {
      throw new RangeError(`appeal #${decision.issue} has a decidedAt that is not a date: ${JSON.stringify(decision.decidedAt)}`);
    }
    const known = latest.get(decision.address);
    if (known === undefined || decidedAt > known.decidedAt || (decidedAt === known.decidedAt && decision.issue > known.issue)) {
      latest.set(decision.address, { issue: decision.issue, outcome: decision.outcome, decidedAt });
    }
  }
  return latest;
}

function copyRecord(record: FlagRecord): FlagRecord {
  const copy: FlagRecord = { ...record, history: record.history.map((entry) => ({ ...entry })) };
  if (record.linked !== undefined) copy.linked = { ...record.linked };
  if (record.appeal !== undefined) copy.appeal = { ...record.appeal };
  return copy;
}

/**
 * Move every wallet's flag record on by one run.
 *
 * - A change of colour appends to `history`, with the rule version in force. `since` is set when a wallet goes
 *   from none or grey to amber or red, kept while it stays amber or red, and cleared when it drops back. A flag
 *   inherited from a group says "via group <id>" in the history.
 * - An upheld appeal (the latest decision for the wallet) sets the colour to none with the reason "cleared on
 *   appeal", unless `newEvidenceAfter(address, decidedAt)` says there is new evidence since the decision (a new
 *   loop transfer or new unexplained inflow, judged by the caller); then the wallet takes its computed colour
 *   again and the history says so. A rejected appeal is recorded and changes nothing.
 * - When the rule version is not the one of a wallet's latest history entry, its flag is re-classified under the
 *   new rules, and the history entry names both versions: "rules <old> → <new>: <reason>". A wallet that stays
 *   the same colour still gets that entry, so the version is recorded once.
 * - A wallet in `prev` that is not in `next` keeps its record: the indexer decides when a record is stale.
 *
 * Pure: the clock is `now` and nothing else, and `prev` is not changed.
 */
export function advanceFlags(
  prev: Map<Address, FlagRecord>,
  next: Map<Address, NextFlag>,
  now: number,
  ruleVersion: string,
  appeals: AppealDecision[],
  newEvidenceAfter: (a: Address, t: number) => boolean,
): Map<Address, FlagRecord> {
  const decisions = latestDecisions(appeals);
  const result = new Map<Address, FlagRecord>();
  for (const [address, record] of prev) result.set(address, copyRecord(record));

  for (const [address, entry] of next) {
    const before = result.get(address);
    const from: Colour = before?.colour ?? 'none';
    const history = before === undefined ? [] : before.history;
    const appeal = decisions.get(address) ?? before?.appeal;

    let colour = entry.colour;
    let reason = entry.reason;
    let viaGroup = entry.viaGroup;
    let cleared = false;
    if (appeal?.outcome === 'upheld' && isFlag(colour)) {
      if (!newEvidenceAfter(address, appeal.decidedAt)) {
        cleared = true;
        colour = 'none';
        reason = CLEARED_ON_APPEAL;
        if (viaGroup !== undefined) viaGroup = false;
      } else if (!isFlag(from)) {
        reason = `Raised again on new evidence after appeal #${appeal.issue}: ${reason}`;
      }
    }
    if (!cleared && entry.viaGroup === true && entry.group !== undefined) reason = `${reason} (via group ${entry.group})`;

    const last = history[history.length - 1];
    const versionChanged = last !== undefined && last.ruleVersion !== ruleVersion;
    if (colour !== from || versionChanged) {
      history.push({
        at: now,
        from,
        to: colour,
        ruleVersion,
        reason: versionChanged ? `rules ${last.ruleVersion} → ${ruleVersion}: ${reason}` : reason,
      });
    }

    const record: FlagRecord = {
      address,
      colour,
      since: isFlag(colour) ? (isFlag(from) ? (before?.since ?? now) : now) : null,
      history,
    };
    if (entry.group !== undefined) record.group = entry.group;
    if (viaGroup !== undefined) record.viaGroup = viaGroup;
    if (entry.linked !== undefined) record.linked = { ...entry.linked };
    if (appeal !== undefined) record.appeal = { ...appeal };
    result.set(address, record);
  }
  return result;
}

/**
 * When a wallet that is over the estimate today was first over it, from chain history: for launch, so that
 * day one does not show every flagged wallet as new.
 *
 * `amberSince` is the first settle time, at or after activation, at which the cumulative settled escrow since
 * activation exceeded `estimateAt(rules, t)`. `redSince` is the later of `amberSince` and the time the first
 * loop's returns reached the dust threshold; a loop that closed before activation gives `amberSince`. Both are
 * null if the wallet never crossed the estimate, and `redSince` is also null with no loop.
 *
 * `channels` are the wallet's own, `loops` those of the wallet or its group (see `findLoops`). Pure.
 */
export function backfillSince(
  channels: Channel[],
  loops: Loop[],
  rules: Rules,
): { amberSince: number | null; redSince: number | null } {
  const activationMs = Date.parse(rules.activation.at);
  if (Number.isNaN(activationMs)) throw new RangeError(`activation.at is not a date: ${rules.activation.at}`);

  const settled = channels
    .filter((c): c is Channel & { settledAt: number } => c.status === 'settled' && c.settledAt !== undefined && c.settledAt >= activationMs)
    .sort((a, b) => (a.settledAt !== b.settledAt ? a.settledAt - b.settledAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let amberSince: number | null = null;
  let cumulative = 0n;
  for (const channel of settled) {
    cumulative += channel.escrow;
    if (cumulative > estimateAt(rules, channel.settledAt)) {
      amberSince = channel.settledAt;
      break;
    }
  }
  if (amberSince === null) return { amberSince: null, redSince: null };

  const closed = loops.filter((l) => l.returned >= rules.loops.dust).map((l) => l.reachedDustAt);
  if (closed.length === 0) return { amberSince, redSince: null };
  return { amberSince, redSince: Math.max(amberSince, Math.min(...closed)) };
}
