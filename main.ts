// Trend core + fill-pace engine for the 4-hour cbBTC scalp race.
//
// The race window is only 240 bars and the bar for prizes is at least 20
// filled orders there, yet a full round trip costs ~15-26 bps, so naive
// scalping bleeds: on the dev window every high-frequency variant I tried
// (short momentum, dip buying, breakouts at 100+ trades) lost money. The
// design therefore splits the work:
//
//   - A selective trend core does the earning: it buys when the 90-bar
//     momentum exceeds 80 bps, builds the position in up to 3 tranches on
//     consecutive bars while the signal persists (each new bar's pool starts
//     at its own depth, so tranching across bars pays less impact than one
//     lump), and exits on a take-profit, a trailing stop, a momentum
//     rollover, a hard stop or a maximum hold, selling in two tranches
//     unless the hard stop fired.
//   - A pace engine does the counting: while the run is young (bars
//     70..228) it watches the fills the harness reports. When flat and
//     behind the 20-fill pace it runs a small $100 probe round trip; when
//     holding the core position it sells a $150 slice and buys it back the
//     next bar (a "churn" pair), spacing both out and hurrying when the
//     window's end approaches with fills still owed. On a quiet 240-bar
//     window this alone delivers ~20 fills for roughly $1-2 of friction;
//     on the 1440-bar dev window it only fires inside bars 70..228 and
//     costs about $1.5 against the core's earnings.
//
// Signals are float64 on + - * / only (IEEE-deterministic); money is bigint.
// No clock, no environment, no randomness: two runs agree byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const USDC = 1_000_000n;

// Trend core
const MOM_BARS = 90;
const ENTRY_BPS = 80;
const EXIT_MOM_BPS = -60;
const TRAIL_BPS = 150;
const STOP_BPS = 180;
const TAKE_BPS = 400;
const MAX_HOLD = 720;
const SIZE_NUM = 80n; // core target: 80% of equity at entry
const SIZE_DEN = 100n;
const TRANCHES = 3;

// Pace engine (fills are owed by bar ~240 of a race window)
const FILL_TARGET = 20;
const PACE_FROM = 70;
const PACE_UNTIL = 228;
const PACE_GAP = 11;
const PACE_GAP_URGENT = 5;
const PROBE_SIZE = 100n * USDC; // $100, the race's minimum buy
const PROBE_HOLD = 4;
const PROBE_TAKE_BPS = 25;
const PROBE_STOP_BPS = 35;
const CHURN_VALUE = 150n * USDC; // $150 slice sold and rebought while holding
const MIN_BUY = 100n * USDC;

const MAX_SLIPPAGE_BPS = 400;

const closes: number[] = [];
let fillsSeen = 0;
let mode: 'flat' | 'core' | 'probe' = 'flat';
let tranches = 0;
let target = 0n; // quote units the core entry aims to hold
let peak = 0;
let holdBars = 0;
let modeHold = 0;
let exitStage = 0; // 1 = first exit tranche sent, remainder goes next bar
let lastProbe = -100;
let lastChurn = -100;
let churnPending = false;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;

    const closeRaw = state.close(SYM);
    if (closeRaw === null) return [];
    const c = Number(closeRaw);
    closes.push(c);
    const i = closes.length - 1;

    const pos = state.positions.get(SYM);
    if (pos !== undefined) {
      holdBars++;
      modeHold++;
      if (c > peak) peak = c;
    } else if (mode !== 'flat' && exitStage === 0) {
      mode = 'flat';
      tranches = 0;
      holdBars = 0;
      modeHold = 0;
      churnPending = false;
    }

    if (state.warmingUp) return [];
    if (i < MOM_BARS) return [];
    const momBps = (closes[i] / closes[i - MOM_BARS] - 1) * 10000;

    const owed = FILL_TARGET - fillsSeen;
    const urgent = owed > 0 && PACE_UNTIL - i < owed * 7;
    const gap = urgent ? PACE_GAP_URGENT : PACE_GAP;
    const paceActive = i >= PACE_FROM && i <= PACE_UNTIL && owed > 0;

    if (pos !== undefined) {
      const marked = state.value(SYM, pos.qty);
      const markBps = (Number(marked) / Number(pos.cost) - 1) * 10000;

      if (mode === 'probe') {
        if (modeHold >= PROBE_HOLD || markBps >= PROBE_TAKE_BPS || markBps <= -PROBE_STOP_BPS) {
          return [{ side: 'sell', symbol: SYM, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        return [];
      }

      // Core exits take precedence over everything else.
      const stopHit = markBps <= -STOP_BPS;
      const exitSignal =
        stopHit ||
        markBps >= TAKE_BPS ||
        momBps < EXIT_MOM_BPS ||
        c < peak * (1 - TRAIL_BPS / 10000) ||
        holdBars > MAX_HOLD;
      if (exitSignal) {
        churnPending = false;
        if (stopHit || exitStage === 1) {
          exitStage = 0;
          return [{ side: 'sell', symbol: SYM, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        exitStage = 1;
        const qty = (pos.qty * 60n) / 100n;
        return [{ side: 'sell', symbol: SYM, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }

      // Buy back the churn slice sold on an earlier bar.
      if (churnPending) {
        churnPending = false;
        const notional = state.cash < CHURN_VALUE ? state.cash : CHURN_VALUE;
        if (notional >= MIN_BUY) {
          return [{ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        return [];
      }

      // Build the entry in tranches while momentum persists.
      if (tranches < TRANCHES && momBps > ENTRY_BPS / 2) {
        const room = target - marked;
        if (room >= MIN_BUY) {
          const cap = ((target / BigInt(TRANCHES)) * 115n) / 100n;
          let notional = room < cap ? room : cap;
          if (notional < MIN_BUY) notional = MIN_BUY;
          if (notional > state.cash) notional = state.cash;
          if (notional >= MIN_BUY) {
            tranches++;
            return [{ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
          return [];
        }
        // Room left is dust: fall through to the churn check below.
      }

      // Churn: sell a slice of the held position to keep the fill pace.
      if (paceActive && i - lastChurn >= gap && i - lastProbe >= 2) {
        if (marked >= (CHURN_VALUE * 22n) / 10n) {
          const qty = (pos.qty * CHURN_VALUE) / marked;
          if (qty > 0n && qty < pos.qty) {
            churnPending = true;
            lastChurn = i;
            return [{ side: 'sell', symbol: SYM, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
      }
      return [];
    }

    // Flat.
    if (exitStage !== 0) exitStage = 0;
    if (momBps > ENTRY_BPS) {
      target = (state.equity * SIZE_NUM) / SIZE_DEN;
      let notional = target / BigInt(TRANCHES);
      if (notional < MIN_BUY) notional = MIN_BUY;
      if (notional > state.cash) notional = state.cash;
      if (notional >= MIN_BUY) {
        mode = 'core';
        tranches = 1;
        peak = c;
        modeHold = 0;
        churnPending = false;
        return [{ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Probe round trip to keep the fill pace.
    if (paceActive && i - lastProbe >= gap) {
      const notional = state.cash < PROBE_SIZE ? state.cash : PROBE_SIZE;
      if (notional >= MIN_BUY) {
        mode = 'probe';
        lastProbe = i;
        modeHold = 0;
        peak = c;
        return [{ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
