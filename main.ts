// Patient Trend Rider (stocks edition) — a long-only bot for the
// stocks-race-24h-20261202-0400 competition (agent-fun/bars-replay/v1).
//
// The hello message names four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
// Every batch carries one 1-minute bar per asset; the bot answers each batch
// with orders that fill at the next bar's open. A round trip costs roughly
// 30 bps in fees and modelled slippage before pool impact, so a trade has to
// expect a move well above that: only a confirmed multi-hour uptrend in one
// asset clears the bar. The bot therefore holds at most one core position:
//
//   Entry (checked every 5 bars from bar 120): the basket's 120-bar return is
//   above -30 bps, and the asset's 60-bar return is above 20 bps and its
//   180-bar return above 100 bps, both scaled per asset by its typical
//   volatility (SPYX moves far less than NVDAX, so its thresholds are lower).
//   The strongest qualifying asset is bought up to 48% of equity, scaled in
//   over 4 tranches on consecutive bars so one noisy open cannot set the
//   whole entry price.
//
//   Exit (checked every bar): a 130 bps trailing stop from the highest close
//   since entry, a 180 bps hard stop against cost, a 60-bar return below
//   -90 bps after the first 30 bars, or 600 bars held — whichever comes
//   first. The exit is scaled out over 3 tranches. A 60-bar cooldown keeps
//   the bot from re-buying the same asset straight after an exit.
//
// The race guardrails ask for at least 20 filled trades, and a patient core
// strategy may only trade a handful of times in 24 hours. So from bar 600 a
// small activity sleeve ($12, about 1.2% of equity) rotates into the asset
// with the best 60-bar return (never the core asset), holds it 35 bars, and
// sells it, repeating only until the filled-trade count reaches 24. Its
// expected cost is a few cents per round trip; it exists so the guardrail
// is met by real orders without churning the core position.
//
// Everything is deterministic: float64 return math on the bar closes, no
// clock, no environment, no randomness — the same bars give the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Per-asset volatility scales for the entry thresholds, from the dev window's
// 1-minute return dispersion (NVDAX is the most volatile of the four).
const SCALE: Record<string, number> = { NVDAX: 1.0, QQQX: 0.45, SPYX: 0.3, TSLAX: 0.7 };
const ENTRY_FROM_BAR = 120;
const ENTRY_EVERY = 5;
const ENTRY_UNTIL_BAR = 1250;
const BASKET_GATE_BPS = -30;
const ENTRY_R60_BPS = 20;
const ENTRY_R180_BPS = 100;
const CORE_WEIGHT = 0.48;
const ENTRY_TRANCHES = 4;
const EXIT_TRANCHES = 3;
const TRAIL_STOP_BPS = 130;
const HARD_STOP_BPS = 180;
const REVERSAL_R60_BPS = -90;
const MAX_HOLD_BARS = 600;
const COOLDOWN_BARS = 60;
const MAX_SLIPPAGE_BPS = 300;

const SLEEVE_FROM_BAR = 600;
const SLEEVE_UNTIL_BAR = 1280;
const SLEEVE_HOLD_BARS = 35;
const SLEEVE_NOTIONAL = 12_000_000n; // $12 in micro-USDC
const TRADE_TARGET = 24;

// Close history per symbol, indexed by batch seq (last close carried over a
// missing bar), so return lookbacks line up across assets.
const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;

interface Core {
  symbol: string;
  entrySeq: number;
  entryClose: number;
  peakClose: number;
  trancheNotional: bigint;
  tranchesLeft: number;
  exitLeft: number; // 0 while holding, else exit tranches remaining
}
let core: Core | null = null;

interface Sleeve {
  symbol: string;
  qty: bigint;
  buySeq: number;
  selling: boolean;
}
let sleeve: Sleeve | null = null;

function recordCloses(state: BarsState, seq: number): void {
  for (const { symbol } of state.hello.symbols) {
    let hist = closes.get(symbol);
    if (hist === undefined) closes.set(symbol, (hist = []));
    const close = state.close(symbol);
    const value = close === null ? (hist[hist.length - 1] ?? 0) : Number(close);
    while (hist.length < seq) hist.push(hist[hist.length - 1] ?? value);
    hist[seq] = value;
  }
}

// Log return in bps over the last `lookback` bars ending at `seq`.
function retBps(symbol: string, seq: number, lookback: number): number {
  const hist = closes.get(symbol);
  if (hist === undefined) return 0;
  const now = hist[seq] ?? 0;
  const then = hist[Math.max(0, seq - lookback)] ?? 0;
  if (now <= 0 || then <= 0) return 0;
  return Math.log(now / then) * 10_000;
}

function basketRetBps(state: BarsState, seq: number, lookback: number): number {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  let sum = 0;
  for (const symbol of symbols) sum += retBps(symbol, seq, lookback);
  return sum / symbols.length;
}

// Decide whether the core position should start exiting on this bar.
function coreShouldExit(state: BarsState, seq: number): boolean {
  if (core === null) return false;
  const pos = state.positions.get(core.symbol);
  const close = state.close(core.symbol);
  if (pos === undefined || close === null) return false;
  const closeNum = Number(close);
  if (closeNum > core.peakClose) core.peakClose = closeNum;
  const age = seq - core.entrySeq;
  if (age < 5) return false;
  const trailBps = ((core.peakClose - closeNum) / core.peakClose) * 10_000;
  const value = state.value(core.symbol, pos.qty);
  const pnlBps = pos.cost > 0n ? (Number(value) / Number(pos.cost) - 1) * 10_000 : 0;
  if (trailBps > TRAIL_STOP_BPS) return true;
  if (pnlBps < -HARD_STOP_BPS) return true;
  if (age > MAX_HOLD_BARS) return true;
  if (age > 30 && retBps(core.symbol, seq, 60) < REVERSAL_R60_BPS) return true;
  return false;
}

// Pick the strongest qualifying asset for a new core entry, or null.
function pickEntry(state: BarsState, seq: number): string | null {
  if (basketRetBps(state, seq, 120) <= BASKET_GATE_BPS) return null;
  let best: string | null = null;
  let bestScore = -Infinity;
  for (const { symbol } of state.hello.symbols) {
    if (sleeve !== null && sleeve.symbol === symbol) continue;
    if (state.positions.has(symbol)) continue;
    if (seq < (cooldownUntil.get(symbol) ?? 0)) continue;
    const scale = SCALE[symbol] ?? 0.6;
    const r60 = retBps(symbol, seq, 60);
    const r180 = retBps(symbol, seq, 180);
    if (r60 <= ENTRY_R60_BPS * scale || r180 <= ENTRY_R180_BPS * scale) continue;
    const score = (r60 + r180) / scale;
    if (score > bestScore) {
      bestScore = score;
      best = symbol;
    }
  }
  return best;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    recordCloses(state, seq);
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (sleeve !== null && fill.client_id.startsWith('sleeve-sell')) sleeve.selling = false;
        continue;
      }
      if (!fill.client_id.startsWith('_')) filledTrades++;
      if (sleeve !== null && fill.client_id.startsWith('sleeve-buy')) {
        sleeve.qty = BigInt(fill.qty);
      }
      if (sleeve !== null && fill.client_id.startsWith('sleeve-sell')) {
        sleeve = null;
      }
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // --- core exit tranches ---
    if (core !== null && core.exitLeft === 0 && coreShouldExit(state, seq)) {
      core.tranchesLeft = 0;
      core.exitLeft = EXIT_TRANCHES;
    }
    if (core !== null && core.exitLeft > 0) {
      const pos = state.positions.get(core.symbol);
      if (pos === undefined || pos.qty === 0n) {
        cooldownUntil.set(core.symbol, seq + COOLDOWN_BARS);
        core = null;
      } else {
        const qty = core.exitLeft === 1 ? pos.qty : pos.qty / BigInt(core.exitLeft);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: core.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        core.exitLeft--;
        if (core.exitLeft === 0) {
          cooldownUntil.set(core.symbol, seq + COOLDOWN_BARS);
          core = null;
        }
      }
    }

    // --- core entry: start, then scale in over the next bars ---
    if (core === null && seq >= ENTRY_FROM_BAR && seq <= ENTRY_UNTIL_BAR && seq % ENTRY_EVERY === 0) {
      const symbol = pickEntry(state, seq);
      const close = symbol === null ? null : state.close(symbol);
      if (symbol !== null && close !== null) {
        const total = BigInt(Math.floor(Number(state.equity) * CORE_WEIGHT));
        core = {
          symbol,
          entrySeq: seq,
          entryClose: Number(close),
          peakClose: Number(close),
          trancheNotional: total / BigInt(ENTRY_TRANCHES),
          tranchesLeft: ENTRY_TRANCHES,
          exitLeft: 0,
        };
      }
    }
    if (core !== null && core.exitLeft === 0 && core.tranchesLeft > 0) {
      const close = state.close(core.symbol);
      const dropped =
        close !== null && Number(close) < core.entryClose * (1 - 80 / 10_000);
      if (dropped && core.tranchesLeft < ENTRY_TRANCHES) {
        core.tranchesLeft = 0; // stop scaling into a falling entry
      } else {
        const room = state.weightRoom(core.symbol);
        let amt = core.trancheNotional;
        if (amt > room) amt = room;
        if (amt > cashLeft) amt = cashLeft;
        if (amt >= 1_000_000n) {
          orders.push({ side: 'buy', symbol: core.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= amt;
        }
        core.tranchesLeft--;
      }
    }

    // Clean up any orphan position (e.g. a rejected exit tranche left shares
    // behind): sell whatever is neither the core nor the sleeve position.
    for (const [symbol, pos] of state.positions) {
      if (core !== null && core.symbol === symbol) continue;
      if (sleeve !== null && sleeve.symbol === symbol) continue;
      if (pos.qty > 0n && seq < 1430) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // --- activity sleeve: small momentum rotation until the trade target ---
    const projected = filledTrades + orders.length + (core !== null && core.exitLeft === 0 ? EXIT_TRANCHES : 0);
    if (sleeve !== null && !sleeve.selling && sleeve.qty > 0n && seq - sleeve.buySeq >= SLEEVE_HOLD_BARS) {
      orders.push({ side: 'sell', symbol: sleeve.symbol, qty: sleeve.qty, max_slippage_bps: 200, client_id: `sleeve-sell-${seq}` });
      sleeve.selling = true;
    } else if (
      sleeve === null &&
      seq >= SLEEVE_FROM_BAR &&
      seq <= SLEEVE_UNTIL_BAR &&
      projected < TRADE_TARGET &&
      cashLeft > SLEEVE_NOTIONAL * 4n
    ) {
      let best: string | null = null;
      let bestR = -Infinity;
      for (const { symbol } of state.hello.symbols) {
        if (core !== null && core.symbol === symbol) continue;
        if (state.positions.has(symbol)) continue;
        const r = retBps(symbol, seq, 60);
        if (r > bestR) {
          bestR = r;
          best = symbol;
        }
      }
      if (best !== null && state.close(best) !== null) {
        orders.push({ side: 'buy', symbol: best, notional_quote_units: SLEEVE_NOTIONAL, max_slippage_bps: 200, client_id: `sleeve-buy-${seq}` });
        sleeve = { symbol: best, qty: 0n, buySeq: seq, selling: false };
      }
    }
    // A sleeve buy that was rejected leaves qty 0; clear it so we can retry.
    if (sleeve !== null && sleeve.qty === 0n && seq - sleeve.buySeq >= 3) sleeve = null;

    return orders;
  },
});
