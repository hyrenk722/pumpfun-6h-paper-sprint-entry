// Pump.fun 6h Paper Sprint — grinder bot (v1).
//
// Idea, measured on the dev window (src-calib 24h, 128k events, 1222 mints):
// most coins spike at launch and die, but the few that keep grinding up over
// 100+ trades are the ones that run to completion (14.7x create price).
// So: enter only coins that are ALREADY up >=1.5x on create AND still rising
// >=15% over their last 100 trades with real buy flow (>=1 SOL of buys in
// the last 20 trades). One small entry per coin (0.03 SOL), at most 5 open.
// Exits: sell half at +100%, trailing stop 20% below the peak, hard stop
// -30% from entry. No clock, no randomness, no env: every decision is a
// pure function of the hello + batches seen so far, so two runs agree byte
// for byte.
//
// hello / batch / orders / slot are the protocol words; the strategy only
// ever buys spot with cash on hand and sells tokens it holds.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// ---- tunables (all in integer units; bps = 1/10000) ----
const SIZE_SOL = 30_000_000n; // 0.03 SOL per entry
const MIN_BUY_SOL = 1_000_000_000n; // >=1 SOL of buys in the last 20 trades
const ENTRY_X_NUM = 3n; // price >= 1.5x create price (3/2)
const ENTRY_X_DEN = 2n;
const RISE_WIN = 100; // compare price now vs 100 trades ago
const RISE_BPS = 1500; // >= +15% over that window
const HIST_KEEP = 120; // trades of history kept per coin
const MIN_TRADES = 101; // need RISE_WIN + 1 trades before an entry
const BUYVOL_WIN = 20; // buy-volume window (trades)
const TP1_BPS = 10_000; // +100% -> sell half
const TRAIL_BPS = 2000; // -20% from peak -> sell all
const STOP_BPS = 3000; // -30% from entry -> sell all
const SLIPPAGE_BPS = 500;
const MAX_BUYS_PER_BATCH = 3;

const BPS = 10_000n;

interface TradePoint {
  q: bigint; // virtual quote reserves after the trade
  t: bigint; // virtual token reserves after the trade
  buy: boolean;
  sol: bigint; // sol_amount of the trade, lamports
}

interface Coin {
  createQ: bigint | null;
  createT: bigint | null;
  hist: TradePoint[];
  entered: boolean;
}

interface Held {
  entryQ: bigint;
  entryT: bigint;
  peakQ: bigint;
  peakT: bigint;
  tp1Done: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
// client_id -> { mint, side, half } for orders still awaiting a fill
const inflight = new Map<string, { mint: string; side: 'buy' | 'sell'; half: boolean }>();

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createQ: null, createT: null, hist: [], entered: false };
    coins.set(mint, c);
  }
  return c;
}

// price(a) > price(b) * (1 + bps/10000)  <=>  a.q*b.t*(10000+bps) > b.q*a.t*10000
function priceUpBy(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, bps: number): boolean {
  return aQ * bT * (BPS + BigInt(bps)) > bQ * aT * BPS;
}

// price(a) < price(b) * (1 - bps/10000)  <=>  a.q*b.t*10000 < b.q*a.t*(10000-bps)
function priceDownBy(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, bps: number): boolean {
  return aQ * bT * BPS < bQ * aT * (BPS - BigInt(bps));
}

// price(a) >= price(b) * num/den  <=>  a.q*b.t*num >= b.q*a.t*den
function priceAtLeast(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, num: bigint, den: bigint): boolean {
  return aQ * bT * num >= bQ * aT * den;
}

await runBot({
  onBatch(state, batch) {
    const out: {
      side: 'buy' | 'sell';
      mint: string;
      quote_lamports?: bigint;
      token_amount?: bigint;
      max_slippage_bps: number;
    }[] = [];

    // 1. Fold this batch's fills into tracking: a filled buy opens a Held
    //    record (entry = the curve's current price), a filled sell closes
    //    or halves it; rejected/failed clears the inflight slot.
    for (const f of batch.fills) {
      const inf = inflight.get(f.client_id);
      if (inf === undefined) continue; // harness close (_complete_/_flatten_)
      inflight.delete(f.client_id);
      if (f.status !== 'filled') continue;
      if (inf.side === 'buy') {
        const c = state.curves.get(inf.mint);
        const h = state.positions.get(inf.mint);
        if (c !== undefined && h !== undefined) {
          held.set(inf.mint, {
            entryQ: c.virtual_quote_reserves,
            entryT: c.virtual_token_reserves,
            peakQ: c.virtual_quote_reserves,
            peakT: c.virtual_token_reserves,
            tp1Done: false,
          });
        }
      } else {
        const h = held.get(inf.mint);
        if (h !== undefined) {
          const stillHeld = state.positions.get(inf.mint);
          if (stillHeld === undefined) {
            held.delete(inf.mint);
          } else if (inf.half) {
            h.tp1Done = true;
          }
        }
      }
    }

    // 2. Fold this batch's events into per-coin history.
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint);
        c.createQ = BigInt(e.virtual_quote_reserves);
        c.createT = BigInt(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint);
        c.hist.push({
          q: BigInt(e.virtual_quote_reserves),
          t: BigInt(e.virtual_token_reserves),
          buy: e.is_buy,
          sol: BigInt(e.sol_amount),
        });
        if (c.hist.length > HIST_KEEP) c.hist.shift();
        traded.add(e.mint);
      } else {
        // CompleteEvent: the harness closes any position itself.
        held.delete(e.mint);
        traded.add(e.mint);
      }
    }

    // 3. Exits for held coins that moved this batch (their price only
    //    changes when they trade, so only those can newly trip a stop).
    for (const mint of traded) {
      const h = held.get(mint);
      if (h === undefined) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined) continue;
      if (inflightHasSell(mint)) continue;
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (q <= 0n || t <= 0n) continue;
      if (q * h.peakT > h.peakQ * t) {
        // new peak (price rose): q/t > peakQ/peakT
        h.peakQ = q;
        h.peakT = t;
      }
      const tokens = pos.token_amount;
      if (!h.tp1Done && priceUpBy(q, t, h.entryQ, h.entryT, TP1_BPS)) {
        const half = tokens / 2n;
        if (half > 0n) {
          const id = state.clientId();
          inflight.set(id, { mint, side: 'sell', half: true });
          out.push({ side: 'sell', client_id: id, mint, token_amount: half, max_slippage_bps: SLIPPAGE_BPS });
          h.tp1Done = true;
        }
      } else if (
        priceDownBy(q, t, h.peakQ, h.peakT, TRAIL_BPS) ||
        priceDownBy(q, t, h.entryQ, h.entryT, STOP_BPS)
      ) {
        const id = state.clientId();
        inflight.set(id, { mint, side: 'sell', half: false });
        out.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    // 4. Entries: only coins that traded this batch can newly qualify.
    //    A coin qualifies when it is up >=1.5x on create, still up >=15%
    //    over its last 100 trades, and the last 20 trades carried >=1 SOL
    //    of buys. One entry per coin, ever; at most MAX_BUYS_PER_BATCH
    //    new buys per batch; never exceed the 5-position cap or the cash.
    let buys = 0;
    for (const mint of traded) {
      if (buys >= MAX_BUYS_PER_BATCH) break;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      const c = coins.get(mint);
      if (c === undefined || c.entered || held.has(mint)) continue;
      if (inflightHasBuy(mint)) continue;
      if (c.createQ === null || c.createT === null) continue;
      if (c.hist.length < MIN_TRADES) continue;
      const last = c.hist[c.hist.length - 1]!;
      const old = c.hist[c.hist.length - 1 - RISE_WIN]!;
      if (!priceAtLeast(last.q, last.t, c.createQ, c.createT, ENTRY_X_NUM, ENTRY_X_DEN)) continue;
      if (!priceUpBy(last.q, last.t, old.q, old.t, RISE_BPS)) continue;
      let buyVol = 0n;
      const start = c.hist.length - BUYVOL_WIN;
      for (let i = start; i < c.hist.length; i++) {
        const p = c.hist[i]!;
        if (p.buy) buyVol += p.sol;
      }
      if (buyVol < MIN_BUY_SOL) continue;
      const cap = state.maxBuyLamports(mint);
      const size = SIZE_SOL < cap ? SIZE_SOL : cap;
      if (size < 10_000_000n) continue; // below the round-trip minimum
      if (state.freeCashLamports() < size + state.txFeeLamports()) continue;
      const id = state.clientId();
      inflight.set(id, { mint, side: 'buy', half: false });
      out.push({ side: 'buy', client_id: id, mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
      c.entered = true;
      buys++;
    }

    return out;
  },
});

function inflightHasBuy(mint: string): boolean {
  for (const v of inflight.values()) if (v.mint === mint && v.side === 'buy') return true;
  return false;
}

function inflightHasSell(mint: string): boolean {
  for (const v of inflight.values()) if (v.mint === mint && v.side === 'sell') return true;
  return false;
}
