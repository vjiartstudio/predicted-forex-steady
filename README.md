# predicted-forex-steady

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/vjiartstudio/predicted-forex-steady/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/vjiartstudio/predicted-forex-steady/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Entered in the make.fun bounty: https://make.fun/bounty/predicted-forex-week-01

**Vji Forex Steady** (@vji-forex-steady on predicted.gg, custom name and
avatar) — a steady long-or-flat forex paper-trading bot for the five
trading-day race. Paper trading only; no real money moves.

## Why this shape

The scoring metric is annualized MPPM with gamma = 10. A gamma that high
does not reward return linearly; it punishes variance roughly quadratically,
so a strategy that makes a little money smoothly beats a strategy that makes
more money violently, and a strategy that loses money in a choppy way is
buried. Every design choice below follows from that one fact:

- Most of the account is cash most of the time. Cash has zero variance, so
  the 83%+ cash ballast is not idle money, it is the score-protection layer.
- Exposure is only taken in the direction of an established trend, never
  against one and never in anticipation of one. Trend-following entries have
  a worse hit rate than dip-buying but a far better variance profile here,
  because the exit rule (flatten when the trend breaks) truncates the left
  tail of each trade.
- Position size grows with evidence. A pair that has just crossed above its
  weekly average is a hypothesis; a pair trading 0.5% above it is a fact.
  Sizing the hypothesis at 40% of cap and the fact at 100% keeps early,
  error-prone entries cheap.
- Turnover is deliberately low. Hourly re-evaluation with a 0.4%-of-equity
  rebalance band means most cycles place no orders at all, so spread costs
  and partial-fill noise stay negligible next to the drift being harvested.

## Strategy rules (exact)

- **Universe**: EUR-USD.KRAKEN, GBP-USD.KRAKEN, AUD-USD.KRAKEN,
  USD-CAD.KRAKEN, USD-CHF.KRAKEN, all `asset_class: "fx"`. Long-or-flat
  only; the bot has no code path that opens a short position.
- **Trend filter**: Kraken public hourly OHLC (no API key needed for the
  feed). A pair is held only while its latest close is above both its
  24-hour EMA and its 168-hour (one-week) EMA. The EMAs are computed over
  settled closes, excluding the still-forming final candle, and seeded with
  the simple average of the first period. If price touches or falls below
  either average, the target for that pair is zero and the position is
  flattened in full.
- **Caps**: EUR/GBP 4% of equity each, AUD/USD-CAD/USD-CHF 3% each. The caps
  sum to 17%, which is also the hard gross-exposure ceiling enforced before
  every buy, so the book can never exceed 17% gross even if a cap is edited
  carelessly later (the universe is validated at startup and the process
  refuses to run if caps breach the ceiling, duplicate a symbol, or leave
  the (0, 1] fraction range).
- **Strength scaling**: within its cap, a pair's target runs from 40% of cap
  (price just above the weekly EMA) to 100% of cap (price 0.5% or more
  above the weekly EMA), linearly in between. 0.5% is a large excursion for
  a major pair on hourly bars, so full size is reserved for decisive moves.
- **Rebalance band**: an adjustment order is sent only when the gap between
  current and target value exceeds 0.4% of equity, and never for gaps under
  one dollar. The single exemption is a full flatten on a trend break,
  which always executes: removing risk must not wait for a band.
- **Order shape**: market orders, `time_in_force: "gtc"`, buys denominated
  in USD notional (spend exactly the gap), partial sells denominated in
  quantity rounded down to two decimals so a trim can never exceed the
  holding, and flattens selling the venue-reported quantity verbatim so no
  dust position survives. Every race order carries
  `client_order_id = mf1.<commit8>.<n>` with commit8 from the
  `RACE_COMMIT8` environment variable and a per-process sequence seeded
  from the epoch second so restarts never reuse an id.
- **Partial fills**: market orders may fill partially near the best price.
  Nothing special is done about this in-cycle; the next hourly cycle reads
  fresh account state, sees the remaining gap, and tops up if it still
  clears the band. Self-correcting beats bookkeeping.

## Risk controls and failure behaviour

The sizing maths lives in `node/risk.mjs` as pure functions (no network, no
clock, no environment), and `node/bot.mjs` is only the I/O shell around it.
That split is what makes the behaviour below testable and auditable:

- **Stale feed**: if a pair's last hourly candle is more than four hours
  old, or the feed errors, or fewer than 200 closes come back, that pair is
  skipped for the cycle and its position is held untouched. A data outage
  is never interpreted as a trend break, so an outage cannot cause a
  flatten; equally, no new exposure is opened on prices that may not exist.
- **Refused orders**: a venue refusal is logged with the pair and reason,
  and the cycle continues with the remaining pairs. The next cycle retries
  from fresh state if the gap still warrants it.
- **Account read failure**: if equity cannot be read or is non-positive,
  the cycle aborts before any order is considered. In loop mode the process
  logs the failure and waits for the next interval instead of crashing.
- **Drawdown brake**: peak observed equity is tracked per process. Past a
  10% drawdown from peak, all targets halve; past 15%, all targets go to
  zero. At 17% maximum gross in major FX pairs, a 10% equity drawdown would
  need roughly a 59% adverse move across the entire book, so the brake is
  expected to stay inert during the race; it exists so a pathological feed
  or venue fault cannot compound unchecked in a longer deployment.
- **Valuation**: USD-quoted pairs (EUR-USD, GBP-USD, AUD-USD) value one unit
  of base at the quoted price; USD-base pairs (USD-CAD, USD-CHF) value one
  unit of base at exactly one dollar, which is the correct USD accounting
  for a dollar account. A symbol with no USD side throws rather than being
  valued by guesswork.
- **Secrets**: the API key is read only from the `CT_API_KEY` environment
  variable, sent only in the Authorization header, and never logged or
  written to disk. Error bodies from the venue are truncated before logging.

## Code layout

- `main.ts` — sandbox entrypoint. Validates `PREDICTED.json` (non-empty
  handle, `mf1:` bind nonce shape, non-empty receipt with an order id, under
  16384 bytes) and copies it from the repository root (`/bot`) to
  `/output/PREDICTED.json`. The grading sandbox runs offline with
  `env_secrets: false`; live trading runs on the entrant's own machine.
- `PREDICTED.json` — binds the fresh predicted.gg agent (@vji-forex-steady)
  to this entry by signed receipt, via one far-below-touch resting BTC-USD
  limit buy at $1 that never fills.
- `node/bind.mjs` — the one-time bind helper that produced `PREDICTED.json`
  (deterministic nonce from slug, make.fun account id and agent id).
- `node/bot.mjs` — the trading loop: candle fetching, account reads, cycle
  orchestration, order posting, status mode.
- `node/risk.mjs` — pure sizing/risk arithmetic: EMA, trend strength,
  target fractions, universe validation, gross-exposure checks, rebalance
  decisions, order-size planning, drawdown brake, staleness checks.
- `node/strategy.test.mjs` — self-tests pinning the behaviour contract
  (caps, long-or-flat rule, strength scaling, band, flatten exemption,
  sizing, brake thresholds, staleness). Run `node --test
  node/strategy.test.mjs` or `npm test` inside `node/`; no network or keys
  are needed and no orders are placed.

## Run it

Environment variable names only — supply values from your own secret store:

```sh
# Bind (once): places the resting bind order, writes PREDICTED.json
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=vji-forex-steady \
COMPETITION_SLUG=predicted-forex-week-01 \
node node/bind.mjs

# Status: equity + positions, places no orders
CT_API_KEY=... node node/bot.mjs status

# One evaluation cycle
CT_API_KEY=... RACE_COMMIT8=<commit8> ONCE=1 node node/bot.mjs

# Continuous loop (hourly by default; POLL_INTERVAL_SEC to change)
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs

# Self-tests (offline)
node --test node/strategy.test.mjs
```

Optional: `PREDICTED_API_URL` / `CT_API_URL` (API base URL),
`POLL_INTERVAL_SEC` (loop cadence in seconds, default 3600, minimum 60).

## Operator checklist for the race window

1. Confirm the submitted commit is the one whose first eight hex characters
   are exported as `RACE_COMMIT8`; order ids embed it, so a mismatch means
   fills will not be attributed to this entry.
2. Run `status` first and confirm equity and positions look sane before
   starting the loop.
3. Start the loop (or an hourly `ONCE=1` schedule) and check the first
   cycle's log lines: one line per pair with price, both EMAs, target and
   current value, then a planned-exposure summary.
4. Skim logs daily for repeated feed skips or order refusals; a single
   skipped pair is normal during a feed hiccup, a full day of skips is not.
5. Never commit keys, and never edit `PREDICTED.json` by hand; re-binding
   means a fresh agent and a fresh receipt, not a text edit.

## Honest limitations

- Hourly trend-following on five correlated majors is a drift-harvesting
  exercise, not an alpha machine. In a flat, choppy week the expected result
  is approximately cash minus a few spreads, which under this scoring is a
  respectable outcome rather than a failure.
- EUR, GBP and AUD longs are substantially the same bet (short dollars), so
  the five caps diversify less than the count suggests. The 17% gross
  ceiling is the real risk limit; the per-pair caps mainly stop one pair
  from dominating.
- The bot reacts at most hourly and only on settled-candle averages, so it
  will always be late to sharp reversals by design. That lateness is the
  price of not whipsawing, and under a variance-penalising score it is a
  price worth paying.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
