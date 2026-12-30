// Self-tests for the sizing and risk maths in ./risk.mjs, plus the universe
// shape exported by ./bot.mjs. Run with:  node --test node/strategy.test.mjs
// (or `npm test` inside node/). No network, no keys, no orders: these tests
// pin down the exact behaviour contract the live loop relies on, so a future
// edit that changes sizing semantics fails loudly here first.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clamp,
  computeEma,
  drawdownBrakeScale,
  drawdownFraction,
  exposureSummary,
  floorQuantity,
  isStaleCandle,
  planOrderSize,
  plannedGrossFraction,
  positionValueUsd,
  rebalanceDecision,
  scaledTargetFraction,
  trendStrength,
  unitValueUsd,
  validateUniverse,
  wouldBreachGross,
} from './risk.mjs';
import { UNIVERSE } from './bot.mjs';

const EPSILON = 1e-9;

function approx(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} != ${expected}`);
}

// --- Universe contract ------------------------------------------------------

test('universe is exactly the five Kraken majors with 4/4/3/3/3 caps', () => {
  assert.deepEqual(
    UNIVERSE.map((entry) => [entry.symbol, entry.cap]),
    [
      ['EUR-USD.KRAKEN', 0.04],
      ['GBP-USD.KRAKEN', 0.04],
      ['AUD-USD.KRAKEN', 0.03],
      ['USD-CAD.KRAKEN', 0.03],
      ['USD-CHF.KRAKEN', 0.03],
    ],
  );
});

test('caps sum to the 17% gross ceiling and validate cleanly', () => {
  approx(validateUniverse(UNIVERSE, 0.17), 0.17, 'cap total');
});

test('validateUniverse rejects duplicates, bad caps and ceiling breaches', () => {
  assert.throws(
    () => validateUniverse([{ symbol: 'A-USD.KRAKEN', cap: 0.05 }, { symbol: 'A-USD.KRAKEN', cap: 0.05 }], 0.17),
    /Duplicate/,
  );
  assert.throws(() => validateUniverse([{ symbol: 'A-USD.KRAKEN', cap: 0 }], 0.17), /Cap/);
  assert.throws(() => validateUniverse([{ symbol: 'A-USD.KRAKEN', cap: 1.5 }], 0.17), /Cap/);
  assert.throws(
    () => validateUniverse([{ symbol: 'A-USD.KRAKEN', cap: 0.1 }, { symbol: 'B-USD.KRAKEN', cap: 0.1 }], 0.17),
    /gross ceiling/,
  );
});

// --- EMA maths ----------------------------------------------------------------

test('computeEma of a constant series is that constant', () => {
  approx(computeEma(Array(300).fill(1.085), 168), 1.085, 'constant EMA');
  approx(computeEma(Array(50).fill(2), 24), 2, 'constant fast EMA');
});

test('computeEma needs at least `period` closes', () => {
  assert.equal(computeEma([1, 2, 3], 24), null);
  assert.equal(computeEma([], 24), null);
  assert.notEqual(computeEma(Array(24).fill(1), 24), null);
});

test('computeEma tracks a rising series from below and a falling one from above', () => {
  const rising = Array.from({ length: 300 }, (_, i) => 1 + i * 0.001);
  const risingEma = computeEma(rising, 24);
  assert.ok(risingEma < rising[rising.length - 1], 'EMA lags a rise');
  assert.ok(risingEma > rising[rising.length - 50], 'EMA still follows the rise');
  const falling = Array.from({ length: 300 }, (_, i) => 2 - i * 0.001);
  assert.ok(computeEma(falling, 24) > falling[falling.length - 1], 'EMA lags a fall');
});

test('computeEma weights recent closes more than old ones', () => {
  const base = Array(200).fill(1);
  const spikedRecently = [...base.slice(0, 199), 1.1];
  const spikedLongAgo = [1.1, ...base.slice(1)];
  assert.ok(computeEma(spikedRecently, 24) > computeEma(spikedLongAgo, 24));
});

// --- Trend filter and strength scaling ----------------------------------------

test('target is zero when price is at or below either EMA (long-or-flat)', () => {
  const base = { cap: 0.04, price: 1.1, fastEma: 1.09, slowEma: 1.08 };
  assert.ok(scaledTargetFraction(base) > 0, 'above both EMAs holds');
  assert.equal(scaledTargetFraction({ ...base, price: 1.09 }), 0, 'at fast EMA flattens');
  assert.equal(scaledTargetFraction({ ...base, price: 1.085 }), 0, 'below fast EMA flattens');
  assert.equal(scaledTargetFraction({ ...base, fastEma: 1.07, price: 1.08 }), 0, 'at slow EMA flattens');
  assert.equal(scaledTargetFraction({ ...base, fastEma: 1.07, price: 1.075 }), 0, 'below slow EMA flattens');
});

test('weak trend gets 40% of cap, decisive trend gets the full cap', () => {
  // Price a hair above the slow EMA: strength ~0, size ~40% of cap.
  const weak = scaledTargetFraction({ cap: 0.04, price: 1.08001, fastEma: 1.079, slowEma: 1.08 });
  // Excursion is 0.01/1080 of price, so strength is tiny but non-zero and
  // the size sits just above the 40%-of-cap floor.
  assert.ok(weak > 0.04 * 0.4 && weak < 0.04 * 0.41, `weak trend size near floor: ${weak}`);
  // Price 0.5% above the slow EMA: full strength, full cap.
  const strong = scaledTargetFraction({ cap: 0.04, price: 1.08 * 1.005, fastEma: 1.082, slowEma: 1.08 });
  approx(strong, 0.04, 'full strength size');
  // Halfway excursion: 0.25% above -> 40% + 60% * 0.5 = 70% of cap.
  const midway = scaledTargetFraction({ cap: 0.03, price: 1.08 * 1.0025, fastEma: 1.081, slowEma: 1.08 });
  approx(midway, 0.03 * 0.7, 'midway size');
  // Beyond full strength the cap still binds: never above cap.
  const extreme = scaledTargetFraction({ cap: 0.04, price: 1.2, fastEma: 1.1, slowEma: 1.08 });
  approx(extreme, 0.04, 'cap binds');
});

test('trendStrength clamps to [0, 1] and handles nonsense inputs', () => {
  assert.equal(trendStrength(1.0, 1.0), 0);
  assert.equal(trendStrength(0.99, 1.0), 0);
  approx(trendStrength(1.005, 1.0), 1, 'full excursion');
  approx(trendStrength(1.0025, 1.0), 0.5, 'half excursion');
  assert.equal(trendStrength(0, 1.0), 0);
  assert.equal(trendStrength(1.1, 0), 0);
});

test('brake scale multiplies the target and clamps to [0, 1]', () => {
  const args = { cap: 0.04, price: 1.1, fastEma: 1.09, slowEma: 1.08 };
  approx(scaledTargetFraction({ ...args, brakeScale: 0.5 }), 0.02, 'halved by brake');
  assert.equal(scaledTargetFraction({ ...args, brakeScale: 0 }), 0);
  approx(scaledTargetFraction({ ...args, brakeScale: 5 }), 0.04, 'brake cannot lever up');
});

// --- Valuation ------------------------------------------------------------------

test('unitValueUsd prices USD-quoted pairs at price and USD-base pairs at 1', () => {
  approx(unitValueUsd('EUR-USD.KRAKEN', 1.085), 1.085, 'EUR-USD unit');
  approx(unitValueUsd('GBP-USD.KRAKEN', 1.27), 1.27, 'GBP-USD unit');
  assert.equal(unitValueUsd('USD-CAD.KRAKEN', 1.36), 1);
  assert.equal(unitValueUsd('USD-CHF.KRAKEN', 0.88), 1);
  assert.throws(() => unitValueUsd('EUR-GBP.KRAKEN', 0.85), /no USD side/);
});

test('positionValueUsd multiplies quantity by unit value', () => {
  approx(positionValueUsd(100, 'EUR-USD.KRAKEN', 1.1), 110, 'EUR position');
  approx(positionValueUsd(250, 'USD-CAD.KRAKEN', 1.36), 250, 'USD-CAD position');
  assert.equal(positionValueUsd(0, 'EUR-USD.KRAKEN', 1.1), 0);
});

test('floorQuantity rounds down to two decimals, never up', () => {
  assert.equal(floorQuantity(1.239), '1.23');
  assert.equal(floorQuantity(1.231), '1.23');
  assert.equal(floorQuantity(10), '10.00');
  assert.equal(floorQuantity(0.004), '0.00');
  assert.equal(floorQuantity(1234.567), '1234.56');
});

// --- Rebalance band -------------------------------------------------------------

const BAND = 0.004; // 0.4% of equity

test('gaps inside the 0.4% band hold; gaps outside it trade', () => {
  const equity = 10_000; // band = $40
  const hold = rebalanceDecision({ equity, deltaUsd: 39, targetFraction: 0.04, heldQuantity: 300, bandFraction: BAND });
  assert.equal(hold.action, 'hold');
  const buy = rebalanceDecision({ equity, deltaUsd: 41, targetFraction: 0.04, heldQuantity: 300, bandFraction: BAND });
  assert.equal(buy.action, 'buy');
  const trim = rebalanceDecision({ equity, deltaUsd: -41, targetFraction: 0.02, heldQuantity: 300, bandFraction: BAND });
  assert.equal(trim.action, 'sell');
});

test('flatten on trend break bypasses the band but not the $1 floor', () => {
  const equity = 10_000;
  const flatten = rebalanceDecision({ equity, deltaUsd: -5, targetFraction: 0, heldQuantity: 5, bandFraction: BAND });
  assert.equal(flatten.action, 'sell');
  assert.match(flatten.reason, /flatten/);
  const dust = rebalanceDecision({ equity, deltaUsd: -0.5, targetFraction: 0, heldQuantity: 0.5, bandFraction: BAND });
  assert.equal(dust.action, 'hold', 'sub-dollar dust never trades');
});

test('no position and no target means hold; bad equity means hold', () => {
  assert.equal(
    rebalanceDecision({ equity: 10_000, deltaUsd: 0, targetFraction: 0, heldQuantity: 0, bandFraction: BAND }).action,
    'hold',
  );
  assert.equal(
    rebalanceDecision({ equity: 0, deltaUsd: 500, targetFraction: 0.04, heldQuantity: 0, bandFraction: BAND }).action,
    'hold',
  );
});

// --- Order sizing -----------------------------------------------------------------

test('buys are notional-denominated to the cent', () => {
  assert.deepEqual(
    planOrderSize({ action: 'buy', deltaUsd: 123.456, targetFraction: 0.04, heldQuantity: 0, heldQuantityText: '0', symbol: 'EUR-USD.KRAKEN', price: 1.1 }),
    { notional: '123.46' },
  );
  assert.equal(
    planOrderSize({ action: 'buy', deltaUsd: -10, targetFraction: 0.04, heldQuantity: 0, heldQuantityText: '0', symbol: 'EUR-USD.KRAKEN', price: 1.1 }),
    null,
  );
});

test('flatten sells the venue quantity text verbatim (no dust left behind)', () => {
  assert.deepEqual(
    planOrderSize({ action: 'sell', deltaUsd: -361.23, targetFraction: 0, heldQuantity: 333.33, heldQuantityText: '333.33', symbol: 'EUR-USD.KRAKEN', price: 1.0837 }),
    { qty: '333.33' },
  );
  assert.equal(
    planOrderSize({ action: 'sell', deltaUsd: -1, targetFraction: 0, heldQuantity: 0, heldQuantityText: '0', symbol: 'EUR-USD.KRAKEN', price: 1.1 }),
    null,
  );
});

test('partial trim sells the floored excess quantity, capped at holdings', () => {
  // $55 excess on EUR-USD at 1.10 -> 50 units exactly.
  assert.deepEqual(
    planOrderSize({ action: 'sell', deltaUsd: -55, targetFraction: 0.02, heldQuantity: 300, heldQuantityText: '300', symbol: 'EUR-USD.KRAKEN', price: 1.1 }),
    { qty: '50.00' },
  );
  // Excess larger than the position (price gapped): sell only what is held.
  assert.deepEqual(
    planOrderSize({ action: 'sell', deltaUsd: -10_000, targetFraction: 0.01, heldQuantity: 42.5, heldQuantityText: '42.5', symbol: 'USD-CAD.KRAKEN', price: 1.36 }),
    { qty: '42.50' },
  );
});

// --- Gross exposure -----------------------------------------------------------------

test('planned gross sums targets and the ceiling check binds above 17%', () => {
  approx(plannedGrossFraction([0.04, 0.04, 0.03, 0.03, 0.03]), 0.17, 'all pairs full');
  approx(plannedGrossFraction([0.04, 0, 0.03]), 0.07, 'subset');
  assert.equal(plannedGrossFraction([]), 0);
  assert.equal(wouldBreachGross(0.14, 0.03, 0.17), false, 'exactly at ceiling is allowed');
  assert.equal(wouldBreachGross(0.15, 0.03, 0.17), true, 'above ceiling breaches');
  assert.equal(wouldBreachGross(0.17, 0, 0.17), false);
});

test('exposureSummary reports gross, active pairs and cash', () => {
  const summary = exposureSummary([
    { symbol: 'EUR-USD.KRAKEN', targetFraction: 0.04 },
    { symbol: 'GBP-USD.KRAKEN', targetFraction: 0 },
    { symbol: 'AUD-USD.KRAKEN', targetFraction: 0.03 },
  ]);
  assert.equal(summary, 'gross 7.00% across 2 pair(s), cash 93.00%');
});

// --- Drawdown brake -------------------------------------------------------------------

test('drawdown fraction and brake steps behave at the thresholds', () => {
  approx(drawdownFraction(10_000, 10_000), 0, 'at peak');
  approx(drawdownFraction(10_000, 11_000), 0, 'above peak clamps to zero');
  approx(drawdownFraction(10_000, 9_500), 0.05, '5% drawdown');
  assert.equal(drawdownFraction(0, 100), 0, 'no peak, no drawdown');
  assert.equal(drawdownBrakeScale(0), 1);
  assert.equal(drawdownBrakeScale(0.0999), 1);
  assert.equal(drawdownBrakeScale(0.1), 0.5);
  assert.equal(drawdownBrakeScale(0.1499), 0.5);
  assert.equal(drawdownBrakeScale(0.15), 0);
  assert.equal(drawdownBrakeScale(0.9), 0);
});

// --- Feed staleness and clamp -----------------------------------------------------------

test('stale candle detection uses a strict greater-than age check', () => {
  const now = 1_800_000_000;
  assert.equal(isStaleCandle(now - 3600, now, 4 * 3600), false, 'one hour old is fresh');
  assert.equal(isStaleCandle(now - 4 * 3600, now, 4 * 3600), false, 'exactly at limit is fresh');
  assert.equal(isStaleCandle(now - 4 * 3600 - 1, now, 4 * 3600), true, 'past limit is stale');
  assert.equal(isStaleCandle(Number.NaN, now, 4 * 3600), true, 'missing timestamp is stale');
});

test('clamp bounds values and maps non-finite input to the low bound', () => {
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(-5, 0, 1), 0);
  assert.equal(clamp(0.5, 0, 1), 0.5);
  assert.equal(clamp(Number.NaN, 0, 1), 0);
  assert.ok(EPSILON > 0);
});
