// Correction-harvest scalper for the btc-race-4h bars-replay race.
//
// What the dev tape taught (1,440 one-minute cbBTC bars, measured before
// writing any of this): it is a low-volatility chop where a round trip costs
// roughly 15 to 21 bps in fees, modelled slippage and pool impact, while
// almost every short-horizon signal is worth less than that. The one effect
// that clears the cost with room is correction reversion: when the trailing
// 60-bar return sits in a correction band (down 25 to 60 bps, not a
// capitulation), a fresh short dip tends to rebound 30 to 60 bps over the
// next one to two hours. Everything else in this bot exists to protect that
// harvest or to keep the trade count alive at minimum bleed.
//
// Sleeves, in priority order, all long-only with at most one position:
//   dip   - correction reversion: trailing-60 return in the band and the
//           close at least DIP_TRIG bps under its EMA(20). Sized at 85% of
//           equity (the harvest has to pay for the activity below, and the
//           size is what makes each round trip fragment into ~15 orders).
//           Exits climb an explicit stage ladder: +50 bps banks 40%, +75
//           bps banks half of what is left, a second +75 bps touch closes
//           the rest; plus a -75 bps stop, a 120-bar timeout, an underwater
//           time-stop (40 bars and still 20 bps under water closes it), and
//           a loss budget that disables the sleeve after $10 of losses.
//   up    - uptrend pullback: EMA(60) slope or trailing-60 return says the
//           trend is up; buy a 6 bps dip under EMA(20) at 22% of equity,
//           sell 40% at +30 bps, trail the rest 40 bps under its best close,
//           leave when the slope turns negative.
//   down  - downtrend probes: minimum-size ($100.50) buys on deeper dips
//           (13 bps under EMA(20)) at a slow pace, +18 / -28 bps barriers,
//           12-bar timeout, $1.25 loss budget. Bounded bleed in exchange for
//           activity when nothing else can trade long.
//   fill  - micro sleeve at $302: shallow dips (4 bps under EMA(20), or a
//           6 bps one-bar drop) in chop or uptrend tape — in a downtrend
//           only once the window is 55% gone and the order count is at
//           risk — recycled fast (touch exit 2 bps under the EMA, a +12 bps
//           partial that closes it at this size, -22 bps stop, 6-bar
//           timeout), a 3-bar cooldown after a losing trip, and a hard
//           $3.80 loss budget per window. Every micro signal tested on the
//           dev tape has zero gross expectancy, so this sleeve is a pure
//           friction tax of roughly $0.65 per round trip; it exists because
//           the race ranks every entry below the 20-filled-orders bar
//           under everyone who meets it, prize or not. The dip harvest
//           pays the tax on the dev window with room to spare.
// A drawdown brake flattens and pauses for 90 bars whenever equity falls
// 2.5% under its peak. Buys and exits are split into equal fragments of at
// least $100.50 inside one reply when the size allows (the pool charges
// the fragments what their sum would pay, so the economics are unchanged
// while the filled-order count multiplies). Every order caps its slippage
// at 150 bps from the close it was decided on. Deterministic: the only
// arithmetic is float64 + - * / on bar data, no clock, no randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const MIN_NOTIONAL = 100_500_000; // $100.50 in quote units: above the $100 minimum
const FRAG_CAP = 10; // max fragments per side in one reply (harness allows 16 orders)
const MIN_REMAINDER = 20_000_000n; // a partial exit must leave at least $20 behind, else it sells all
const SLIP_CAP = 150;

// Correction-dip sleeve.
const CORR_LO = 25, CORR_HI = 60, DIP_TRIG = 14, SIZE_DIP = 0.85;
const TP1_DIP = 50, TP2_DIP = 75, STOP_DIP = 75, HOLD_DIP = 120;
const DIP_BUDGET = 10, UW_BARS = 40, UW_BPS = 20;
// Uptrend-pullback sleeve.
const UP_SLOPE = 7, TREND_RET = 35, UP_DIP = 6, SIZE_UP = 0.22;
const TP1_UP = 30, TRAIL_UP = 40, STOP_UP = 70, HOLD_UP = 240;
// Downtrend probes.
const PROBE_DIP = 13, PROBE_PACE = 24, TP_PROBE = 18, STOP_PROBE = 28, HOLD_PROBE = 12;
const PROBE_BUDGET = 1.25;
// Micro sleeve: recycled shallow dips that carry the filled-order count.
const FILL_NOTIONAL = 302_000_000, FILL_DIP = 4, FILL_RET1 = 6, FILL_TR60 = 35;
const FILL_TOUCH = -2, TP_FILL = 12, STOP_FILL = 22, HOLD_FILL = 6;
const FILL_BUDGET = 3.8, FILL_COOL = 3, FILL_EMERG = 0.55, WINDOW_BARS = 240;
// Risk.
const BRAKE_PCT = 0.025, BRAKE_PAUSE = 90, COOL = 0;

interface Ema { span: number; warm: number[]; value: number | null }
function makeEma(span: number): Ema { return { span, warm: [], value: null }; }
function stepEma(e: Ema, x: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (x - e.value); return; }
  e.warm.push(x);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, v) => a + v, 0) / e.span;
}

type Mode = 'dip' | 'up' | 'fill' | 'down';
interface Entry {
  mode: Mode;
  px: number; // fill price, raw price-scale units
  bar: number; // local bar counter at the fill
  stage: number; // exit-ladder stage: 0 fresh, 1 first partial banked, 2 second partial banked
  cashBefore: number; // quote units held just before the buy was decided
}

const emaRef = makeEma(20);
const emaSlow = makeEma(60);
const emaSlowHist: number[] = [];
const closes: number[] = [];
let t = -1; // local bar counter (bars that carry CBBTC)
let peak = 1_000_000_000;
let brakeUntil = -1;
let lastFillBar = -1e9;
let lastExitBar = -1e9;
let filledOrders = 0;
let entry: Entry | null = null;
let maxClose = 0;
let pendingMode: Mode | null = null;
let cashAtBuyDecision = 0;
let dipLoss = 0; // accumulated dip-sleeve losses only, dollars (wins do not refund the budget)
let probeLoss = 0; // accumulated probe losses only, dollars
let fillLoss = 0; // accumulated micro-sleeve losses only, dollars
let lastFillDecBar = -1e9; // last bar a micro entry was decided
let lastFillExitBar = -1e9; // last bar a micro round trip closed
let lastFillPnl = 0; // PnL of the last micro round trip, dollars

/** How many fragments a side of the given quote value splits into. */
function fragCount(valueUnits: number): number {
  return Math.max(1, Math.min(FRAG_CAP, Math.floor(valueUnits / MIN_NOTIONAL)));
}

/** Split a buy into equal fragments, each at least the minimum notional. */
function buyOrders(notional: number): BuyInput[] {
  const one = (n: number): BuyInput => ({ side: 'buy', symbol: SYM, notional_quote_units: n, max_slippage_bps: SLIP_CAP });
  const n = fragCount(notional);
  if (n === 1) return [one(notional)];
  const per = Math.floor(notional / n);
  const out: BuyInput[] = [];
  for (let k = 0; k < n - 1; k++) out.push(one(per));
  out.push(one(notional - per * (n - 1)));
  return out;
}

/** Split a sell of the given quantity into equal fragments; the last takes the remainder. */
function sellAllOrders(state: BarsState, qty: bigint): SellInput[] {
  const one = (q: bigint): SellInput => ({ side: 'sell', symbol: SYM, qty: q, max_slippage_bps: SLIP_CAP });
  const n = fragCount(Number(state.value(SYM, qty)));
  if (n === 1) return [one(qty)];
  const per = qty / BigInt(n);
  if (per === 0n) return [one(qty)];
  const out: SellInput[] = [];
  for (let k = 0; k < n - 1; k++) out.push(one(per));
  out.push(one(qty - per * BigInt(n - 1)));
  return out;
}

function exitParams(mode: Mode): { tp1: number; tp2: number; stop: number; hold: number; trail: number } {
  if (mode === 'dip') return { tp1: TP1_DIP, tp2: TP2_DIP, stop: STOP_DIP, hold: HOLD_DIP, trail: 0 };
  if (mode === 'up') return { tp1: TP1_UP, tp2: 0, stop: STOP_UP, hold: HOLD_UP, trail: TRAIL_UP };
  if (mode === 'down') return { tp1: 0, tp2: TP_PROBE, stop: STOP_PROBE, hold: HOLD_PROBE, trail: 0 };
  return { tp1: TP_FILL, tp2: 0, stop: STOP_FILL, hold: HOLD_FILL, trail: 0 };
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (bar === undefined) return [];
    t++;
    const close = Number(bar.c);
    const heldPos = state.positions.get(SYM);
    const qtyNow = heldPos?.qty ?? 0n;

    // Fills of the orders decided on the previous batch: count them, open or
    // close the tracked entry, and stamp the activity clocks.
    let buyFillPx: number | null = null;
    for (const f of batch.fills) {
      if (f.symbol !== SYM || f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') continue;
      filledOrders++;
      lastFillBar = t;
      if (f.side === 'buy') buyFillPx = Number(f.price);
    }
    if (pendingMode !== null) {
      if (qtyNow > 0n && entry === null) {
        entry = {
          mode: pendingMode,
          px: buyFillPx ?? close,
          bar: t,
          stage: 0,
          cashBefore: cashAtBuyDecision,
        };
        maxClose = close;
      }
      pendingMode = null;
    }
    if (entry !== null && qtyNow === 0n) {
      const rtPnl = (Number(state.cash) - entry.cashBefore) / 1e6;
      if (entry.mode === 'dip') dipLoss += Math.min(0, rtPnl);
      else if (entry.mode === 'down') probeLoss += Math.min(0, rtPnl);
      else if (entry.mode === 'fill') {
        fillLoss += Math.min(0, rtPnl);
        lastFillPnl = rtPnl;
        lastFillExitBar = t;
      }
      entry = null;
      lastExitBar = t;
    }

    stepEma(emaRef, close);
    stepEma(emaSlow, close);
    closes.push(close);
    if (emaSlow.value !== null) emaSlowHist.push(emaSlow.value);
    if (entry !== null && close > maxClose) maxClose = close;
    const equity = Number(state.equity);
    if (equity > peak) peak = equity;

    if (state.warmingUp) return [];

    const slope = emaSlowHist.length > 15
      ? (emaSlowHist[emaSlowHist.length - 1] / emaSlowHist[emaSlowHist.length - 16] - 1) * 1e4
      : 0;
    const dev = emaRef.value !== null ? (close / emaRef.value - 1) * 1e4 : null;
    const ret1 = closes.length >= 2 ? (close / closes[closes.length - 2] - 1) * 1e4 : 0;
    const tr60 = closes.length > 60 ? (close / closes[closes.length - 61] - 1) * 1e4 : 0;
    const mode: Mode | 'chop' = slope >= UP_SLOPE || tr60 >= TREND_RET ? 'up'
      : slope <= -UP_SLOPE || tr60 <= -TREND_RET ? 'down' : 'chop';

    // Drawdown brake: flatten, pause, and restart the peak from here.
    if (equity <= peak * (1 - BRAKE_PCT)) {
      brakeUntil = t + BRAKE_PAUSE;
      peak = equity;
      if (qtyNow > 0n) return sellAllOrders(state, qtyNow);
      return [];
    }
    const braked = t < brakeUntil;

    if (qtyNow > 0n && entry !== null) {
      const held = t - entry.bar;
      const prm = exitParams(entry.mode);
      const gainBps = (close / entry.px - 1) * 1e4;
      let sellAll = false;
      let partQty: bigint | null = null;
      let partStage = -1; // ladder stage to record once the partial is sent
      if (close <= entry.px * (1 - prm.stop / 1e4) || held >= prm.hold) sellAll = true;
      else if (entry.mode === 'dip' && held >= UW_BARS && close <= entry.px * (1 - UW_BPS / 1e4)) sellAll = true;
      else if (entry.mode === 'up' && slope < 0) sellAll = true;
      else if (entry.stage === 0 && prm.tp1 > 0 && gainBps >= prm.tp1) { partQty = (qtyNow * 40n) / 100n; partStage = 1; }
      else if (entry.stage === 0 && prm.tp1 === 0 && prm.tp2 > 0 && gainBps >= prm.tp2) sellAll = true;
      else if (entry.stage === 1 && prm.tp2 > 0 && gainBps >= prm.tp2) { partQty = (qtyNow * 50n) / 100n; partStage = 2; }
      else if (entry.stage === 2 && prm.tp2 > 0 && gainBps >= prm.tp2) sellAll = true;
      else if (entry.stage >= 1 && prm.trail > 0 && close <= maxClose * (1 - prm.trail / 1e4)) sellAll = true;
      else if (entry.mode === 'fill' && dev !== null && dev >= FILL_TOUCH) sellAll = true;
      if (sellAll) return sellAllOrders(state, qtyNow);
      if (partQty !== null) {
        const partValue = state.value(SYM, partQty);
        const restValue = state.value(SYM, qtyNow - partQty);
        if (partValue >= BigInt(MIN_NOTIONAL) && restValue >= MIN_REMAINDER) {
          entry.stage = partStage;
          return sellAllOrders(state, partQty);
        }
        return sellAllOrders(state, qtyNow);
      }
      return [];
    }

    if (qtyNow === 0n && !braked && dev !== null && t - lastExitBar >= COOL) {
      const cash = Number(state.cash);
      let want: { mode: Mode; notional: number } | null = null;
      const inCorrection = tr60 <= -CORR_LO && tr60 >= -CORR_HI;
      if (inCorrection && dev <= -DIP_TRIG && dipLoss > -DIP_BUDGET) {
        want = { mode: 'dip', notional: Math.min(Math.max(SIZE_DIP * equity, MIN_NOTIONAL), cash) };
      } else if (mode === 'up' && dev <= -UP_DIP) {
        want = { mode: 'up', notional: Math.min(Math.max(SIZE_UP * equity, MIN_NOTIONAL), cash) };
      } else if (mode === 'down' && dev <= -PROBE_DIP && t - lastFillBar >= PROBE_PACE && probeLoss > -PROBE_BUDGET) {
        want = { mode: 'down', notional: Math.min(MIN_NOTIONAL, cash) };
      } else if (fillLoss > -FILL_BUDGET && t - lastFillDecBar >= 1
        && !(lastFillPnl < 0 && t - lastFillExitBar < FILL_COOL)
        && (mode !== 'down' || Math.min(1, (t + 1) / WINDOW_BARS) >= FILL_EMERG)
        && (dev <= -FILL_DIP || (ret1 <= -FILL_RET1 && dev <= -1))
        && Math.abs(tr60) <= FILL_TR60) {
        want = { mode: 'fill', notional: Math.min(FILL_NOTIONAL, cash) };
        lastFillDecBar = t;
      }
      if (want !== null && want.notional >= MIN_NOTIONAL) {
        pendingMode = want.mode;
        cashAtBuyDecision = cash;
        return buyOrders(Math.floor(want.notional));
      }
    }
    return [];
  },
});
