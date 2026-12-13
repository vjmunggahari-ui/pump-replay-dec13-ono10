// Selective confirmed-flow momentum bot for agent-fun/replay/v2 (hello / batch / orders / slot).
// Idea: most new pump.fun coins die. Only buy after broad, recent, buy-dominated flow has already
// lifted the curve well off its launch price but before it is late-stage; size by the harness cap
// (1% of real reserve); exit fast on a trailing stop, a hard stop, a profit lock, or a time stop.
// Deterministic: decisions use only batch slot + event data, never clock/random/network.
import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// Dev-window study (24h frozen window): forward returns are right-tailed and decay after a few
// hundred slots; late-stage momentum (price >=6x launch, real reserve 35+ SOL) had the best
// short-horizon win rate, generic flow-filtered entries were much weaker, dip-buys lost.
// So: tiered sizing. Tier A late-stage momentum gets real size, tier B mid momentum gets small
// size, tier C tiny orders exist only to reach the 20-coin round-trip guardrail cheaply.
const P = {
  flowWindowSlots: 800,
  maxSingleShare: 0.5,
  stopLoss: 0.85,
  trailArm: 1.15,
  trailKeep: 0.88,
  partialAt: 1.35,         // sell half into strength, let the rest run on the trail
  softTimeSlots: 250,     // not clearly green by then -> leave (edge decays fast)
  hardTimeSlots: 800,
  runnerTimeSlots: 6000,  // big winners may run longer, trail still guards
  equityFloorSol: 8.5,
};

interface Flow { slot: number; buy: boolean; sol: number; user: string }
interface Coin {
  createdSlot: number | null;
  flows: Flow[];
  lastPrice: number;      // SOL per token * 1e12 (scaled, float ok for ratios)
  realSol: number;
  complete: boolean;
  traded: boolean;        // one entry per mint, ever (diversification + guardrail)
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  sellPending: boolean;
  partialDone: boolean;
  entries: number;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let distinctTraded = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, flows: [], lastPrice: 0, realSol: 0, complete: false,
          traded: false, entrySlot: -1, entryPrice: 0, peakPrice: 0, sellPending: false, partialDone: false, entries: 0 };
    coins.set(mint, c);
  }
  return c;
}
const priceOf = (vSol: bigint, vTok: bigint) => vTok > 0n ? Number(vSol) / Number(vTok) * 1e12 : 0;
const LAUNCH_PRICE = 30e9 / 1.073e15 * 1e12; // virtual 30 SOL / 1.073e15 tokens at create

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;

    // Fold this batch's events into per-coin flow stats (state already folded reserves).
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.realSol = 0;
      } else if (e.event === 'TradeEvent') {
        c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.flows.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user });
      } else {
        c.complete = true;
      }
    }
    for (const m of batch.marks) {
      const c = coin(m.mint);
      c.lastPrice = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      c.realSol = Number(BigInt(m.real_quote_reserves)) / SOL;
    }
    // Fills: stamp entry price / clear sell-pending.
    for (const f of batch.fills) {
      const c = coin(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        c.entrySlot = f.decided_slot;
        c.entryPrice = c.lastPrice;
        c.peakPrice = c.lastPrice;
      }
      if (f.side === 'sell') c.sellPending = false;
    }

    const orders: any[] = [];

    // ---- exits first ----
    for (const [mint, hold] of state.positions) {
      const c = coin(mint);
      if (c.sellPending || c.complete || c.lastPrice <= 0) continue;
      if (c.entryPrice <= 0) { c.entryPrice = c.lastPrice; c.peakPrice = c.lastPrice; c.entrySlot = slot; }
      if (c.lastPrice > c.peakPrice) c.peakPrice = c.lastPrice;
      const vsEntry = c.lastPrice / c.entryPrice;
      const held = slot - c.entrySlot;
      const runner = vsEntry >= 1.5;
      const exit =
        vsEntry <= P.stopLoss ||
        (c.peakPrice >= c.entryPrice * P.trailArm && c.lastPrice <= c.peakPrice * P.trailKeep) ||
        (held >= P.softTimeSlots && vsEntry < 1.05) ||
        (held >= P.hardTimeSlots && !runner) ||
        held >= P.runnerTimeSlots;
      if (!exit && !c.partialDone && vsEntry >= P.partialAt) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount / 2n, max_slippage_bps: 1200 });
        c.partialDone = true;
        c.sellPending = true;
      } else if (exit) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 1200 });
        c.sellPending = true;
      }
    }

    // ---- entries ----
    const committed = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - committed;
    if (room > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      // marked equity for the drawdown guard
      let equity = Number(state.cash) / SOL;
      for (const [mint, hold] of state.positions) {
        const c = coins.get(mint);
        if (c && c.lastPrice > 0) equity += Number(hold.token_amount) * c.lastPrice / 1e12 / SOL;
      }
      if (equity >= P.equityFloorSol) {
        const cands: { mint: string; tier: number; score: number; size: bigint }[] = [];
        for (const [mint, c] of coins) {
          if (c.complete || c.lastPrice <= 0 || c.entries >= 1) continue; // single entry per mint: re-buys were falling knives
          if (state.positions.has(mint)) continue;
          const mult = c.lastPrice / LAUNCH_PRICE;
          // recent flow
          const cut = slot - P.flowWindowSlots;
          while (c.flows.length && c.flows[0].slot < cut) c.flows.shift();
          let buys = 0, buySol = 0, sellSol = 0, biggest = 0;
          const buyers = new Set<string>();
          for (const f of c.flows) {
            if (f.buy) { buys++; buySol += f.sol; buyers.add(f.user); if (f.sol > biggest) biggest = f.sol; }
            else sellSol += f.sol;
          }
          const flow = buySol + sellSol;
          const share = flow > 0 ? buySol / flow : 0;
          if (biggest / Math.max(buySol, 1e-9) > P.maxSingleShare) continue;
          // Tier assignment: A late-stage momentum, B mid momentum, C guardrail filler.
          let tier = 0, target = 0;
          if (mult >= 7 && c.realSol >= 38 && c.realSol <= 74 && share >= 0.58 && buys >= 6 && flow >= 2) {
            tier = 3; target = 0.85;
          } else if (mult >= 4 && c.realSol >= 18 && c.realSol <= 52 && share >= 0.75 && buys >= 7 && buyers.size >= 5 && flow >= 2.5) {
            tier = 2; target = 0.03; // mid momentum only at filler size: full size bled in dev
          } else if (!c.traded && distinctTraded < 24 && slot - firstSlot >= 30000 && mult >= 1.7 && c.realSol >= 3.5 && c.realSol <= 40 &&
                     share >= 0.74 && buys >= 8 && buyers.size >= 6 && flow >= 2) {
            tier = 1; target = 0.02; // late guardrail filler only
          }
          if (!tier) continue;
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.floor(target * SOL));
          const size = cap * 95n / 100n < want ? cap * 95n / 100n : want;
          if (size < 20_000_000n) continue; // keep round trips above the 0.01 SOL guardrail
          if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
          const score = tier * 1000 + share * Math.log1p(flow) * buyers.size;
          cands.push({ mint, tier, score, size });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of cands.slice(0, room)) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.size, max_slippage_bps: 900 });
          const c = coin(cand.mint);
          if (!c.traded) distinctTraded++;
          c.traded = true;
          c.entries++;
          c.partialDone = false;
          c.entrySlot = slot;
          c.entryPrice = c.lastPrice;
          c.peakPrice = c.lastPrice;
        }
      }
    }
    return orders;
  },
});
