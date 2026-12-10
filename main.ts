// Pump.fun 6h Paper Sprint — early-momentum bot (v12).
//
// v9.1 (band 1.4–2.5x, >=14 buyers, size 0.02) graded -0.0309 SOL on
// dev — 7.5x better than the grinder's -0.232, gross edge positive
// (+0.055) but eaten by 0.086 of fees; its stress copies were
// uniformly negative (16/16 between -0.07 and -0.27).
// v10 (band 1.5–2.2x, >=16 buyers, size 0.05) graded -0.0371: win rate
// rose to 37.7% but gross edge per unit FELL — the tighter filter
// selected weaker continuation. Reverted.
// v11 = v9.1 settings + two sim-verified refinements: (1) skip any
// coin whose CREATOR has sold within the last 50 trades (creator dump
// = distribution; sim: -0.054 -> -0.035 on identical rules), and
// (2) time-stop shortened 300 -> 150 trades (sim: -> -0.026, the best
// faithful-sim score of the family). Sim is a ranking tool only;
// grade-local decides. v11 graded -0.00103 SOL on dev (86 RT, win
// 32.6%, DD 1.1%) — statistical breakeven, best of the whole session.
// v12: take-half raised +50% -> +60% (the one micro-variant that
// clearly improved the faithful sim: -0.026 -> -0.012).
//
//
// v1–v8 (grinder: enter after +15%/100 trades at >=1.5x create) all lost
// on the dev window; best was -0.232 SOL at a 22.8% win rate. Offline
// replay of the full dev dataset (157 v6-rule entries) showed why: the
// grinder usually enters AFTER the price has already pulled back from
// its peak (dip entries averaged -0.0011 SOL each) and nearly all of the
// loss came from the few positions that gapped through the -20% stop.
//
// v9 changes the entry family entirely, per the same offline replay:
// enter YOUNG coins (trades 26–400 of the coin's life) while momentum
// is fresh — price 1.4–2.5x the create price, at least 14 DISTINCT
// buyers among the last 20 trades, >=0.4 SOL of buy volume in the last
// 20 trades, and price within 8% of its running peak (never chase a
// dip). Exits: take half at +50%, trailing stop -15% from peak, hard
// stop -20% from entry, and a 300-trade time-stop so capital recycles
// into fresh momentum instead of rotting in stalled coins.
// Offline sim of this exact rule set: +0.00094 SOL average over 145
// entries, positive in all four 6h slices of the dev window — the first
// design measured positive in every slice. (Sim is optimistic vs the
// real grader; grade-local is the arbiter.)
//
// No clock, no randomness, no env: every decision is a pure function of
// the hello message and the batches seen so far, so two runs produce
// byte-identical action logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// ---- tunables (all in integer units; bps = 1/10000) ----
const SIZE_SOL = 20_000_000n; // 0.02 SOL per entry
const MIN_TRADE_IDX = 26; // earliest entry: coin's 26th trade
const MAX_TRADE_IDX = 400; // latest entry: coin's 400th trade
const MULT_LO_NUM = 7n; // price >= 1.4x create (7/5)
const MULT_LO_DEN = 5n;
const MULT_HI_NUM = 5n; // price <= 2.5x create (5/2)
const MULT_HI_DEN = 2n;
const FLOW_WIN = 20; // flow window (trades)
const HIST_KEEP = 50; // trades kept per coin (creator-dump lookback)
const MIN_DISTINCT_BUYERS = 14; // distinct buyers among last FLOW_WIN trades
const MIN_BUY_VOL = 400_000_000n; // >=0.4 SOL of buys in last FLOW_WIN trades
const PEAK_DD_BPS = 800; // price within 8% of running peak
const TP1_BPS = 6000; // +60% -> sell half (v12: raised from +50%; faithful sim -0.027 -> -0.012)
const TRAIL_BPS = 1500; // -15% from peak -> sell all
const STOP_BPS = 2000; // -20% from entry -> sell all
const TIME_STOP_TRADES = 150; // exit after 150 further trades of the coin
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
  user: string;
}

interface Coin {
  createQ: bigint | null;
  createT: bigint | null;
  creator: string | null;
  trades: number; // trades seen so far
  recent: TradePoint[]; // last HIST_KEEP trades
  peakQ: bigint; // reserves at the highest price seen so far
  peakT: bigint;
  lastQ: bigint; // reserves after the latest trade
  lastT: bigint;
  entered: boolean;
}

interface Held {
  entryQ: bigint;
  entryT: bigint;
  peakQ: bigint;
  peakT: bigint;
  entryTrades: number; // coin trade count when the buy filled
  tp1Done: boolean;
}

type ExitVerdict = 'hold' | 'take-half' | 'sell-all';

// ---------------------------------------------------------------- state

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
// client_id -> { mint, side, half } for orders still awaiting a fill
const inflight = new Map<string, { mint: string; side: 'buy' | 'sell'; half: boolean }>();

// ---------------------------------------------------------------- pure price math (bigint, exact)

function priceUpBy(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, bps: number): boolean {
  // price(a) > price(b) * (1 + bps/10000)
  // aQ/aT > (bQ/bT)(BPS+bps)/BPS  <=>  aQ*bT*BPS > bQ*aT*(BPS+bps)
  return aQ * bT * BPS > bQ * aT * (BPS + BigInt(bps));
}

function priceDownBy(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, bps: number): boolean {
  // price(a) < price(b) * (1 - bps/10000)
  return aQ * bT * BPS < bQ * aT * (BPS - BigInt(bps));
}

function priceAtLeast(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, num: bigint, den: bigint): boolean {
  // price(a) >= price(b) * num/den
  // aQ/aT >= (bQ/bT)(num/den)  <=>  aQ*bT*den >= bQ*aT*num
  return aQ * bT * den >= bQ * aT * num;
}

function priceAtMost(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint, num: bigint, den: bigint): boolean {
  // price(a) <= price(b) * num/den
  // aQ/aT <= (bQ/bT)(num/den)  <=>  aQ*bT*den <= bQ*aT*num
  return aQ * bT * den <= bQ * aT * num;
}

function priceAbove(aQ: bigint, aT: bigint, bQ: bigint, bT: bigint): boolean {
  // price(a) > price(b)
  return aQ * bT > bQ * aT;
}

// ---------------------------------------------------------------- pure checkers

/** Entry rule, checked only on a coin that traded this batch. */
function checkEntry(c: Coin): boolean {
  if (c.createQ === null || c.createT === null) return false;
  if (c.trades < MIN_TRADE_IDX || c.trades > MAX_TRADE_IDX) return false;
  if (c.recent.length < FLOW_WIN) return false;
  if (!priceAtLeast(c.lastQ, c.lastT, c.createQ, c.createT, MULT_LO_NUM, MULT_LO_DEN)) return false;
  if (!priceAtMost(c.lastQ, c.lastT, c.createQ, c.createT, MULT_HI_NUM, MULT_HI_DEN)) return false;
  if (priceDownBy(c.lastQ, c.lastT, c.peakQ, c.peakT, PEAK_DD_BPS)) return false;
  // Creator-dump filter: the coin's creator selling within the kept
  // history means distribution, not accumulation — never enter.
  if (c.creator !== null) {
    for (const p of c.recent) {
      if (!p.buy && p.user === c.creator) return false;
    }
  }
  const buyers = new Set<string>();
  let buyVol = 0n;
  for (let i = c.recent.length - FLOW_WIN; i < c.recent.length; i++) {
    const p = c.recent[i]!;
    if (p.buy) {
      buyers.add(p.user);
      buyVol += p.sol;
    }
  }
  if (buyers.size < MIN_DISTINCT_BUYERS) return false;
  return buyVol >= MIN_BUY_VOL;
}

/** Exit rule for a held coin at its current price; also refreshes the peak. */
function checkExit(h: Held, c: Coin, q: bigint, t: bigint): ExitVerdict {
  if (priceAbove(q, t, h.peakQ, h.peakT)) {
    h.peakQ = q;
    h.peakT = t;
  }
  if (!h.tp1Done && priceUpBy(q, t, h.entryQ, h.entryT, TP1_BPS)) return 'take-half';
  if (priceDownBy(q, t, h.peakQ, h.peakT, TRAIL_BPS)) return 'sell-all';
  if (priceDownBy(q, t, h.entryQ, h.entryT, STOP_BPS)) return 'sell-all';
  if (c.trades - h.entryTrades >= TIME_STOP_TRADES) return 'sell-all';
  return 'hold';
}

// ---------------------------------------------------------------- helpers

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createQ: null,
      createT: null,
      creator: null,
      trades: 0,
      recent: [],
      peakQ: 0n,
      peakT: 1n,
      lastQ: 0n,
      lastT: 1n,
      entered: false,
    };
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
    //    or halves it; rejected/failed clears the inflight slot.
    for (const f of batch.fills) {
      const inf = inflight.get(f.client_id);
      if (inf === undefined) continue; // harness close (_complete_/_flatten_)
      inflight.delete(f.client_id);
      if (f.status !== 'filled') continue;
      if (inf.side === 'buy') {
        const c = state.curves.get(inf.mint);
        const h = state.positions.get(inf.mint);
        const tracked = coins.get(inf.mint);
        if (c !== undefined && h !== undefined) {
          held.set(inf.mint, {
            entryQ: c.virtual_quote_reserves,
            entryT: c.virtual_token_reserves,
            peakQ: c.virtual_quote_reserves,
            peakT: c.virtual_token_reserves,
            entryTrades: tracked !== undefined ? tracked.trades : 0,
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
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint);
        const q = BigInt(e.virtual_quote_reserves);
        const t = BigInt(e.virtual_token_reserves);
        c.trades++;
        c.recent.push({ q, t, buy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
        if (c.recent.length > HIST_KEEP) c.recent.shift();
        c.lastQ = q;
        c.lastT = t;
        if (c.peakT === 1n && c.peakQ === 0n) {
          c.peakQ = q;
          c.peakT = t;
        } else if (priceAbove(q, t, c.peakQ, c.peakT)) {
          c.peakQ = q;
          c.peakT = t;
        }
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
      const tracked = coins.get(mint);
      if (pos === undefined || curve === undefined || tracked === undefined) continue;
      if (inflightHas(mint, 'sell')) continue;
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (q <= 0n || t <= 0n) continue;
      const verdict = checkExit(h, tracked, q, t);
      const tokens = pos.token_amount;
      if (verdict === 'take-half') {
        const half = tokens / 2n;
        if (half > 0n) {
          const id = state.clientId();
          inflight.set(id, { mint, side: 'sell', half: true });
          out.push({ side: 'sell', client_id: id, mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
          h.tp1Done = true;
        }
      } else if (verdict === 'sell-all') {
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
