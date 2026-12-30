// Vji Forex Steady: the live paper-trading loop for predicted-forex-week-01.
//
// What this file owns, and what it deliberately does not:
//   - It owns I/O only: Kraken public candles in, predicted.gg account and
//     positions in, market orders out, log lines to stdout/stderr.
//   - Every sizing decision (trend filter, strength scaling, rebalance band,
//     order quantity maths, gross-exposure ceiling, drawdown brake) lives in
//     the pure functions of ./risk.mjs, so the decisions can be unit-tested
//     without a network. If you want to know WHY an order was sized the way
//     it was, read risk.mjs; if you want to know WHEN orders are sent, read
//     the cycle() function below.
//
// Strategy in one paragraph: hold a major FX pair only while its hourly
// close sits above both its 24-hour and its 168-hour (one week) exponential
// moving averages, size it between 40% and 100% of a small per-pair cap
// depending on how far price has travelled above the weekly average, and
// flatten to cash the moment either average reclaims price. Caps are 4% of
// equity for EUR-USD and GBP-USD and 3% each for AUD-USD, USD-CAD and
// USD-CHF, so gross exposure can never exceed 17% and at least 83% of the
// account is always cash ballast. That shape suits a score that punishes
// variance far more than it rewards raw return: the bot participates in
// orderly dollar-down drifts, sits out chop and downtrends entirely, never
// shorts, and never levers. Paper trading only; no real money moves.
//
// Order tagging: every race order is a market order with asset_class "fx",
// time_in_force "gtc", and client_order_id "mf1.<commit8>.<n>", where
// commit8 comes from the RACE_COMMIT8 environment variable (the first eight
// hex characters of the submitted commit) and n is a per-process sequence
// seeded from the epoch second so restarts do not reuse ids.
//
// Modes:
//   node node/bot.mjs            loop forever, one cycle per POLL_INTERVAL_SEC
//   ONCE=1 node node/bot.mjs     exactly one evaluation cycle, then exit
//   node node/bot.mjs status     print equity and positions; sends no orders
//
// Environment (values supplied from the operator's secret store, never
// committed): CT_API_KEY is always required; RACE_COMMIT8 is required for
// trading modes but not for status. PREDICTED_API_URL / CT_API_URL may
// override the API base URL; POLL_INTERVAL_SEC sets the loop cadence
// (default 3600, minimum 60).

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  computeEma,
  drawdownBrakeScale,
  drawdownFraction,
  exposureSummary,
  isStaleCandle,
  planOrderSize,
  positionValueUsd,
  rebalanceDecision,
  scaledTargetFraction,
  validateUniverse,
  wouldBreachGross,
} from './risk.mjs';

// ---------------------------------------------------------------------------
// Configuration: the traded universe and the constants that bound it.
// ---------------------------------------------------------------------------

const ASSET_CLASS = 'fx';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_PATTERN = /^[0-9a-f]{8}$/i;
const DEFAULT_API_BASE = 'https://api.predicted.gg';
const KRAKEN_OHLC_URL = 'https://api.kraken.com/0/public/OHLC';

// Fast/slow trend horizons, in hourly candles: one day and one week.
const FAST_EMA_HOURS = 24;
const SLOW_EMA_HOURS = 168;

// A cycle needs comfortably more closes than the slow EMA period so the
// seeded average has settled; 200 hourly closes is about 8.3 days.
const MINIMUM_CLOSES = 200;

// Candles older than four hours mean the feed (or the clock) is broken.
// The safe response is to hold whatever is held and trade nothing new.
const MAX_CANDLE_AGE_SEC = 4 * 3600;

// Ignore target gaps smaller than 0.4% of equity (see risk.mjs for why the
// flatten-on-trend-break case is exempt from this band).
const REBALANCE_BAND_FRACTION = 0.004;

// Aggregate ceiling: the five caps sum to exactly this, so the ceiling only
// binds if a future edit raises a cap without rebalancing the others.
const MAX_GROSS_FRACTION = 0.17;

// Each entry pairs the venue symbol with the Kraken public pair code used
// for the trend feed and the hard cap on that pair's share of equity.
export const UNIVERSE = [
  { symbol: 'EUR-USD.KRAKEN', krakenPair: 'EURUSD', cap: 0.04 },
  { symbol: 'GBP-USD.KRAKEN', krakenPair: 'GBPUSD', cap: 0.04 },
  { symbol: 'AUD-USD.KRAKEN', krakenPair: 'AUDUSD', cap: 0.03 },
  { symbol: 'USD-CAD.KRAKEN', krakenPair: 'USDCAD', cap: 0.03 },
  { symbol: 'USD-CHF.KRAKEN', krakenPair: 'USDCHF', cap: 0.03 },
];

// Fail fast at import time if the universe is ever edited into an unsafe
// shape; a bot that refuses to start is better than one that over-sizes.
validateUniverse(UNIVERSE, MAX_GROSS_FRACTION);

// ---------------------------------------------------------------------------
// Small environment / HTTP helpers.
// ---------------------------------------------------------------------------

/** Read the first non-empty variable from a list of names, or throw. */
function requireEnv(names) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

/** Join a base URL and a path without producing a double slash. */
function joinUrl(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/**
 * Authenticated JSON call to the predicted.gg API. The key travels only in
 * the Authorization header and is never logged; error bodies are truncated
 * before they reach the log so a verbose venue error cannot flood it.
 */
async function apiRequest(state, path, init = {}) {
  const response = await fetch(joinUrl(state.baseUrl, path), {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${path}: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text);
}

/** Unauthenticated JSON GET for the public Kraken candle feed. */
async function publicJson(url) {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

// ---------------------------------------------------------------------------
// Market data: hourly closes -> trend snapshot for one pair.
// ---------------------------------------------------------------------------

/**
 * Fetch hourly candles for a Kraken pair and reduce them to the three
 * numbers the sizing maths needs: latest price, fast EMA, slow EMA.
 *
 * Two subtleties worth preserving:
 *   - The EMAs are computed over settled closes only (the final, still
 *     forming candle is excluded from the averages), while the price
 *     compared against them is the latest close. Comparing a live price to
 *     completed-candle averages is the standard way to avoid the average
 *     chasing its own tail inside the current hour.
 *   - Any feed problem (HTTP error, venue error array, too few closes,
 *     stale last candle, uncomputable EMA) throws, and the caller treats a
 *     throw as "skip this pair, hold what we have". A data outage must
 *     never be interpreted as a trend break and trigger a flatten.
 */
export async function fetchTrend(krakenPair) {
  const doc = await publicJson(`${KRAKEN_OHLC_URL}?pair=${krakenPair}&interval=60`);
  if (!doc.result) {
    const venueError = (doc.error ?? []).join(', ') || 'no result';
    throw new Error(`Kraken OHLC ${krakenPair}: ${venueError}`);
  }
  // The result object holds one candle array keyed by the venue's internal
  // pair name plus a "last" timestamp entry; pick the candle array.
  const candleKey = Object.keys(doc.result).find((key) => key !== 'last');
  const candles = doc.result[candleKey] ?? [];
  const closes = candles
    .map((candle) => Number(candle[4]))
    .filter((close) => Number.isFinite(close) && close > 0);
  if (closes.length < MINIMUM_CLOSES) {
    throw new Error(`Kraken OHLC ${krakenPair}: only ${closes.length} closes`);
  }
  const lastCandleEpochSec = Number(candles[candles.length - 1]?.[0]);
  if (isStaleCandle(lastCandleEpochSec, Date.now() / 1000, MAX_CANDLE_AGE_SEC)) {
    throw new Error(`Kraken OHLC ${krakenPair}: stale candles, holding`);
  }
  const price = closes[closes.length - 1];
  const settledCloses = closes.slice(0, -1);
  const fastEma = computeEma(settledCloses, FAST_EMA_HOURS);
  const slowEma = computeEma(settledCloses, SLOW_EMA_HOURS);
  if (fastEma === null || slowEma === null) {
    throw new Error(`Kraken OHLC ${krakenPair}: EMA unavailable`);
  }
  return { price, fastEma, slowEma };
}

// ---------------------------------------------------------------------------
// Account state.
// ---------------------------------------------------------------------------

/**
 * Read equity and open positions in parallel. Equity must be a positive
 * finite number before any sizing happens; positions are indexed by symbol
 * keeping both the numeric quantity (for maths) and the venue's quantity
 * text (so a flatten can sell exactly what the venue reports holding).
 */
async function readAccount(state) {
  const [account, positionList] = await Promise.all([
    apiRequest(state, '/v1/account'),
    apiRequest(state, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map();
  for (const position of positionList.items ?? []) {
    positions.set(String(position.symbol), {
      quantity: Number(position.qty ?? 0),
      quantityText: String(position.qty ?? '0'),
    });
  }
  return { equity, positions };
}

/** Status mode: report equity and non-zero positions, place no orders. */
async function printStatus(state) {
  const { equity, positions } = await readAccount(state);
  console.log(`equity: $${equity.toFixed(2)}`);
  let holdingAnything = false;
  for (const [symbol, position] of [...positions.entries()].sort()) {
    if (position.quantity !== 0) {
      console.log(`position: ${symbol} qty=${position.quantityText}`);
      holdingAnything = true;
    }
  }
  if (!holdingAnything) console.log('positions: none (all cash)');
}

// ---------------------------------------------------------------------------
// One evaluation cycle.
// ---------------------------------------------------------------------------

/**
 * Evaluate every pair once and send at most one order per pair.
 *
 * Per pair the flow is: fetch trend (skip pair on feed failure) -> compute
 * target fraction via risk.mjs -> compare target USD value with current USD
 * value -> ask the rebalance planner whether the gap trades -> size the
 * order -> post it -> log the venue's acceptance. A refused order is logged
 * and the cycle moves on; the next cycle re-evaluates from fresh account
 * state, which also tops up any partial market fills toward target.
 *
 * The drawdown brake is evaluated once per cycle from the peak equity this
 * process has observed. As documented in risk.mjs it is inert at this
 * book's gross exposure, but the scale is threaded through sizing anyway so
 * the protection is real code, not a comment.
 */
async function runCycle(state) {
  const { equity, positions } = await readAccount(state);
  const stamp = new Date().toISOString();
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const drawdown = drawdownFraction(state.peakEquity, equity);
  const brakeScale = drawdownBrakeScale(drawdown);
  console.log(
    `[${stamp}] equity $${equity.toFixed(2)} peak $${state.peakEquity.toFixed(2)} ` +
      `drawdown ${(drawdown * 100).toFixed(2)}% brake x${brakeScale}`,
  );

  const plannedRows = [];
  let plannedGross = 0;

  for (const { symbol, krakenPair, cap } of UNIVERSE) {
    let trend;
    try {
      trend = await fetchTrend(krakenPair);
    } catch (error) {
      console.error(`[${stamp}] ${symbol} skipped, trend feed failed: ${error.message}`);
      continue;
    }

    const targetFraction = scaledTargetFraction({
      cap,
      price: trend.price,
      fastEma: trend.fastEma,
      slowEma: trend.slowEma,
      brakeScale,
    });
    plannedRows.push({ symbol, targetFraction });

    const held = positions.get(symbol) ?? { quantity: 0, quantityText: '0' };
    const currentValueUsd = positionValueUsd(held.quantity, symbol, trend.price);
    const targetValueUsd = equity * targetFraction;
    const deltaUsd = targetValueUsd - currentValueUsd;

    console.log(
      `[${stamp}] ${symbol} price=${trend.price} ema24=${trend.fastEma.toFixed(5)} ` +
        `ema168=${trend.slowEma.toFixed(5)} target=${(targetFraction * 100).toFixed(2)}% ` +
        `($${targetValueUsd.toFixed(2)}) current=$${currentValueUsd.toFixed(2)}`,
    );

    const decision = rebalanceDecision({
      equity,
      deltaUsd,
      targetFraction,
      heldQuantity: held.quantity,
      bandFraction: REBALANCE_BAND_FRACTION,
    });
    if (decision.action === 'hold') {
      plannedGross += targetFraction;
      continue;
    }

    // Belt-and-braces gross check on buys (caps already guarantee this).
    if (
      decision.action === 'buy' &&
      wouldBreachGross(plannedGross, targetFraction, MAX_GROSS_FRACTION)
    ) {
      console.error(`[${stamp}] ${symbol} buy skipped: would breach gross ceiling`);
      plannedGross += targetFraction;
      continue;
    }
    plannedGross += targetFraction;

    const size = planOrderSize({
      action: decision.action,
      deltaUsd,
      targetFraction,
      heldQuantity: held.quantity,
      heldQuantityText: held.quantityText,
      symbol,
      price: trend.price,
    });
    if (!size) continue;

    state.sequence += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.sequence}`;
    const orderRequest = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side: decision.action,
      type: 'market',
      ...size,
      time_in_force: TIME_IN_FORCE,
    };

    try {
      const accepted = await apiRequest(state, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const sizeDescription = size.notional ? `$${size.notional}` : size.qty;
      console.log(
        `[${stamp}] ${decision.action} ${sizeDescription} ${symbol} (${decision.reason}) ` +
          `id=${clientOrderId} order=${accepted.receipt?.order_id ?? ''} ` +
          `status=${accepted.order?.status ?? 'accepted'} ` +
          `filled_qty=${accepted.order?.filled_qty ?? ''}`,
      );
    } catch (error) {
      console.error(`[${stamp}] ${symbol} order refused: ${error.message}`);
    }
  }

  console.log(`[${stamp}] planned exposure: ${exposureSummary(plannedRows)}`);
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

async function main() {
  const mode = process.argv[2] ?? 'run';
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_API_BASE;
  const apiKey = requireEnv(['CT_API_KEY']);

  if (mode === 'status') {
    await printStatus({ baseUrl, apiKey });
    return;
  }
  if (mode !== 'run') {
    throw new Error(`Unknown mode "${mode}" (expected: run | status)`);
  }

  const commit8 = requireEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_PATTERN.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const pollSeconds = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 3600);
  const once = process.env.ONCE === '1';
  const state = {
    baseUrl,
    apiKey,
    commit8,
    // Epoch-second seed: a restarted process continues above any sequence a
    // previous incarnation plausibly reached, so client order ids stay unique.
    sequence: Math.floor(Date.now() / 1000),
    peakEquity: null,
  };

  console.log(
    `Vji Forex Steady: long-or-flat EUR/GBP/AUD/USD-CAD/USD-CHF, caps 4/4/3/3/3%, ` +
      `commit8=${commit8}, poll=${pollSeconds}s${once ? ', once' : ''}`,
  );

  for (;;) {
    try {
      await runCycle(state);
    } catch (error) {
      // A failed cycle (account read, network) must not kill the loop: log
      // it and retry next interval. ONCE mode still exits after one attempt.
      console.error(`[${new Date().toISOString()}] cycle error: ${error.message}`);
    }
    if (once) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollSeconds * 1000));
  }
}

// Run only when invoked directly, so tests can import UNIVERSE/fetchTrend
// without starting the trading loop.
const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
