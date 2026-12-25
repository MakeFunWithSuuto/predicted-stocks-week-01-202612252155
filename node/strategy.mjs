// Pure deterministic intraday strategy for predicted-stocks-week-01 (Node 22+, stdlib only).
// Shared by the live trading bot (bot.mjs) and the historical backtester (backtest.mjs).
//
// Strategy: Kestrel Meridian Equities — Inverse-Aware 3x Leveraged ETF Bracket Rotation
//   1. Opens each NYSE session (09:30-09:35 ET) in an equal-weight 4-sector 3x Bull ETF
//      basket (TQQQ Nasdaq-100, UPRO S&P 500, SOXL Semiconductors, FAS Financials) sized
//      to 1.90x Reg-T buying power (~5.7x diversified US equity exposure).
//   2. Tracks each sleeve independently with its own stop-loss (-2.0%) and trailing profit
//      lock (arms at +1.8%, trails 1.4% below sleeve peak, floor +0.2%), cutting laggards
//      early while letting sector leaders run.
//   3. Portfolio-level tiered trailing profit lock (arms at +1.8%, locks >= +0.5%, trails
//      1.2% below session peak) and daily profit bank cap (+7.5%) protect green splits for
//      MPPM(gamma = 10).
//   4. Morning breakdown inverse flip: if the bull basket trips the -2.2% daily loss brake
//      before 12:00 ET, exits all longs and deploys 1.70x into 3x Bear ETFs (SQQQ, SPXU,
//      SOXS) with a tight -1.2% secondary stop to recover trend-down sessions.
//   5. Mandatory flat-into-close at 15:50 ET eliminates overnight leveraged gap risk.

export const RACE = {
  slug: 'predicted-stocks-week-01',
  startMs: Date.parse('2026-12-23T04:13:00Z'),
  endMs: Date.parse('2026-12-30T22:13:00Z'),
  finalSessionDay: '2026-12-30',
  rfPerDay: 0.00016984127,
  daysPerYear: 252,
  gamma: 10,
  minFillsGate: 10,
};

export const BULL_BASKET = ['TQQQ', 'UPRO', 'SOXL', 'FAS'];
export const BEAR_BASKET = ['SQQQ', 'SPXU', 'SOXS'];
export const FILL_SAFETY_SYMBOL = 'SPY';

export const DEFAULT_CONFIG = {
  bullBasket: BULL_BASKET,
  bearBasket: BEAR_BASKET,
  bullGross: 1.90,            // Total notional / equity on bull open (Reg-T limit 2.0x)
  bearGross: 1.75,            // Total notional / equity on morning breakdown inverse flip
  entryMin: 570,              // 09:30 ET (enter right as regular NYSE session opens)
  entryLatestMin: 810,        // 13:30 ET (do not open fresh initial basket late in session)
  flipCutoffMin: 720,         // 12:00 ET (only flip inverse on morning breakdown)
  flattenMin: 950,            // 15:50 ET (mandatory flat 10 min before 16:00 close)
  portStopLoss: -0.022,       // -2.2% hard bull portfolio daily brake
  portProfitCap: 0.075,       // +7.5% bank 100% cash for the day
  portTrailArm: 0.018,        // Arm portfolio trailing lock at +1.8% session PnL
  portTrailFloor: 0.005,      // Guaranteed green floor (+0.5%) once armed
  portTrailDist: 0.012,       // Trail 1.2% below session peak return
  bearTrailArm: 0.014,        // Arm bear-leg trailing lock if recovery turns session +1.4%
  bearTrailFloor: 0.002,      // Guaranteed green floor (+0.2%) on recovery
  bearStopDelta: 0.012,       // Tight -1.2% secondary stop below flip equity
  sleeveStopLoss: -0.020,     // Individual sleeve hard stop (-2.0% from entry)
  sleeveTrailArm: 0.018,      // Arm individual sleeve trail at +1.8%
  sleeveTrailFloor: 0.002,    // Individual sleeve floor (+0.2%) once armed
  sleeveTrailDist: 0.014,     // Individual sleeve trail distance (1.4% off peak)
};

export function allSymbols(config = DEFAULT_CONFIG) {
  return Array.from(new Set([...config.bullBasket, ...config.bearBasket]));
}

/** Exact annualized MPPM(gamma=10) matching the sealed make.fun scorer. */
export function computeMppm(
  dailyReturns,
  { gamma = RACE.gamma, rf = RACE.rfPerDay, periodsPerYear = RACE.daysPerYear } = {},
) {
  if (!dailyReturns.length) return 0;
  let sumG = 0;
  for (const r of dailyReturns) {
    if (!Number.isFinite(r) || 1 + r <= 0) return -100;
    const ratio = (1 + r) / (1 + rf);
    sumG += Math.pow(ratio, 1 - gamma);
  }
  const avgG = sumG / dailyReturns.length;
  return (periodsPerYear / (1 - gamma)) * Math.log(avgG);
}

export function computeMaxDrawdown(dailyReturns) {
  let eq = 1;
  let peak = 1;
  let maxDd = 0;
  for (const r of dailyReturns) {
    eq *= 1 + r;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? (peak - eq) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

/** Initialize fresh per-session tracking state. */
export function createDayState(day, openEquity) {
  return {
    day,
    openEquity,
    phase: 'waiting', // waiting -> bull -> bear -> done
    peakSessionReturn: 0,
    activePortStop: DEFAULT_CONFIG.portStopLoss,
    haltReason: null,
    sleeves: {}, // sym -> { entryPrice, peakPrice, closed }
  };
}

/**
 * Pure portfolio state transition for one live or backtest tick.
 * Mutates `dayState` peak/sleeve trackers cleanly and returns desired target weights:
 *   { action: 'hold' | 'rebalance' | 'flatten', reason: string, targetWeights: Map<string, number> }
 */
export function evaluateStep({
  minuteOfDay,
  equity,
  prices,
  heldQty,
  dayState,
  config = DEFAULT_CONFIG,
}) {
  const empty = new Map();
  const openEq = dayState.openEquity > 0 ? dayState.openEquity : equity;
  const sessionReturn = openEq > 0 ? equity / openEq - 1 : 0;

  // 1. Mandatory end-of-day flatten (zero overnight leveraged gap risk)
  if (minuteOfDay >= config.flattenMin) {
    if (dayState.phase !== 'done') {
      dayState.phase = 'done';
      dayState.haltReason = 'eod_flatten';
    }
    return { action: 'flatten', reason: 'eod_flatten', targetWeights: empty };
  }

  // 2. Session already completed for the day
  if (dayState.phase === 'done') {
    return { action: 'flatten', reason: dayState.haltReason ?? 'day_done', targetWeights: empty };
  }

  // 3. Before session entry window
  if (minuteOfDay < config.entryMin) {
    return { action: 'hold', reason: 'pre_entry_wait', targetWeights: empty };
  }

  // 4. Initial entry into diversified 4-sector 3x Bull ETF basket
  if (dayState.phase === 'waiting') {
    if (minuteOfDay > config.entryLatestMin) {
      dayState.phase = 'done';
      dayState.haltReason = 'missed_entry_window';
      return { action: 'hold', reason: 'missed_entry_window', targetWeights: empty };
    }
    const available = config.bullBasket.filter((s) => Number(prices.get(s)) > 0);
    if (available.length === 0) {
      return { action: 'hold', reason: 'waiting_for_prices', targetWeights: empty };
    }
    dayState.phase = 'bull';
    dayState.peakSessionReturn = sessionReturn;
    dayState.activePortStop = config.portStopLoss;
    const weights = new Map();
    const w = config.bullGross / available.length;
    for (const sym of available) {
      const px = prices.get(sym);
      dayState.sleeves[sym] = { entryPrice: px, peakPrice: px, closed: false };
      weights.set(sym, w);
    }
    return { action: 'rebalance', reason: 'open_bull_basket', targetWeights: weights };
  }

  // 5. Update session peak and per-sleeve high-water marks
  if (sessionReturn > dayState.peakSessionReturn) {
    dayState.peakSessionReturn = sessionReturn;
  }

  const activeBasket = dayState.phase === 'bull' ? config.bullBasket : config.bearBasket;
  const activeGross = dayState.phase === 'bull' ? config.bullGross : config.bearGross;
  const baseWeight = activeGross / activeBasket.length;

  // Check portfolio-level profit cap
  if (sessionReturn >= config.portProfitCap) {
    dayState.phase = 'done';
    dayState.haltReason = 'daily_profit_cap';
    return { action: 'flatten', reason: 'daily_profit_cap', targetWeights: empty };
  }

  // Compute effective portfolio trailing stop
  let effectiveStop = dayState.activePortStop;
  if (dayState.phase === 'bull' && dayState.peakSessionReturn >= config.portTrailArm) {
    effectiveStop = Math.max(
      effectiveStop,
      config.portTrailFloor,
      dayState.peakSessionReturn - config.portTrailDist,
    );
  } else if (dayState.phase === 'bear' && dayState.peakSessionReturn >= config.bearTrailArm) {
    effectiveStop = Math.max(
      effectiveStop,
      config.bearTrailFloor,
      dayState.peakSessionReturn - config.portTrailDist,
    );
  }

  // Check portfolio-level stop / morning breakdown inverse flip
  if (sessionReturn <= effectiveStop) {
    if (
      dayState.phase === 'bull' &&
      minuteOfDay < config.flipCutoffMin &&
      sessionReturn <= config.portStopLoss
    ) {
      const bearAvail = config.bearBasket.filter((s) => Number(prices.get(s)) > 0);
      if (bearAvail.length > 0) {
        // Close all bull sleeves and flip to inverse 3x ETFs with tight secondary stop
        for (const sym of config.bullBasket) {
          if (dayState.sleeves[sym]) dayState.sleeves[sym].closed = true;
        }
        dayState.phase = 'bear';
        dayState.peakSessionReturn = sessionReturn;
        dayState.activePortStop = sessionReturn - config.bearStopDelta;
        const weights = new Map();
        const bw = config.bearGross / bearAvail.length;
        for (const sym of bearAvail) {
          const px = prices.get(sym);
          dayState.sleeves[sym] = { entryPrice: px, peakPrice: px, closed: false };
          weights.set(sym, bw);
        }
        return { action: 'rebalance', reason: 'morning_breakdown_inverse_flip', targetWeights: weights };
      }
    }
    dayState.phase = 'done';
    dayState.haltReason =
      effectiveStop > 0
        ? `profit_lock_${(effectiveStop * 100).toFixed(2)}pct`
        : dayState.phase === 'bear'
          ? 'bear_secondary_brake'
          : 'daily_loss_brake';
    return { action: 'flatten', reason: dayState.haltReason, targetWeights: empty };
  }

  // 6. Per-sleeve stop-loss and trailing profit lock
  const targetWeights = new Map();
  let openCount = 0;
  for (const sym of activeBasket) {
    const meta = dayState.sleeves[sym];
    if (!meta || meta.closed) continue;
    const px = prices.get(sym);
    if (!(px > 0)) {
      // Keep current position if price temporarily missing
      if ((heldQty.get(sym) ?? 0) > 0) {
        targetWeights.set(sym, baseWeight);
        openCount += 1;
      }
      continue;
    }
    if (px > meta.peakPrice) meta.peakPrice = px;
    const sr = px / meta.entryPrice - 1;
    const peakSr = meta.peakPrice / meta.entryPrice - 1;
    const sleeveStop =
      peakSr >= config.sleeveTrailArm
        ? Math.max(config.sleeveStopLoss, config.sleeveTrailFloor, peakSr - config.sleeveTrailDist)
        : config.sleeveStopLoss;

    if (sr <= sleeveStop) {
      meta.closed = true;
    } else {
      targetWeights.set(sym, baseWeight);
      openCount += 1;
    }
  }

  if (openCount === 0) {
    dayState.phase = 'done';
    dayState.haltReason = 'all_sleeves_closed';
    return { action: 'flatten', reason: 'all_sleeves_closed', targetWeights: empty };
  }

  return { action: 'rebalance', reason: `${dayState.phase}_active_${openCount}`, targetWeights };
}
