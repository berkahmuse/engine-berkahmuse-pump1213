// Dip-buy mean reversion paper bot for the pumpfun-replay harness.
//
// Idea, in one breath: most pump.fun curves spike and bleed out, but a
// subset retraces into a still-living curve and bounces once more. This
// bot waits for that second shape only -- a coin that already attracted
// real demand, fell well off its peak, started turning up again, and is
// still taking in fresh SOL -- then risks a small fixed clip with fast,
// mechanical exits. Fees (~1.25% per side plus a fixed tx fee) are the
// main opponent, so clips stay small and stops stay tight.
//
// Everything is a pure function of the batches seen so far, in batch
// order: no clock, no environment, no randomness. Two runs over the
// same replay therefore emit byte-identical order logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- sizing -------------------------------------------------------------
const CLIP_LAMPORTS = 15_000_000n; // 0.015 SOL per entry
const MIN_CLIP_LAMPORTS = 12_000_000n; // 0.012 SOL; below this, skip
const WIDE_SLIPPAGE_BPS = 10_000; // never let latency price moves veto a fill

// ---- entry gates ---------------------------------------------------------
const MIN_TRADES_SEEN = 30; // the coin must already have a real tape
const MIN_REAL_RESERVES = (LAMPORTS_PER_SOL * 5n) / 2n; // 2.5 SOL in curve
const RETRACE_FLOOR = 0.38; // spot must be at most 72% of peak ...
const RETRACE_CEIL = 0.72; // ... and at least 38% of it (not a corpse)
const MIN_BOUNCE_OFF_LOW = 0.07; // already turning up off the recent low
const MIN_BUYER_SHARE = 0.5; // buyers at least half of the recent tape
const MAX_RECENT_RANGE = 0.35; // recent high/low spread cap (not chaos)
const INFLOW_LOOKBACK_TRADES = 30; // reserves compared this many trades back
const MIN_INFLOW_RATIO = 1.15; // real reserves up >=15% over that span
const RECENT_TAPE = 20; // trades in the "recent" window
const COOLDOWN_SLOTS = 25_000; // one visit per mint per this many slots
const DROUGHT_SLOTS = 60_000; // entry drought that loosens the gates

// ---- exit rules (gain measured on the gross spot mark, see markValue) ---
const TAKE_PROFIT = 0.18;
const STOP_LOSS = -0.04;
const BREAKEVEN_ARM = 0.06; // once up this much ...
const BREAKEVEN_EXIT = 0.01; // ... leave if it slips back to here
const TRAIL_ARM = 0.1; // once up this much, trail the peak gain ...
const TRAIL_GIVEBACK = 0.05; // ... and leave after giving this much back
const TIME_STOP_SLOTS = 2_000;
const RESERVE_COLLAPSE = (LAMPORTS_PER_SOL * 3n) / 2n; // 1.5 SOL

interface TapeSample {
  price: number;
  isBuy: boolean;
  realReserves: bigint;
}

interface CoinWatch {
  peakPrice: number;
  tape: TapeSample[]; // oldest first, capped
  cooldownUntilSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  peakGain: number;
  sellSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
let lastEntrySlot = -1;
let firstSlot = -1;

/** Spot price in SOL per token from virtual reserves; 0 when unknown. */
function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return 0;
  // Scale before dividing so the float keeps plenty of precision.
  return Number((virtualQuote * 1_000_000_000_000n) / virtualToken) / 1e12;
}

function watchFor(mint: string): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = { peakPrice: 0, tape: [], cooldownUntilSlot: -1 };
    watch.set(mint, w);
  }
  return w;
}

/**
 * Mark-to-market value of `tokens` at the curve's spot price, in
 * lamports. Exit thresholds are quoted against this gross mark; the
 * curve fee on the eventual sell is a known, roughly constant drag
 * that the tight stop and breakeven lock already budget for. Marking
 * net of fees instead would fire the stop on noise right after entry,
 * before the bounce has a chance to develop.
 */
function markValue(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
): bigint {
  if (tokens <= 0n || virtualQuote <= 0n || virtualToken <= 0n) return 0n;
  return (tokens * virtualQuote) / virtualToken;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) {
      firstSlot = batch.slot;
      lastEntrySlot = batch.slot;
    }
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's trades into the per-coin watch records. Events
    // arrive in chain order; the curve state in `state` already holds
    // the post-batch reserves, so per-trade prices come from the events
    // themselves.
    const tradedThisBatch: string[] = [];
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const price = spotPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price <= 0) continue;
      const w = watchFor(e.mint);
      if (price > w.peakPrice) w.peakPrice = price;
      w.tape.push({ price, isBuy: e.is_buy, realReserves: BigInt(e.real_quote_reserves) });
      if (w.tape.length > 64) w.tape.splice(0, w.tape.length - 64);
      if (!seenThisBatch.has(e.mint)) {
        seenThisBatch.add(e.mint);
        tradedThisBatch.push(e.mint);
      }
    }

    // Register freshly filled buys so exits know their entry slot, and
    // drop bookkeeping for positions that are gone.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && !openTrades.has(f.mint)) {
        openTrades.set(f.mint, { entrySlot: batch.slot, peakGain: 0, sellSent: false });
      }
      // A sell that failed or was rejected leaves the position open:
      // clear the sent flag so the exit rules can fire again next batch
      // instead of stranding the position until the replay flattens it.
      if (f.side === 'sell' && f.status !== 'filled') {
        const trade = openTrades.get(f.mint);
        if (trade !== undefined) trade.sellSent = false;
      }
    }
    for (const mint of [...openTrades.keys()]) {
      if (!state.positions.has(mint)) {
        openTrades.delete(mint);
        const w = watch.get(mint);
        if (w !== undefined) w.cooldownUntilSlot = batch.slot + COOLDOWN_SLOTS;
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let trade = openTrades.get(mint);
      if (trade === undefined) {
        trade = { entrySlot: batch.slot, peakGain: 0, sellSent: false };
        openTrades.set(mint, trade);
      }
      if (trade.sellSent) continue;
      // A sell already in flight for this mint: wait for its fill.
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      }
      if (sellPending) continue;

      const value = markValue(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const gain =
        holding.cost_lamports > 0n
          ? Number(value) / Number(holding.cost_lamports) - 1
          : 0;
      if (gain > trade.peakGain) trade.peakGain = gain;

      const heldSlots = batch.slot - trade.entrySlot;
      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (trade.peakGain >= BREAKEVEN_ARM && gain <= BREAKEVEN_EXIT) ||
        (trade.peakGain >= TRAIL_ARM && gain <= trade.peakGain - TRAIL_GIVEBACK) ||
        heldSlots >= TIME_STOP_SLOTS ||
        curve.real_quote_reserves < RESERVE_COLLAPSE;
      if (!shouldExit) continue;

      trade.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: WIDE_SLIPPAGE_BPS,
      });
    }

    // ---- entries -------------------------------------------------------
    const drought = batch.slot - lastEntrySlot >= DROUGHT_SLOTS;
    let freeCash = state.freeCashLamports();
    let freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();

    for (const mint of tradedThisBatch) {
      if (orders.length >= maxOrders || freeSlots <= 0) break;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const w = watch.get(mint);
      if (curve === undefined || w === undefined || curve.complete) continue;
      if (batch.slot < w.cooldownUntilSlot) continue;
      // A buy already in flight for this mint counts as committed.
      let buyPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
      }
      if (buyPending) continue;

      const minTrades = drought ? 15 : MIN_TRADES_SEEN;
      const minReserves = drought ? RESERVE_COLLAPSE : MIN_REAL_RESERVES;
      if (curve.trades < minTrades) continue;
      if (curve.real_quote_reserves < minReserves) continue;

      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || w.peakPrice <= 0) continue;
      const ofPeak = price / w.peakPrice;
      const floor = drought ? 0.3 : RETRACE_FLOOR;
      const ceil = drought ? 0.85 : RETRACE_CEIL;
      if (ofPeak < floor || ofPeak > ceil) continue;

      const recent = w.tape.slice(-RECENT_TAPE);
      if (recent.length < 8) continue;
      let low = Infinity;
      let high = 0;
      let buys = 0;
      for (const s of recent) {
        if (s.price < low) low = s.price;
        if (s.price > high) high = s.price;
        if (s.isBuy) buys += 1;
      }
      const minBounce = drought ? 0.03 : MIN_BOUNCE_OFF_LOW;
      if (low <= 0 || price < low * (1 + minBounce)) continue;
      if (buys / recent.length < MIN_BUYER_SHARE) continue;
      if (high > low * (1 + MAX_RECENT_RANGE)) continue;

      // Fresh money: real reserves versus INFLOW_LOOKBACK_TRADES ago.
      const backIndex = w.tape.length - 1 - INFLOW_LOOKBACK_TRADES;
      if (backIndex < 0) continue;
      const reservesThen = w.tape[backIndex].realReserves;
      const minInflow = drought ? 1.0 : MIN_INFLOW_RATIO;
      if (reservesThen <= 0n) continue;
      if (Number(curve.real_quote_reserves) < Number(reservesThen) * minInflow) continue;

      const cap = state.maxBuyLamports(mint);
      const amount = cap < CLIP_LAMPORTS ? cap : CLIP_LAMPORTS;
      if (amount < MIN_CLIP_LAMPORTS) continue;
      if (freeCash < amount + txFee) continue;

      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: WIDE_SLIPPAGE_BPS,
      });
      freeCash -= amount + txFee;
      freeSlots -= 1;
      lastEntrySlot = batch.slot;
    }

    return orders;
  },
});
