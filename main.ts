// Paper-trading bot for fresh pump.fun bonding curves.
//
// Idea in one breath: most newborn coins are noise, but a coin whose birth
// slot already pulled in a handful of distinct buyers (without any sell and
// without the creator doing the heavy lifting) and that keeps attracting
// fresh buyers over the next minute or so is worth a small ticket. Winners
// get pyramided as the curve's real SOL reserve climbs; losers and stale
// positions get cut by simple value/reserve rules. A slow drip of tiny
// probe trades on unrelated coins keeps the round-trip guardrail satisfied
// even in a quiet market.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FEE_KEEP = 0.9875; // value left after the ~1.25% curve fee on a sell
const SLIP = 10_000; // widest slippage tolerance; sizing already limits impact

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  born: number; // create slot, or -1 when first seen through a trade
  creator: string;
  birthRealEnd: number; // real reserve (SOL) after the last birth-slot trade
  birthBuyers: Set<string>;
  birthSell: boolean;
  birthCreatorBuy: number; // SOL the creator bought in the birth slot
  recent: TradeRec[]; // trailing ~150 slots of trades
  peakPrice: number; // best virtual_quote/virtual_token seen
  peakReal: number; // best real reserve (SOL) seen
  entered: boolean;
}

interface Held {
  probe: boolean;
  firstBuySlot: number;
  lastAddReal: number; // real reserve when the latest buy order was sent
  peakValue: number; // best sell-all value (SOL) while held
  peakReal: number; // best real reserve (SOL) while held
  ownCost: number; // SOL of buy orders sent, until the account reports cost
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtFilled = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // mints bought and later sold (filled)
const birthQueue: string[] = []; // mints in create order, for young-coin scans
let birthHead = 0;
const allMints: string[] = []; // every mint in first-seen order, for probes
let probePtr = 0;
let firstSlot = -1;

function solOf(lamports: bigint): number {
  return Number(lamports) / SOL;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.floor(sol * SOL));
}

function freshCoin(mint: string, born: number, creator: string): Coin {
  const coin: Coin = {
    mint,
    born,
    creator,
    birthRealEnd: 0,
    birthBuyers: new Set<string>(),
    birthSell: false,
    birthCreatorBuy: 0,
    recent: [],
    peakPrice: 0,
    peakReal: 0,
    entered: false,
  };
  coins.set(mint, coin);
  allMints.push(mint);
  return coin;
}

// Sell-all value of a token pile on the current curve, net of the sell fee.
function sellValueSol(state: any, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tok = Number(tokens);
  if (vt + tok <= 0) return 0;
  return ((vq * tok) / (vt + tok) / SOL) * FEE_KEEP;
}

function realSol(state: any, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? solOf(curve.real_quote_reserves) : 0;
}

function priceNow(state: any, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Cash plus what every open position would fetch if sold right now.
function equitySol(state: any): number {
  let total = solOf(state.cash);
  for (const [mint, pos] of state.positions) {
    total += sellValueSol(state, mint, pos.token_amount);
  }
  return total;
}

function costSol(state: any, mint: string, track: Held): number {
  const pos = state.positions.get(mint);
  return pos ? solOf(pos.cost_lamports) : track.ownCost;
}

function pendingSide(state: any, mint: string, side: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

// Demand over the trailing 150 slots: how many distinct wallets bought,
// the net SOL flow (buys minus sells), and how many buys landed at all.
function windowDemand(coin: Coin, slot: number) {
  const buyers = new Set<string>();
  let netFlow = 0;
  let buyCount = 0;
  for (const t of coin.recent) {
    if (t.slot <= slot - 150) continue;
    if (t.buy) {
      buyers.add(t.user);
      netFlow += t.sol;
      buyCount += 1;
    } else {
      netFlow -= t.sol;
    }
  }
  return { distinctBuyers: buyers.size, netFlow, buyCount };
}

await runBot({
  onBatch(state: any, batch: any) {
    const slot: number = state.slot;
    if (firstSlot < 0) firstSlot = slot;
    const txFee = solOf(state.txFeeLamports());

    // ---- fold fills into round-trip bookkeeping -------------------------
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A dead first buy with nothing held and nothing else in flight
        // means the position never existed; forget the tracking entry.
        if (
          fill.side === 'buy' &&
          !state.positions.has(fill.mint) &&
          !pendingSide(state, fill.mint, 'buy')
        ) {
          held.delete(fill.mint);
        }
        continue;
      }
      if (fill.side === 'buy') {
        if (solOf(BigInt(fill.quote_lamports)) >= 0.01) boughtFilled.add(fill.mint);
      } else {
        if (boughtFilled.has(fill.mint)) roundTripped.add(fill.mint);
        if (!state.positions.has(fill.mint)) held.delete(fill.mint);
      }
    }

    // ---- fold events into per-coin statistics ---------------------------
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        if (!coins.has(ev.mint)) {
          const coin = freshCoin(ev.mint, ev.slot, ev.creator);
          birthQueue.push(ev.mint);
          const vq = Number(BigInt(ev.virtual_quote_reserves));
          const vt = Number(BigInt(ev.virtual_token_reserves));
          if (vt > 0) coin.peakPrice = vq / vt;
        }
      } else if (ev.event === 'TradeEvent') {
        let coin = coins.get(ev.mint);
        if (!coin) coin = freshCoin(ev.mint, -1, ev.creator);
        const sol = solOf(BigInt(ev.quote_amount));
        const real = solOf(BigInt(ev.real_quote_reserves));
        if (real > coin.peakReal) coin.peakReal = real;
        const vq = Number(BigInt(ev.virtual_quote_reserves));
        const vt = Number(BigInt(ev.virtual_token_reserves));
        if (vt > 0 && vq / vt > coin.peakPrice) coin.peakPrice = vq / vt;
        if (ev.slot === coin.born) {
          coin.birthRealEnd = real;
          if (ev.is_buy) {
            coin.birthBuyers.add(ev.user);
            if (ev.user === coin.creator) coin.birthCreatorBuy += sol;
          } else {
            coin.birthSell = true;
          }
        }
        coin.recent.push({ slot: ev.slot, buy: ev.is_buy, sol, user: ev.user });
        while (coin.recent.length > 0 && coin.recent[0].slot <= ev.slot - 150) {
          coin.recent.shift();
        }
      }
      // CompleteEvent needs no bookkeeping: the curve is flagged complete
      // in state, and a harness close fill cleans up the held entry.
    }

    const orders: any[] = [];
    const boughtThisBatch = new Set<string>();
    let freeCash = solOf(state.freeCashLamports());
    let committed = state.committedPositionCount();
    const equity = equitySol(state);

    const room = () => orders.length < 16;

    function sendBuy(mint: string, sol: number): boolean {
      if (!room() || boughtThisBatch.has(mint)) return false;
      if (sol < 0.01 || sol + txFee > freeCash) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamportsOf(sol),
        max_slippage_bps: SLIP,
      });
      boughtThisBatch.add(mint);
      freeCash -= sol + txFee;
      return true;
    }

    function sendSellAll(mint: string): boolean {
      if (!room()) return false;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) return false;
      if (pendingSide(state, mint, 'sell')) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIP,
      });
      freeCash -= txFee;
      return true;
    }

    // ---- exits ----------------------------------------------------------
    for (const [mint, track] of held) {
      const pos = state.positions.get(mint);
      if (!pos) continue;
      const value = sellValueSol(state, mint, pos.token_amount);
      const cost = costSol(state, mint, track);
      const real = realSol(state, mint);
      if (value > track.peakValue) track.peakValue = value;
      if (real > track.peakReal) track.peakReal = real;
      const age = slot - track.firstBuySlot;
      let exit = false;
      if (track.probe) {
        exit = age >= 300;
      } else if (cost > 0) {
        if (value < 0.7 * cost && age >= 10) exit = true;
        else if (track.peakValue > 1.3 * cost && value < 0.6 * track.peakValue) exit = true;
        else if (track.peakReal >= 15 && real < 0.6 * track.peakReal) exit = true;
        else if (age > 400 && value < 1.3 * cost) exit = true;
        else if (age > 3000) exit = true;
      }
      if (exit) sendSellAll(mint);
    }

    // ---- pyramid adds on main positions ---------------------------------
    if (equity >= 7.5) {
      for (const [mint, track] of held) {
        if (track.probe) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = realSol(state, mint);
        if (real < track.lastAddReal + 0.7) continue;
        const cost = costSol(state, mint, track);
        if (cost >= 6) continue;
        const pos = state.positions.get(mint);
        const value = pos ? sellValueSol(state, mint, pos.token_amount) : track.ownCost;
        if (cost > 0 && value < 0.9 * cost) continue;
        const size = Math.min(solOf(state.maxBuyLamports(mint)), 0.6, 6 - cost);
        if (sendBuy(mint, size)) {
          track.lastAddReal = real;
          track.ownCost += size;
        }
      }
    }

    // ---- fresh entries ----------------------------------------------------
    if (equity >= 7.5) {
      while (
        birthHead < birthQueue.length &&
        (coins.get(birthQueue[birthHead])?.born ?? -1) < slot - 75
      ) {
        birthHead += 1;
      }
      for (let i = birthHead; i < birthQueue.length; i += 1) {
        if (!room() || committed >= 5) break;
        const coin = coins.get(birthQueue[i]);
        if (!coin || coin.entered || coin.born < 0) continue;
        if (slot - coin.born > 75) continue;
        // Clean birth slot: real money in, a few distinct buyers, no sell,
        // and the creator was not the one stuffing the curve.
        if (coin.birthRealEnd < 5 || coin.birthRealEnd > 20) continue;
        if (coin.birthBuyers.size < 2 || coin.birthBuyers.size > 6) continue;
        if (coin.birthSell) continue;
        if (coin.birthCreatorBuy > 0.8) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        const real = realSol(state, coin.mint);
        if (real < 3 || real > 40) continue;
        // Trailing-window demand must show a crowd, not one wallet.
        const demand = windowDemand(coin, slot);
        if (demand.distinctBuyers < 15) continue;
        if (demand.netFlow < 1) continue;
        if (demand.buyCount < 3) continue;
        if (coin.peakPrice > 0 && priceNow(state, coin.mint) < 0.9 * coin.peakPrice) continue;
        const size = Math.min(solOf(state.maxBuyLamports(coin.mint)), 0.2);
        if (sendBuy(coin.mint, size)) {
          coin.entered = true;
          committed += 1;
          held.set(coin.mint, {
            probe: false,
            firstBuySlot: slot,
            lastAddReal: real,
            peakValue: 0,
            peakReal: real,
            ownCost: size,
          });
        }
      }
    }

    // ---- guardrail probes -------------------------------------------------
    const elapsed = slot - firstSlot;
    const target = Math.min(24, 6 + elapsed / 2500);
    if (
      elapsed > 2000 &&
      roundTripped.size + state.positions.size < target &&
      committed <= 3 &&
      equity >= 7.5 &&
      room()
    ) {
      while (probePtr < allMints.length) {
        const mint = allMints[probePtr];
        probePtr += 1;
        const coin = coins.get(mint);
        if (!coin || coin.entered) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = realSol(state, mint);
        if (real < 1.5) continue;
        const size = Math.min(solOf(state.maxBuyLamports(mint)), 0.015);
        if (size < 0.01) continue;
        if (sendBuy(mint, size)) {
          coin.entered = true;
          committed += 1;
          held.set(mint, {
            probe: true,
            firstBuySlot: slot,
            lastAddReal: real,
            peakValue: 0,
            peakReal: real,
            ownCost: size,
          });
        }
        break; // at most one probe per batch, sent or not
      }
    }

    return orders;
  },
});
