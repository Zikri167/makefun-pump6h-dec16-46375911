// Paper-trading bot for a pump.fun style bonding-curve replay.
//
// Strategy outline, in plain terms:
//  - Watch every newly created coin. Remember how its birth slot looked:
//    how much real SOL the curve held when that slot ended, how many
//    distinct buyers showed up, whether anyone sold, and how much the
//    creator bought.
//  - A coin only becomes a main entry while it is still young and only
//    when the birth slot was clean (a solid but not excessive amount of
//    real SOL, a handful of buyers, no sells, a modest creator buy) and
//    the trailing flow since then shows broad, net-positive demand that
//    has not already rolled over far from its peak price.
//  - Main entries start tiny. Size is added ("pyramided") only as the
//    curve's real SOL reserve keeps climbing in steps, so exposure grows
//    into demonstrated strength and stays small on coins that stall.
//  - Exits are mechanical: cut losers, trail big winners, bail when the
//    real reserve collapses from its peak, and time out stale positions.
//  - Separately, small probe buys keep the round-trip count moving when
//    main entries are scarce; each probe is sold after a fixed age.
//  - Any single mint is entered at most once in the whole run.
//
// Everything is deterministic: decisions depend only on slots, events,
// fills and account state delivered by the harness.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SLIPPAGE_BPS = 10_000;
const MAX_ORDERS_PER_BATCH = 16;
const MIN_EQUITY_SOL = 5;

// ---------------------------------------------------------------- helpers

function sol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

function lamportsOf(amountSol: number): bigint {
  return BigInt(Math.floor(amountSol * LAMPORTS));
}

// ---------------------------------------------------------------- tracking

interface TradeTick {
  slot: number;
  user: string;
  isBuy: boolean;
  solAmount: number;
}

interface MintWatch {
  mint: string;
  firstSeenOrder: number;
  /** Slot of the CreateEvent, or null when first seen through a trade. */
  birthSlot: number | null;
  creator: string | null;
  /** True only when the create arrived before any trade on this mint. */
  createSeenFirst: boolean;
  /** Real SOL reserve at the end of the birth slot. */
  birthRealSol: number;
  birthBuyers: Set<string>;
  birthHadSell: boolean;
  birthCreatorBuySol: number;
  /** Recent trades, oldest first; used for trailing-window flow stats. */
  ticks: TradeTick[];
  peakPrice: number;
}

interface Held {
  mint: string;
  kind: 'main' | 'probe';
  /** Slot the first buy order for this position was sent. */
  firstBuySlot: number;
  /** Total SOL of buy orders we have sent for this mint. */
  sentBuySol: number;
  adds: number;
  lastAddRealSol: number;
  peakValueSol: number;
  peakRealSol: number;
  /** Whether the account has ever shown tokens for this mint. */
  seenInAccount: boolean;
}

const watches = new Map<string, MintWatch>();
const firstSeenOrder: string[] = [];
const held = new Map<string, Held>();
const enteredEver = new Set<string>();
const filledBuyMints = new Set<string>();
const roundTrippedMints = new Set<string>();
let firstSlotOfRun: number | null = null;
let lastPruneSlot = -1;

function watchFor(mint: string): MintWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      mint,
      firstSeenOrder: firstSeenOrder.length,
      birthSlot: null,
      creator: null,
      createSeenFirst: false,
      birthRealSol: 0,
      birthBuyers: new Set<string>(),
      birthHadSell: false,
      birthCreatorBuySol: 0,
      ticks: [],
      peakPrice: 0,
    };
    watches.set(mint, w);
    firstSeenOrder.push(mint);
  }
  return w;
}

function ingestEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const alreadyKnown = watches.has(event.mint);
      const w = watchFor(event.mint);
      if (!alreadyKnown) {
        w.createSeenFirst = true;
        w.birthSlot = event.slot;
        w.creator = event.creator;
      } else if (w.birthSlot === null) {
        // A trade reached us before the create: this mint stays
        // ineligible for main entries, but record the birth slot anyway.
        w.birthSlot = event.slot;
        w.creator = event.creator;
      }
      const vq = Number(BigInt(event.virtual_quote_reserves));
      const vt = Number(BigInt(event.virtual_token_reserves));
      if (vt > 0 && vq / vt > w.peakPrice) w.peakPrice = vq / vt;
    } else if (event.event === 'TradeEvent') {
      const w = watchFor(event.mint);
      const amountSol = sol(BigInt(event.quote_amount));
      w.ticks.push({ slot: event.slot, user: event.user, isBuy: event.is_buy, solAmount: amountSol });
      const vq = Number(BigInt(event.virtual_quote_reserves));
      const vt = Number(BigInt(event.virtual_token_reserves));
      if (vt > 0 && vq / vt > w.peakPrice) w.peakPrice = vq / vt;
      if (w.birthSlot !== null && event.slot === w.birthSlot) {
        w.birthRealSol = sol(BigInt(event.real_quote_reserves));
        if (event.is_buy) {
          w.birthBuyers.add(event.user);
          if (w.creator !== null && event.user === w.creator) {
            w.birthCreatorBuySol += amountSol;
          }
        } else {
          w.birthHadSell = true;
        }
      }
    } else {
      // CompleteEvent: nothing to record beyond first-seen order; the
      // shim's curve state already flags completion.
      watchFor(event.mint);
    }
  }
}

function ingestFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      if (sol(BigInt(fill.quote_lamports)) >= 0.01) filledBuyMints.add(fill.mint);
    } else if (filledBuyMints.has(fill.mint)) {
      roundTrippedMints.add(fill.mint);
    }
  }
}

// ---------------------------------------------------------------- valuation

/** SOL we would receive for selling `tokens` into the curve, after a fee haircut. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const dx = Number(tokens);
  if (vq <= 0 || vt <= 0 || dx <= 0) return 0;
  const grossLamports = (vq * dx) / (vt + dx);
  return (grossLamports / LAMPORTS) * 0.9875;
}

function currentPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / vt;
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : sol(curve.real_quote_reserves);
}

// ---------------------------------------------------------------- the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlotOfRun === null) firstSlotOfRun = now;

    ingestEvents(batch);
    ingestFills(batch);

    // Memory hygiene: trailing-flow stats never look back more than 150
    // slots, and birth-slot buyer sets are only read while a mint is at
    // most 75 slots old, so stale detail can be dropped periodically
    // instead of accumulating for every mint seen in a long run.
    if (lastPruneSlot < 0 || now - lastPruneSlot >= 250) {
      lastPruneSlot = now;
      for (const w of watches.values()) {
        if (w.ticks.length > 0 && w.ticks[0].slot <= now - 150) {
          w.ticks = w.ticks.filter((tick) => tick.slot > now - 150);
        }
        if (w.birthSlot !== null && now - w.birthSlot > 75 && w.birthBuyers.size > 0) {
          w.birthBuyers.clear();
        }
      }
    }

    // Reconcile held tracking with the account: a position whose tokens
    // are gone (and which has no buy still in flight) is finished.
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuyMints.add(pending.order.mint);
      else pendingSellMints.add(pending.order.mint);
    }
    for (const [mint, h] of held) {
      if (state.positions.has(mint)) {
        h.seenInAccount = true;
      } else if (h.seenInAccount && !pendingBuyMints.has(mint)) {
        held.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const txFeeSol = sol(state.txFeeLamports());
    // Free cash: account cash minus what pending orders will consume,
    // then minus every order we add to this batch (amount + tx fee).
    let freeCashSol = sol(state.freeCashLamports());

    let positionsValueSol = 0;
    for (const [mint, position] of state.positions) {
      positionsValueSol += sellValueSol(state, mint, position.token_amount);
    }
    const equitySol = freeCashSol + positionsValueSol;

    const batchBuyMints = new Set<string>();
    const batchSellMints = new Set<string>();
    const batchNewEntryMints = new Set<string>();

    const roomForOrder = (): boolean => orders.length < MAX_ORDERS_PER_BATCH;

    const sendBuy = (mint: string, amountSol: number): boolean => {
      if (!roomForOrder()) return false;
      if (freeCashSol < amountSol + txFeeSol) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamportsOf(amountSol),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      freeCashSol -= amountSol + txFeeSol;
      batchBuyMints.add(mint);
      return true;
    };

    const sendSellAll = (mint: string): boolean => {
      if (!roomForOrder()) return false;
      if (pendingSellMints.has(mint) || batchSellMints.has(mint)) return false;
      // A completed curve is closed by the harness itself; a sell order
      // against it would only be rejected, so do not waste the slot.
      if (state.curves.get(mint)?.complete) return false;
      const position = state.positions.get(mint);
      if (position === undefined || position.token_amount <= 0n) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      freeCashSol -= txFeeSol;
      batchSellMints.add(mint);
      return true;
    };

    // Committed positions: held in account plus pending buys of mints we
    // do not hold yet, plus new entries already queued in this batch.
    const committedCount = (): number => {
      const mints = new Set<string>(state.positions.keys());
      for (const mint of pendingBuyMints) mints.add(mint);
      for (const mint of batchNewEntryMints) mints.add(mint);
      return mints.size;
    };

    // ------------------------------------------------------------ exits
    // Refresh peaks first so this batch's exit checks see current highs.
    for (const [mint, h] of held) {
      const position = state.positions.get(mint);
      if (position === undefined) continue;
      const value = sellValueSol(state, mint, position.token_amount);
      if (value > h.peakValueSol) h.peakValueSol = value;
      const real = realReserveSol(state, mint);
      if (real > h.peakRealSol) h.peakRealSol = real;
    }

    for (const [mint, h] of held) {
      const position = state.positions.get(mint);
      if (position === undefined) continue;
      const age = now - h.firstBuySlot;
      if (h.kind === 'probe') {
        if (age >= 300) sendSellAll(mint);
        continue;
      }
      const value = sellValueSol(state, mint, position.token_amount);
      const costFromState = sol(position.cost_lamports);
      const cost = costFromState > 0 ? costFromState : h.sentBuySol;
      const real = realReserveSol(state, mint);
      const shouldExit =
        (value < 0.7 * cost && age >= 10) ||
        (h.peakValueSol > 2.0 * cost && value < 0.5 * h.peakValueSol) ||
        (h.peakRealSol >= 15 && real < 0.6 * h.peakRealSol) ||
        (age > 400 && value < 1.6 * cost) ||
        age > 6000;
      if (shouldExit) sendSellAll(mint);
    }

    // ------------------------------------------------------------ pyramid adds
    if (equitySol >= MIN_EQUITY_SOL) {
      for (const [mint, h] of held) {
        if (h.kind !== 'main') continue;
        if (batchSellMints.has(mint) || pendingSellMints.has(mint)) continue;
        const position = state.positions.get(mint);
        if (position === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const real = realReserveSol(state, mint);
        const costFromState = sol(position.cost_lamports);
        const cost = costFromState > 0 ? costFromState : h.sentBuySol;
        const value = sellValueSol(state, mint, position.token_amount);
        if (real < h.lastAddRealSol + 0.3) continue;
        if (h.adds >= 20) continue;
        if (cost >= 14) continue;
        if (value < 0.8 * cost) continue;
        const size = Math.min(sol(state.maxBuyLamports(mint)), 1.5, 14 - cost);
        if (size < 0.01) continue;
        if (sendBuy(mint, size)) {
          h.adds += 1;
          h.sentBuySol += size;
          h.lastAddRealSol = real;
        }
      }
    }

    // ------------------------------------------------------------ main entries
    if (equitySol >= MIN_EQUITY_SOL && committedCount() < 6) {
      const candidates: MintWatch[] = [];
      for (const w of watches.values()) {
        if (!w.createSeenFirst || w.birthSlot === null) continue;
        if (now - w.birthSlot > 75) continue;
        if (enteredEver.has(w.mint)) continue;
        candidates.push(w);
      }
      candidates.sort((a, b) => {
        const byBirth = (a.birthSlot ?? 0) - (b.birthSlot ?? 0);
        return byBirth !== 0 ? byBirth : a.firstSeenOrder - b.firstSeenOrder;
      });

      for (const w of candidates) {
        if (committedCount() >= 6 || !roomForOrder()) break;
        if (pendingBuyMints.has(w.mint) || batchBuyMints.has(w.mint)) continue;
        if (pendingSellMints.has(w.mint) || batchSellMints.has(w.mint)) continue;
        if (w.birthRealSol < 5 || w.birthRealSol > 20) continue;
        if (w.birthBuyers.size < 2 || w.birthBuyers.size > 6) continue;
        if (w.birthHadSell) continue;
        if (w.birthCreatorBuySol > 0.8) continue;
        const curve = state.curves.get(w.mint);
        if (curve === undefined || curve.complete) continue;
        const real = realReserveSol(state, w.mint);
        if (real < 3 || real > 70) continue;

        // Trailing flow over the last 150 slots, and net over 75.
        const buyers150 = new Set<string>();
        let net150 = 0;
        let buys150 = 0;
        let net75 = 0;
        for (const tick of w.ticks) {
          if (tick.slot <= now - 150) continue;
          const signed = tick.isBuy ? tick.solAmount : -tick.solAmount;
          net150 += signed;
          if (tick.isBuy) {
            buyers150.add(tick.user);
            buys150 += 1;
          }
          if (tick.slot > now - 75) net75 += signed;
        }
        if (buyers150.size < 22) continue;
        if (net150 < 0.5) continue;
        if (buys150 < 3) continue;
        if (net75 < -1) continue;
        if (w.peakPrice > 0 && currentPrice(state, w.mint) < 0.8 * w.peakPrice) continue;

        const size = Math.min(sol(state.maxBuyLamports(w.mint)), 0.1);
        if (size < 0.01) continue;
        if (sendBuy(w.mint, size)) {
          enteredEver.add(w.mint);
          batchNewEntryMints.add(w.mint);
          held.set(w.mint, {
            mint: w.mint,
            kind: 'main',
            firstBuySlot: now,
            sentBuySol: size,
            adds: 0,
            lastAddRealSol: real,
            peakValueSol: 0,
            peakRealSol: real,
            seenInAccount: false,
          });
        }
      }
    }

    // ------------------------------------------------------------ probe guardrail
    const elapsed = now - (firstSlotOfRun ?? now);
    const roundTripTarget = Math.min(24, 6 + elapsed / 2500);
    if (
      elapsed > 2000 &&
      roundTrippedMints.size + state.positions.size < roundTripTarget &&
      committedCount() <= 3 &&
      equitySol >= MIN_EQUITY_SOL &&
      roomForOrder()
    ) {
      for (const mint of firstSeenOrder) {
        if (enteredEver.has(mint)) continue;
        if (pendingBuyMints.has(mint) || batchBuyMints.has(mint)) continue;
        if (pendingSellMints.has(mint) || batchSellMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const real = realReserveSol(state, mint);
        if (real < 1.5) continue;
        const size = Math.min(sol(state.maxBuyLamports(mint)), 0.015);
        if (size < 0.01) continue;
        if (sendBuy(mint, size)) {
          enteredEver.add(mint);
          batchNewEntryMints.add(mint);
          held.set(mint, {
            mint,
            kind: 'probe',
            firstBuySlot: now,
            sentBuySol: size,
            adds: 0,
            lastAddRealSol: real,
            peakValueSol: 0,
            peakRealSol: real,
            seenInAccount: false,
          });
        }
        break; // at most one probe per batch
      }
    }

    return orders;
  },
});
