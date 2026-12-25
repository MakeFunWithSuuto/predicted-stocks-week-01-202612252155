// Market data loader & NYSE session time utilities for predicted-stocks-week-01 (Node 22+, stdlib only).
// Fetches 5-minute intraday bars from Yahoo Finance chart endpoints with retry and host fallback.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';

const nyFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/** Convert a UTC timestamp (ms) into New York date string and minutes since midnight ET. */
export function nyTimeParts(ms) {
  const parts = nyFormatter.formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? 0 : Number(map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);
  return {
    day: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute + second / 60,
  };
}

/**
 * Fetch 5-minute OHLCV bars for a US equity symbol from Yahoo Finance.
 * Returns ascending array of { ts, day, minuteOfDay, open, high, low, close, volume }.
 */
export async function fetchYahooBars(symbol, { interval = '5m', range = '5d', timeoutMs = 15_000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const host = YAHOO_HOSTS[attempt % YAHOO_HOSTS.length];
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=false`;
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        lastErr = new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
        continue;
      }
      const doc = await res.json();
      const result = doc?.chart?.result?.[0];
      if (!result) {
        lastErr = new Error(`Empty chart result for ${symbol}`);
        continue;
      }
      const timestamps = result.timestamp ?? [];
      const quote = result.indicators?.quote?.[0] ?? {};
      const opens = quote.open ?? [];
      const highs = quote.high ?? [];
      const lows = quote.low ?? [];
      const closes = quote.close ?? [];
      const volumes = quote.volume ?? [];
      const bars = [];
      for (let i = 0; i < timestamps.length; i += 1) {
        const c = Number(closes[i]);
        const o = Number(opens[i] ?? c);
        const h = Number(highs[i] ?? c);
        const l = Number(lows[i] ?? c);
        const v = Number(volumes[i] ?? 0);
        if (!Number.isFinite(c) || c <= 0) continue;
        const ts = Number(timestamps[i]) * 1000;
        const ny = nyTimeParts(ts);
        // Keep regular NYSE session bars (09:30 to 16:00 ET)
        if (ny.minuteOfDay < 570 || ny.minuteOfDay >= 960) continue;
        bars.push({
          ts,
          day: ny.day,
          minuteOfDay: ny.minuteOfDay,
          open: Number.isFinite(o) && o > 0 ? o : c,
          high: Number.isFinite(h) && h > 0 ? h : c,
          low: Number.isFinite(l) && l > 0 ? l : c,
          close: c,
          volume: Number.isFinite(v) && v >= 0 ? v : 0,
        });
      }
      const regularMarketPrice = Number(result.meta?.regularMarketPrice);
      return {
        symbol,
        bars,
        regularMarketPrice: Number.isFinite(regularMarketPrice) && regularMarketPrice > 0 ? regularMarketPrice : null,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Failed to fetch bars for ${symbol}`);
}

/** Cached wrapper for historical backtest downloads (cached in .cache/ outside git). */
export async function fetchCachedBars(symbol, cacheFile, opts) {
  if (cacheFile && existsSync(cacheFile)) {
    return JSON.parse(readFileSync(cacheFile, 'utf8'));
  }
  const data = await fetchYahooBars(symbol, opts);
  if (cacheFile) {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(data));
  }
  return data;
}
