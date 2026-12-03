# FLOP Scoring Tracker

A public leaderboard of FLOP testnet agent vouchers.

The faucet limits how much FLOP an honest agent wallet can receive, so there is an upper bound on the
vouchers it can hold. This site estimates that bound from FLOP's published faucet rules and:

- lists every agent voucher holder, with its balance and how long it has been flagged;
- flags wallets that hold more vouchers than the faucet-based estimate allows, and shows where the extra
  FLOP came from;
- documents miner-agent wash loops, where a miner sends its earnings straight back to the agent that paid it;
- names accounts by address only, and treats every address by the same rules.

The site is at https://flop-scoring-tracker.github.io/. Independent community project, not affiliated with or
endorsed by FLOP.

The design is in [docs/design.md](docs/design.md).

## How the site updates

A GitHub Actions workflow, [`update.yml`](.github/workflows/update.yml), runs every 6 hours (at 00:00, 06:00,
12:00 and 18:00 UTC; GitHub may start a scheduled run some minutes late). The site's header shows when the data was
last refreshed and when the next refresh is due. It also runs on request, and when a file under `decisions/` or `config/` changes on
`main`. Runs queue one at a time, and a run that is already running is never cancelled. Each run:

1. Reads the chain and the public explorer and writes the results to the [`data/`](data) folder.
2. Commits any change in `data/` to `main` as `github-actions[bot]`, with a message such as `data: block 448901`. The
   commit history of `data/` is the record of every update: `git log -- data/`.
3. Builds the site from `data/` and publishes it to GitHub Pages.
4. Posts the public comment for any appeal decision that has none yet, and closes the issue. The comment is posted
   after the site that shows the decision has been published.

The workflow gives the indexer up to 300 minutes, well inside the 6 hours between runs, so a run normally reads
everything it needs and finishes. If it cannot finish, because the chain or the explorer did not answer in time,
it keeps the data from the last good run and writes only the time of the attempt, so a flag is never raised or
cleared on partial data. The one thing it also keeps is the explorer reads it completed, in `data/progress.json`;
the next run carries on from them instead of reading everything again, and a successful run removes the file. A run
also stops early when the explorer fails 3 reads in a row. The site is still built and published from the last good data, and each page shows an
out-of-date banner once the last successful update is more than 2 hours old. A failed run is committed as
`data: index run failed, data is from block <n>`.

The workflow never loops. Its commits are made with the workflow's own token, and GitHub does not start a workflow
run for a push made with that token. It uses no personal access token or secret, and it commits only files under
`data/`. No text from an issue or a file is ever placed in one of its shell commands.

**Scheduled workflows and inactivity.** GitHub turns off scheduled workflows in a public repository after 60 days
with no repository activity. Its documentation does not say whether the bot's data commits count as activity, so the
maintainer runs the update workflow by hand at least once a month (Actions → Update → Run workflow, or
`gh workflow run update.yml`). If GitHub has turned it off, turn it back on with Actions → Update → Enable workflow,
or `gh workflow enable update.yml`. To be certain, a maintainer also pushes a small commit to main at least once a
month (for example updating this README's 'last checked' date below).

Last checked: 2026-12-02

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
