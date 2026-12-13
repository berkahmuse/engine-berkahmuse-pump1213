// Dip-buy mean reversion for the pumpfun-replay harness (agent-fun/replay/v2).
//
// Idea: most pump.fun coins spike, retrace hard, and either die quietly or
// bounce once more while flow is still alive. This bot only buys the second
// kind: a coin that already proved demand (many trades, real SOL in the
// curve), has fallen well below its own peak spot price, and is now bouncing
// off its recent low with buyers back in control of the tape and fresh SOL
// flowing into the curve (real reserves up at least 15% over the last thirty
// trades: dip-buyers with money, not just a price wiggle). It never chases
// a fresh launch and never averages down.
//
// The hello message fixes the caps (5 open positions, an order-size cap tied
// to each curve's real reserve) and the fee schedule. Every batch carries
// that slot's events; the orders we return for a batch fill a couple of slots
// later. Slippage caps are deliberately wide: a tight buy cap only fills
// the entries whose price fell during the latency (adverse selection), and
// a tight sell cap traps a stopped position in a falling curve. Exits are
// checked on every batch against the latest curve reserves.
//
// Fees are the real opponent: roughly 1.25% curve fee on each side plus a
// fixed transaction fee per order, so a round trip needs about a 2.7% price
// rise just to break even. Clips stay small, entries stay selective, and
// exits are quick: a take-profit, a very tight stop, a breakeven lock once
// the bounce is working, a trailing give-back rule and a time stop. A mint
// is not revisited for a long cooldown, which spreads trades across many
// distinct coins for the guardrail. Only a long entry drought loosens the
// filters, as insurance for a quiet final window.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy knobs -------------------------------------------------------
const CLIP_LAMPORTS = 15_000_000n; // 0.015 SOL per entry; graded sweep 2026-12-13: 0.05/0.03/0.02/0.015 -> smaller clips pay far less curve impact+fees per round trip
const MAX_TAPE_RANGE = 0.35; // recent tape high/low-1: skip chaotic tapes
const MIN_CLIP_LAMPORTS = 12_000_000n; // skip if the size cap forces less (still above the 0.01 SOL guardrail buy bar)
const MIN_TRADES = 30; // proven demand before a dip counts
const MIN_REAL_SOL = 2.5; // real reserves: liquidity to get back out
const INFLOW = 1.15; // real reserves vs 30 trades ago: fresh money arriving
const INFLOW_LAG = 30;
const MAX_REAL_SOL = 70; // near graduation the curve dynamics change
const DIP_LOW = 0.38; // price / peak band for a qualifying retrace
const DIP_HIGH = 0.72;
const BOUNCE = 1.07; // price must be 7% above the recent low
const BUY_SHARE = 0.5; // buyers in control of the recent tape
const TAPE = 16; // trades in the recent-tape window
const ACTIVE_TRADES = 8; // trades needed inside the activity window
const ACTIVE_SLOTS = 900; // ~6 minutes of slots
const TAKE_PROFIT = 1.18;
const STOP_LOSS = 0.96; // tight: a dip that keeps dipping is not bouncing
const BE_ARM = 1.06; // once up 6%, the trade may not become a loser
const BE_FLOOR = 1.01; // ...leave at +1%, roughly the fee line
const TRAIL_ARM = 1.10; // once up 10%, protect the trade
const TRAIL_FLOOR = 1.03; // ...and leave if it falls back to +3%
const REENTRY_COOLDOWN_SLOTS = 25_000; // a mint may be revisited much later
const TIME_STOP_SLOTS = 2000; // ~10 minutes, then rotate the slot
const RESERVE_FLOOR_SOL = 1.5; // liquidity vanishing: leave now
const BUY_SLIPPAGE_BPS = 2500; // wide: a tight cap only fills the buys that fell
const SELL_SLIPPAGE_BPS = 10000; // a stop means stop: exit at any price
const PACE_SLOTS = 9000; // governor window, about one hour
const PACE_ENTRIES = 3; // target entries per governor window

interface Tape {
  trades: number;
  peak: number;
  prices: number[]; // last TAPE spot prices, oldest first
  buys: boolean[]; // matching is_buy flags
  slots: number[]; // matching trade slots
  reals: number[]; // last INFLOW_LAG+1 real-reserve readings, in SOL
  lastSlot: number;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  best: number; // best price ratio seen since entry
  selling: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const attempted = new Map<string, number>(); // mint -> slot of its last entry
let firstSlot = -1;
let entriesSent = 0;
let lastEntrySlot = -1;

function spot(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) { firstSlot = batch.slot; lastEntrySlot = batch.slot; }
    const orders: OrderInput[] = [];

    // Fold this batch's trades into per-mint tape state.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const price = spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let tape = tapes.get(e.mint);
      if (tape === undefined) {
        tape = { trades: 0, peak: 0, prices: [], buys: [], slots: [], reals: [], lastSlot: e.slot };
        tapes.set(e.mint, tape);
      }
      tape.trades += 1;
      if (price > tape.peak) tape.peak = price;
      tape.prices.push(price);
      tape.buys.push(e.is_buy);
      tape.slots.push(e.slot);
      if (tape.prices.length > TAPE) {
        tape.prices.shift();
        tape.buys.shift();
        tape.slots.shift();
      }
      tape.reals.push(Number(BigInt(e.real_quote_reserves)) / 1e9);
      if (tape.reals.length > INFLOW_LAG + 1) tape.reals.shift();
      tape.lastSlot = e.slot;
      touched.add(e.mint);
    }

    // Drop stale tape state so memory stays bounded on long replays.
    if (tapes.size > 4000) {
      for (const [mint, tape] of tapes) {
        if (batch.slot - tape.lastSlot > 60_000 && !held.has(mint)) tapes.delete(mint);
      }
    }

    // Exits first: free position slots before considering new entries.
    for (const [mint, pos] of held) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        // Fill never landed (rejected/failed) or the curve completed.
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!pendingBuy) held.delete(mint);
        continue;
      }
      if (pos.selling) {
        const pendingSell = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
        if (pendingSell) continue;
        pos.selling = false; // sell was rejected/failed: decide again below
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || pos.entryPrice <= 0) continue;
      const ratio = price / pos.entryPrice;
      if (ratio > pos.best) pos.best = ratio;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const age = batch.slot - pos.entrySlot;
      const leave =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (pos.best >= BE_ARM && ratio <= BE_FLOOR) ||
        (pos.best >= TRAIL_ARM && ratio <= TRAIL_FLOOR) ||
        age >= TIME_STOP_SLOTS ||
        realSol < RESERVE_FLOOR_SOL;
      if (leave && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pos.selling = true;
      }
    }

    // Pace governor: how far ahead/behind the entry ration are we?
    const elapsed = Math.max(0, batch.slot - firstSlot);
    const paceTarget = (elapsed / PACE_SLOTS) * PACE_ENTRIES;
    // Only a long drought loosens the net (guardrail insurance for a quiet
    // final window); normal selectivity never changes with pace.
    const behind = batch.slot - lastEntrySlot > 25_000 && entriesSent < paceTarget;

    // Entries: only mints that traded in this batch can newly qualify.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const mint of touched) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const lastTry = attempted.get(mint);
      if (lastTry !== undefined && batch.slot - lastTry < REENTRY_COOLDOWN_SLOTS) continue;
      if (held.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;

      const price = tape.prices[tape.prices.length - 1];
      if (price <= 0 || tape.peak <= 0) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const dipRatio = price / tape.peak;
      const recentLow = Math.min(...tape.prices);
      const buyCount = tape.buys.filter(Boolean).length;
      const buyShare = tape.buys.length > 0 ? buyCount / tape.buys.length : 0;
      const active = tape.slots.filter((s) => batch.slot - s <= ACTIVE_SLOTS).length;

      // In a drought, loosen the net a little. The shape of the trade
      // never changes.
      const minTrades = behind ? 20 : MIN_TRADES;
      const minReal = behind ? 1.5 : MIN_REAL_SOL;
      const dipLow = behind ? 0.32 : DIP_LOW;
      const dipHigh = behind ? 0.8 : DIP_HIGH;
      const bounce = behind ? 1.03 : BOUNCE;
      const inflowNeed = behind ? 1.0 : INFLOW;

      if (tape.trades < minTrades) continue;
      if (realSol < minReal || realSol > MAX_REAL_SOL) continue;
      if (dipRatio < dipLow || dipRatio > dipHigh) continue;
      if (price < recentLow * bounce) continue;
      if (buyShare < BUY_SHARE) continue;
      if (active < ACTIVE_TRADES) continue;
      const tapeHigh = Math.max(...tape.prices);
      if (recentLow <= 0 || tapeHigh / recentLow - 1 > MAX_TAPE_RANGE) continue;
      const realThen = tape.reals[0];
      if (realThen === undefined || realSol < realThen * inflowNeed) continue;

      const cap = state.maxBuyLamports(mint);
      const amount = cap < CLIP_LAMPORTS ? cap : CLIP_LAMPORTS;
      if (amount < MIN_CLIP_LAMPORTS) continue;
      if (free < amount + tx) continue;

      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      attempted.set(mint, batch.slot);
      held.set(mint, { entryPrice: price, entrySlot: batch.slot, best: 1, selling: false });
      entriesSent += 1;
      lastEntrySlot = batch.slot;
      slotsFree -= 1;
      free -= amount + tx;
    }

    return orders;
  },
});
