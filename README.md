# Proof of Call

An agent that warns when exit liquidity is getting worse for long-tail Solana tokens, writes every warning to Solana before the outcome is known, then grades itself with Coingecko API data and publishes its accuracy next to a random control group.

Built for the Long Tail hackathon (Coingecko API × Superteam), December 2026. Work in progress.

## Status

- [x] Collector: tracks trending and new Solana pools (liquidity ≥ $10k) and snapshots them every 15 minutes
- [x] Warning rules (R1–R4) and signal states: detected → monitoring → confirmed / invalidated
- [x] Hourly Merkle root of warnings and grades in a Solana Memo transaction (devnet first, then mainnet)
- [x] Self-grading at 24h and 7 days against a random control pool picked at the same moment
- [ ] AI review of each candidate
- [ ] Web pages and "check my wallet" with Phantom

## Run it

Requires Node.js 22.13 or newer. No other dependencies yet.

```bash
cp env.example .env        # put your Coingecko API key in .env
node --env-file=.env --no-warnings=ExperimentalWarning src/main.js --once   # one cycle, then print status
npm start                  # with COINGECKO_API_KEY set in the environment: runs every 15 minutes
npm test                   # tests use a recorded Coingecko response, no key or network needed
```

`GET /health` and `GET /api/status` show that the collector is alive.

## Warning rules (this project's own)

| Rule | Fires when |
|---|---|
| R1 Liquidity draining | liquidity fell 30%+ in 6 hours while price fell less than 30% |
| R2 Sellers dominate | at least 30 trades in 6 hours and sells are 2x buys or more |
| R3 Concentration | top 10 holders own 50%+ of supply |
| R4 Open authority | mint or freeze authority still active |

A warning needs at least two rules. It counts as confirmed if, within 7 days, liquidity falls 50%+, price falls 70%+, or 24h volume drops below 5% of its level at the warning. Every warning gets a random control pool from the same watch list at the same moment, graded the same way, so the accuracy can be compared with what happens anyway. All thresholds live in `config.json`.

## How Coingecko API is used

| What | Endpoint |
|---|---|
| Find pools to watch | `/onchain/networks/solana/trending_pools`, `/onchain/networks/solana/new_pools` |
| Snapshot liquidity, price, volume, buys and sells | `/onchain/networks/solana/pools/multi/{addresses}` |
| Holder concentration, mint and freeze authority (only for pools a market rule flagged) | `/onchain/networks/solana/tokens/{address}/info` |

Coingecko's API has no liquidity history, so the collector builds it from its own snapshots.

The API key stays on the server and is sent only as a request header. It is never logged.

## How Solana is used

**Proof that a warning existed before the outcome.** Every new warning, control pick and grade change becomes an event: a canonical JSON record (keys sorted) and its sha256 hash. Once an hour the agent builds a Merkle tree over the new events and sends one Memo transaction to Solana with the root:

```
proof-of-call:v1 n=<events> t=<unix time> root=<sha256 hex>
```

`GET /api/proof/{eventId}` returns the record, its hash, the Merkle path, the root and the transaction signature. To check it yourself: hash the record (sha256 of the canonical JSON), walk the path to the root, and compare with the memo in the transaction on Solscan. The block time of that transaction proves when the warning was written down.

The agent signs with its own wallet, created on the server's disk on first start; the secret never leaves the server. Set `SOLANA_CLUSTER` to `devnet` (default) or `mainnet-beta`, and optionally `SOLANA_RPC_URL`. A memo costs about 0.000005 SOL, so a month of hourly anchors costs well under 0.01 SOL.

The transaction is built and signed with Node's built-in crypto (no Solana SDK): a legacy message with the agent as fee payer and one instruction to the Memo program.

Coming next: a Phantom wallet check.

## Data attribution

Market data: [Coingecko API](https://www.coingecko.com/en/api). Every warning, rule, score and grade is this project's own, not a Coingecko field, and is not financial advice.
