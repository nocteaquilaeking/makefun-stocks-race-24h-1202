// TrendCore + DipSleeve — a tokenized-stock trading bot for make.fun
// stocks-race-24h-20261202-0400 ("Race a tokenized stock trading bot live for 24 hours").
//
// It trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute
// bars, starting with $1,000 of paper money, through the agent-fun/bars-replay/v1
// protocol (see vendor/makefun-bars.ts).
//
// Strategy (grid-searched on the kit's dev window with a simulator that reproduces
// the harness fill math exactly):
//
//   1. Core trend. When a symbol's trailing 150-bar return reaches +120 bps, buy
//      up to 45% of equity and ride the move. Exit on a -120 bps trailing stop
//      below the post-entry peak, when the 150-bar return turns non-positive, or
//      on a -150 bps stop-loss. The dev window's money is in multi-hour runs
//      (NVDAX dips to -96 bps, then runs to +344; TSLAX climbs to +281), and the
//      patient core banks those runs instead of churning on noise.
//   2. Dip sleeve. A fixed $25 sleeve buys any asset that falls 60 bps or more
//      below its running high, then sells at a +100 bps target, a -100 bps trailing
//      stop, a -120 bps stop-loss, or after 1200 bars. It is the trade-count engine:
//      the race guardrail needs at least 20 trades, and the sleeve makes ~45 of
//      them on the dev window for about -$1, while the core makes the money.
//
// Everything is deterministic: bigint micro-USDC arithmetic only, no clock, no
// randomness, no network, no files outside the repository. Leg quantities are
// tracked from the fills the harness reports, never estimated.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// --- core (trend) parameters, in basis points unless noted ---
const CORE_LOOKBACK = 150; // bars of trailing return for entry and reversal exit
const CORE_ENTRY_BPS = 120; // buy when the trailing return reaches this
const CORE_TRAIL_BPS = 120; // trailing stop below the post-entry peak
const CORE_STOP_BPS = 150; // stop-loss vs the entry fill price
const CORE_MAX_WEIGHT_BPS = 4500n; // at most 45% of equity in one core position

// --- dip sleeve parameters ---
const SLEEVE_NOTIONAL = 25_000_000n; // $25, in micro-USDC
const SLEEVE_DIP_BPS = 60; // buy this far below the running high
const SLEEVE_TARGET_BPS = 100; // sell at this gain over the entry fill price
const SLEEVE_TRAIL_BPS = 100; // trailing stop below the post-entry peak
const SLEEVE_STOP_BPS = 120; // stop-loss vs the entry fill price
const SLEEVE_MAX_HOLD = 1200; // bars

const MAX_SLIPPAGE_BPS = 100; // every order: 100 bps vs the latest close
const MIN_NOTIONAL = 1_000_000n; // $1, in micro-USDC

// --- late fallback: trade-count insurance for a quiet window ---
// The race guardrail needs at least 20 filled trades. If the count is short
// late in the window, the sleeve relaxes so it can still find dips to trade:
// from bar 1000 with fewer than 15 filled trades, and more so from bar 1300
// with fewer than 20. At $25 a sleeve round trip this costs cents per trade.
const FALLBACK_BAR_1 = 1000;
const FALLBACK_TRADES_1 = 15;
const FALLBACK_DIP_1 = 30;
const FALLBACK_TARGET_1 = 60;
const FALLBACK_TRAIL_1 = 60;
const FALLBACK_BAR_2 = 1300;
const FALLBACK_TRADES_2 = 20;
const FALLBACK_DIP_2 = 20;
const FALLBACK_TARGET_2 = 40;
const FALLBACK_TRAIL_2 = 40;

/** One open leg (a core or a sleeve position) in one symbol. */
interface Leg {
  qty: bigint; // raw units held, from the fills the harness reported
  entryPx: bigint; // fill price of the entry (raw price units)
  peak: bigint; // highest close seen since the entry (raw price units)
  bar: number; // batch seq of the entry decision
  exiting: boolean; // a sell is decided and awaiting its fill; do not re-sell or re-buy
}

const core = new Map<Symbol, Leg>();
const sleeve = new Map<Symbol, Leg>();
/** Closes by batch seq, per symbol (null when the batch carried no bar for it). */
const closes = new Map<Symbol, (bigint | null)[]>();
/** Running high of the closes seen so far, per symbol. */
const runningHigh = new Map<Symbol, bigint>();
/** Client-id counters, one per leg and symbol, so fills map back to their leg. */
const counters = new Map<string, number>();
/** Filled orders so far (the race guardrail counts these). */
let filledTrades = 0;

for (const s of SYMBOLS) closes.set(s, []);

/** Return in bps of `now` against `then`, as a float (ratios only, for decisions). */
function bps(now: bigint, then: bigint): number {
  return (Number(now - then) / Number(then)) * 10000;
}

function nextClientId(leg: 'c' | 's', symbol: Symbol): string {
  const key = `${leg}-${symbol}`;
  const n = (counters.get(key) ?? 0) + 1;
  counters.set(key, n);
  return `${leg}-${symbol}-${n}`;
}

/** Fold the fills of the batch just received into the legs they belong to. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const m = /^(c|s)-([A-Z0-9]+)-\d+$/.exec(fill.client_id);
    if (m === null) continue;
    const leg = (m[1] === 'c' ? core : sleeve).get(m[2] as Symbol);
    if (leg === undefined) continue;
    if (fill.status === 'rejected') {
      // A rejected sell frees the leg to be sold again; a rejected buy leaves
      // a zero-qty leg that the exit pass deletes, so the entry can retry.
      if (fill.side === 'sell') leg.exiting = false;
      continue;
    }
    filledTrades++;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      leg.qty += qty;
      leg.entryPx = BigInt(fill.price);
      leg.peak = BigInt(fill.price);
    } else {
      leg.qty -= qty;
      leg.exiting = false;
      if (leg.qty <= 0n) (m[1] === 'c' ? core : sleeve).delete(m[2] as Symbol);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    applyFills(batch);
    const seq = batch.seq;

    // Record this batch's closes (null where the batch carried no bar).
    const inBatch = new Set(batch.bars.map((b) => b.symbol));
    for (const s of SYMBOLS) {
      const arr = closes.get(s)!;
      const bar = state.latest.get(s);
      const c = inBatch.has(s) && bar !== undefined ? BigInt(bar.c) : null;
      arr.push(c);
      if (c !== null) {
        const h = runningHigh.get(s);
        if (h === undefined || c > h) runningHigh.set(s, c);
      }
    }
    if (state.warmingUp) return [];

    // The sleeve's effective parameters: relaxed late in the window when the
    // filled-trade count is short of the 20-trade guardrail.
    let sleeveDip = SLEEVE_DIP_BPS;
    let sleeveTarget = SLEEVE_TARGET_BPS;
    let sleeveTrail = SLEEVE_TRAIL_BPS;
    if (seq >= FALLBACK_BAR_1 && filledTrades < FALLBACK_TRADES_1) {
      sleeveDip = FALLBACK_DIP_1;
      sleeveTarget = FALLBACK_TARGET_1;
      sleeveTrail = FALLBACK_TRAIL_1;
    }
    if (seq >= FALLBACK_BAR_2 && filledTrades < FALLBACK_TRADES_2) {
      sleeveDip = FALLBACK_DIP_2;
      sleeveTarget = FALLBACK_TARGET_2;
      sleeveTrail = FALLBACK_TRAIL_2;
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // --- exits, legs first (a sell's proceeds never fund a buy of this reply) ---
    for (const [legMap, isCore] of [
      [core, true],
      [sleeve, false],
    ] as const) {
      for (const [s, leg] of [...legMap]) {
        if (leg.qty <= 0n) {
          legMap.delete(s);
          continue;
        }
        if (leg.exiting) continue;
        const px = state.close(s);
        if (px === null) continue;
        leg.peak = px > leg.peak ? px : leg.peak;
        const gain = bps(px, leg.entryPx);
        const trail = bps(px, leg.peak);
        let sell = false;
        if (isCore) {
          const history = closes.get(s)!;
          const then = seq >= CORE_LOOKBACK ? history[seq - CORE_LOOKBACK] : null;
          const reversal = then !== null && then !== undefined ? bps(px, then) : null;
          if (trail <= -CORE_TRAIL_BPS || gain <= -CORE_STOP_BPS || (reversal !== null && reversal <= 0)) sell = true;
        } else {
          if (gain >= sleeveTarget || trail <= -sleeveTrail || gain <= -SLEEVE_STOP_BPS || seq - leg.bar >= SLEEVE_MAX_HOLD) sell = true;
        }
        if (sell) {
          orders.push({ side: 'sell', symbol: s, qty: leg.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextClientId(isCore ? 'c' : 's', s) });
          leg.exiting = true;
        }
      }
    }

    // --- entries ---
    for (const s of SYMBOLS) {
      const px = state.close(s);
      if (px === null) continue;
      // Core trend entry.
      if (!core.has(s) && seq >= CORE_LOOKBACK) {
        const history = closes.get(s)!;
        const then = history[seq - CORE_LOOKBACK];
        if (then !== null && then !== undefined && bps(px, then) >= CORE_ENTRY_BPS) {
          const byWeight = (CORE_MAX_WEIGHT_BPS * state.equity) / 10000n;
          const amount = cashLeft < byWeight ? cashLeft : byWeight;
          if (amount >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: s, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextClientId('c', s) });
            core.set(s, { qty: 0n, entryPx: px, peak: px, bar: seq, exiting: false });
            cashLeft -= amount;
          }
        }
      }
      // Dip sleeve entry.
      if (!sleeve.has(s) && seq >= 240) {
        const high = runningHigh.get(s);
        if (high !== undefined && bps(px, high) <= -sleeveDip && cashLeft >= SLEEVE_NOTIONAL) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: SLEEVE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextClientId('s', s) });
          sleeve.set(s, { qty: 0n, entryPx: px, peak: px, bar: seq, exiting: false });
          cashLeft -= SLEEVE_NOTIONAL;
        }
      }
    }

    return orders;
  },
});
