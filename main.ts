// Stocks Race bot: breakout ladder on NVDAX + TSLAX.
//
// Idea: tokenized-stock pools move in multi-hour trends with choppy afternoons.
// The bot rides the big move and sits out the chop:
//  - Scout: on a 90-bar-high breakout, buy a small scout (3.125% of equity).
//  - Core: on a 240-bar-high breakout, scale up to 50% of equity in four
//    tranches (at the trigger, +30, +60, +90 bps above the trigger close).
//    A core breakout buys its first tranche directly when flat, so it never
//    depends on the scout having fired first; a scout already held is
//    topped up by the same tranches.
//  - Exits: sell the position down a take-profit ladder (+60/+100/+140/+180/
//    +220/+260/+300/+350 bps vs average cost), and dump everything on a
//    100 bps trailing stop from the peak or a 100 bps stop loss vs cost.
//  - QQQX/SPYX are skipped: their 1-minute moves are too small to clear the
//    ~42 bps round-trip cost (10 bps fee + 5 bps slippage + pool impact).
//
// Everything is integer math on the wire's raw units (BigInt): no floats, no
// randomness, no wall clock, no network, no files. Decisions depend only on
// the bars and account the harness has sent, so two runs are identical.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// --- tuned constants (swept on the frozen dev window; see README) ---
const OVERLAY_WINDOW = 90; // scout breakout: bars of prior high
const OVERLAY_BPS = 312; // scout size, bps of equity (3.125%)
const CORE_WINDOW = 240; // core breakout: bars of prior high
const CORE_BPS = 5000; // core cap, bps of equity (50%)
const N_TRANCHES = 4; // core top-up tranches after the scout
const TRANCHE_STEP_BPS = 30; // bps above the trigger close per tranche
const TRANCHE_BPS = 1172; // (5000 - 312) / 4, bps of equity per tranche
const TRAIL_BPS = 100; // trailing stop, bps below the peak close
const STOP_BPS = 100; // stop loss, bps below average cost
const MAX_SLIPPAGE_BPS = 500; // max slippage vs latest close, per order
const MIN_NOTIONAL = 1_000_000n; // $1, the harness minimum, in micro-USDC
const BPS = 10_000n;

// Take-profit ladder: [level bps vs average cost, sell 1/frac of remaining].
const TP_LADDER: ReadonlyArray<readonly [number, number]> = [
  [60, 8],
  [100, 7],
  [140, 6],
  [180, 5],
  [220, 4],
  [260, 3],
  [300, 2],
  [350, 2],
];

interface AssetState {
  closes: bigint[]; // every close seen, oldest first
  peak: bigint; // highest close since the position opened (0n = flat)
  sold: number; // take-profit levels already taken
  tranches: number; // core tranches bought in this episode
  ref: bigint; // close that triggered the core breakout
  mode: 'overlay' | 'core' | null;
}

const assets = new Map<Symbol, AssetState>();
for (const s of SYMBOLS) {
  assets.set(s, { closes: [], peak: 0n, sold: 0, tranches: 0, ref: 0n, mode: null });
}

/** Max of the `n` closes before the latest one (the latest is closes.at(-1)). */
function priorHigh(a: AssetState, n: number): bigint {
  const cs = a.closes;
  let hi = 0n;
  const start = cs.length - 1 - n;
  for (let i = cs.length - 2; i >= start; i--) {
    if (cs[i]! > hi) hi = cs[i]!;
  }
  return hi;
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  let spent = 0n; // buy notionals decided in this reply, across symbols
  const equity = state.equity;

  for (const symbol of SYMBOLS) {
    const a = assets.get(symbol)!;
    // Fold this batch's bar for the symbol in (a missing bar is a gap: skip).
    for (const bar of batch.bars) {
      if (bar.symbol === symbol) a.closes.push(BigInt(bar.c));
    }
    const prior = a.closes.length - 1; // closes before the current one
    if (prior < CORE_WINDOW) continue; // need 240 bars of history first
    const c = a.closes[a.closes.length - 1]!;
    const pos = state.positions.get(symbol);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;
    const held = state.value(symbol, qty);

    const hiOverlay = priorHigh(a, OVERLAY_WINDOW);
    const hiCore = priorHigh(a, CORE_WINDOW);

    // --- entries while flat ---
    // Core breakout buys the first tranche directly, so a core entry never
    // depends on the scout having fired first (e.g. a gap straight through
    // both the 90-bar and the 240-bar high). Otherwise the scout buys small.
    if (qty === 0n && c > hiCore) {
      const amt = (BigInt(TRANCHE_BPS) * equity) / BPS;
      const buy = amt < state.cash - spent ? amt : state.cash - spent;
      if (buy >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol, notional_quote_units: buy, max_slippage_bps: MAX_SLIPPAGE_BPS });
        spent += buy;
        a.peak = c;
        a.ref = c;
        a.tranches = 1;
        a.sold = 0;
        a.mode = 'core';
      }
    } else if (qty === 0n && c > hiOverlay) {
      const amt = (BigInt(OVERLAY_BPS) * equity) / BPS;
      const buy = amt < state.cash - spent ? amt : state.cash - spent;
      if (buy >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol, notional_quote_units: buy, max_slippage_bps: MAX_SLIPPAGE_BPS });
        spent += buy;
        a.peak = c;
        a.ref = c;
        a.tranches = 0;
        a.sold = 0;
        a.mode = 'overlay';
      }
    } else if (qty > 0n && c > hiCore && (a.mode === 'overlay' || a.mode === 'core')) {
      // --- core scale-in: top the scout up toward 50% of equity ---
      if (a.mode === 'overlay') {
        a.mode = 'core';
        a.ref = c;
      }
      if (a.tranches < N_TRANCHES) {
        const level = (a.ref * (BPS + BigInt(TRANCHE_STEP_BPS * a.tranches))) / BPS;
        if (a.tranches === 0 || c >= level) {
          const room = (BigInt(CORE_BPS) * equity) / BPS - held;
          let amt = (BigInt(TRANCHE_BPS) * equity) / BPS;
          if (amt > room) amt = room;
          if (amt > state.cash - spent) amt = state.cash - spent;
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
            spent += amt;
            a.tranches += 1;
          }
        }
      }
    }

    // --- exits, while holding ---
    if (qty > 0n) {
      if (c > a.peak) a.peak = c;
      const pnlBps = cost > 0n ? ((state.value(symbol, qty) - cost) * BPS) / cost : 0n;
      const trailBps = a.peak > 0n ? ((a.peak - c) * BPS) / a.peak : 0n;
      let soldThisBatch = false;
      if (a.mode === 'core') {
        for (let i = 0; i < TP_LADDER.length; i++) {
          const [level, frac] = TP_LADDER[i]!;
          if (a.sold === i && pnlBps >= BigInt(level)) {
            const sellQty = qty / BigInt(frac);
            if (sellQty > 0n && state.value(symbol, sellQty) >= MIN_NOTIONAL) {
              orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              a.sold = i + 1;
              soldThisBatch = true;
            }
            break;
          }
        }
      }
      if (!soldThisBatch && (trailBps >= BigInt(TRAIL_BPS) || pnlBps <= BigInt(-STOP_BPS))) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.peak = 0n;
        a.sold = 0;
        a.tranches = 0;
        a.mode = null;
      }
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    return decide(state, batch);
  },
});
