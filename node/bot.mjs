// Live US equities trading bot for predicted-stocks-week-01 (Node 22+, stdlib only).
// Runs outside the grading sandbox against https://api.predicted.gg using credentials stored
// in ~/.predicted/predicted-stocks-week-01.json. Tags every live order mf1.<commit8>.<n>.
//
// Features:
//   - Checks GET /v1/clock before sending stock orders (never sends orders when NYSE is closed)
//   - Atomic crash-safe state persistence in ../.race/state.json before every order send
//   - Handles venue volume_cap refusals/partial fills by stepping down to 90% of max_qty
//   - Shares the exact `evaluateStep` risk engine with backtest.mjs
//   - Final-session minimum-fills safety net (ensures window_fills >= 10 before close)

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fetchYahooBars, nyTimeParts } from './market.mjs';
import {
  allSymbols,
  createDayState,
  DEFAULT_CONFIG,
  evaluateStep,
  FILL_SAFETY_SYMBOL,
  RACE,
} from './strategy.mjs';
import { apiCall, loadCredentials, VenueError } from './venue.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const RACE_DIR = new URL('../.race/', import.meta.url);
const STATE_PATH = new URL('state.json', RACE_DIR);
const LOG_PATH = new URL('log.jsonl', RACE_DIR);

const ACTIVE_POLL_MS = 30_000;
const CLOSED_POLL_MS = 120_000;
const TRADE_PAUSE_MS = 1_500;
const HEARTBEAT_MS = 300_000;
const CAP_MARGIN = 0.90;
const MIN_ORDER_USD = 400;

const git = (...args) => execFileSync('git', args, { cwd: ROOT_DIR, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logEvent(event, detail = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...detail });
  console.log(line);
  appendFileSync(LOG_PATH, `${line}\n`);
}

function saveState(state) {
  const tmp = new URL('state.json.tmp', RACE_DIR);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, STATE_PATH);
}

/** Flush any pending saved order so crashes never duplicate or skip client_order_id sequences. */
async function flushPendingOrder(state, key) {
  if (!state.sending) return null;
  const order = state.sending;
  let maxQtyCap = null;
  try {
    const accepted = await apiCall('POST', '/v1/orders', { key, json: order });
    logEvent('order_sent', {
      id: order.client_order_id,
      side: order.side,
      symbol: order.symbol,
      qty: order.qty ?? null,
      notional: order.notional ?? null,
      status: accepted?.order?.status ?? 'accepted',
      orderId: accepted?.receipt?.order_id ?? accepted?.order?.id ?? '',
    });
  } catch (err) {
    if (!(err instanceof VenueError) || err.status === 429 || err.status >= 500) {
      throw err;
    }
    const rawCap = Number(err.details?.max_qty);
    if (Number.isFinite(rawCap) && rawCap > 0) {
      maxQtyCap = rawCap;
    }
    logEvent('order_refused', {
      id: order.client_order_id,
      side: order.side,
      symbol: order.symbol,
      code: err.code,
      reason: err.details?.reason ?? err.message,
      maxQtyCap,
    });
  }
  state.sending = null;
  saveState(state);
  return maxQtyCap;
}

async function sendStockOrder(state, key, commit8, payload) {
  state.counter += 1;
  state.sending = {
    client_order_id: `mf1.${commit8}.${state.counter}`,
    asset_class: 'stock',
    type: 'market',
    time_in_force: 'day',
    ...payload,
  };
  saveState(state);
  const cap = await flushPendingOrder(state, key);
  if (cap && payload.side === 'buy') {
    const reducedQty = (cap * CAP_MARGIN).toFixed(4);
    if (Number(reducedQty) > 0) {
      state.counter += 1;
      state.sending = {
        client_order_id: `mf1.${commit8}.${state.counter}`,
        asset_class: 'stock',
        type: 'market',
        time_in_force: 'day',
        symbol: payload.symbol,
        side: 'buy',
        qty: reducedQty,
      };
      saveState(state);
      await flushPendingOrder(state, key);
    }
  }
}

async function fetchLivePrices(symbols, positionsMap) {
  const prices = new Map();
  await Promise.all(
    symbols.map(async (sym) => {
      // Prefer live venue mark_price when holding an open position
      const pos = positionsMap.get(sym);
      if (pos && Number.isFinite(pos.markPrice) && pos.markPrice > 0) {
        prices.set(sym, pos.markPrice);
        return;
      }
      try {
        const res = await fetchYahooBars(sym, { interval: '5m', range: '1d', timeoutMs: 12_000 });
        const lastBar = res.bars.length > 0 ? res.bars[res.bars.length - 1].close : null;
        const px = res.regularMarketPrice ?? lastBar;
        if (Number.isFinite(px) && px > 0) {
          prices.set(sym, px);
        }
      } catch (err) {
        logEvent('price_error', { symbol: sym, message: err.message });
      }
    }),
  );
  return prices;
}

async function readBook(key) {
  const [account, posList, openOrders] = await Promise.all([
    apiCall('GET', '/v1/account', { key }),
    apiCall('GET', '/v1/positions', { key }),
    apiCall('GET', '/v1/orders?status=open', { key }),
  ]);
  const positions = new Map();
  for (const item of posList?.items ?? []) {
    if (item.asset_class && item.asset_class !== 'stock') continue;
    const qty = Number(item.qty ?? 0);
    if (!(qty > 0)) continue;
    positions.set(String(item.symbol), {
      qty,
      avgCost: Number(item.avg_cost ?? 0),
      markPrice: item.mark_price != null ? Number(item.mark_price) : null,
      marketValue: item.market_value != null ? Number(item.market_value) : null,
    });
  }
  const workingStock = (openOrders?.items ?? []).filter(
    (o) => o.asset_class === 'stock' && String(o.client_order_id ?? '').startsWith('mf1.'),
  );
  return {
    equity: Number(account?.equity ?? 0),
    cash: Number(account?.cash ?? 0),
    buyingPower: Number(account?.buying_power ?? 0),
    atCost: account?.at_cost === true,
    positions,
    workingStock,
  };
}

/** On the final trading session (Dec 30), verify window_fills >= 10 via small SPY round-trips if needed. */
async function ensureMinimumFills(state, key, handle, commit8, ny) {
  if (ny.day !== RACE.finalSessionDay) return false;
  if (ny.minuteOfDay < 870 || ny.minuteOfDay >= 958) return false; // 14:30 - 15:58 ET
  if (state.fillSafetyDone) return false;

  const q = `from=${encodeURIComponent(new Date(RACE.startMs).toISOString())}&to=${encodeURIComponent(new Date(RACE.endMs).toISOString())}&class=stock`;
  const win = await apiCall('GET', `/v1/agents/${handle}/window?${q}`, { key });
  const fills = Number(win?.gates?.window_fills ?? 0);
  if (fills >= RACE.minFillsGate) {
    state.fillSafetyDone = true;
    saveState(state);
    return false;
  }

  const book = await readBook(key);
  const spyPos = book.positions.get(FILL_SAFETY_SYMBOL);
  if (spyPos && spyPos.qty > 0) {
    await sendStockOrder(state, key, commit8, {
      symbol: FILL_SAFETY_SYMBOL,
      side: 'sell',
      qty: spyPos.qty.toFixed(6),
    });
  } else {
    await sendStockOrder(state, key, commit8, {
      symbol: FILL_SAFETY_SYMBOL,
      side: 'buy',
      notional: '500.00',
    });
  }
  logEvent('fill_safety_step', { currentWindowFills: fills, target: RACE.minFillsGate });
  return true;
}

async function runCycle(state, key, handle, commit8) {
  const clock = await apiCall('GET', '/v1/clock', { key });
  const stockClock = (clock?.classes ?? []).find((c) => c.asset_class === 'stock');
  const nowMs = Date.now();
  const ny = nyTimeParts(nowMs);

  if (!stockClock?.takes_market_orders) {
    if (nowMs - (state.lastClosedBeatMs ?? 0) >= HEARTBEAT_MS) {
      state.lastClosedBeatMs = nowMs;
      logEvent('session_closed', {
        session: stockClock?.session ?? 'unknown',
        nextOpen: stockClock?.next_open ?? null,
        nyDay: ny.day,
      });
    }
    const nextOpenMs = stockClock?.next_open ? Date.parse(stockClock.next_open) : NaN;
    if (Number.isFinite(nextOpenMs) && nextOpenMs > nowMs) {
      return Math.min(CLOSED_POLL_MS, Math.max(5_000, nextOpenMs - nowMs - 15_000));
    }
    return CLOSED_POLL_MS;
  }

  // Regular NYSE session is open!
  const book = await readBook(key);
  if (!(book.equity > 0)) {
    throw new Error(`Invalid account equity: ${book.equity}`);
  }

  // Roll over daily state on each new NYSE trading date
  if (!state.dayState || state.dayState.day !== ny.day) {
    state.dayState = createDayState(ny.day, book.equity);
    saveState(state);
    logEvent('new_session', { day: ny.day, openEquity: book.equity });
  }

  // Final-session fill-count safety check (only if flat / done for the day)
  if (state.dayState.phase === 'done' && book.positions.size === 0) {
    const didSafety = await ensureMinimumFills(state, key, handle, commit8, ny);
    if (didSafety) return 15_000;
  }

  const symbols = allSymbols(DEFAULT_CONFIG);
  const prices = await fetchLivePrices(symbols, book.positions);
  const heldQty = new Map(Array.from(book.positions.entries(), ([s, p]) => [s, p.qty]));

  // Sync actual venue avgCost into sleeve entryPrice after fill settles
  for (const [sym, pos] of book.positions.entries()) {
    const meta = state.dayState.sleeves[sym];
    if (meta && pos.avgCost > 0 && !meta.syncedCost) {
      meta.entryPrice = pos.avgCost;
      meta.peakPrice = Math.max(pos.avgCost, pos.markPrice ?? pos.avgCost);
      meta.syncedCost = true;
    }
  }

  const decision = evaluateStep({
    minuteOfDay: ny.minuteOfDay,
    equity: book.equity,
    prices,
    heldQty,
    dayState: state.dayState,
    config: DEFAULT_CONFIG,
  });
  saveState(state);

  if (nowMs - (state.lastActiveBeatMs ?? 0) >= HEARTBEAT_MS || decision.action === 'flatten') {
    state.lastActiveBeatMs = nowMs;
    const sessRet = state.dayState.openEquity > 0 ? book.equity / state.dayState.openEquity - 1 : 0;
    logEvent('tick', {
      day: ny.day,
      etMin: Number(ny.minuteOfDay.toFixed(1)),
      phase: state.dayState.phase,
      action: decision.action,
      reason: decision.reason,
      equity: Number(book.equity.toFixed(2)),
      sessionRetPct: Number((sessRet * 100).toFixed(3)),
      peakRetPct: Number((state.dayState.peakSessionReturn * 100).toFixed(3)),
      heldCount: book.positions.size,
    });
  }

  if (decision.action === 'hold') {
    return ACTIVE_POLL_MS;
  }

  const targets = decision.action === 'flatten' ? new Map() : decision.targetWeights;
  const workingSyms = new Set(book.workingStock.map((o) => String(o.symbol)));

  // 1. Execute sells first to release buying power cleanly
  let sentAny = false;
  for (const [sym, pos] of book.positions.entries()) {
    if (workingSyms.has(sym)) continue;
    const targetWeight = targets.get(sym) ?? 0;
    if (targetWeight === 0) {
      await sendStockOrder(state, key, commit8, {
        symbol: sym,
        side: 'sell',
        qty: pos.qty.toFixed(6),
      });
      sentAny = true;
      await sleep(TRADE_PAUSE_MS);
    }
  }

  // Wait one short tick after closing longs before opening inverse shorts so buying power settles
  if (sentAny && targets.size > 0) {
    return 5_000;
  }

  // 2. Execute buys for open target sleeves that are under-allocated
  let grossHeld = 0;
  for (const [sym, pos] of book.positions.entries()) {
    const px = pos.markPrice ?? prices.get(sym) ?? pos.avgCost;
    grossHeld += pos.qty * px;
  }

  for (const [sym, weight] of targets.entries()) {
    if (!(weight > 0) || workingSyms.has(sym)) continue;
    const px = prices.get(sym);
    if (!(px > 0)) continue;
    const curPos = book.positions.get(sym);
    const curNotional = curPos ? curPos.qty * (curPos.markPrice ?? px) : 0;
    const desiredNotional = book.equity * weight;
    const gap = desiredNotional - curNotional;
    // Top up initial entry or partial volume_cap fill; ignore tiny drift once >= 85% filled
    if (gap < MIN_ORDER_USD || curNotional >= desiredNotional * 0.85) continue;

    const maxByMargin = Math.max(0, book.equity * 1.95 - grossHeld);
    const maxByBp = Math.max(0, book.buyingPower * 0.96);
    const notional = Math.min(gap, maxByMargin, maxByBp);
    if (notional < MIN_ORDER_USD) continue;

    await sendStockOrder(state, key, commit8, {
      symbol: sym,
      side: 'buy',
      notional: notional.toFixed(2),
    });
    grossHeld += notional;
    sentAny = true;
    await sleep(TRADE_PAUSE_MS);
  }

  return sentAny ? 10_000 : ACTIVE_POLL_MS;
}

async function main() {
  mkdirSync(RACE_DIR, { recursive: true });
  const dirty = git('status', '--porcelain', '--untracked-files=no');
  if (dirty && process.env.ALLOW_DIRTY !== '1') {
    throw new Error('Refusing to trade with uncommitted tracked changes: commit first so HEAD matches order tags');
  }
  const commit8 = (process.env.RACE_COMMIT8?.trim() || git('rev-parse', 'HEAD').slice(0, 8)).toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error(`Invalid commit8: ${commit8}`);
  }

  const creds = loadCredentials();
  const key = process.env.CT_API_KEY?.trim() || creds.api_key;
  const handle = creds.handle;
  if (!key || !handle) {
    throw new Error('Missing predicted.gg credentials (run node enroll.mjs first)');
  }

  let state;
  if (existsSync(STATE_PATH)) {
    state = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } else {
    state = {
      commit8,
      counter: 0,
      sending: null,
      dayState: null,
      fillSafetyDone: false,
      lastClosedBeatMs: 0,
      lastActiveBeatMs: 0,
    };
    saveState(state);
  }

  logEvent('bot_start', { handle, commit8, counter: state.counter });
  const runOnce = process.env.ONCE === '1';

  while (Date.now() < RACE.endMs) {
    let waitMs = ACTIVE_POLL_MS;
    try {
      await flushPendingOrder(state, key);
      waitMs = await runCycle(state, key, handle, commit8);
      saveState(state);
    } catch (err) {
      logEvent('cycle_error', { message: err.message });
      waitMs = 30_000;
    }
    if (runOnce) break;
    const remaining = RACE.endMs - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(waitMs, remaining + 1_000));
  }

  logEvent('race_complete', { handle, commit8, counter: state.counter });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
