// Pump.fun 6h Paper Sprint — grinder bot (v7).
//
// v6 graded real: net -0.232 SOL, 162 round trips, DD 2.4%, compliant.
// Shrinking size helped exactly as the linear model predicted, but size
// alone can only shrink the loss toward zero, never flip it: the gross
// trading per trip is still negative. The remaining problem is the winners:
// the best coin made only +0.010 on a 0.02 entry (+50%), although the
// organic completers run to 14.7x create price. The +60% take-half plus
// the 15% trail cut every ride at the first pullback. v7 therefore removes
// the take-half entirely and widens the trail to 30% so a runner can
// survive normal pullbacks, while the -20% hard stop from entry still caps
// losers (a loser rarely peaks far above entry, so the wider trail costs
// it little). Entry and sizing are v6 (0.02 SOL, up >=1.5x on create,
// >=15% over the last 100 trades, >=1 SOL of buys in the last 20 trades,
// one entry per coin, at most 5 open, sell slippage 30%, exits re-checked
// every batch for every held mint).
//
// No clock, no randomness, no env: every decision is a pure function of the
// hello message and the batches seen so far, so two runs produce
// byte-identical action logs.
//
// hello / batch / orders / slot are the protocol words; the strategy only
// ever buys spot with cash on hand and sells tokens it holds.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// ---- tunables (all in integer units; bps = 1/10000) ----
const SIZE_SOL = 20_000_000n; // 0.02 SOL per entry
const MIN_BUY_SOL = 1_000_000_000n; // >=1 SOL of buys in the last 20 trades
const ENTRY_X_NUM = 3n; // price >= 1.5x create price (3/2)
const ENTRY_X_DEN = 2n;
const RISE_WIN = 100; // compare price now vs 100 trades ago
const RISE_BPS = 1500; // >= +15% over that window
const HIST_KEEP = 120; // trades of history kept per coin
const MIN_TRADES = 101; // need RISE_WIN + 1 trades before an entry
const BUYVOL_WIN = 20; // buy-volume window (trades)
const TRAIL_BPS = 3000; // -30% from peak -> sell all
const STOP_BPS = 2000; // -20% from entry -> sell all
const SLIPPAGE_BPS = 500; // buys: reject a fill that moved >5%
const SELL_SLIPPAGE_BPS = 3000; // sells: fill even in a crash, never strand a position
const MAX_BUYS_PER_BATCH = 3;

const BPS = 10_000n;

// ---------------------------------------------------------------- types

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
}

type ExitVerdict = 'hold' | 'sell-all';

// ---------------------------------------------------------------- state

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
// client_id -> { mint, side, half } for orders still awaiting a fill
const inflight = new Map<string, { mint: string; side: 'buy' | 'sell'; half: boolean }>();

// ---------------------------------------------------------------- pure price math (bigint, exact)

function priceUpBy(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, bps: number): boolean {
  // price(a) > price(b) * (1 + bps/10000)
  return aQ * bT * (BPS + BigInt(bps)) > bQ * aT * BPS;
}

function priceDownBy(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, bps: number): boolean {
  // price(a) < price(b) * (1 - bps/10000)
  return aQ * bT * BPS < bQ * aT * (BPS - BigInt(bps));
}

function priceAtLeast(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, num: bigint, den: bigint): boolean {
  // price(a) >= price(b) * num/den
  return aQ * bT * num >= bQ * aT * den;
}

function priceAbove(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint): boolean {
  // price(a) > price(b)
  return aQ * bT > bQ * aT;
}

// ---------------------------------------------------------------- pure checkers

/** Entry rule, checked only on a coin that traded this batch. */
function checkEntry(c: Coin): boolean {
  if (c.createQ === null || c.createT === null) return false;
  if (c.hist.length < MIN_TRADES) return false;
  const last = c.hist[c.hist.length - 1]!;
  const old = c.hist[c.hist.length - 1 - RISE_WIN]!;
  if (!priceAtLeast(last.q, last.t, c.createQ, c.createT, ENTRY_X_NUM, ENTRY_X_DEN)) return false;
  if (!priceUpBy(last.q, last.t, old.q, old.t, RISE_BPS)) return false;
  let buyVol = 0n;
  for (let i = c.hist.length - BUYVOL_WIN; i < c.hist.length; i++) {
    const p = c.hist[i]!;
    if (p.buy) buyVol += p.sol;
  }
  return buyVol >= MIN_BUY_SOL;
}

/** Exit rule for a held coin at its current price; also refreshes the peak. */
function checkExit(h: Held, q: bigint, t: bigint): ExitVerdict {
  if (priceAbove(q, t, h.peakQ, h.peakT)) {
    h.peakQ = q;
    h.peakT = t;
  }
  if (priceDownBy(q, t, h.peakQ, h.peakT, TRAIL_BPS)) return 'sell-all';
  if (priceDownBy(q, t, h.entryQ, h.entryT, STOP_BPS)) return 'sell-all';
  return 'hold';
}

// ---------------------------------------------------------------- helpers

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createQ: null, createT: null, hist: [], entered: false };
    coins.set(mint, c);
  }
  return c;
}

function inflightHas(mint: string, side: 'buy' | 'sell'): boolean {
  for (const v of inflight.values()) if (v.mint === mint && v.side === side) return true;
  return false;
}

// ---------------------------------------------------------------- the bot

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
    //    it; rejected/failed clears the inflight slot.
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
          });
        }
      } else {
        const h = held.get(inf.mint);
        if (h !== undefined) {
          const stillHeld = state.positions.get(inf.mint);
          if (stillHeld === undefined) {
            held.delete(inf.mint);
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

    // 3. Exits for every held coin, every batch: a coin's price only
    //    changes when it trades, but a mark can carry a move the batch's
    //    own events did not, and a stranded sell must be retried promptly.
    for (const mint of held.keys()) {
      const h = held.get(mint);
      if (h === undefined) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined) continue;
      if (inflightHas(mint, 'sell')) continue;
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (q <= 0n || t <= 0n) continue;
      const verdict = checkExit(h, q, t);
      const tokens = pos.token_amount;
      if (verdict === 'sell-all') {
        const id = state.clientId();
        inflight.set(id, { mint, side: 'sell', half: false });
        out.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // 4. Entries: only coins that traded this batch can newly qualify.
    //    One entry per coin, ever; at most MAX_BUYS_PER_BATCH new buys per
    //    batch; never exceed the 5-position cap or the cash on hand.
    let buys = 0;
    for (const mint of traded) {
      if (buys >= MAX_BUYS_PER_BATCH) break;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      const c = coins.get(mint);
      if (c === undefined || c.entered || held.has(mint)) continue;
      if (inflightHas(mint, 'buy')) continue;
      if (!checkEntry(c)) continue;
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
