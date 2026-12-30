// Vji Forex Steady — live forex paper bot for predicted-forex-week-01 (Node 22+, stdlib only).
// Paper trading on predicted.gg; runs on the entrant's own machine during the race window.
//
// Strategy (built for MPPM gamma=10, which penalises variance steeply):
//   - Long-or-flat only, no shorts, no leverage beyond the venue's spot margin:
//     EUR-USD.KRAKEN, GBP-USD.KRAKEN, AUD-USD.KRAKEN, USD-CAD.KRAKEN, USD-CHF.KRAKEN.
//   - Trend filter from Kraken public hourly OHLC (no key needed): a pair is only
//     held while its last close sits above both its 24h EMA and its 7-day (168h) EMA.
//     When either trend turns down the pair is flattened to cash.
//   - Small hard caps per pair (EUR/GBP 4%, AUD/USD-CAD/USD-CHF 3% of equity;
//     <=17% gross, the rest cash ballast), scaled down when the trend is only
//     weakly positive, so daily volatility stays low relative to any drift captured.
//   - Rebalance band: orders only when the gap to target exceeds 0.4% of equity,
//     which avoids churn and spread drag from hourly noise. Market orders may fill
//     partially near the best price; later cycles top the position up toward target.
//
// Every race order carries client_order_id "mf1.<commit8>.<seq>", asset_class "fx",
// time_in_force "gtc".
//
// Modes:
//   node node/bot.mjs            continuous loop (POLL_INTERVAL_SEC, default 3600)
//   ONCE=1 node node/bot.mjs     single evaluation cycle, then exit
//   node node/bot.mjs status     print equity + positions only; places no orders
//
// Required environment variables (never commit keys):
//   CT_API_KEY        API key for the bound predicted.gg agent
//   RACE_COMMIT8      First 8 hex chars of the submitted git commit SHA (not needed for status)
// Optional:
//   PREDICTED_API_URL or CT_API_URL   API base URL (default "https://api.predicted.gg")
//   POLL_INTERVAL_SEC                 Seconds between cycles in loop mode (default 3600)

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'fx';
const TIME_IN_FORCE = 'gtc';
const QTY_DECIMALS = 2;
const REBALANCE_BAND = 0.004;
// Full cap once price is 0.5% above the slower EMA (a large move for a major pair).
const FULL_STRENGTH = 0.005;

const UNIVERSE = [
  { symbol: 'EUR-USD.KRAKEN', pair: 'EURUSD', cap: 0.04 },
  { symbol: 'GBP-USD.KRAKEN', pair: 'GBPUSD', cap: 0.04 },
  { symbol: 'AUD-USD.KRAKEN', pair: 'AUDUSD', cap: 0.03 },
  { symbol: 'USD-CAD.KRAKEN', pair: 'USDCAD', cap: 0.03 },
  { symbol: 'USD-CHF.KRAKEN', pair: 'USDCHF', cap: 0.03 },
];
const MAX_GROSS_FRAC = 0.17;
if (UNIVERSE.reduce((sum, u) => sum + u.cap, 0) > MAX_GROSS_FRAC + 1e-9) {
  throw new Error('Universe caps exceed MAX_GROSS_FRAC');
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function ema(closes, period) {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let value = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i += 1) {
    value = closes[i] * k + value * (1 - k);
  }
  return value;
}

async function fetchTrend(pair) {
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
  if (!doc.result) throw new Error(`Kraken OHLC ${pair}: ${(doc.error ?? []).join(', ') || 'no result'}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const candles = doc.result[key] ?? [];
  const closes = candles.map((c) => Number(c[4])).filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 200) throw new Error(`Kraken OHLC ${pair}: only ${closes.length} closes`);
  const lastCandleTs = Number(candles[candles.length - 1]?.[0]);
  if (!Number.isFinite(lastCandleTs) || Date.now() / 1000 - lastCandleTs > 4 * 3600) {
    throw new Error(`Kraken OHLC ${pair}: stale candles, holding`);
  }
  const price = closes[closes.length - 1];
  const settled = closes.slice(0, -1);
  const ema24 = ema(settled, 24);
  const ema168 = ema(settled, 168);
  if (ema24 === null || ema168 === null) throw new Error(`Kraken OHLC ${pair}: EMA unavailable`);
  return { price, ema24, ema168 };
}

function targetFraction(cap, { price, ema24, ema168 }) {
  if (price <= ema24 || price <= ema168) return 0;
  const strength = Math.min(1, (price / ema168 - 1) / FULL_STRENGTH);
  return cap * (0.4 + 0.6 * strength);
}

// USD value of one unit of base currency: price when quoted in USD, else 1 (USD base).
function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side`);
}

function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function readAccount(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
    ]),
  );
  return { equity, positions };
}

async function status(state) {
  const { equity, positions } = await readAccount(state);
  console.log(`equity: $${equity.toFixed(2)}`);
  let any = false;
  for (const [symbol, pos] of [...positions.entries()].sort()) {
    if (pos.qty !== 0) { console.log(`position: ${symbol} qty=${pos.qtyText}`); any = true; }
  }
  if (!any) console.log('positions: none (all cash)');
}

async function cycle(state) {
  const { equity, positions } = await readAccount(state);
  const stamp = new Date().toISOString();
  console.log(`[${stamp}] equity $${equity.toFixed(2)}`);

  for (const { symbol, pair, cap } of UNIVERSE) {
    let trend;
    try {
      trend = await fetchTrend(pair);
    } catch (err) {
      console.error(`[${stamp}] ${symbol} skipped, trend feed failed: ${err.message}`);
      continue;
    }
    const frac = targetFraction(cap, trend);
    const targetNotional = equity * frac;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const unit = unitValueUsd(symbol, trend.price);
    const currentValue = pos.qty * unit;
    const delta = targetNotional - currentValue;
    console.log(
      `[${stamp}] ${symbol} price=${trend.price} ema24=${trend.ema24.toFixed(5)} ` +
        `ema168=${trend.ema168.toFixed(5)} target=${(frac * 100).toFixed(2)}% ` +
        `($${targetNotional.toFixed(2)}) current=$${currentValue.toFixed(2)}`,
    );
    const flattening = frac === 0 && pos.qty > 0;
    if (!flattening && Math.abs(delta) < equity * REBALANCE_BAND) continue;
    if (Math.abs(delta) < 1) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (delta > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = frac === 0
        ? pos.qtyText
        : floorQty(Math.min(pos.qty, Math.abs(delta) / unit));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
      console.log(
        `[${stamp}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} ` +
          `order=${accepted.receipt?.order_id ?? ''} status=${accepted.order?.status ?? 'accepted'} ` +
          `filled_qty=${accepted.order?.filled_qty ?? ''}`,
      );
    } catch (err) {
      console.error(`[${stamp}] ${symbol} order refused: ${err.message}`);
    }
  }
}

async function main() {
  const mode = process.argv[2] ?? 'run';
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);

  if (mode === 'status') {
    await status({ baseUrl, apiKey });
    return;
  }
  if (mode !== 'run') throw new Error(`Unknown mode "${mode}" (expected: run | status)`);

  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 3600);
  const state = {
    baseUrl,
    apiKey,
    commit8,
    seq: Math.floor(Date.now() / 1000),
  };
  console.log(
    `Vji Forex Steady: long-or-flat EUR/GBP/AUD/USD-CAD/USD-CHF, caps 4/4/3/3/3%, ` +
      `commit8=${commit8}, poll=${pollSec}s${process.env.ONCE === '1' ? ', once' : ''}`,
  );
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
