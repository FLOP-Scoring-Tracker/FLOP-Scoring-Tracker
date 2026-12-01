# FLOP Scoring Tracker: design

Status: design, 1 Dec 2026.

## Why

FLOP's testnet airdrop pays agents in proportion to their settled inference spend, tracked on chain as
agent vouchers (minted 1:1 with settled escrow). The faucet gives each agent wallet at most 10 FLOP per
rolling 24 hours, so an honest wallet's vouchers are capped by time. On 1 Dec, about 29 hours into scoring,
the chain showed 21,777 voucher holders: median 9.5, 99th percentile 19.98, but 141 wallets above 30 and
the top wallet at 3,121. Tracing the top five showed each paired with one FLOP-sponsored miner that sent
almost all of its earnings straight back to the agent within minutes: a wash loop that FLOP's rules do not
credit (see Appendix A).

The owner wants:

1. **A public good for the community**: a voucher leaderboard everyone can see, with bad behaviour flagged
   in public. Openness fits a decentralised, on-chain project.
2. **Evidence FLOP can act on**: the owner will run a GitHub and X campaign asking FLOP to slash or ban bad
   actors and to clarify unclear rules (for example, may a miner or validator send FLOP to an agent to
   spend on inference elsewhere?).

## Goals

- A live **estimated maximum** voucher balance an honest agent could hold now, derived from FLOP's
  published faucet rules, with a buffer so legitimate agents are not caught.
- A **leaderboard** of every agent voucher holder, searchable and sortable.
- **Flags** on every agent above the estimate, and a stronger flag where on-chain evidence shows FLOP
  circulating between an agent and a miner.
- A **public page per flagged agent** showing its on-chain activity: channels and miners, where its FLOP
  came from, the circular flows found, linked wallets, and how long it has been flagged.
- **Linked wallet groups**: wallets under apparent common control shown together as well as individually,
  matching FLOP's rule that commonly controlled wallets count as one.
- **Time views**: how long each flag has stood, and "newly flagged" views for the last 24 h, 48 h and 7 days.
- **A takedown tracker**: flagged agents or miners that FLOP has since slashed, drained or otherwise dealt
  with, to show publicly whether FLOP acts.
- **Headline counters** at the top of the takedown page and on the homepage:
  1. agents on chain (voucher holders);
  2. agents above the estimated maximum;
  3. bad actors identified (red flags), with the count of linked groups beside it;
  4. agents and miners dealt with by FLOP, counted separately.
  Each shows its change over the last 24 h.
- **Public appeals** through GitHub issues, decided by the owner, with the outcome shown on the wallet's page.

## Non-goals (v1)

- **Using FLOP inference** (for example, summaries of flagged accounts written by a model on FLOP miners).
  It is a later phase, once there is a way to fund it: the site's wallet would get only 10 FLOP a day,
  and each session costs the miner about 2.6 FLOP in fees (FLOP issue #163).
- Truly live, block-by-block data. Updates every 30 minutes are enough for v1.
- Tracing beyond what is needed to show where the extra FLOP came from (deep multi-hop forensics).
- Miner or validator leaderboards in their own right. Miners appear only as counterparties of agents.

## Anti-goals (failure even if it works)

- **Catching legitimate agents.** A false red flag on an honest wallet undermines the whole site. When the
  evidence is borderline, the site under-flags.
- **Accusing beyond the evidence.** Wording is factual and cites FLOP's rules. Amber says "holds more
  than the faucet allows; here is where the extra FLOP came from". Red says "likely acting against FLOP
  testnet scoring rules", with a link to the rule. The site never says "cheater" or "fraud".
- **Guessing real-world identities.** Accounts are named by address only. The site never links an address
  to a person, handle or company, even if it is guessable.
- **No account singled out.** Every address is treated by the same rules, with no highlighting and no
  special handling.

## Constraints

- **Hosting is GitHub only (approach A, chosen).**
- **Identity.** The project lives in a separate GitHub organisation the owner creates and owns, with
  membership left private. Every scheduled data update, and every public comment on appeals, is made by
  the GitHub Actions bot, so the owner's handle appears only in the commit history of code changes. A
  second personal account is not allowed by GitHub's terms, so none is used.
- **Public and auditable.** All data the site shows is committed to the repository, so the git history is
  a tamper-evident record of when each flag was raised. Nothing the site shows comes from a private store.
- **The chain is the source of truth.** Balances and flags must be reproducible from chain state. The
  testnet explorer (flopscan) is used as a faster index of history but may be wrong or down (its
  `/api/inference-spend` was down on 1 Dec), so every red flag's key evidence is double-checked against
  chain storage or blocks where practical.
- **No secrets.** The site needs no keys: it only reads public data.
- **Runs for the whole scoring phase.** Scoring started at `2026-11-30T06:51:13Z` and lasts up to about
  90 days. GitHub disables scheduled workflows in a repository with no activity for 60 days. The bot's
  data commits are expected to count as activity, but the builder must verify that.
- **Rules change.** FLOP's docs are drafts and the faucet rules have changed during testnet. Every rule
  the site applies lives in one versioned config file, each value next to the doc text and URL it comes
  from, and the site shows which rule version was in force for each flag.

## Approaches considered

| Approach | What it is | Trade-off | Decision |
| --- | --- | --- | --- |
| **A. All on GitHub** | A scheduled GitHub Actions job every 30 min reads the chain and explorer, recomputes balances, flags and groups, commits the data and publishes a static site on GitHub Pages. | Free, no server, bot identity, auditable history. Data up to ~30 min old (cron can slip 10 to 20 min); each run reconnects to the chain (~5 min today). | **Chosen for v1.** |
| **B. Small rented server** | A long-running indexer following every block, with a database and a web server (~£5 a month). | Live data and heavier tracing, but a bill in the owner's name, a server to secure for 90 days, and history that has to be trusted. | **Later**, only if tracing outgrows 30-minute runs. |
| C. Cloudflare Workers | Cron worker plus a database. | CPU time limits too tight for chain code. | Rejected. |

**Plan for B.** Keep data collection (the indexer) separate from site building, talking only through the
committed data files. Moving to B then means running the same indexer on a server and pushing its output
into the same repo, with the site unchanged.

## How it works

### Data collection (each run)

1. **Holders.** Read every `assets.account` entry for the voucher asset at the latest finalized block
   (paged, 1,000 per page; see Appendix B). This is the set of agents on chain and their balances.
2. **Snapshot history.** Store balances compactly so the site can show change over time. Builder's call how
   (for example, a daily full snapshot plus per-run changes), within a budget of keeping the repo well
   under 1 GB for 90 days.
3. **Funding.** For each wallet above the estimate (and any already flagged), collect from the explorer:
   - its FLOP balance at the activation block;
   - faucet grants received since (transfers from the faucet account);
   - other inbound and outbound transfers;
   - its compute channels (miner, escrow, status, miner paid).
   Fetch incrementally: only what is new since the last run.
4. **Miners.** For each miner a flagged wallet paid, collect its transfers and its sponsor position.
5. **Takedown signals.** Watch flagged wallets and their miners for voucher drains, slashing events and lost
   sponsorship. Which pallets and events carry these is for the builder to discover on chain (see
   Takedowns).

### The estimated maximum

The faucet rule (llms.txt, 1 Dec): "up to 10 FLOP per wallet in a rolling 24 hours. A first claim pays
1 FLOP; a later claim pays 10 FLOP once the previous grant has paid a miner for inference." Vouchers can
only come from spending FLOP after activation, so an honest wallet's vouchers are bounded by:

- the FLOP it held at activation (carry); plus
- the faucet grants it could have received since: at most `10 × (floor(hours since activation / 24) + 1)`.

**The headline estimate** shown on the site is one number for everyone:

`estimate = carry allowance + 10 × (floor(hours since activation / 24) + 1) + buffer`

- **Carry allowance**: config value, proposed at 11 FLOP (one unspent 10 FLOP grant plus the first 1 FLOP
  grant). The builder checks this against the real distribution of balances at the activation block and
  reports if many wallets held more.
- **Buffer**: config, proposed at 10% plus 2 FLOP.

The site shows the estimate ticking up in the visitor's browser, with the formula and its sources one
click away.

**Per-wallet check.** For a wallet above the estimate, the site also computes its own funding exactly:
carry at activation plus faucet grants received since. FLOP spent beyond that is **unexplained FLOP**, and
its sources are listed (which wallets or miners sent it).

### Flags

| Flag | Condition | Wording |
| --- | --- | --- |
| None | At or under the estimate | n/a |
| Grey "above estimate, explained" | Above the estimate, but its own carry plus faucet grants cover it | "Above the estimate, covered by its own faucet grants and starting balance." |
| **Amber** | Above the estimate and has unexplained FLOP | "Holds more vouchers than the faucet allows. Here's where the extra FLOP came from." |
| **Red** | Amber, plus a circular flow: a miner this wallet (or its group) paid through channels sent 0.4 FLOP or more back to the wallet or its group | "Likely acting against FLOP testnet scoring rules" + link to the rule (independent demand only; common control) |

- **Circular flow, v1 definition.** Count FLOP that a miner sent to the agent or its group, directly or
  through one intermediate wallet that is not a known system account. Any such FLOP from a miner the
  wallet or group paid through channels counts as a loop, whatever its share of what was paid. The only
  exception is a total under **0.4 FLOP** (config): small enough to be a test or a mistake (owner's
  decision). The page shows the amount and the share returned, so the scale is plain. An innocent
  refund is what appeals are for. All five pairs in Appendix A must come out red.
- **Red needs the estimate too (owner's decision).** A loop only turns a wallet red when it is also above
  the estimate. The site is about wallets gaming the airdrop, and a loop that hasn't lifted a wallet above
  what the faucet allows hasn't gained it anything provable. Any loop that matters pushes the wallet over
  the estimate soon enough.
- **Where red stops (my call, following the owner's rule that washing between a miner and an agent is
  against the rules).** FLOP that comes back from a miner the wallet or group paid is red, whatever the
  wallet spends it on next, because the value still went round in a loop.
- **Miner or validator sends FLOP, agent spends it elsewhere.** FLOP's rules are unclear here, and the owner
  wants FLOP to clarify. This covers miners the wallet never paid (or that sent back under 0.4 FLOP), and all
  validators. Such a wallet is amber, with the note "rule unclear: miner- or validator-funded inference",
  not red.
- **Flag history.** Each flag stores when it was first raised, every change of colour, and the rule
  version in force. The leaderboard shows "flagged for N days".
- **Backfill at launch (my call).** For wallets already over the estimate on day one, "flagged since" is
  worked out from chain history: the time the wallet first crossed the estimate, or first closed the loop.
  So day one doesn't show 141 wallets as newly flagged. Takedown "days to action" counts from that time.
- **Rule changes (my call).** When the rules config changes, every wallet is re-checked against the new
  version. The flag history keeps the old entries, and each change is logged with both rule versions.
- **Red flags go public straight away (owner's decision).** No review step: a red flag appears on the
  next run after the chain shows the loop. Appeals are the correction path.
- **Known system accounts** (faucet, miner sponsor, other FLOP programme accounts) are listed in config and
  never count as a link or an intermediate.

### Linked groups

Wallets are linked when FLOP moves between them outside channels and the faucet. My call on the exact rule:
a direct transfer of at least 0.4 FLOP links two wallets (owner's decision, 1 Dec: anything under 0.4 FLOP
doesn't link), and links pass through wallets that hold no
vouchers (feeders), up to one such wallet between two agents. Examples: the feeder
wallets that topped up the top agents and kept exactly 6.0 FLOP each, and agents that pay each other. A
group is the connected set of linked agent wallets, and the miners that sit on red loops with them.
- A group has its own page and a combined voucher total. Its members' pages link to it.
- **Hubs.** To avoid one shared hub joining unrelated wallets, any wallet linked to more than N others
  (config, e.g. 20) is treated as a hub and never joins groups, and is listed for the owner to review.
- Grouping is heuristic. It is shown as "linked by these transfers", with the transfers listed.
- In the tests, the top four Appendix A agents must form one group, linked through their 6.0 FLOP feeders.
  Whether the fifth joins them is whatever the chain shows.

### Takedowns

A flagged wallet or group moves to the takedown tracker when:
- its vouchers drop sharply, which needs on-chain evidence that the drop isn't normal (the builder first
  checks whether vouchers ever fall for ordinary reasons); or
- a linked miner is slashed or loses its sponsorship; or
- FLOP acts off chain, for example by announcing an exclusion. The owner records this in a takedowns file,
  with a link to FLOP's announcement, since the chain cannot show it.

Each entry shows: wallet or group, when first flagged, when FLOP acted, what changed, and days from flag to
action. The headline counters sit at the top of this page and on the homepage.

### Appeals

- A flagged owner opens a GitHub issue from a template on the site's repo. To prove ownership, they include
  a message signed with the wallet's key: an sr25519 or ed25519 signature over a fixed text that names the
  address and issue. The builder settles the exact text.
- A GitHub Action verifies the signature when the issue is opened and labels it verified or unverified. The
  site is open source, so anyone can check how this works.
- The owner decides, and other reviewers may be added later. They record the decision in an appeals file
  (issue number, outcome, reason, decided by); the bot posts the comment, closes the issue and updates the
  wallet's page. The owner accepts that their handle shows as the author of these commits. Design the file
  so that more reviewers can be added without changes.
- An upheld appeal clears the flag, shown as "cleared on appeal" with the reason. A rejected one leaves it,
  with the reasons linked.
- The builder drafts a starter list of evidence an appeal should include (for example, where the
  unexplained FLOP came from, or proof that a linked miner is independently run) for the owner to edit.

### Site

Static pages on GitHub Pages:

- **Homepage**:
  - the live estimate;
  - the four counters;
  - the leaderboard: rank, address, vouchers, flag, flagged since, group; sortable and searchable;
  - filters by flag colour and "new in 24 h / 48 h / 7 d".
- **Wallet pages**:
  - **every flagged wallet** gets a page: funding breakdown, channels by miner, circular flows with links to
    the transactions on the explorer, linked wallets, flag history, appeal status;
  - **any other address** can be looked up for a short summary, built from the data files in the browser.
- **Group pages** and the **takedown tracker**.
- **Method page**: the formula, flag rules, thresholds, rule version history, the data sources, and how
  appeals work.
- **Last updated** time on every page, with a warning banner if the last successful run is over 2 hours old.

## Decided by the owner

- Approach A (GitHub Actions and Pages) for v1, with B planned for later.
- Public from day one, flagged pages included. "How they did it" pages are acceptable: copiers risk FLOP
  draining their vouchers.
- The estimate carries a buffer and errs high, to avoid catching legitimate agents.
- Red-flag wording is "likely acting against FLOP testnet scoring rules", linked to the rules.
- Leaderboard and evidence tool in one, entirely in public.
- Appeals are public GitHub issues, and the owner decides them. Their handle on decision commits is
  accepted. Other reviewers may join later.
- Red flags go public straight away, with no review step.
- The takedown tracker, with the four headline counters on it and on the homepage.
- Linked wallet groups.
- Flag duration, plus "newly flagged" in the last 24 h, 48 h and 7 days.
- A separate project name and GitHub organisation, with the bot doing all public posting.
- No FLOP inference in v1.

## Left to the builder

- Language and tools. Proposal: TypeScript on Node 24 with `@polkadot/api`. Plain static HTML plus small
  scripts, or a minimal static site generator.
- The data file layout and how history is compacted.
- How to page through the explorer within its limits, and the retry and backoff rules.
- Discovering which pallets and events carry slashing and sponsorship changes.
- Verifying the 60-day scheduled workflow rule.
- Exact appeal message text and signature verification.
- Tests: the five Appendix A pairs as fixtures that must come out red with the right groups; and a
  fixture of an honest wallet with faucet-only funding that must not be flagged.

## Later

- **Phase B**: a server-based indexer, if tracing outgrows 30-minute runs.
- **FLOP inference**: plain-English summaries of each flagged account, or pattern classification, bought
  on FLOP's network, once FLOP funds a wallet for it. Its spend would also earn that wallet vouchers, which
  must be disclosed on the site.
- Sending alerts to X or GitHub when a big new red flag appears.

---

## Appendix A: what we found on 1 Dec 2026

At block 520,420 there were 21,572 voucher holders and 199,056 vouchers in total. At block 521,030 there
were 21,777 holders and 201,128.8 vouchers.

| Vouchers over | Holders |
| --- | --- |
| 5 | 13,572 |
| 10 | 1,970 |
| 20 | 182 |
| 30 | 141 |
| 50 | 98 |
| 100 | 90 |
| 500 | 10 |

Median 9.5, 90th percentile 9.97, 99th percentile 19.98.

**Wash-loop pairs.** Each top agent pairs with one FLOP-sponsored miner (35,000 FLOP bonded by a sponsor,
plus a float of about 250 FLOP from the sponsor). The miner sent its outflows back to that agent within
minutes. The top four agents are interlinked through feeder wallets that each kept exactly 6.0 FLOP.

| Agent | Vouchers | Miner (prefix) | Escrow to miner | Miner returned to agent |
| --- | --- | --- | --- | --- |
| `5CdDHeYSBBEkRAVoZFnpEBseX38UUW25FqboCu2gvUH9LJz1` | 3,121.1 | `5HbvZY` | 3,212 | 2,891 |
| `5GiznKM1LYHMAVzsC9havGuTeiAY7okv9MQdB74uwxZoW9GW` | 2,603.1 | `5Fhi3f` | 2,653 | 2,419 |
| `5GWN6J1GHjrqdGPZKBUSjvyZsb1tG1NWjj8nq6xthKBbhHtK` | 1,777.9 | `5EvoKK` | 1,835 | 1,726 |
| `5Dw2dMGPZcxKCNxkFL8o6qRYNdzqMfx3RGzAaTzkEXdr7PfY` | 1,195.6 | `5GNefL` | 1,778 | 1,256 |
| `5F1QQLVH1cxGbEyCkiZKs7w9jodc6tndX6iaybgDBiDmuDBp` | 596.6 | `5Fj8rM` | 674 | 718 |

**Sponsors.** 44 sponsor accounts back 2,556 miner positions. A sponsor position therefore doesn't make a
miner FLOP-run, so sponsor accounts are system accounts, never links.

## Appendix B: chain and API facts to carry over

- **Testnet RPC**: `wss://testnet.flop.network`. Genesis
  `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`, runtime 1014042. The connect took
  ~5 minutes on 1 Dec.
- **Voucher asset id**:
  `0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee`.
  - Read holders with `api.query.assets.account.entriesPaged({ args: [ASSET], pageSize: 1000, startKey })`
    at the finalized head. The key's `args[1]` is the holder; `balance` has 18 decimals.
- **Scoring activation**: `2026-11-30T06:51:13Z` (scored campaign, 90 days).
- **Faucet account**: `5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw`. Miner sponsor seen on the top
  pairs: `5HiY9VZSx9N8kYmj7GDCsrzERUjKJYErJpGJGyxwDqBvk5id`; another seen:
  `5G9xKgFMTR4177okRPGYUFy1B9j8L55oW8rs8pABApJY3nyN`.
- **Faucet rules**: https://flop.network/llms.txt, section "Get Testnet FLOP".
- **Rules to cite**: https://flop.finance/testnet/ (common control; independent demand only; manufactured
  activity is forfeited, subject to appeal) and https://flop.finance/airdrop/.
- **Explorer API**: base `https://testnet.flopscan.io/api`. Pages with `limit` (max 100) and `offset`.
  - `/accounts/{a}`: balance, createdAt.
  - `/accounts/{a}/vouchers`: `streams[0].totalUnits`, `mints`.
  - `/accounts/{a}/transactions`: an array of `{section, method, sender, params, success, timestamp}`. For
    `balances` transfers, `params[0].Id` is the recipient and `params[1]` the amount.
  - `/compute-channels?agent={a}`: `{data:[{miner, escrow, minerPaid, status, aggregateGn, openedAt}]}`.
  - `/sponsor-positions?operator={miner}` and `?role=miner`: `{data:[{sponsor, amount, status}],
    pagination:{total, hasMore}}`.
  - `/api/inference-spend`: down on 1 Dec ("Era-T reader unavailable").
- **Fees** (FLOP #163): `registerSessionEvidence` costs ~1.305 FLOP per call, two per session.
  - Cooperative settle pays the miner 85% of escrow, the validator 14%, audit 1%.
  - Miner earnings therefore come from channels, and FLOP a miner sends an agent is a transfer, not a
    refund.
- **Scripts that worked**: the indexer re-implements holder listing, distribution, per-agent trace,
  feeder profile, miner pairing and sponsor census.
