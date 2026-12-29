# Proof of Call

**A smoke alarm for small Solana tokens that has to show its own score.**

An AI agent watches hundreds of small Solana pools on live CoinGecko API data and warns when a token may soon be hard to sell. Every warning is sealed on Solana before anyone knows how it turns out. After 24 hours and 7 days the agent grades itself, next to random pools of a similar size picked at the same moment, and publishes the result, good or bad.

- **Status:** finished. The agent ran from 1 to 29 December 2026; the site now shows the final score, and the stored CoinGecko data has been deleted, as the hackathon organisers asked.
- **Site (final score):** https://proof-of-call-production.up.railway.app
- **Demo video (2:37):** https://youtu.be/PYmpaeCK9FM
- **Track:** AI Agents, Long Tail hackathon (CoinGecko API × Superteam), December 2026
- **Network:** Solana mainnet (hourly Memo transactions)

![Rosomaxa the tracker and Skink the rogue](public/heroes.jpg)

## The problem

On the long tail of small tokens, a token can look alive while the money behind it is already leaving. The price still holds, so nothing looks wrong, until there is nobody left to sell to.

Warnings about such tokens are everywhere. What is missing is any way to tell whether a warning service is right more often than chance, because a warning can be edited, deleted or quietly forgotten after the fact. A track record you can't check is not a track record.

## Who it is for

People who hold small Solana tokens for more than a few hours: for a day, a week, because they like the project, and who don't watch the chart all night. It is not for snipers who trade in minutes: the agent looks at 6-hour changes and checks every 15 minutes.

## What it does

1. **Watch.** Every 15 minutes the agent snapshots trending and new Solana pools from the CoinGecko API: liquidity, price, valuation, volume, buys and sells. Large, well-known tokens are left out.
2. **Warn.** When at least two danger signs fire at once, an AI reviewer gets the numbers and the 6-hour trend, and either writes a short warning in plain words or turns the case down.
3. **Seal.** Every hour, a Merkle root of all new warnings, the AI's turn-downs, the random control picks and every verdict goes into a Solana Memo transaction. After that, nobody, including us, can change or delete a warning.
4. **Score.** After 24 hours and 7 days the agent checks what really happened, for the warned pool and for its random control pool, and for the cases the AI turned down.
5. **Check a token.** Anyone can paste a token address and see the four danger signs for it right now, plus any warnings already sealed for it.

### The danger signs (this project's own rules, not CoinGecko fields)

| Sign | Fires when |
|---|---|
| Money is leaving the pool (R1) | liquidity fell 30% or more in 6 hours while the price fell less than 30% |
| More sellers than buyers (R2) | at least 30 trades in 6 hours and sells are 2× buys or more |
| A few wallets own most of it (R3) | the top 10 wallets own 50% or more of the supply, not counting pool vaults and other accounts only a program can move |
| The creator still has the keys (R4) | mint or freeze authority is still active |

A candidate needs two signs, a pool with at least $10,000 in it, a valuation under $20M and less than $1M in the pool. A warning **came true** if, within the window, the pool lost half of its money or more, or the price fell 70% or more. A token that people simply stop trading is marked "trading faded" and does not count. All thresholds live in [`config.json`](config.json).

### Why the AI is there, and why it is scored too

The rules are simple and fire often. The AI reviewer (Gemini) gets only numbers taken from API calls and must decide whether a trader should be warned. Every number in its explanation is checked against those facts; an explanation with a made-up number is replaced by a plain one built from the facts. When the reviewer says no, that "no" is sealed and graded like a warning, so its judgement gets a public score of its own. If the model is unavailable or busy, the agent falls back to the next model, then to rules only, and marks it on the warning.

## Screenshots

Real data from the live site, 12 Dec 2026.

| | |
|---|---|
| ![Home page with the latest sealed warning](docs/screenshots/home.jpg) | ![Score: warned pools against random pools of a similar size](docs/screenshots/score.jpg) |
| **Home:** the latest sealed warning and the live badge | **Are we right?** Warned pools against random pools of a similar size |
| ![One warning: its reasons, the AI's note and the 24-hour verdict](docs/screenshots/warning.jpg) | ![Check a token: the four danger signs for any Solana token](docs/screenshots/check-a-token.jpg) |
| **A warning:** why it was made and what happened next | **Check a token:** the four signs right now, mint read on Solana |

## Results so far, honestly

**Final score (29 Dec 2026, 19:16 UTC).** The agent is stopped and the stored CoinGecko data has been deleted, as the organisers asked. The numbers below are my own counts over that data, taken just before deletion.

- Watched: 12,351 small pools, 948,510 snapshots, 2,115 runs every 15 minutes; 557 warnings in the full record and 440 hourly batches sealed on Solana mainnet.

| Rules (each warning paired with a random pool of a similar size) | Came true within 7 days: warned | Random pools |
|---|---|---|
| Main rules (two signs + AI review) | 6 of 17 | 4 of 17 |
| Candidates the AI turned down | 0 of 8 | — |
| Experiment x2: money leaving the pool alone | 8 of 17 | 2 of 17 |
| Experiment x1: young pools (under 6 h) | 60 of 71 | 21 of 71 |

At 24 hours: main rules 2 of 23 against 4 of 23; x2 7 of 32 against 0 of 32; x1 98 of 138 against 32 of 138. Of the 11 candidates the AI turned down, 2 still collapsed within their first week, after the 7-day verdicts above were counted, so "the AI's no was always right" no longer holds. The samples are small, so these are observations, not proof. x1 partly fires once a crash has already begun (sign Y2), so its number mixes early warnings with "get out now" calls. The clearest pattern: **money quietly leaving a pool while the price still holds** is the sign that beats chance; sell pressure adds little, and the main two-sign rules ended level with chance.

The sections below describe the project as it was during the hackathon; the live endpoints they mention are no longer served.

The live score is on the site and updates every 15 minutes. At submission the sample is small: the current rules have run since 10 December, and a pair needs a day for its first verdict and a week for the final one. The agent keeps running after the deadline, so the numbers will be larger by the time anyone reads this.

**At submission (15 Dec, 15:00 UTC):**

- **The AI's "no" was right every time.** It turned down 5 candidates where the signs had fired, and none of those pools has got into trouble (4 checked at 24 hours).
- **Young pools (experiment x1) caught 11 collapses out of 16 warnings, against 0 of 16 random young pools** (at 24 hours: 6 of 9 against 0 of 9). It fires once a crash has begun, so it reads as "this one is going down, get out if you hold it" rather than an early warning. Experiment x2 (liquidity sign alone): 5 warnings, 2 came true, against 0 of 5 random pools.

**The main score:**

| | Warned pools | Random pools of a similar size |
|---|---|---|
| Got into trouble within 24 hours | 2 of 13 | 2 of 13 |
| Got into trouble so far (7-day window still open) | 4 of 13 | 3 of 13 |

Level at 24 hours and one pool ahead within the week, with every 7-day verdict still to come. SID and DEADFRESH came true about four days after their warnings (rules v2, before the holder fix of 12 Dec).

- **One warning without the AI:** on 14 Dec the model was busy and the next one timed out, so SLC / USDC was warned on the rules alone and marked so. The AI had turned the same pool down the day before; its outcome will show which call was right.

What we found and fixed along the way:

- **9 Dec:** 326 of the first 338 warnings were on pools that were already empty (a few cents left, frozen numbers). The agent now ignores pools under $10,000 and pools whose numbers have stopped moving. Those warnings stay sealed and can be seen in the [full record](https://proof-of-call-production.up.railway.app/api/signals?all=1), but are left out of the score.
- **10 Dec (rules v2):** warnings fired mostly on large, well-known tokens, and the random pools were picked from any size. Now: small tokens only, a control pool of a similar size, and a fade in trading no longer counts as coming true.
- **12 Dec:** the AI reviewer sees the 6-hour liquidity and price trend, and its turn-downs are sealed and scored.
- **12 Dec, holder sign:** an audit of every token where R3 had fired showed that CoinGecko's top-10 share counts pool vaults and other program-held accounts. In 172 of the 313 tokens where R3 fired, wallets alone were under 50%: the sign was set off by the pool itself. On average half of the top-10 share sat in program accounts. R3 now counts wallets only (rules v2.1). Who controls each top holder is read from Solana: an address off the ed25519 curve has no private key, so only a program can move it. Grading, pool sizes and the control did not change, so v2 and v2.1 warnings are scored together.

- **14 Dec, a data read that had stopped:** the paid Solana node began answering the holder lookup with an error, so for about a day the holder sign showed "unknown" in Check a token and could not fire for the agent. Reads now fall back to the public Solana node; sealing stays on the main one. Rules and grading did not change.

**How to read the comparison.** The random pool is any pool of a similar size at that moment, including one that is already falling. Our signs look for trouble before the price gives way (the liquidity sign needs the price to hold), so the comparison is strict with us. On 11 Dec the random pool NAUGHTY / SOL was drawn while it was already in a sell-off (price down 56% over 6 hours) and lost most of its liquidity within the hour; the pool we had warned about did not collapse. That pair is scored as it fell, and stays in.

An unsealed check on our own stored snapshots (a replay of the rules over ~5 days, for our own learning, not part of the score) suggests that **sell pressure alone does not predict a drain** (27 pairs: 3.7% for warned pools and 3.7% for random ones), while **money leaving the pool looks more promising** (too few cases to tell yet). Large pools almost never collapse within a day (under 1%), so the long tail is where a warning matters.

A second unsealed check (13 Dec) looked the other way: every pool in the agent's range that collapsed, warned about or not ([`/api/replay/misses`](https://proof-of-call-production.up.railway.app/api/replay/misses)). A collapse here is a pool losing half its money or 70% of its price within a day, and still being that low at the next snapshot; readings of exactly zero are left out as data gaps. What it showed:

- **Most collapses happen out of our sight.** Of 1,882 collapses in the stored data, only 84 were in pools we had watched for at least 6 hours beforehand. The signs compare with 6 hours earlier, so on the rest they could not fire at all: most small pools appear on the trending and new lists and die within hours.
- **Of those 84:** money leaving while the price held (R1) showed beforehand in 9, sell pressure (R2) in 1, and 39 showed none of our signs, often collapsing within a single 15-minute step. 4 were in the sealed record as warnings, 19 as random pools, 61 not at all.
- **How often a collapse followed within a day:** 9% of all moments; 24% after R1 (only 21 cases); 3% after R2, below chance; 41% when money and price were already falling together (217 cases), which is a "get out now" signal rather than an early warning.

So R1 is the sign worth keeping, R2 does not help, a crash already under way deserves its own alert, and young pools need signs that look back an hour rather than six. None of this changes the live rules before the deadline: tuning them on data we have already seen would be fitting the past. A next rules version would be built on it and, again, sealed in advance before it is judged.

**An experiment running alongside (from 13 Dec).** For the blind spot itself, a second set of rules (version x1) now looks only at pools younger than 6 hours, comparing them with an hour earlier: money leaving while the price holds (Y1), or money and price falling together (Y2); one sign is enough. Its rules were sealed on Solana before its first warning, its warnings are paired with random young pools of a similar size and graded the same way, and it has its own score on the site (`experiment` in [`/api/status`](https://proof-of-call-production.up.railway.app/api/status), warnings at [`/api/signals?rules=x1`](https://proof-of-call-production.up.railway.app/api/signals?rules=x1)). It never enters the main score. A second experiment (version x2, also from 13 Dec) tests the liquidity sign alone: on the same pools as the main rules, a warning needs only R1, with no sell pressure, no token signs and no AI review. It is sealed and scored the same way, on its own ([`/api/signals?rules=x2`](https://proof-of-call-production.up.railway.app/api/signals?rules=x2)).

## How Solana is used

The agent reads Solana as well as writing to it: **Check a token** reads the token's mint account straight from the chain (`getAccountInfo`) to see who can still print or freeze it, and flags Token-2022 rules that let a creator take or block a holder's tokens (transfer fees, a permanent delegate, a transfer hook, paused or frozen-by-default accounts). The chain overrides the indexer when they disagree.

Writing a seal costs a fraction of a cent and lands in seconds, so the agent can seal every hour for the whole hackathon on a few cents. The block time of each Memo transaction proves when a warning was written down. Solana is also where much of the long tail lives: new small tokens launch and trade there every day.

## How to check us

Every warning, control pick, AI turn-down and verdict is an event: a canonical JSON record (keys sorted) and its sha256 hash. Once an hour the agent builds a Merkle tree over the new events and sends one Memo transaction:

```
proof-of-call:v1 n=<events> t=<unix time> root=<sha256 hex>
```

Only that line goes on-chain: a count, a time and a 32-byte hash. No CoinGecko prices, liquidity or other API data are written to Solana; the records themselves stay on our server, where anyone can fetch them and check them against the hash.

On the site, "Check us" recomputes the hash in your browser, walks the Merkle path to the root and links to the transaction on Solscan. The same data is at `GET /api/proof/{eventId}`. The agent signs with its own wallet, kept on the server; the secret never leaves it.

## How the CoinGecko API is used

| What | Endpoint |
|---|---|
| Find pools to watch | `/onchain/networks/solana/trending_pools`, `/onchain/networks/solana/new_pools` |
| Snapshot liquidity, price, valuation, volume, buys and sells | `/onchain/networks/solana/pools/multi/{addresses}` |
| Holder concentration, mint and freeze authority | `/onchain/networks/solana/tokens/{address}/info` |
| Check a token: its pools | `/onchain/networks/solana/tokens/{address}/pools` |
| Who the top holders are, when the top-10 share passes 50% | `/onchain/networks/solana/tokens/{address}/top_holders` |

The API keeps no liquidity history, so the agent builds its own from snapshots. The key stays on the server, is sent only as a request header and is never logged. Every page with market data carries "Data by Coingecko API".

## Built during the hackathon

Everything in this repository is new work, written from 5 December 2026 inside the hackathon window; the commit history shows it.

| Date | What was added |
|---|---|
| 5 Dec | Collector of trending and new Solana pools (CoinGecko API), the four danger signs, self-grading against a random control pool, hourly Merkle root on Solana |
| 9 Dec | AI review of every candidate, grounded in CoinGecko facts; the web pages with the score and the in-browser seal check; mainnet sealing; empty and frozen pools left out |
| 10 Dec | Rules v2: small tokens only, a control pool of a similar size, a fade in trading no longer counts; a log of where pools drop out each cycle |
| 11 Dec | Impossible holder shares ignored; a busy AI model falls back to the next one |
| 12 Dec | The AI's own "no" sealed and scored; the 6-hour trend for the AI; Check a token, with the mint read on Solana, CoinGecko's honeypot flag and every pool of the token; the holder sign counts wallets only (v2.1); a live/paused badge; the mascots; a cycle no longer stops on one failed API call; the unsealed replay |
| 13 Dec | All four signs kept with every record, random pools included; an unsealed check of the collapses we missed; the young-pools experiment (rules x1) and the liquidity-only experiment (rules x2), each sealed before its first warning |
| 14 Dec | Holder and mint lookups fall back to the public Solana node when the main one fails; the candidates the AI turned down are listed on the home page with its reasons |

## What could come next

Known weak spots, and what would fix them. None of these are built; each would go in as a new rules version, sealed before it is judged.

- **Count all of a token's pools, not one.** Money leaving the watched pool may only have moved to another pool of the same token. The liquidity sign should look at the token's total liquidity across its pools. Check a token already lists every pool and the total.
- **A rising price is not a holding price.** The liquidity sign fires when money leaves while the price falls less than 30%, so a pool can trip it in the middle of a launch rally, as PREDICT did on 12 Dec (liquidity down 40%, price up 124% over 6 hours, and the price kept rising afterwards).
- **Odds instead of yes or no.** Each warning could carry a probability of trouble within 24 hours and 7 days, scored for calibration, so a trader knows how much weight to give it.
- **Drop sell pressure as a sign.** The misses check shows sell pressure (R2) is followed by a collapse less often than chance. The liquidity sign alone is already being tested (experiment x2), as are young pools (x1); a main version without R2 would follow from what they show.
- **A tool for other agents.** The check and the sealed record could be offered as an MCP tool, so trading agents can ask before they buy.
- **A crash already under way.** The signs look for trouble before the price gives way, so they stay silent while a pool is already collapsing: price and liquidity falling fast together. That is how the agent missed NAUGHTY on 11 Dec (price down 56% over 6 hours, then most of its liquidity gone within the hour). A sign for it would be a plain "don't buy, and get out if you hold it" rather than an early warning, but it would still matter to anyone holding the token.
- **A random pool on the same footing.** Draw the random pool from pools whose last 6 hours look like the warned pool's (for example, the price also holding), so the comparison asks "did we see trouble before it showed" rather than "did we beat a blind pick".
- **Check a wallet.** Given a wallet address, run the check over every token it holds.

## Why I built this

I built trading bots before: one traded spot live, and a later futures bot never got past paper trading because I could not make it profitable. What stayed with me was not a strategy but a habit: don't trust a signal until it has a track record you can check. Most signals in crypto, including the ones I used, have no such record. Proof of Call is that habit turned into a product: a warning service that cannot quietly forget the times it was wrong.

## Run it

Requires Node.js 22.13 or newer. No other dependencies.

```bash
cp .env.example .env        # put your CoinGecko API key (and optionally a Gemini key) in .env
node --env-file=.env --no-warnings=ExperimentalWarning src/main.js --once   # one cycle, then print status
npm run agent              # web server + agent; set the variables in the environment
npm start                  # the archive page only (what the hosted site serves since 29 Dec 2026)
node src/sweep.js <address>  # shows what the agent wallet would send to <address>; add --send to send it all
npm test                   # tests use synthetic responses, no key or network needed
```

Useful endpoints: `/health`, `/api/status`, `/api/signals`, `/api/signals/{id}`, `/api/batches`, `/api/proof/{eventId}`, `/api/check?token={address}`, and `/api/replay` (the unsealed replay).

On the hosted version the service sleeps when idle, so an external scheduler opens `/health` every 15 minutes; on waking, the agent runs a cycle if 12 minutes or more have passed since the last one.

## Credits

Market data: [Data by Coingecko API](https://www.coingecko.com/en/api). The rules, the AI review, the scores and the verdicts are this project's own, not CoinGecko's, and none of it is financial advice. Mascot art (Rosomaxa the tracker, Skink the rogue) made with Gemini. MIT license.
