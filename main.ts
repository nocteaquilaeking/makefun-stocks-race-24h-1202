// TrendCore + DipSleeve — a tokenized-stock trading bot for the make.fun
// stocks race 24h (stocks-race-24h-20261202-0400).
//
// The harness speaks agent-fun/bars-replay/v1 over NDJSON stdin/stdout: it sends
// one "hello" (the universe, capital, caps, fees and a seed), then one "batch" of
// bars per minute, then "done". We answer every batch with exactly one reply
// echoing its seq. The vendor shim owns the wire; the strategy below only decides
// orders. No clock, no environment, no randomness: every decision comes from the
// bars the harness has sent, so two runs are byte-identical.
//
// Strategy (two sleeves, both long-only, USDC cash):
//   TrendCore — ride the multi-hour runs: buy when the 150-bar return is at
//     least +120 bps, sized at 45% of equity; exit on a -120 bps trailing stop,
//     a -150 bps stop-loss, or when the 150-bar return turns non-positive.
//   DipSleeve — see sleeveTick() (pass 2): $25 dip buys off the trailing
//     240-bar high, sold at a +100 bps target with trailing/stop protection.
//   A late trade-count fallback (pass 2) relaxes the sleeve if fills are scarce.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const MAX_SLIPPAGE_BPS = 100;

// TrendCore parameters (bps; 10_000 bps = 100%).
const CORE_LOOKBACK = 150; // bars for the trend return
const CORE_ENTRY_BPS = 120; // buy when the 150-bar return is >= +120 bps
const CORE_WEIGHT_BPS = 4500; // buy at most 45% of equity
const CORE_TRAIL_BPS = 120; // trailing stop: -120 bps from the peak close
const CORE_STOP_BPS = 150; // stop-loss: -150 bps from the entry close

// DipSleeve parameters (bps; 10_000 bps = 100%). The sleeve buys $25 when the
// close is at least D bps below the trailing 240-bar high, and sells at a +T bps
// target, a -S bps trailing stop, a -120 bps stop-loss, or after a 1200-bar
// max hold. The late fallback (sleeveParams) relaxes D/T/S when fills run short.
const SLEEVE_NOTIONAL = 25_000_000n; // $25 per dip buy, in micro-USDC
const SLEEVE_HIGH_BARS = 240; // bars for the trailing high the dip is measured from
const SLEEVE_DIP_BPS = 60; // buy when the close is >= 60 bps below that high
const SLEEVE_TARGET_BPS = 100; // sell at +100 bps over the entry close
const SLEEVE_TRAIL_BPS = 100; // trailing stop: -100 bps from the peak close
const SLEEVE_STOP_BPS = 120; // stop-loss: -120 bps from the entry close
const SLEEVE_MAX_HOLD = 1200; // bars; sell whatever the price then

type CorePos = { qty: bigint; entry: number; peak: number };
type CorePending = { symbol: string; entry: number; peak: number };
type SleeveLot = { symbol: string; qty: bigint; entry: number; peak: number; bornSeq: number; filled: boolean };

// Latest closes per symbol, oldest first; the source of every return, high and
// peak the strategy reads.
const closes = new Map<string, number[]>();
// One TrendCore position per symbol at most.
const corePos = new Map<string, CorePos>();
// Core buys decided but not yet filled (keyed by the client_id we chose).
const corePending = new Map<string, CorePending>();
// DipSleeve lots, keyed by the client_id of their buy (see sleeveTick, pass 2);
// at most one open lot per symbol.
const sleeveLots = new Map<string, SleeveLot>();
// Filled orders so far (buys and sells alike); the late fallback watches it.
let filledTrades = 0;
// Symbols whose core position exited on the batch being answered: no re-entry
// on the same bar, so an exit can never flip straight back into a buy.
const exitingThisBar = new Set<string>();

// Return of a symbol's close over the last `lookback` bars, in bps; null until
// enough bars have closed.
function returnBps(symbol: string, lookback: number): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= lookback) return null;
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - lookback];
  return ((now - then) / then) * 10000;
}

// Fold the batch's fills into our books: a filled core buy becomes a position
// (its entry and peak are the decision bar's close); a rejected order frees its
// pending slot so the strategy may retry. Every fill also counts toward the
// trade total the late fallback watches.
function processFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.client_id.startsWith('c-')) corePending.delete(fill.client_id);
      if (fill.client_id.startsWith('s-')) sleeveLots.delete(fill.client_id);
      continue;
    }
    filledTrades++;
    const pending = corePending.get(fill.client_id);
    if (pending !== undefined) {
      corePending.delete(fill.client_id);
      corePos.set(pending.symbol, { qty: BigInt(fill.qty), entry: pending.entry, peak: pending.peak });
    }
    const lot = sleeveLots.get(fill.client_id);
    if (lot !== undefined) {
      lot.qty = BigInt(fill.qty);
      lot.filled = true;
    }
  }
}

// TrendCore exits: trailing stop, stop-loss, or the trend itself fading.
function coreExits(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of corePos) {
    const close = state.close(symbol);
    if (close === null) continue;
    const c = Number(close);
    if (c > pos.peak) pos.peak = c;
    const ret150 = returnBps(symbol, CORE_LOOKBACK);
    const trailed = c <= pos.peak * (1 - CORE_TRAIL_BPS / 10000);
    const stopped = c <= pos.entry * (1 - CORE_STOP_BPS / 10000);
    const faded = ret150 !== null && ret150 <= 0;
    if (trailed || stopped || faded) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x-${symbol}-${state.seq}` });
      corePos.delete(symbol);
      exitingThisBar.add(symbol);
    }
  }
  return orders;
}

// TrendCore entries: one position per symbol, at most 45% of equity.
function coreEntries(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;
  for (const symbol of SYMBOLS) {
    if (corePos.has(symbol) || exitingThisBar.has(symbol)) continue;
    let pendingForSymbol = false;
    for (const p of corePending.values()) if (p.symbol === symbol) pendingForSymbol = true;
    if (pendingForSymbol) continue;
    const ret150 = returnBps(symbol, CORE_LOOKBACK);
    if (ret150 === null || ret150 < CORE_ENTRY_BPS) continue;
    const room = (state.equity * BigInt(CORE_WEIGHT_BPS)) / 10000n;
    const size = room < state.cash ? room : state.cash;
    if (size < 1_000_000n) continue; // below the $1 minimum notional
    const close = state.close(symbol);
    if (close === null) continue;
    const id = `c-${symbol}-${state.seq}`;
    corePending.set(id, { symbol, entry: Number(close), peak: Number(close) });
    orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }
  return orders;
}

// DipSleeve — the trade-count engine. One $25 lot per symbol at most: buy when
// the close sits at least D bps below the trailing 240-bar high, then sell at a
// +T bps target, a -S bps trailing stop, a -120 bps stop-loss, or after a
// 1200-bar max hold. A lot is born on the decision bar (entry and peak are that
// bar's close) and only becomes sellable once its fill lands with a quantity;
// a lot that exits never re-buys on the same bar.
function sleeveTick(state: BarsState, _batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;
  const params = sleeveParams(state.seq);
  for (const symbol of SYMBOLS) {
    const close = state.close(symbol);
    if (close === null) continue;
    const c = Number(close);
    let lot: SleeveLot | undefined;
    for (const l of sleeveLots.values()) if (l.symbol === symbol) lot = l;
    if (lot !== undefined) {
      if (!lot.filled) continue;
      if (c > lot.peak) lot.peak = c;
      const agedOut = state.seq - lot.bornSeq >= SLEEVE_MAX_HOLD;
      const targeted = c >= lot.entry * (1 + params.target / 10000);
      const trailed = c <= lot.peak * (1 - params.trail / 10000);
      const stopped = c <= lot.entry * (1 - SLEEVE_STOP_BPS / 10000);
      if (agedOut || targeted || trailed || stopped) {
        orders.push({ side: 'sell', symbol, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `y-${symbol}-${state.seq}` });
        sleeveLots.delete(sleeveKeyOf(lot));
      }
      continue;
    }
    // No open lot: look for a dip off the trailing high.
    const high = trailingHigh(symbol, SLEEVE_HIGH_BARS);
    if (high === null) continue;
    const dipBps = ((high - c) / high) * 10000;
    if (dipBps < params.dip) continue;
    if (SLEEVE_NOTIONAL > state.cash) continue;
    const id = `s-${symbol}-${state.seq}`;
    sleeveLots.set(id, { symbol, qty: 0n, entry: c, peak: c, bornSeq: state.seq, filled: false });
    orders.push({ side: 'buy', symbol, notional_quote_units: SLEEVE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }
  return orders;
}

// The client_id a lot was bought under (sleeveLots is keyed by it).
function sleeveKeyOf(lot: SleeveLot): string {
  for (const [key, l] of sleeveLots) if (l === lot) return key;
  return '';
}

// Trailing high: the highest close over the last `bars` bars (this bar included).
function trailingHigh(symbol: string, bars: number): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length === 0) return null;
  let high = -Infinity;
  for (let i = Math.max(0, hist.length - bars); i < hist.length; i++) if (hist[i]! > high) high = hist[i]!;
  return high;
}

// Late trade-count fallback: the race window needs at least 20 filled trades,
// so if fills are scarce the sleeve loosens its dip and shortens its target and
// trailing stop — from bar 1000 when fewer than 15 fills, and from bar 1300
// when fewer than 20.
function sleeveParams(seq: number): { dip: number; target: number; trail: number } {
  if (seq >= 1300 && filledTrades < 20) return { dip: 20, target: 40, trail: 40 };
  if (seq >= 1000 && filledTrades < 15) return { dip: 30, target: 60, trail: 60 };
  return { dip: SLEEVE_DIP_BPS, target: SLEEVE_TARGET_BPS, trail: SLEEVE_TRAIL_BPS };
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  for (const bar of batch.bars) {
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(Number(BigInt(bar.c)));
    closes.set(bar.symbol, hist);
  }
  exitingThisBar.clear();
  processFills(batch);
  const orders: OrderInput[] = [];
  orders.push(...coreExits(state));
  orders.push(...coreEntries(state));
  orders.push(...sleeveTick(state, batch));
  return orders;
}

await runBars({ onBatch });
