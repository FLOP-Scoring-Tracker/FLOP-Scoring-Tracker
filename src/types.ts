export type Address = string;
export type Planck = bigint;
export type Colour = 'none' | 'grey' | 'amber' | 'red';

export interface Rules {
  version: string;
  genesis: string;
  rpc: string;
  explorer: string;
  voucherAsset: string;
  activation: { at: string; block: number };
  /** How the activation-block balances were last read: from the node's state, or from the explorer. */
  carryMethod?: 'state' | 'explorer';
  /** On-chain events (`section.method`) that show FLOP acting on a wallet: slashing or a lost sponsorship. */
  takedownEvents?: string[];
  /** A flagged agent's vouchers falling by at least `pct` percent and at least `minFlop` count as drained. */
  drainThreshold?: { pct: number; minFlop: Planck };
  faucet: { grant: Planck; windowHours: number };
  estimate: { carryAllowance: Planck; bufferPct: number; bufferFlat: Planck };
  loops: { dust: Planck; maxIntermediates: number };
  links: { minTransfer: Planck; hubDegree: number };
  /** A counterparty with more transactions than `maxTransactions` is not read and counts as a hub. */
  /** A candidate with more distinct counterparties than `maxCounterparties` has its counterparties left unread. */
  hubs: { maxTransactions: number; maxCounterparties: number };
  systemAccounts: { address: Address; label: string }[];
  staleAfterHours: number;
  sources: Record<string, { url: string; quote: string }>;
}

export interface Holder {
  address: Address;
  vouchers: Planck;
}

export interface Transfer {
  id: string;
  from: Address;
  to: Address;
  amount: Planck;
  at: number;
}

export interface Channel {
  id: string;
  agent: Address;
  miner: Address;
  escrow: Planck;
  minerPaid: Planck;
  status: string;
  openedAt: number;
  settledAt?: number;
}

export interface AppealDecision {
  issue: number;
  address: Address;
  outcome: 'upheld' | 'rejected';
  reason: string;
  decidedBy: string;
  decidedAt: string;
}
