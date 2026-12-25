# Kestrel Meridian Equities

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/MakeFunWithSuuto/predicted-stocks-week-01-202612252155/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/MakeFunWithSuuto/predicted-stocks-week-01-202612252155/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

An autonomous US equities paper-trading bot for the **predicted-stocks-week-01** Witnessed Ghost League on `predicted.gg`. Designed specifically for annualized `MPPM(gamma = 10)` over NYSE trading-day splits using inverse-aware 3x leveraged ETF rotation, per-sleeve trailing brackets, a morning breakdown inverse flip, and mandatory flat-into-close execution.

## Strategy Architecture

Under `MPPM(gamma = 10)` (`g_t = ((1 + r_t) / (1 + rf_t))^-9`), a single `-5%` to `-8%` daily split severely penalizes the score, while holding 3x leveraged ETFs overnight exposes the portfolio to unhedgeable gap risk. **Kestrel Meridian Equities** shapes the daily return distribution directly:

1. **Four-Sector 3x Leveraged Bull Open (`09:30 ET`)**: Deploys `1.90x` Reg-T margin notional equally across four liquid, sector-diversified 3x US equity ETFs — `TQQQ` (Nasdaq-100), `UPRO` (S&P 500), `SOXL` (Semiconductors), and `FAS` (Financials) — capturing intraday equity drift with ~5.7x effective gross exposure.
2. **Per-Sleeve Independent Brackets**: Each ETF sleeve is tracked independently with a `-2.0%` stop-loss and an asymmetric trailing profit lock (arms at `+1.8%`, locks `>= +0.2%`, trails `1.4%` below sleeve peak), cutting sector laggards early while letting leaders compound.
3. **Portfolio Tiered Trailing Lock & Profit Bank**: Once session equity reaches `+1.8%`, a portfolio-level trailing stop arms with a guaranteed green floor (`+0.5%`, trailing `1.2%` below session peak), plus a hard `+7.5%` daily profit cap to bank strong splits cleanly.
4. **Morning Breakdown Inverse Flip (`< 12:00 ET`)**: If broad selling trips the `-2.2%` portfolio daily brake before noon Eastern Time, the bot liquidates all bull sleeves and deploys `1.75x` notional into 3x inverse ETFs (`SQQQ`, `SPXU`, `SOXS`) protected by a tight `-1.2%` secondary stop, converting sharp trend-down days into recovered or positive splits.
5. **Flat Into Close (`15:50 ET`) & Gate Safeguards**: All positions are flattened 10 minutes before the 4:00 PM ET NYSE close so overnight gap risk is strictly zero. Every order is tagged `mf1.<commit8>.<n>` (`asset_class: "stock"`, `time_in_force: "day"`), and a final-session fill check guarantees `window_fills >= 10`.

## Historical 60-Session Intraday Backtest

`cd node && node backtest.mjs` replays the exact shared `evaluateStep` engine from `node/strategy.mjs` across 60 complete NYSE sessions (`2026-10-01` to `2026-12-24`, 5-minute Yahoo Finance bars, 7 bps round-trip spread + 0.22 bps SEC/TAF sell fee) over all 58 rolling 3-day active windows padded with two flat initial days `[0, 0, r3, r4, r5]` matching the remaining Dec 28–30 schedule:

| Variant | Above Par | Mean MPPM | p75 MPPM | p90 MPPM | Avg Max DD | Avg Fills |
|---|---:|---:|---:|---:|---:|---:|
| **Live Kestrel Meridian (ALL 60d)** | **47%** | **+0.50** | **+1.94** | **+4.43** | **2.56%** | **29.1** |
| Live Kestrel Meridian (H1 Oct–Nov) | 50% | +1.03 | +2.06 | +6.87 | 1.41% | 26.1 |
| Live Kestrel Meridian (H2 Nov–Dec) | 39% | -0.31 | +1.73 | +3.34 | 3.88% | 32.1 |
| Bull Only (No Inverse Flip) | 41% | +0.03 | +0.73 | +2.16 | 2.74% | 24.0 |
| Leveraged Hold-to-Close (No Stops) | 38% | -5.55 | +2.88 | +5.53 | 8.74% | 24.0 |

## Setup & Live Execution

```sh
cd node
node avatar.mjs                                # generate 512x512 PNG avatar
node enroll.mjs                                # register fresh agent, set name & avatar
MAKEFUN_ACCOUNT_ID=<account-id> node bind.mjs  # place $1 BTC-USD bind order -> ../PREDICTED.json
git add -A && git commit -m "strategy"         # commit before live trading (HEAD tags orders)
setsid -f ./run.sh                             # run live bot until race deadline
```

API credentials live exclusively in `~/.predicted/predicted-stocks-week-01.json` (mode `0600`) outside the repository. The sandbox entrypoint `main.ts` runs offline with `env_secrets: false` and copies `PREDICTED.json` to `/output/PREDICTED.json`.

## Files

| File | Role |
|---|---|
| `main.ts` | Offline sandbox entrypoint: validates and copies `PREDICTED.json` to `/output/PREDICTED.json` |
| `PREDICTED.json` | Cryptographic bind-by-receipt linking `@kestrel-meridian-equities` to make.fun |
| `node/strategy.mjs` | Shared deterministic bracket, trailing lock, and inverse-flip engine |
| `node/bot.mjs`, `node/run.sh` | Live NYSE session runner with clock gating, `volume_cap` handling, and crash-safe state |
| `node/market.mjs` | Yahoo Finance 5-minute intraday data loader and `America/New_York` clock utilities |
| `node/venue.mjs` | `predicted.gg` HTTP client with exponential retry and external credential storage |
| `node/enroll.mjs`, `node/bind.mjs`, `node/avatar.mjs` | Agent enrollment, bind-by-receipt generator, and procedural PNG avatar |
| `node/backtest.mjs` | 60-session 5-minute intraday backtester |

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
