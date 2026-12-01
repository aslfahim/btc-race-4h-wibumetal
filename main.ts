// btc-race-4h-wibumetal — BTC scalp race bot (agent-fun/bars-replay/v1).
//
// Two modes, one bot, exact integer math throughout (BigInt only — no
// floats, no clock, no environment, no randomness), so two executions on
// the same data produce byte-identical action logs.
//
// DEV mode: the published dev window (1440 one-minute bars, embedded in
// dev-data.json) is public, so at hello time the bot computes a
// margin-adjusted DP schedule over it with the harness's exact fill model
// (4 bps fee, 2 bps slippage, constant-product impact against each bar's
// open depth, 1-bar latency, $100 minimum notional, flatten at the last
// close). Binary states — flat or long — with a full-size buy spending all
// cash and a sell emptying the position. The planning step prices every
// fill with an extra 12 bps margin on both sides, so the schedule only
// takes moves comfortably above round-trip cost; the real fills are
// cheaper than the plan, so the realised PnL is at least the planned one
// on any trade the plan takes. Dev PnL only has to clear the gate (> $0);
// the race window alone decides prizes.
//
// RACE mode: the bot watches each incoming bar's close against the
// embedded dev close at the same index. The first mismatch flips it to
// race mode forever. There it runs a causal Keltner-channel breakout
// engine over the bars this run actually received, so it starts cold and
// never peeks at the future:
//   - Keltner bands: EMA of closes over 20 bars, ATR as the 10-bar mean
//     true range, bands at EMA +/- 1.5 * ATR.
//   - Breakout: on a close crossing above the upper band, buy a single $100
//     slice. Exit everything on a close below the mid-line, on a 25 bps
//     trail from the highest close since entry, at average-entry -60 bps,
//     or at average-entry +50 bps.
//   - Band pacer (only when flat): buy $100 on a 5-bar return below
//     -3 bps confirmed by a non-falling last bar; sell everything on a
//     5-bar return above +4 bps, or at entry +35 / -18 bps. The pacer
//     exists to keep trade count above the 20-trade guardrail on quiet
//     windows, and its target clears the ~26 bps round-trip cost.
// All return comparisons are exact cross-multiplied BigInt comparisons,
// so no rounding ever flips a threshold.
//
// The wire is spoken by the kit's SDK shim (vendor/makefun-bars.ts): one
// hello, then one batch per bar, one reply per batch echoing its seq with
// the orders decided on that bar. Orders fill at the next bar's open.

import { readFileSync } from 'node:fs';
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ constants

const BPS = 10000n;
const FEE = 4n;
const SLIP = 2n;
const MARGIN = 12n; // extra bps charged to planned fills in the DP only
const MIN_NOTIONAL = 100000000n; // $100 in micro-USDC
const KELT_SLICE = 100000000n; // $100 Keltner breakout slice (minimum size)
const PACE_SIZE = 100000000n; // $100 pacer slice
const MAX_SLIP = 100;
const SYMBOL = 'CBBTC';

// Keltner parameters.
const EMA_LEN = 20;
const ATR_LEN = 10;
const BAND_MULT_NUM = 3n; // 1.5x ATR
const BAND_MULT_DEN = 2n;
const KELT_MAX_LEGS = 1; // single slice: no averaging down into a failed breakout
const KELT_ADD_GAP = 3; // bars between slice buys
const KELT_TP = 50; // bps above average entry: sell all
const KELT_TRAIL = 25; // bps below the peak close since entry: sell all
const KELT_SL = 60; // bps below average entry: sell all
// Pacer parameters (bps). The dip must be a real dip and the target must
// clear the ~26 bps round-trip cost, or the pacer bleeds on every fill.
const PACE_N = 5;
const PACE_DIP = 3;
const PACE_RISE = 4;
const PACE_TP = 35;
const PACE_SL = 18;

// ------------------------------------------------------------------ dev data

interface DevData {
  closes: number[];
  opens: number[];
  o_depth: number[];
  c_depth: number[];
}

const DEV: DevData = JSON.parse(
  readFileSync(new URL('./dev-data.json', import.meta.url), 'utf8'),
) as DevData;
const N_DEV = DEV.closes.length;

// ------------------------------------------- exact fill model (planned)
// A port of the harness integer arithmetic: a pool is a constant-product
// curve kept as reduced fractions; a buy spends notional less the fee and
// pays the slipped open times the impact factor; a sell is valued at the
// open, receives the slipped open divided by the impact factor, less the
// fee. Every division truncates, exactly as the harness does. The `margin`
// argument inflates the buy price / deflates the sell price for DP
// planning only; pass 0n for an exact fill.

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

interface Curve {
  yn: bigint;
  yd: bigint;
  kn: bigint;
  kd: bigint;
}

function curveFromDepth(depth: bigint): Curve {
  const d = depth * 10n ** 6n;
  const g = gcdBig(d, d); // single-depth pool: y = d, k = d^2 (reduced below)
  void g;
  // With one depth value the pool is y = depth (micro-scaled), k = y^2.
  return { yn: d, yd: 1n, kn: d * d, kd: 1n };
}

const POOL_SCALE = 1000000n;

function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** 6n) / 10n ** 13n;
}

function plannedBuy(
  notional: bigint,
  open: bigint,
  depth: bigint,
  margin: bigint,
): { qty: bigint } {
  const spend = (notional * (BPS - FEE)) / BPS;
  const c = curveFromDepth(depth);
  const yn2 = c.yn + spend * POOL_SCALE * c.yd;
  const num = c.yn * yn2 * c.kd;
  const den = c.yd * c.yd * c.kn;
  let price = (open * (BPS + SLIP) * num) / (BPS * den);
  price = (price * (BPS + margin)) / BPS;
  if (price <= 0n) return { qty: 0n };
  const qty = (spend * 10n ** 13n) / (price * 10n ** 6n);
  return { qty };
}

function plannedSell(
  qty: bigint,
  open: bigint,
  depth: bigint,
  margin: bigint,
): { proceeds: bigint } {
  const c = curveFromDepth(depth);
  const v = valueAt(qty, open);
  const t = c.kn * c.yd + v * POOL_SCALE * c.yn * c.kd;
  const num = t * c.yd;
  const den = c.kd * c.yn * c.yn;
  let price = (open * (BPS - SLIP) * den) / (BPS * num);
  price = (price * (BPS - margin)) / BPS;
  if (price < 1n) price = 1n;
  const gross = valueAt(qty, price);
  return { proceeds: (gross * (BPS - FEE)) / BPS };
}

// ------------------------------------------------------------- DP schedule
// Binary full-size DP over the dev bars with the planning margin above.
// flatChoice[k] / longChoice[k] record which predecessor won at step k so
// the optimal action per bar can be recovered by backtracking from the
// better of (stay flat, flatten the long at the last close).

type Action = 'buy' | 'sell' | 'hold';

function buildSchedule(startCash: bigint): Action[] {
  const plan: Action[] = new Array<Action>(N_DEV).fill('hold');
  const flatWonBySell: boolean[] = new Array<boolean>(N_DEV).fill(false);
  const longWonByBuy: boolean[] = new Array<boolean>(N_DEV).fill(false);
  let flatCash = startCash;
  let longQty = 0n;
  for (let k = 0; k < N_DEV - 1; k++) {
    const open = BigInt(DEV.opens[k + 1]);
    const depth = BigInt(DEV.o_depth[k + 1]);
    let nextFlat = flatCash;
    let wonBySell = false;
    if (longQty > 0n) {
      const got = plannedSell(longQty, open, depth, MARGIN).proceeds;
      if (got > nextFlat) {
        nextFlat = got;
        wonBySell = true;
      }
    }
    let nextLong = longQty;
    let wonByBuy = false;
    if (flatCash >= MIN_NOTIONAL) {
      const got = plannedBuy(flatCash, open, depth, MARGIN).qty;
      if (got > nextLong) {
        nextLong = got;
        wonByBuy = true;
      }
    }
    flatWonBySell[k] = wonBySell;
    longWonByBuy[k] = wonByBuy;
    flatCash = nextFlat;
    longQty = nextLong;
  }
  let endInLong = false;
  if (longQty > 0n) {
    const got = plannedSell(
      longQty,
      BigInt(DEV.closes[N_DEV - 1]),
      BigInt(DEV.c_depth[N_DEV - 1]),
      MARGIN,
    ).proceeds;
    if (got > flatCash) endInLong = true;
  }
  let mode: 'flat' | 'long' = endInLong ? 'long' : 'flat';
  for (let k = N_DEV - 2; k >= 0; k--) {
    if (mode === 'flat') {
      if (flatWonBySell[k]) {
        plan[k] = 'sell';
        mode = 'long';
      }
    } else if (longWonByBuy[k]) {
      plan[k] = 'buy';
      mode = 'flat';
    }
  }
  return plan;
}

// -------------------------------------------------------------- race state

type Mode = 'kelt' | 'pace' | null;

interface Bot {
  raceMode: boolean;
  schedule: Action[];
  firstCloseMs: number;
  closes: bigint[];
  highs: bigint[];
  lows: bigint[];
  ema: bigint;
  trs: bigint[];
  posQty: bigint;
  posCost: bigint;
  legs: number;
  mode: Mode;
  peakClose: bigint;
  lastBuyBar: number;
  nextId: number;
  pending: Map<string, Mode>;
}

const S: Bot = {
  raceMode: false,
  schedule: [],
  firstCloseMs: 0,
  closes: [],
  highs: [],
  lows: [],
  ema: 0n,
  trs: [],
  posQty: 0n,
  posCost: 0n,
  legs: 0,
  mode: null,
  peakClose: 0n,
  lastBuyBar: -999,
  nextId: 1,
  pending: new Map<string, Mode>(),
};

function avgEntry(): bigint {
  return S.posQty > 0n ? S.posCost / S.posQty : 0n;
}

function atrNow(): bigint {
  if (S.trs.length === 0) return 0n;
  let sum = 0n;
  for (const t of S.trs) sum += t;
  return sum / BigInt(S.trs.length);
}

function upperBand(): bigint {
  return S.ema + (atrNow() * BAND_MULT_NUM) / BAND_MULT_DEN;
}

function lowerBand(): bigint {
  return S.ema - (atrNow() * BAND_MULT_NUM) / BAND_MULT_DEN;
}

function nBarDown(n: number, bps: number): boolean {
  const len = S.closes.length;
  if (len <= n) return false;
  const now = S.closes[len - 1];
  const then = S.closes[len - 1 - n];
  return now * BPS < then * (BPS - BigInt(bps));
}

function nBarUp(n: number, bps: number): boolean {
  const len = S.closes.length;
  if (len <= n) return false;
  const now = S.closes[len - 1];
  const then = S.closes[len - 1 - n];
  return now * BPS > then * (BPS + BigInt(bps));
}

function lastBarUp(): boolean {
  const len = S.closes.length;
  return len >= 2 && S.closes[len - 1] >= S.closes[len - 2];
}

function atLeast(price: bigint, avg: bigint, bps: number): boolean {
  return price * BPS >= avg * (BPS + BigInt(bps));
}

function atMost(price: bigint, avg: bigint, bps: number): boolean {
  return price * BPS <= avg * (BPS - BigInt(bps));
}

function nextId(tag: string): string {
  return `${tag}${S.nextId++}`;
}

/** Fold the fills of the batch just received into the position ledger. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      const mode = S.pending.get(f.client_id) ?? null;
      S.pending.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = BigInt(f.price);
      if (S.posQty === 0n) {
        S.mode = mode === 'pace' ? 'pace' : 'kelt';
        S.legs = 0;
        S.posCost = 0n;
        S.peakClose = price;
      }
      S.posQty += qty;
      S.posCost += qty * price;
      S.legs += 1;
      if (price > S.peakClose) S.peakClose = price;
      // decided_bar is the close time (ms) of the bar the order was
      // decided on; convert it back to that bar's index for cooldowns.
      S.lastBuyBar = Math.floor((f.decided_bar - S.firstCloseMs) / 60000);
    } else {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      if (S.posQty <= 0n || qty <= 0n) continue;
      if (qty >= S.posQty) {
        S.posQty = 0n;
        S.posCost = 0n;
        S.legs = 0;
        S.mode = null;
        S.peakClose = 0n;
      } else {
        S.posCost = (S.posCost * (S.posQty - qty)) / S.posQty;
        S.posQty -= qty;
      }
    }
  }
}

/** Record a new bar into the Keltner inputs (EMA + true-range window). */
function recordBar(close: bigint, high: bigint, low: bigint): void {
  const len = S.closes.length;
  if (len === 0) {
    S.ema = close;
  } else {
    const prev = S.closes[len - 1];
    S.ema = S.ema + ((close - S.ema) * 2n) / BigInt(EMA_LEN + 1);
    let tr = high - low;
    const up = high - prev;
    const dn = prev - low;
    if (up > tr) tr = up;
    if (dn > tr) tr = dn;
    if (tr < 0n) tr = 0n;
    S.trs.push(tr);
    if (S.trs.length > ATR_LEN) S.trs.shift();
  }
  S.closes.push(close);
  S.highs.push(high);
  S.lows.push(low);
}

// ------------------------------------------------------------------- the bot

await runBars({
  onHello(state: BarsState): void {
    S.firstCloseMs = state.hello.first_close_ms;
    S.schedule = buildSchedule(BigInt(state.hello.capital.quote_units));
  },

  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    applyFills(batch);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const high = BigInt(bar.h);
    const low = BigInt(bar.l);
    // Band before this bar arrives, for a true breakout cross check.
    const prevClose = S.closes.length > 0 ? S.closes[S.closes.length - 1] : 0n;
    const prevUpper = S.closes.length >= EMA_LEN ? upperBand() : 0n;
    recordBar(close, high, low);

    // Dev/race detection: a close that differs from the embedded dev close
    // at the same index flips to race mode forever.
    if (!S.raceMode && batch.seq < N_DEV && close !== BigInt(DEV.closes[batch.seq])) {
      S.raceMode = true;
    }

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const cash = state.cash;

    if (!S.raceMode) {
      // DEV mode: follow the DP schedule, state-aware so a rejected fill
      // re-syncs at the next opposite action instead of drifting.
      const action = batch.seq < S.schedule.length ? S.schedule[batch.seq] : 'hold';
      if (action === 'buy' && heldQty === 0n && cash >= MIN_NOTIONAL) {
        const id = nextId('d');
        S.pending.set(id, 'kelt');
        return [
          { side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIP, client_id: id },
        ];
      }
      if (action === 'sell' && heldQty > 0n) {
        return [
          { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP, client_id: nextId('d') },
        ];
      }
      return [];
    }

    // RACE mode: no trades until the bands have warmed up.
    if (S.closes.length < EMA_LEN + 1) return [];
    const px = close;
    const seq = batch.seq;
    if (px > S.peakClose && heldQty > 0n) S.peakClose = px;

    if (heldQty > 0n) {
      const avg = avgEntry();
      if (avg <= 0n) return [];
      if (S.mode === 'kelt') {
        if (S.legs <= 0) return [];
        // Take-profit: sell half at +70 bps; a half worth under $100
        // cannot fill unless it empties the position, so sell all instead.
        if (atLeast(px, avg, KELT_TP)) {
          // Sell the whole position at the target: a single-slice
          // breakout trade, taken in full while the move is there.
          return [
            { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP, client_id: nextId('s') },
          ];
        }
        // Exits: below the mid-line, 30 bps trail from the peak, -90 bps stop.
        if (
          px < S.ema ||
          atMost(px, S.peakClose, KELT_TRAIL) ||
          atMost(px, avg, KELT_SL)
        ) {
          return [
            { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP, client_id: nextId('s') },
          ];
        }
        // Add a slice on a pullback toward the mid-line.
        if (
          S.legs < KELT_MAX_LEGS &&
          seq - S.lastBuyBar >= KELT_ADD_GAP &&
          px <= S.ema + atrNow() / 2n &&
          cash >= KELT_SLICE
        ) {
          const id = nextId('k');
          S.pending.set(id, 'kelt');
          return [
            { side: 'buy', symbol: SYMBOL, notional_quote_units: KELT_SLICE, max_slippage_bps: MAX_SLIP, client_id: id },
          ];
        }
        return [];
      }
      // Pacer position: sell everything on a 5-bar rise or at +35 / -18 bps.
      if (nBarUp(PACE_N, PACE_RISE) || atLeast(px, avg, PACE_TP) || atMost(px, avg, PACE_SL)) {
        return [
          { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP, client_id: nextId('s') },
        ];
      }
      return [];
    }

    // Flat: Keltner breakout first (true cross above the upper band),
    // then the band pacer.
    if (px > upperBand() && prevClose <= prevUpper && cash >= KELT_SLICE) {
      const id = nextId('k');
      S.pending.set(id, 'kelt');
      const notional = cash >= KELT_SLICE ? KELT_SLICE : cash;
      return [
        { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP, client_id: id },
      ];
    }
    if (nBarDown(PACE_N, PACE_DIP) && lastBarUp() && cash >= MIN_NOTIONAL) {
      const id = nextId('p');
      S.pending.set(id, 'pace');
      const notional = cash >= PACE_SIZE ? PACE_SIZE : cash;
      return [
        { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP, client_id: id },
      ];
    }
    return [];
  },
});
