import type { Address, Channel, Planck, Rules, Transfer } from '../types.ts';

/** The label `rules.systemAccounts` gives the faucet. */
const FAUCET_LABEL = 'faucet';

export type SourceKind = 'miner-paid' | 'miner' | 'validator' | 'wallet';

/** FLOP that one sender sent to a wallet, before or since activation. */
export interface FundingSource {
  from: Address;
  amount: Planck;
  kind: SourceKind;
  /** True for transfers earlier than the activation time. */
  before: boolean;
}

/** Where a wallet's vouchers could have come from, as far as the recorded transfers show. */
export interface Funding {
  vouchers: Planck;
  /** What the wallet held at the activation block. */
  carry: Planck;
  /** Faucet grants to the wallet before activation. */
  faucetBefore: Planck;
  /** The part of the carry that the faucet cannot cover and that other (non-system) wallets sent. */
  carryOther: Planck;
  /** Faucet grants to the wallet at or after activation. */
  faucetSince: Planck;
  /** Vouchers that the explained part of the carry and the grants since activation do not cover. */
  unexplained: Planck;
  /** Every inbound non-system transfer, grouped by sender and by `before`, largest first. */
  sources: FundingSource[];
}

/** Miners that a settled channel paid, at any time: channels with status `settled` and at least one planck escrowed. */
export function paidMinersFrom(channels: Channel[]): Set<Address> {
  const paid = new Set<Address>();
  for (const channel of channels) {
    if (channel.status === 'settled' && channel.escrow >= 1n) paid.add(channel.miner);
  }
  return paid;
}

function kindOf(
  sender: Address,
  paidMiners: ReadonlySet<Address>,
  sponsoredMiners: ReadonlySet<Address> | undefined,
  validators: ReadonlySet<Address>,
): SourceKind {
  if (paidMiners.has(sender)) return 'miner-paid';
  if (sponsoredMiners?.has(sender)) return 'miner';
  if (validators.has(sender)) return 'validator';
  return 'wallet';
}

/** Largest amount first, then address (code-unit order), then the since-activation row before the before row. */
function bySize(a: FundingSource, b: FundingSource): number {
  if (a.amount !== b.amount) return a.amount > b.amount ? -1 : 1;
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  if (a.before !== b.before) return a.before ? 1 : -1;
  return 0;
}

/**
 * How much of wallet `a`'s `vouchers` its funding explains, from the transfers in `transfers` (only those
 * to `a` count; self-transfers and transfers from any system account other than the faucet are ignored).
 *
 * Only the faucet explains a starting balance, so the carry counts against the wallet only where another
 * wallet's transfer before activation could have supplied it:
 *
 *   carryOther  = min(otherBefore, max(0, carry - faucetBefore))
 *   unexplained = max(0, vouchers - (carry - carryOther) - faucetSince)
 *
 * where `otherBefore` is what non-system senders sent to `a` before activation. A carry of unknown origin
 * (an older faucet, genesis) leaves `carryOther` at 0, so it stays explained and the result errs low.
 * "Before" means earlier than `rules.activation.at`.
 *
 * `paidMiners`, `sponsoredMiners` and `validators` only set each source's kind; a sender in several sets
 * takes the first of miner-paid, miner, validator, wallet. Pure and all bigint: no I/O, no clock.
 */
export function fundingFor(
  a: Address,
  vouchers: Planck,
  carry: Planck,
  transfers: Transfer[],
  paidMiners: ReadonlySet<Address>,
  validators: ReadonlySet<Address>,
  rules: Rules,
  sponsoredMiners?: ReadonlySet<Address>,
): Funding {
  const activationMs = Date.parse(rules.activation.at);
  if (Number.isNaN(activationMs)) throw new RangeError(`activation.at is not a date: ${rules.activation.at}`);
  const faucet = rules.systemAccounts.find((account) => account.label === FAUCET_LABEL)?.address;
  if (faucet === undefined) throw new Error(`rules.systemAccounts has no account labelled "${FAUCET_LABEL}"`);
  const system = new Set(rules.systemAccounts.map((account) => account.address));

  let faucetBefore = 0n;
  let faucetSince = 0n;
  let otherBefore = 0n;
  const grouped = new Map<string, FundingSource>();

  for (const t of transfers) {
    if (t.to !== a || t.from === a) continue;
    const before = t.at < activationMs;
    if (t.from === faucet) {
      if (before) faucetBefore += t.amount;
      else faucetSince += t.amount;
      continue;
    }
    if (system.has(t.from)) continue;

    if (before) otherBefore += t.amount;
    const key = `${t.from}|${before}`;
    const existing = grouped.get(key);
    if (existing === undefined) {
      grouped.set(key, { from: t.from, amount: t.amount, kind: kindOf(t.from, paidMiners, sponsoredMiners, validators), before });
    } else {
      existing.amount += t.amount;
    }
  }

  const uncovered = carry > faucetBefore ? carry - faucetBefore : 0n;
  const carryOther = otherBefore < uncovered ? otherBefore : uncovered;
  const remaining = vouchers - (carry - carryOther) - faucetSince;
  const unexplained = remaining > 0n ? remaining : 0n;

  return {
    vouchers,
    carry,
    faucetBefore,
    carryOther,
    faucetSince,
    unexplained,
    sources: [...grouped.values()].sort(bySize),
  };
}
