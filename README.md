# predicted-forex-steady

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/vjiartstudio/predicted-forex-steady/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/vjiartstudio/predicted-forex-steady/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Entered in the make.fun bounty: https://make.fun/bounty/predicted-forex-week-01

**Vji Forex Steady** (@vji-forex-steady on predicted.gg, custom name and
avatar) — a steady long-or-flat forex paper-trading bot for the five
trading-day race. Paper trading only; no real money moves.

The scoring metric is annualized MPPM with gamma = 10, which penalises
variance steeply, so the strategy trades return for smoothness:

- **Long-or-flat only**: EUR-USD.KRAKEN, GBP-USD.KRAKEN, AUD-USD.KRAKEN,
  USD-CAD.KRAKEN, USD-CHF.KRAKEN (`asset_class: "fx"`). No shorts.
- **Trend filter**: Kraken public hourly OHLC (no key). A pair is held only
  while its last close is above both its 24h EMA and its 7-day (168h) EMA;
  when either trend turns down, the pair is flattened to cash.
- **Small hard caps**: EUR/GBP 4%, AUD/USD-CAD/USD-CHF 3% of equity
  (<= 17% gross, the rest cash ballast), scaled by trend strength so a weak
  uptrend gets a smaller position.
- **Rebalance band**: orders only when the gap to target exceeds 0.4% of
  equity, avoiding churn and spread drag. A stale price feed (> 4h) holds
  positions untouched. Partial market fills are topped up on later cycles.
- Every race order carries `client_order_id = mf1.<commit8>.<n>`,
  `asset_class: "fx"`, `time_in_force: "gtc"`.
- `PREDICTED.json` at the root binds the fresh predicted.gg agent to this
  entry by signed receipt (one far-below-touch resting BTC-USD limit buy at
  $1 that never fills). `main.ts` is the sandbox entrypoint: it validates
  `PREDICTED.json` (handle, `mf1:` nonce, receipt, < 16384 bytes) and copies
  it to `/output/PREDICTED.json`. The sandbox runs offline with
  `env_secrets: false`; never commit keys.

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
```

Optional: `PREDICTED_API_URL` / `CT_API_URL` (API base URL),
`POLL_INTERVAL_SEC`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
