// Tidegate — a pump.fun paper-sprint bot.
//
// Idea: chasing a pump.fun curve at its highs makes you the exit liquidity —
// by the time demand looks confirmed, the move is mostly over and the fees
// (about 1.25% a side) do the rest. The coins worth owning are the ones that
// already proved broad demand (many distinct buyers, real SOL reserve built
// up), then sold off hard, and are now seeing buy flow return. Tidegate buys
// that crowd dip: price 28-55% below the coin's peak, buyers numerous, and
// the last three minutes dominated by buys. One probe per coin, sized by the
// per-batch cap (1% of real reserve) up to a fixed ceiling — no averaging
// into strength, no pyramiding; backtests on the dev window showed every
// add-on variant lost more than the single probe. Exits are quick and
// flow-first: bank half at +40%, trail the rest, cut at -15%, leave when
// sell flow overwhelms buy flow, and drop anything stale after ten minutes.
//
// Everything is deterministic: no clocks, no randomness; time comes from the
// events' block_time, ties break on mint address.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gate: broad, live demand -------------------------------------
const MIN_AGE_SEC = 30;
const MAX_AGE_SEC = 7200;
const MIN_BUYERS = 16;
const MIN_RESERVE_SOL = 5;
const FLOW_WIN_SEC = 180;
const MIN_BUY_FLOW_SOL = 0.5;
const MIN_FLOW_RATIO = 1.4;
const MIN_RECENT_BUYERS = 5;
const DIP_MAX_OF_PEAK = 0.72; // buy only well below the coin's peak...
const DIP_MIN_OF_PEAK = 0.45; // ...but not in freefall

// ---- sizing --------------------------------------------------------------
const MAX_SINGLE_BUY_SOL = 0.3;
const MIN_BUY_SOL = 0.02;

// ---- exits ---------------------------------------------------------------
const BANK_AT = 1.4; // sell half
const TRAIL = 0.12; // sell all this far below the peak since entry (if in profit)
const STOP_RET = 0.85;
const REVERSAL_RATIO = 2.0; // sell flow this many times buy flow
const REVERSAL_MIN_SELL_SOL = 1.0;
const TIME_STOP_SEC = 600;
const TIME_STOP_RET = 1.1;
const COOLDOWN_SEC = 900;
const MAX_DRAWDOWN_FOR_ENTRIES = 0.3;

interface TradeTick {
  t: number;
  signedSol: number; // + buy, - sell
  buyer: string | null;
}

interface MintInfo {
  createdT: number;
  creator: string;
  buyers: Set<string>;
  ticks: TradeTick[];
  peakPx: number;
  lastT: number;
}

interface PosMeta {
  entryT: number;
  peakPx: number;
  banked: boolean;
  exiting: boolean;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PosMeta>();
const cooldownUntil = new Map<string, number>();
const entriesUsed = new Map<string, number>();
let peakEquitySol = 10;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function flow(info: MintInfo, now: number): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const tick of info.ticks) {
    if (tick.t < now - FLOW_WIN_SEC) continue;
    if (tick.signedSol > 0) {
      buy += tick.signedSol;
      if (tick.buyer) buyers.add(tick.buyer);
    } else {
      sell -= tick.signedSol;
    }
  }
  return { buy, sell, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    let now = 0;

    // Fold this batch's events into per-mint demand features.
    for (const e of batch.events) {
      const t = e.block_time ?? now;
      if (t > now) now = t;
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        if (!mints.has(e.mint)) {
          mints.set(e.mint, {
            createdT: t,
            creator: e.creator,
            buyers: new Set(),
            ticks: [],
            peakPx: 0,
            lastT: t,
          });
        }
        continue;
      }
      let info = mints.get(e.mint);
      if (!info) {
        info = { createdT: t, creator: '', buyers: new Set(), ticks: [], peakPx: 0, lastT: t };
        mints.set(e.mint, info);
      }
      info.lastT = t;
      if (e.event === 'TradeEvent') {
        const solAmt = Number(BigInt(e.sol_amount)) / SOL;
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (px > info.peakPx) info.peakPx = px;
        if (e.is_buy) {
          if (e.user !== info.creator) info.buyers.add(e.user);
          info.ticks.push({ t, signedSol: solAmt, buyer: e.user });
        } else {
          info.ticks.push({ t, signedSol: -solAmt, buyer: null });
        }
        while (info.ticks.length > 0 && info.ticks[0].t < t - FLOW_WIN_SEC - 60) info.ticks.shift();
      }
    }
    if (now === 0) return orders;

    // Equity / drawdown guard.
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve && !curve.complete) {
        equitySol += (Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      }
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    // ---- exits and adds on held positions --------------------------------
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const info = mints.get(mint);
      if (!curve || curve.complete || !info) continue;
      let m = meta.get(mint);
      if (!m) {
        m = { entryT: now, peakPx: 0, banked: false, exiting: false };
        meta.set(mint, m);
      }
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px > m.peakPx) m.peakPx = px;
      const costSol = Number(holding.cost_lamports) / SOL;
      const valueSol = (Number(holding.token_amount) * px * 0.9875) / SOL;
      const ret = costSol > 0 ? valueSol / costSol : 1;
      const f = flow(info, now);

      if (!m.exiting && !pendingSells.has(mint) && orders.length < caps.max_orders_per_batch) {
        let sellFrac = 0;
        if (ret >= BANK_AT && !m.banked) {
          sellFrac = 0.5;
          m.banked = true;
        } else if (ret > 1.05 && m.peakPx > 0 && px <= m.peakPx * (1 - TRAIL)) {
          sellFrac = 1;
        } else if (ret <= STOP_RET) {
          sellFrac = 1;
        } else if (ret > 0.95 && f.sell >= REVERSAL_MIN_SELL_SOL && f.sell >= REVERSAL_RATIO * Math.max(f.buy, 0.01)) {
          sellFrac = 1;
        } else if (now - m.entryT > TIME_STOP_SEC && ret < TIME_STOP_RET) {
          sellFrac = 1;
        }
        if (sellFrac > 0) {
          const tokens = sellFrac >= 1 ? holding.token_amount : holding.token_amount / 2n;
          if (tokens > 0n && free >= tx) {
            orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 5000 });
            free -= tx;
            if (sellFrac >= 1) {
              m.exiting = true;
              cooldownUntil.set(mint, now + COOLDOWN_SEC);
            }
            continue;
          }
        }
      }

    }

    // ---- fresh probes ------------------------------------------------------
    if (drawdown <= MAX_DRAWDOWN_FOR_ENTRIES) {
      let slots = caps.max_open_positions - state.committedPositionCount();
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if ((entriesUsed.get(mint) ?? 0) >= 2) continue;
        if ((cooldownUntil.get(mint) ?? 0) > now) continue;
        const curve = state.curves.get(mint);
        const info = mints.get(mint);
        if (!curve || curve.complete || !info) continue;
        const age = now - info.createdT;
        if (age < MIN_AGE_SEC || age > MAX_AGE_SEC) continue;
        if (info.buyers.size < MIN_BUYERS) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < MIN_RESERVE_SOL) continue;
        const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (info.peakPx <= 0 || px > info.peakPx * DIP_MAX_OF_PEAK || px < info.peakPx * DIP_MIN_OF_PEAK) continue;
        const f = flow(info, now);
        if (f.buy < MIN_BUY_FLOW_SOL) continue;
        if (f.buy < MIN_FLOW_RATIO * Math.max(f.sell, 0.01)) continue;
        if (f.buyers < MIN_RECENT_BUYERS) continue;
        candidates.push({ mint, score: f.buy * Math.min(info.buyers.size, 60) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        let amount = cap;
        const maxSingle = BigInt(Math.floor(MAX_SINGLE_BUY_SOL * SOL));
        if (amount > maxSingle) amount = maxSingle;
        if (amount < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 3000 });
        free -= amount + tx;
        slots -= 1;
        entriesUsed.set(cand.mint, (entriesUsed.get(cand.mint) ?? 0) + 1);
        meta.set(cand.mint, { entryT: now, peakPx: 0, banked: false, exiting: false });
      }
    }

    return orders;
  },
});
