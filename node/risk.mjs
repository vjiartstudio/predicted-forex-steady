// Risk and sizing arithmetic for Vji Forex Steady.
//
// This module is deliberately pure: every function takes plain numbers or
// plain objects and returns plain values, with no network, filesystem, clock
// (except where a timestamp is passed in), or environment access. That makes
// the money-handling decisions unit-testable in isolation (see
// strategy.test.mjs) and keeps bot.mjs responsible only for I/O: fetching
// candles, reading the account, and posting orders the planner approved.
//
// Design notes, in order of importance for a variance-penalising score:
//   1. Cash is the default position. A pair earns exposure only while price
//      sits above BOTH a fast (24h) and a slow (168h) exponential average.
//      Either average reclaiming price means the trend story is broken and
//      the target drops straight to zero -- there is no "hold and hope" tier.
//   2. Position size is capped per pair and in aggregate. Even if every pair
//      trends up together (a broad dollar slide), gross exposure cannot pass
//      the configured ceiling, so at least 83% of equity stays in cash.
//   3. Size scales with trend strength. A pair that has only just crossed
//      above its slow average gets 40% of its cap; the full cap is reserved
//      for a decisive 0.5% excursion, which is a large hourly-chart move for
//      a major currency pair. Weak signals therefore risk weak money.
//   4. A rebalance band suppresses churn. Gaps smaller than 0.4% of equity
//      are ignored because the spread paid to fix them costs more than the
//      tracking error they remove. The one exception is a full flatten on a
//      trend break, which always executes: exiting a broken trend is risk
//      reduction, not optimisation, so the band must not delay it.
//   5. A deep-drawdown brake exists as a last resort. With at most 17% gross
//      in major FX pairs, a 10% equity drawdown would require an implausible
//      ~59% adverse move across the whole book, so in practice this brake is
//      inert during a five-day race. It is here so that a pathological feed
//      or venue fault cannot compound unchecked in a longer deployment:
//      beyond 10% drawdown targets halve, beyond 15% they go to zero.

/** Fraction of cap granted to a trend that has barely turned positive. */
export const WEAK_TREND_FLOOR = 0.4;

/** Price excursion above the slow EMA (as a fraction) earning the full cap. */
export const FULL_STRENGTH_EXCURSION = 0.005;

/** Drawdown at which target sizes are halved by the brake. */
export const DRAWDOWN_HALVE_AT = 0.1;

/** Drawdown at which the brake forces every target to zero. */
export const DRAWDOWN_FLATTEN_AT = 0.15;

/** Clamp a number into the inclusive [low, high] interval. */
export function clamp(value, low, high) {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/**
 * Exponential moving average of the last `period` closes, seeded with the
 * simple average of the first `period` values (the standard textbook seed,
 * which avoids the arbitrary-zero warm-up of a naive recursion).
 * Returns null when there is not enough history to seed the average.
 */
export function computeEma(closes, period) {
  if (!Array.isArray(closes) || closes.length < period || period < 1) return null;
  const smoothing = 2 / (period + 1);
  let seedTotal = 0;
  for (let i = 0; i < period; i += 1) seedTotal += closes[i];
  let average = seedTotal / period;
  for (let i = period; i < closes.length; i += 1) {
    average += smoothing * (closes[i] - average);
  }
  return average;
}

/**
 * How decisively price sits above the slow trend line, normalised to
 * [0, 1]: 0 at the line itself, 1 once the excursion reaches
 * FULL_STRENGTH_EXCURSION. Negative excursions clamp to 0.
 */
export function trendStrength(price, slowEma) {
  if (!(price > 0) || !(slowEma > 0)) return 0;
  return clamp((price / slowEma - 1) / FULL_STRENGTH_EXCURSION, 0, 1);
}

/**
 * Target exposure for one pair as a fraction of equity.
 *
 * Long-or-flat rule: any close at or below either EMA targets zero.
 * Otherwise the cap is scaled from WEAK_TREND_FLOOR up to the full cap by
 * trend strength, then multiplied by the drawdown-brake scale.
 */
export function scaledTargetFraction({ cap, price, fastEma, slowEma, brakeScale = 1 }) {
  if (!(cap > 0)) return 0;
  if (!(price > fastEma) || !(price > slowEma)) return 0;
  const strength = trendStrength(price, slowEma);
  const sizeWithinCap = WEAK_TREND_FLOOR + (1 - WEAK_TREND_FLOOR) * strength;
  return cap * sizeWithinCap * clamp(brakeScale, 0, 1);
}

/**
 * Validate a universe definition before any money moves: every cap must be
 * a sane positive fraction, symbols must be unique, and the caps together
 * must not exceed the aggregate gross ceiling. Throws with a specific
 * message on the first problem found; returns the summed caps otherwise.
 */
export function validateUniverse(universe, maxGrossFraction) {
  const seen = new Set();
  let capTotal = 0;
  for (const entry of universe) {
    if (!entry || typeof entry.symbol !== 'string' || entry.symbol === '') {
      throw new Error('Universe entry is missing a symbol');
    }
    if (seen.has(entry.symbol)) throw new Error(`Duplicate symbol in universe: ${entry.symbol}`);
    seen.add(entry.symbol);
    if (!(entry.cap > 0) || entry.cap > 1) {
      throw new Error(`Cap for ${entry.symbol} must be a fraction in (0, 1], got ${entry.cap}`);
    }
    capTotal += entry.cap;
  }
  if (capTotal > maxGrossFraction + 1e-9) {
    throw new Error(
      `Universe caps sum to ${(capTotal * 100).toFixed(2)}%, above the ` +
        `${(maxGrossFraction * 100).toFixed(2)}% gross ceiling`,
    );
  }
  return capTotal;
}

/** Sum of target fractions across pairs (the planned gross exposure). */
export function plannedGrossFraction(targetFractions) {
  let total = 0;
  for (const fraction of targetFractions) total += Math.max(0, fraction || 0);
  return total;
}

/**
 * Would adding `additionalFraction` of new exposure breach the gross
 * ceiling? Used as a belt-and-braces check in the trading loop even though
 * the per-pair caps already sum below the ceiling: if a future edit raises a
 * cap without raising the ceiling, buys stop instead of silently over-sizing.
 */
export function wouldBreachGross(currentPlanned, additionalFraction, maxGrossFraction) {
  return currentPlanned + Math.max(0, additionalFraction) > maxGrossFraction + 1e-9;
}

/**
 * USD value of one unit of the base currency for a pair with a USD side.
 * EUR-USD is quoted in USD, so one euro is worth `price` dollars. USD-CAD
 * is quoted in CAD per dollar, so one unit of base (one dollar) is worth
 * exactly one dollar regardless of the quoted rate -- the position's USD
 * value then moves only when quantity changes, which is the correct
 * accounting for a USD-denominated account holding a USD-base pair.
 */
export function unitValueUsd(symbol, price) {
  const [base, quote] = String(symbol).split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side, cannot value it in USD`);
}

/** Current USD value of a held quantity. */
export function positionValueUsd(quantity, symbol, price) {
  return quantity * unitValueUsd(symbol, price);
}

/**
 * Round a quantity DOWN to the venue's decimal precision. Rounding down (as
 * opposed to nearest) guarantees a partial sell never exceeds the quantity
 * actually held or the quantity the sizing maths intended. The tiny epsilon
 * guards against binary floating point turning an exact 1.23 into 1.2299...
 */
export function floorQuantity(quantity, decimals = 2) {
  const scale = 10 ** decimals;
  return (Math.floor(quantity * scale + 1e-9) / scale).toFixed(decimals);
}

/**
 * Decide whether the gap between current and target value justifies an
 * order, and if so in which direction.
 *
 * Rules:
 *   - Gaps under one dollar are never worth an order.
 *   - A flatten (target zero while holding a position) always trades,
 *     bypassing the band, because it removes risk.
 *   - Every other adjustment must clear the rebalance band, expressed as a
 *     fraction of equity, before it trades.
 *
 * Returns { action: 'buy' | 'sell' | 'hold', reason: string }.
 */
export function rebalanceDecision({ equity, deltaUsd, targetFraction, heldQuantity, bandFraction }) {
  if (!(equity > 0) || !Number.isFinite(deltaUsd)) {
    return { action: 'hold', reason: 'equity or delta unavailable' };
  }
  if (Math.abs(deltaUsd) < 1) return { action: 'hold', reason: 'gap under $1' };
  const flattening = targetFraction === 0 && heldQuantity > 0;
  if (!flattening && Math.abs(deltaUsd) < equity * bandFraction) {
    return { action: 'hold', reason: 'inside rebalance band' };
  }
  return deltaUsd > 0
    ? { action: 'buy', reason: flattening ? 'flatten' : 'below target' }
    : { action: 'sell', reason: flattening ? 'flatten on trend break' : 'above target' };
}

/**
 * Translate an approved rebalance into concrete order sizing fields.
 * Buys are notional-denominated (spend exactly the USD gap). Sells are
 * quantity-denominated: a flatten sells the venue-reported quantity text
 * verbatim so no dust position survives rounding, while a partial trim
 * sells the floored quantity corresponding to the USD excess, never more
 * than is held. Returns null when the computed size is not positive.
 */
export function planOrderSize({ action, deltaUsd, targetFraction, heldQuantity, heldQuantityText, symbol, price }) {
  if (action === 'buy') {
    if (!(deltaUsd > 0)) return null;
    return { notional: deltaUsd.toFixed(2) };
  }
  if (action === 'sell') {
    if (targetFraction === 0) {
      return Number(heldQuantityText) > 0 ? { qty: String(heldQuantityText) } : null;
    }
    const unit = unitValueUsd(symbol, price);
    const trimQuantity = floorQuantity(Math.min(heldQuantity, Math.abs(deltaUsd) / unit));
    return Number(trimQuantity) > 0 ? { qty: trimQuantity } : null;
  }
  return null;
}

/** Fractional drawdown from a peak equity value, clamped to [0, 1]. */
export function drawdownFraction(peakEquity, currentEquity) {
  if (!(peakEquity > 0) || !(currentEquity >= 0)) return 0;
  return clamp(1 - currentEquity / peakEquity, 0, 1);
}

/**
 * Brake scale for a given drawdown: full size in normal conditions, half
 * size past DRAWDOWN_HALVE_AT, zero past DRAWDOWN_FLATTEN_AT. The step
 * shape (rather than a smooth ramp) keeps behaviour easy to reason about
 * and to assert in tests.
 */
export function drawdownBrakeScale(drawdown) {
  if (drawdown >= DRAWDOWN_FLATTEN_AT) return 0;
  if (drawdown >= DRAWDOWN_HALVE_AT) return 0.5;
  return 1;
}

/**
 * Is a candle timestamp too old to trade on? Trading on stale prices means
 * the trend filter describes a market that no longer exists, so the caller
 * holds existing positions untouched instead. Timestamps are epoch seconds.
 */
export function isStaleCandle(lastCandleEpochSec, nowEpochSec, maxAgeSec) {
  if (!Number.isFinite(lastCandleEpochSec)) return true;
  return nowEpochSec - lastCandleEpochSec > maxAgeSec;
}

/**
 * One-line human summary of planned exposure for logs, e.g.
 * "gross 9.40% across 3 pairs, cash 90.60%". Pure formatting, but keeping it
 * here means the log line and the tests share one definition of gross.
 */
export function exposureSummary(rows) {
  const active = rows.filter((row) => row.targetFraction > 0);
  const gross = plannedGrossFraction(rows.map((row) => row.targetFraction));
  return (
    `gross ${(gross * 100).toFixed(2)}% across ${active.length} pair(s), ` +
    `cash ${((1 - gross) * 100).toFixed(2)}%`
  );
}
