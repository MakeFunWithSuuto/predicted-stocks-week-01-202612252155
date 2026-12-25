// Historical intraday backtester for predicted-stocks-week-01 (Node 22+, stdlib only).
// Replays the exact shared `evaluateStep` decision function from strategy.mjs over 60 NYSE
// trading days of 5-minute Yahoo Finance bars (with realistic spread & SEC/TAF fees) across
// rolling 5-day race windows (2 initial flat days + 3 active sessions, matching Dec 28-30).

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchCachedBars } from './market.mjs';
import {
  allSymbols,
  computeMaxDrawdown,
  computeMppm,
  createDayState,
  DEFAULT_CONFIG,
  evaluateStep,
} from './strategy.mjs';

const CACHE_DIR = fileURLToPath(new URL('../.cache', import.meta.url));
const HALF_SPREAD_BPS = 3.5; // 7 bps round-trip spread on liquid 3x ETFs
const SELL_FEE_RATE = 0.000022; // ~0.22 bps SEC/TAF regulatory sell fee observed on predicted.gg

function groupByDay(bars) {
  const byDay = new Map();
  for (const b of bars) {
    if (!byDay.has(b.day)) byDay.set(b.day, []);
    byDay.get(b.day).push(b);
  }
  return byDay;
}

function simulateDay(day, dayBarsBySym, config) {
  const minuteSet = new Set();
  for (const bars of dayBarsBySym.values()) {
    for (const b of bars) minuteSet.add(b.minuteOfDay);
  }
  const minutes = Array.from(minuteSet).sort((a, b) => a - b);
  if (minutes.length < 12) return null;

  const startEquity = 100_000;
  let cash = startEquity;
  const positions = new Map(); // sym -> qty
  const dayState = createDayState(day, startEquity);
  let fills = 0;

  const barLookup = new Map();
  for (const [sym, bars] of dayBarsBySym.entries()) {
    const m = new Map();
    for (const b of bars) m.set(b.minuteOfDay, b);
    barLookup.set(sym, m);
  }
  const prices = new Map();

  for (const min of minutes) {
    for (const [sym, m] of barLookup.entries()) {
      const b = m.get(min);
      if (b) prices.set(sym, b.close);
    }

    let marketVal = 0;
    for (const [sym, qty] of positions.entries()) {
      const px = prices.get(sym);
      if (px) marketVal += qty * px * (1 - HALF_SPREAD_BPS / 10_000);
    }
    const equity = cash + marketVal;

    const decision = evaluateStep({
      minuteOfDay: min,
      equity,
      prices,
      heldQty: positions,
      dayState,
      config,
    });

    if (decision.action === 'hold') continue;

    const targets = decision.action === 'flatten' ? new Map() : decision.targetWeights;

    // Execute sells first to free buying power
    for (const [sym, qty] of Array.from(positions.entries())) {
      const px = prices.get(sym);
      if (!px) continue;
      const targetWeight = targets.get(sym) ?? 0;
      if (targetWeight === 0) {
        const execPx = px * (1 - HALF_SPREAD_BPS / 10_000);
        const proceeds = qty * execPx;
        cash += proceeds * (1 - SELL_FEE_RATE);
        positions.delete(sym);
        fills += 1;
      }
    }

    // Execute buys for newly opened sleeves (do not churn existing open sleeves)
    for (const [sym, weight] of targets.entries()) {
      if (!(weight > 0)) continue;
      if ((positions.get(sym) ?? 0) > 0) continue;
      const px = prices.get(sym);
      if (!px) continue;

      let curGross = 0;
      for (const [s2, q2] of positions.entries()) {
        curGross += q2 * (prices.get(s2) ?? 0);
      }
      const desired = equity * weight;
      const maxAdd = Math.max(0, equity * 1.96 - curGross);
      const actualBuy = Math.min(desired, maxAdd);
      if (actualBuy < 500) continue;

      const execPx = px * (1 + HALF_SPREAD_BPS / 10_000);
      cash -= actualBuy;
      positions.set(sym, actualBuy / execPx);
      // Record actual execution price as sleeve entry basis
      if (dayState.sleeves[sym]) {
        dayState.sleeves[sym].entryPrice = execPx;
        dayState.sleeves[sym].peakPrice = execPx;
      }
      fills += 1;
    }
  }

  // Close any residual positions at last bar (safety fallback)
  for (const [sym, qty] of Array.from(positions.entries())) {
    const px = prices.get(sym) ?? 0;
    const execPx = px * (1 - HALF_SPREAD_BPS / 10_000);
    cash += qty * execPx * (1 - SELL_FEE_RATE);
    positions.delete(sym);
    fills += 1;
  }

  return {
    day,
    dayReturn: cash / startEquity - 1,
    fills,
    phase: dayState.phase,
    haltReason: dayState.haltReason,
  };
}

function report(label, dayResults) {
  const races = [];
  for (let i = 0; i + 2 < dayResults.length; i += 1) {
    const slice = dayResults.slice(i, i + 3);
    const rets5 = [0, 0, slice[0].dayReturn, slice[1].dayReturn, slice[2].dayReturn];
    const mppm = computeMppm(rets5);
    const dd = computeMaxDrawdown(rets5);
    const fills = slice.reduce((a, x) => a + x.fills, 0);
    races.push({ mppm, dd, fills });
  }
  const m = races.map((r) => r.mppm).sort((a, b) => a - b);
  const pct = (p) => m[Math.min(m.length - 1, Math.floor(p * m.length))];
  const mean = m.reduce((a, b) => a + b, 0) / m.length;
  const par = races.filter((r) => r.mppm > 0).length / races.length;
  const beat50 = races.filter((r) => r.mppm >= 2.39).length / races.length;
  const beat25 = races.filter((r) => r.mppm >= 3.56).length / races.length;
  const avgDd = races.reduce((a, r) => a + r.dd, 0) / races.length;
  const avgFills = races.reduce((a, r) => a + r.fills, 0) / races.length;

  console.log(
    `${label.padEnd(32)} | n=${String(races.length).padStart(2)} | par=${(par * 100).toFixed(0).padStart(3)}% | >=2.4=${(beat50 * 100).toFixed(0).padStart(3)}% | >=3.6=${(beat25 * 100).toFixed(0).padStart(3)}% | mean=${mean.toFixed(2).padStart(6)} | med=${pct(0.5).toFixed(2).padStart(6)} | p75=${pct(0.75).toFixed(2).padStart(6)} | p90=${pct(0.9).toFixed(2).padStart(6)} | dd=${(avgDd * 100).toFixed(2)}% | fills=${avgFills.toFixed(1)}`,
  );
}

async function main() {
  const syms = allSymbols(DEFAULT_CONFIG);
  const barsBySymDay = new Map();
  const dayCounts = new Map();

  for (const sym of syms) {
    const data = await fetchCachedBars(sym, join(CACHE_DIR, `${sym}_5m_60d.json`), {
      interval: '5m',
      range: '60d',
    });
    const byDay = groupByDay(data.bars);
    barsBySymDay.set(sym, byDay);
    for (const d of byDay.keys()) {
      dayCounts.set(d, (dayCounts.get(d) ?? 0) + 1);
    }
  }

  const days = Array.from(dayCounts.entries())
    .filter(([, c]) => c === syms.length)
    .map(([d]) => d)
    .sort();
  console.log(`Replaying ${days.length} NYSE sessions (${days[0]} .. ${days[days.length - 1]})\n`);

  const variants = [
    { name: 'Live_Kestrel_Meridian', cfg: DEFAULT_CONFIG },
    {
      name: 'No_Inverse_Flip',
      cfg: { ...DEFAULT_CONFIG, flipCutoffMin: 0 },
    },
    {
      name: 'No_Stops_Hold_To_Close',
      cfg: {
        ...DEFAULT_CONFIG,
        flipCutoffMin: 0,
        portStopLoss: -0.99,
        portProfitCap: 0.99,
        portTrailArm: 0.99,
        sleeveStopLoss: -0.99,
        sleeveTrailArm: 0.99,
      },
    },
  ];

  for (const v of variants) {
    const res = [];
    for (const day of days) {
      const m = new Map();
      for (const s of syms) m.set(s, barsBySymDay.get(s).get(day));
      const r = simulateDay(day, m, v.cfg);
      if (r) res.push(r);
    }
    report(v.name + ' [ALL60]', res);
    if (v.name === 'Live_Kestrel_Meridian') {
      report('  H1 (Oct-Nov 30d)', res.slice(0, 30));
      report('  H2 (Nov-Dec 30d)', res.slice(30));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
