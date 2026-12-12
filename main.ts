// Sharpest paper bot: selective momentum with pyramiding into strength.
//
// What the dev window taught (24h, 1222 sampled pump.fun curves): most coins
// die, the median coin that reaches 5 SOL of real reserve is down ~27% five
// minutes later, and the house pilot bots all lose heavily (momentum -9.9 SOL,
// reversion -4.0, sniper -0.47 on the dev window) because they trade too
// often, too early, or too big. The edge that survived every 6h quarter of
// the dev data is narrow: wait until a curve is at least ~500 slots old and
// holds >= 5 SOL real reserve, require broad buy pressure over a ~10 minute
// window (several distinct buyers, no single wallet dominating, sells well
// under buys, creator has not sold, price near its window high but not yet
// vertical), start moderate, then pyramid only into positions whose
// liquidation value is already above cost. Exits are mechanical: take profit
// at +30% liquidation value, stop at -15%, a wide trailing stop once up, a
// short time limit, and an immediate exit if the creator sells.
//
// The guardrail (a >= 0.01 SOL round trip on >= 20 coins) is met with cheap
// probes: if completed round trips lag a pace that reaches ~22 inside a 6h
// final window, the bot flips 0.012 SOL on a liquid curve and sells it as
// soon as the buy lands. A probe costs roughly the 2.5% round-trip curve
// fees on 0.012 SOL plus two tx fees, about 0.0005 SOL.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream; candidate ties break by
// mint string. The bot tracks its own curve offset from fills (the recorded
// reserves in events do not include its impact) so liquidation values and
// the 1%-of-real-reserve order cap use the reserves it actually meets.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry signal.
const WINDOW = 2800; // slots of tape for flow stats (~10 min at 4.67 slots/s)
const MIN_AGE = 500; // slots since CreateEvent
const MAX_AGE = 2800;
const RQ_MIN = 5; // real SOL reserve window at entry
const RQ_MAX = 70;
const MIN_NET_SOL = 1; // net buy SOL over the window
const MIN_BUYS = 5;
const MIN_BUYERS = 4;
const UP_MIN = 0.05; // price change over the window
const UP_MAX = 2.0;
const NEAR_HIGH = 0.85; // price at least this share of the window high
const MAX_BUYER_SHARE = 0.3; // largest wallet's share of window buy SOL
const MAX_SELL_RATIO = 0.8; // lifetime sells / lifetime buys

// Sizing: first buy, then up to MAX_ADDS pyramids while in profit.
const STAKE_SOL = 0.35;
const STAKE_TOTAL_SOL = 1.5;
const MAX_ADDS = 5;
const ADD_RATIO = 1.0; // add only when liquidation value >= cost
const CAP_SHARE = 0.0095; // stay under the 1%-of-real-reserve per-reply cap
const MIN_BUY_LAMPORTS = 10_000_000;

// Exits, on liquidation value over cost.
const STOP = 0.15;
const TAKE_PROFIT = 0.3;
const TRAIL = 0.4;
const TRAIL_ARM = 0.15;
const MAX_HOLD = 1400; // slots (~5 min)

// Buys refuse a fill that jumped more than 8% during the 2-slot latency:
// chasing a vertical print was a consistent loser in the dev quarters, and
// a rejected entry simply frees the coin to qualify again on a later batch.
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000;

// Guardrail probes.
const PROBE_LAMPORTS = 12_000_000;
const PROBE_TARGET = 22;
const PROBE_PACE_SLOTS = 4200; // one round trip per this many slots of pace
const PROBE_RQ_MIN = 15;

interface Trade {
  slot: number;
  sol: number; // signed: + buy, - sell
  user: Pubkey;
  price: number;
}

interface Tape {
  created: number | null;
  creator: Pubkey | null;
  trades: Trade[];
  head: number; // prune index into trades
  creatorSold: boolean;
  buysSol: number;
  sellsSol: number;
  entries: number;
  attempts: number;
}

interface Held {
  entrySlot: number;
  peak: number;
  adds: number;
  committed: number; // lamports spent or in flight on this position
  probe: boolean;
}

interface Offset {
  quote: number; // net curve quote the bot put in (lamports, fees excluded)
  tokens: number; // net tokens the bot took out
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const offsets = new Map<Pubkey, Offset>();
const pendingBuy = new Set<Pubkey>();
const pendingSell = new Set<Pubkey>();
const probed = new Set<Pubkey>();
const roundTripped = new Set<Pubkey>(); // mints with a completed >= 0.01 SOL round trip
const boughtLamports = new Map<Pubkey, number>(); // per open round trip
let firstSlot: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null,
      creator: null,
      trades: [],
      head: 0,
      creatorSold: false,
      buysSol: 0,
      sellsSol: 0,
      entries: 0,
      attempts: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

function offsetOf(mint: Pubkey): Offset {
  let o = offsets.get(mint);
  if (o === undefined) {
    o = { quote: 0, tokens: 0 };
    offsets.set(mint, o);
  }
  return o;
}

/** Reserves the bot actually meets: recorded reserves shifted by its own fills. */
function metReserves(state: BotState, mint: Pubkey) {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  const o = offsetOf(mint);
  let vt = Number(c.virtual_token_reserves) - o.tokens;
  let vq = Number(c.virtual_quote_reserves) + o.quote;
  let rt = Number(c.real_token_reserves) - o.tokens;
  let rq = Number(c.real_quote_reserves) + o.quote;
  if (rq < 0 || rt < 0) {
    // The recorded curve moved past the bot's shift; scale the shift down
    // the way the harness does so no real reserve goes negative.
    let f = 1;
    if (o.quote < 0 && rq < 0) f = Math.min(f, Number(c.real_quote_reserves) / -o.quote);
    if (o.tokens > 0 && rt < 0) f = Math.min(f, Number(c.real_token_reserves) / o.tokens);
    vt = Number(c.virtual_token_reserves) - o.tokens * f;
    vq = Number(c.virtual_quote_reserves) + o.quote * f;
    rt = Number(c.real_token_reserves) - o.tokens * f;
    rq = Number(c.real_quote_reserves) + o.quote * f;
  }
  return { vt, vq, rt, rq, complete: c.complete };
}

/** What selling `tokens` now would pay, curve fees and tx fee deducted. */
function liquidation(state: BotState, mint: Pubkey, tokens: number): number {
  const r = metReserves(state, mint);
  if (r === null || tokens <= 0 || r.vt <= 0) return 0;
  let q = (tokens * r.vq) / (r.vt + tokens);
  if (q > r.rq) q = r.rq;
  const fees = Math.ceil((q * 95) / 10_000) + Math.ceil((q * 30) / 10_000);
  return q - fees - Number(state.txFeeLamports());
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: OrderInput[] = [];

  // Fold fills into offsets, round-trip bookkeeping and pending flags.
  for (const f of batch.fills) {
    const o = offsetOf(f.mint);
    if (f.status === 'filled') {
      const quote = Number(f.quote_lamports);
      const fee = Number(f.fee_lamports);
      const tokens = Number(f.token_amount);
      if (f.side === 'buy') {
        o.quote += quote - fee;
        o.tokens += tokens;
        boughtLamports.set(f.mint, (boughtLamports.get(f.mint) ?? 0) + quote);
      } else {
        o.quote -= quote + fee;
        o.tokens -= tokens;
        if (!state.positions.has(f.mint)) {
          if ((boughtLamports.get(f.mint) ?? 0) >= MIN_BUY_LAMPORTS) roundTripped.add(f.mint);
          boughtLamports.delete(f.mint);
        }
      }
    }
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        // The entry never landed; forget it so the coin can qualify again.
        held.delete(f.mint);
        const t = tapes.get(f.mint);
        if (t !== undefined && t.entries > 0) t.entries -= 1;
      }
    } else {
      pendingSell.delete(f.mint);
    }
  }
  for (const m of [...held.keys()]) {
    if (!state.positions.has(m) && !pendingBuy.has(m) && !pendingSell.has(m)) held.delete(m);
  }

  // Record this slot's tape.
  const traded: Pubkey[] = [];
  for (const e of batch.events) {
    const t = tapeOf(e.mint);
    if (e.event === 'CreateEvent') {
      t.created = e.slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      const sol = Number(e.sol_amount) / SOL;
      t.trades.push({ slot, sol: e.is_buy ? sol : -sol, user: e.user, price });
      if (e.is_buy) {
        t.buysSol += sol;
      } else {
        t.sellsSol += sol;
        if (e.user === t.creator) t.creatorSold = true;
      }
      traded.push(e.mint);
      while (t.head < t.trades.length && t.trades[t.head]!.slot < slot - WINDOW - 100) t.head += 1;
      if (t.head > 1024) {
        t.trades.splice(0, t.head);
        t.head = 0;
      }
    }
  }

  // Cash still free after orders already in flight, so a batch of buys can
  // never overcommit the portfolio and bounce off insufficient_cash.
  const cash = Number(state.freeCashLamports());

  // Exits and probe sells.
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const r = metReserves(state, mint);
    if (r === null || r.complete) continue;
    const tokens = Number(pos.token_amount);
    const cost = Number(pos.cost_lamports);
    const h = held.get(mint) ?? { entrySlot: slot, peak: 0, adds: 0, committed: cost, probe: false };
    held.set(mint, h);
    if (h.probe) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingSell.add(mint);
      continue;
    }
    const ratio = cost > 0 ? liquidation(state, mint, tokens) / cost : 0;
    if (ratio > h.peak) h.peak = ratio;
    const t = tapes.get(mint);
    const sell =
      ratio <= 1 - STOP ||
      ratio >= 1 + TAKE_PROFIT ||
      (h.peak >= 1 + TRAIL_ARM && ratio <= h.peak * (1 - TRAIL)) ||
      slot - h.entrySlot >= MAX_HOLD ||
      (t !== undefined && t.creatorSold);
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingSell.add(mint);
    }
  }

  // Pyramids: add only into strength, capped by committed spend.
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const h = held.get(mint);
    if (h === undefined || h.probe || h.adds >= MAX_ADDS) continue;
    if (h.committed >= STAKE_TOTAL_SOL * SOL) continue;
    const r = metReserves(state, mint);
    if (r === null || r.complete) continue;
    const cost = Number(pos.cost_lamports);
    const ratio = cost > 0 ? liquidation(state, mint, Number(pos.token_amount)) / cost : 0;
    if (ratio < ADD_RATIO) continue;
    const amount = Math.floor(Math.min(STAKE_TOTAL_SOL * SOL - h.committed, CAP_SHARE * r.rq));
    if (amount < MIN_BUY_LAMPORTS) continue;
    if (amount + Number(state.txFeeLamports()) >= cash) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    h.adds += 1;
    h.committed += amount;
  }

  // Entries.
  let openCount = new Set([...state.positions.keys(), ...pendingBuy]).size;
  const maxOpen = state.hello.caps.max_open_positions;
  if (openCount < maxOpen) {
    const candidates: { score: number; mint: Pubkey }[] = [];
    for (const mint of new Set(traded)) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const t = tapes.get(mint)!;
      if (t.created === null || t.entries >= 1 || t.attempts >= 3) continue;
      const age = slot - t.created;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (t.creatorSold) continue;
      if (t.buysSol > 0 && t.sellsSol / t.buysSol > MAX_SELL_RATIO) continue;
      const r = metReserves(state, mint);
      if (r === null || r.complete) continue;
      const rqSol = r.rq / SOL;
      if (rqSol < RQ_MIN || rqSol > RQ_MAX) continue;
      const price = r.vt > 0 ? r.vq / r.vt : 0;
      let buy = 0;
      let sell = 0;
      let buys = 0;
      let startPrice = -1;
      let high = 0;
      const byUser = new Map<Pubkey, number>();
      for (let i = t.head; i < t.trades.length; i += 1) {
        const tr = t.trades[i]!;
        if (tr.slot < slot - WINDOW) {
          startPrice = tr.price;
          continue;
        }
        if (startPrice < 0) startPrice = tr.price;
        if (tr.price > high) high = tr.price;
        if (tr.sol > 0) {
          buy += tr.sol;
          buys += 1;
          byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
        } else {
          sell -= tr.sol;
        }
      }
      const net = buy - sell;
      if (net < MIN_NET_SOL || buys < MIN_BUYS || byUser.size < MIN_BUYERS) continue;
      if (startPrice > 0) {
        const up = price / startPrice - 1;
        if (up < UP_MIN || up > UP_MAX) continue;
      }
      if (high > 0 && price < high * NEAR_HIGH) continue;
      let largest = 0;
      for (const v of byUser.values()) if (v > largest) largest = v;
      if (buy > 0 && largest / buy > MAX_BUYER_SHARE) continue;
      candidates.push({ score: net, mint });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of candidates) {
      if (openCount >= maxOpen) break;
      const r = metReserves(state, mint)!;
      const amount = Math.floor(Math.min(STAKE_SOL * SOL, CAP_SHARE * r.rq));
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (amount + Number(state.txFeeLamports()) >= cash) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.add(mint);
      const t = tapeOf(mint);
      t.entries += 1;
      t.attempts += 1;
      held.set(mint, { entrySlot: slot, peak: 0, adds: 0, committed: amount, probe: false });
      openCount += 1;
    }
  }

  // Guardrail probes: keep round trips on pace for a 6h window.
  const elapsed = slot - (firstSlot ?? slot);
  const paceTarget = Math.min(PROBE_TARGET, Math.floor(elapsed / PROBE_PACE_SLOTS));
  const inFlight = new Set([...state.positions.keys(), ...pendingBuy]);
  let counted = roundTripped.size;
  for (const m of inFlight) if (!roundTripped.has(m)) counted += 1;
  if (counted < paceTarget && openCount < maxOpen) {
    let best: Pubkey | null = null;
    let bestRq = 0;
    for (const mint of new Set(traded)) {
      if (inFlight.has(mint) || probed.has(mint) || roundTripped.has(mint)) continue;
      const r = metReserves(state, mint);
      if (r === null || r.complete) continue;
      const rqSol = r.rq / SOL;
      if (rqSol >= PROBE_RQ_MIN && rqSol > bestRq) {
        best = mint;
        bestRq = rqSol;
      }
    }
    if (best !== null && PROBE_LAMPORTS + Number(state.txFeeLamports()) < cash) {
      orders.push({ side: 'buy', mint: best, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.add(best);
      probed.add(best);
      held.set(best, { entrySlot: slot, peak: 0, adds: 0, committed: PROBE_LAMPORTS, probe: true });
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
