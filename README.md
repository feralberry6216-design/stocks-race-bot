# Patient Trend Rider — 24h Tokenized Stock Trading Bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/feralberry6216-design/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/feralberry6216-design/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only bot that trades four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx
and TSLAx) against USDC, minute by minute, on the replayed on-chain prices of
the `stocks-race-24h-20261202-0400` competition. It starts with 1,000 USDC of
paper money and races only if it made money on the 24-hour dev window.

## Strategy

A round trip costs roughly 30 bps in fees and modelled slippage before pool
impact, while SPYx moves only about 1–2 bps in a typical minute — so this bot
trades rarely and only on a confirmed multi-hour uptrend. It holds at most one
core position: the strongest asset whose 60-bar return is above 20 bps and
whose 180-bar return is above 100 bps (thresholds scaled per asset by its
typical volatility, since NVDAx moves far more than SPYx), provided the whole
basket's 120-bar return is above −30 bps. The position is 48% of equity,
scaled in over 4 tranches on consecutive bars. It exits on a 130 bps trailing
stop from the highest close since entry, a 180 bps hard stop, a 60-bar return
below −90 bps, or after 600 bars, scaling out over 3 tranches, with a 60-bar
cooldown before the same asset can be bought again.

The race guardrails ask for at least 20 filled trades, so from bar 600 a small
$12 activity sleeve rotates into the asset with the best 60-bar return (never
the core asset), holds it 35 bars and sells it, repeating only until the
filled-trade count reaches 24. That meets the guardrail with real orders at a
cost of a few cents per round trip instead of churning the core position.

Everything is deterministic: float64 return math on the bar closes, no clock,
no environment, no randomness — the same bars give the same orders, run after
run.

## Local results (dev window, `grade-local --driver process`)

- **Net PnL +$10.29**, 24 trades, max drawdown 0.99% — passes the dev gate
  (dev PnL > 0) and meets the guardrails (≥20 trades, drawdown ≤ 25%)
- Per symbol: NVDAX +$12.12 (7 trades), QQQX −$1.90 (7 trades),
  TSLAX +$0.08 (10 sleeve trades), SPYX untraded
- Fees $2.06; at double fees the dev PnL would still be +$8.22
- Robustness checks (offline, against the harness's fill math): about +$0.20
  on the time-reversed dev window and −$7.47 on a sign-flipped (falling-market)
  mirror of it, versus −$9.20 / −$8.75 for an equal-weight buy-and-hold basket
  — the trend gate gives up some upside to stay in cash through a falling day.

## Files

- `main.ts` — the bot (Node 22, standard library only; runs as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` shim
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet
