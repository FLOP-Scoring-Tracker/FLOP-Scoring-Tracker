# FLOP Scoring Tracker

A public leaderboard of FLOP testnet agent vouchers.

The faucet limits how much FLOP an honest agent wallet can receive, so there is an upper bound on the
vouchers it can hold. This site estimates that bound from FLOP's published faucet rules and:

- lists every agent voucher holder, with its balance and how long it has been flagged;
- flags wallets that hold more vouchers than the faucet-based estimate allows, and shows where the extra
  FLOP came from;
- documents miner-agent wash loops, where a miner sends its earnings straight back to the agent that paid it;
- names accounts by address only, and treats every address by the same rules.

The site is at https://flop-scoring-tracker.github.io/.

The design is in [docs/design.md](docs/design.md).

## How appeals work

If a flag is wrong, the wallet's owner can appeal. An appeal is a public GitHub issue, so everything in it is
public, and wallets are named by address only. The wallet's page on the site and the
[method page](https://flop-scoring-tracker.github.io/method.html#appeal) link to the form.

1. Open the [appeal form](https://github.com/FLOP-Scoring-Tracker/flop-scoring-tracker.github.io/issues/new?template=appeal.yml).
2. Prove that the wallet is yours by signing this exact message with its key, with your wallet address and your
   GitHub username (the account that opens the issue) in place of the two placeholders, and nothing else changed:

   ```
   flop-scoring-tracker.github.io appeal|0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800|<your wallet address>|<your GitHub username>
   ```

   The message names the chain, the wallet and your GitHub account, so a signature cannot be reused for another
   wallet or by someone else. In polkadot.js apps, use Developer, then Sign and verify. sr25519, ed25519 and
   ecdsa keys all work, and a signature that wraps the message in `<Bytes>` and `</Bytes>` (as the polkadot.js
   browser extension does) is accepted. Never post a seed phrase or a private key: the signature is all that is
   needed.
3. Paste the wallet address, the signature and your explanation into the form, with links to your evidence. Useful
   evidence includes where the unexplained FLOP came from, proof that a linked miner is independently run (for
   example its operator's public statement, or channels from many unrelated agents), and why a transfer from a miner
   was not a return of payment.
4. A GitHub Action reads the signature when the issue is opened and each time it is edited, and labels the issue
   `verified` or `unverified`. Its one comment says which and gives the reason; later edits update that same
   comment. It checks only that the signature matches the address. It does not decide the appeal, and it never
   repeats what you wrote.
5. A reviewer decides the appeal and records the decision in [`decisions/appeals.yaml`](decisions/appeals.yaml) (issue
   number, wallet, outcome, reason, who decided and when). The next data update applies it and shows it on the
   wallet's page, and a bot comment on the issue gives the outcome and the reason, then closes the issue.
   - An upheld appeal clears the flag, shown as "cleared on appeal" with the reason. New evidence after the decision
     can raise the flag again.
   - A rejected appeal is recorded with its reason and changes nothing.

More reviewers can be added by recording their decisions in the same file: the `decidedBy` field is free text.

## Development

Requires Node 24.

```bash
npm ci
npm run typecheck
npm test
```

## Licence

MIT. See [LICENSE](LICENSE).
