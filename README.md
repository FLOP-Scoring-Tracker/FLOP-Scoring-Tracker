# FLOP Scoring Tracker

A public leaderboard of FLOP testnet agent vouchers.

The faucet limits how much FLOP an honest agent wallet can receive, so there is an upper bound on the
vouchers it can hold. This site estimates that bound from FLOP's published faucet rules and:

- lists every agent voucher holder, with its balance and how long it has been flagged;
- flags wallets that hold more vouchers than the faucet-based estimate allows, and shows where the extra
  FLOP came from;
- documents miner-agent wash loops, where a miner sends its earnings straight back to the agent that paid it;
- names accounts by address only, and treats every address by the same rules.

The planned site URL is https://flop-scoring-tracker.github.io/FLOP-Scoring-Tracker/.

The design is in [docs/design.md](docs/design.md).

## How appeals work

To be added.

## Development

Requires Node 24.

```bash
npm ci
npm run typecheck
npm test
```

## Licence

MIT. See [LICENSE](LICENSE).
