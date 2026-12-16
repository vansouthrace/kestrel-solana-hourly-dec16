// Washout Dip Rotation: a deterministic hourly-bars bot for the solana-bars-1h replay.
//
// Idea: on 1h bars these Solana majors/memecoins mean-revert after a washout far more
// reliably than they trend, and the bar to beat is equal-weight buy-and-hold. So the bot
// sits in cash, buys only multi-horizon dips that already show a first sign of a bounce,
// sizes them under the 25% weight cap, and exits on a modest take-profit, a trailing
// give-back, a hard stop, or a time stop. Cash is the default position: in a falling
// 72h window, not holding is most of the edge over buy-and-hold.
//
// Self-contained: speaks agent-fun/bars-replay/v1 directly (one JSON line per batch on
// stdin, one reply line on stdout). No clock, no randomness, no network, no env reads,
// so the two graded executions produce byte-identical action logs.

import { createInterface } from 'node:readline';

type AnyObj = Record<string, any>;

const MAX_POSITIONS = 4;
const BASE_WEIGHT = 0.19; // of equity, scaled by dip strength, hard-capped below 25%
const MAX_WEIGHT = 0.238;
const TAKE_PROFIT = 0.026;
const TRAIL_ARM = 0.01; // trailing exit arms once up 1%
const TRAIL_GIVEBACK = 0.009; // and fires on a 0.9% fall from the peak close
const HARD_STOP = -0.045;
const TIME_STOP_BARS = 20;
const COOLDOWN_BARS = 3;
const BUY_SLIPPAGE_BPS = 220;
const SELL_SLIPPAGE_BPS = 350;

interface SymState {
  closes: number[];
  lastClose: number;
  lastHigh: number;
  lastLow: number;
  entrySeq: number; // seq when the current position first appeared, -1 when flat
  entryPrice: number; // cost-implied entry close scale
  peakClose: number;
  cooldownUntil: number;
  adds: number;
}

let hello: AnyObj | null = null;
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
let fillsSeen = 0;
let orderCounter = 0;
const syms = new Map<string, SymState>();
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (!s) {
    s = {
      closes: [],
      lastClose: 0,
      lastHigh: 0,
      lastLow: 0,
      entrySeq: -1,
      entryPrice: 0,
      peakClose: 0,
      cooldownUntil: -1,
      adds: 0,
    };
    syms.set(symbol, s);
  }
  return s;
}

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const past = closes[closes.length - 1 - bars];
  if (past <= 0) return null;
  return closes[closes.length - 1] / past - 1;
}

function ema(closes: number[], span: number): number | null {
  if (closes.length < span) return null;
  const k = 2 / (span + 1);
  let v = closes[closes.length - span];
  for (let i = closes.length - span + 1; i < closes.length; i++) v = closes[i] * k + v * (1 - k);
  return v;
}

function rsi(closes: number[], span: number): number | null {
  if (closes.length <= span) return null;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - span; i < closes.length; i++) {
    const d = closes[i] / closes[i - 1] - 1;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

// Dip score: how washed out a symbol is across horizons, in "percent of dip" units.
// Returns null when the symbol is not washed out enough to buy.
function dipScore(s: SymState, relax: number): number | null {
  const r3 = retOver(s.closes, 3);
  const r6 = retOver(s.closes, 6);
  const r12 = retOver(s.closes, 12);
  const r24 = retOver(s.closes, 24);
  const e12 = ema(s.closes, 12);
  const belowEma = e12 !== null && e12 > 0 ? s.lastClose / e12 - 1 : null;
  const r = rsi(s.closes, 14);

  let score = 0;
  let triggered = false;
  if (r6 !== null && r6 <= -0.022 * relax) { triggered = true; score += -r6 * 1.4; }
  if (r12 !== null && r12 <= -0.032 * relax) { triggered = true; score += -r12; }
  if (r24 !== null && r24 <= -0.045 * relax) { triggered = true; score += -r24 * 0.7; }
  if (!triggered) return null;
  if (belowEma !== null && belowEma > -0.004) return null; // not actually stretched
  if (r !== null && r > 46) return null; // dip already bounced, chasing now
  // Falling-knife guard: skip a bar that is still in free fall with a weak close.
  const r1 = retOver(s.closes, 1);
  const range = s.lastHigh - s.lastLow;
  const closeLoc = range > 0 ? (s.lastClose - s.lastLow) / range : 0.5;
  if (r1 !== null && r1 < -0.028 && closeLoc < 0.3) return null;
  if (closeLoc > 0.55) score *= 1.15; // buyers already stepping in
  if (r !== null && r < 30) score *= 1.1;
  return score;
}

function decide(seq: number): AnyObj[] {
  const orders: AnyObj[] = [];
  if (!hello) return orders;
  const caps = hello.caps ?? {};
  const maxOrders = Math.min(caps.max_orders_per_bar ?? 16, 16);
  const minNotional = BigInt(hello.fees?.min_notional_quote_units ?? '1000000');
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return orders;

  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0n ? 1 - Number(equity) / Number(peakEquity) : 0;
  // De-risk sizing as drawdown grows; the guardrail is 25%, stay far from it.
  let riskScale = drawdown > 0.14 ? 0.35 : drawdown > 0.08 ? 0.6 : 1;
  // Market-breadth gate: when SOL itself is in a steep 12h slide and most of the
  // universe is red with it, dips are a falling market, not idiosyncratic washouts.
  // Demand more of them (smaller size) instead of catching the whole tape.
  const solState = syms.get('SOL');
  const sol12 = solState ? retOver(solState.closes, 12) : null;
  let redCount = 0;
  let counted = 0;
  for (const meta of hello.symbols ?? []) {
    const r12 = retOver(symState(meta.symbol).closes, 12);
    if (r12 === null) continue;
    counted += 1;
    if (r12 < -0.01) redCount += 1;
  }
  const broadSlide = sol12 !== null && sol12 < -0.035 && counted > 0 && redCount / counted >= 0.7;
  if (broadSlide) riskScale *= 0.55;

  // --- exits first: they free slots and cash for the next bar ---
  for (const [symbol, pos] of positions) {
    const s = symState(symbol);
    if (s.entryPrice <= 0 || s.lastClose <= 0) continue;
    if (s.lastClose > s.peakClose) s.peakClose = s.lastClose;
    const ret = s.lastClose / s.entryPrice - 1;
    const heldBars = s.entrySeq >= 0 ? seq - s.entrySeq : 0;
    const trailHit = s.peakClose / s.entryPrice - 1 >= TRAIL_ARM
      && s.lastClose <= s.peakClose * (1 - TRAIL_GIVEBACK);
    const overbought = (retOver(s.closes, 12) ?? 0) > 0.035 && ret > 0.012;
    if (ret >= TAKE_PROFIT || ret <= HARD_STOP || trailHit || overbought || heldBars >= TIME_STOP_BARS) {
      if (orders.length < maxOrders && !pendingSells.has(symbol)) {
        orders.push({
          side: 'sell',
          client_id: `x${++orderCounter}`,
          symbol,
          qty: pos.qty.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSells.add(symbol);
        s.cooldownUntil = seq + COOLDOWN_BARS;
      }
    }
  }

  // --- staged add: one extra tranche, only into a position that washed out a
  // further ~2% below entry while the dip signal is still on, and only while the
  // total weight stays under the cap. Averaging into strength is banned; averaging
  // into a deeper washout at half size is the whole point of the rotation. ---
  for (const [symbol, pos] of positions) {
    const s = symState(symbol);
    if (s.adds >= 1 || s.entryPrice <= 0 || pendingSells.has(symbol) || pendingBuys.has(symbol)) continue;
    const ret = s.lastClose / s.entryPrice - 1;
    if (ret > -0.02 || ret <= HARD_STOP + 0.01) continue;
    if (dipScore(s, 1) === null) continue;
    const meta = (hello.symbols ?? []).find((m: AnyObj) => m.symbol === symbol);
    if (!meta) continue;
    const quoteScale = BigInt(hello.capital?.quote_scale ?? 6);
    const valueNow = (pos.qty * BigInt(Math.round(s.lastClose)) * 10n ** quoteScale)
      / 10n ** BigInt(meta.qty_scale + meta.price_scale);
    const capRoom = BigInt(Math.floor(Number(equity) * ((caps.max_weight_bps ?? 2500) / 10000) * 0.96)) - valueNow;
    let notional = BigInt(Math.floor(Number(equity) * 0.09 * riskScale));
    if (notional > capRoom) notional = capRoom;
    if (notional > cash) notional = cash;
    if (notional < minNotional * 8n || orders.length >= maxOrders) continue;
    orders.push({
      side: 'buy',
      client_id: `a${++orderCounter}`,
      symbol,
      notional_quote_units: notional.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuys.add(symbol);
    s.adds += 1;
  }

  // --- entries: rank washed-out symbols, buy the deepest few ---
  // Guardrail insurance: at least 8 trades. If the window is passing with too few
  // fills, progressively relax the dip thresholds (still dip-only, never chase).
  const relax = fillsSeen >= 8 ? 1 : seq > 52 ? 0.38 : seq > 36 ? 0.55 : seq > 22 ? 0.78 : 1;
  const openCount = positions.size + pendingBuys.size - pendingSells.size;
  let slots = Math.min(MAX_POSITIONS, caps.max_open_positions ?? MAX_POSITIONS) - openCount;
  if (slots > 0 && cash > minNotional * 4n) {
    const cands: { symbol: string; score: number }[] = [];
    for (const meta of hello.symbols ?? []) {
      const symbol = meta.symbol as string;
      if (positions.has(symbol) || pendingBuys.has(symbol)) continue;
      const s = symState(symbol);
      if (s.closes.length < 7 || seq < s.cooldownUntil) continue;
      const score = dipScore(s, relax);
      if (score !== null) cands.push({ symbol, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    let spendable = cash;
    for (const c of cands) {
      if (slots <= 0 || orders.length >= maxOrders) break;
      const strength = Math.min(1.25, 0.75 + c.score * 6);
      let weight = Math.min(MAX_WEIGHT, BASE_WEIGHT * strength) * riskScale;
      let notional = BigInt(Math.floor(Number(equity) * weight));
      const capRoom = BigInt(Math.floor(Number(equity) * ((caps.max_weight_bps ?? 2500) / 10000) * 0.96));
      if (notional > capRoom) notional = capRoom;
      if (notional > spendable) notional = spendable;
      if (notional < minNotional * 8n) continue;
      orders.push({
        side: 'buy',
        client_id: `b${++orderCounter}`,
        symbol: c.symbol,
        notional_quote_units: notional.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuys.add(c.symbol);
      spendable -= notional;
      slots -= 1;
    }
  }
  return orders;
}

function applyBatch(batch: AnyObj): void {
  for (const bar of batch.bars ?? []) {
    const s = symState(bar.symbol);
    s.lastClose = Number(BigInt(bar.c));
    s.lastHigh = Number(BigInt(bar.h));
    s.lastLow = Number(BigInt(bar.l));
    s.closes.push(s.lastClose);
    if (s.closes.length > 96) s.closes.shift();
  }
  for (const fill of batch.fills ?? []) {
    if (fill.status === 'filled') fillsSeen += 1;
    pendingBuys.delete(fill.symbol);
    pendingSells.delete(fill.symbol);
  }
  const account = batch.account ?? {};
  cash = BigInt(account.cash_quote_units ?? '0');
  equity = BigInt(account.equity_quote_units ?? account.cash_quote_units ?? '0');
  const seen = new Set<string>();
  for (const p of account.positions ?? []) {
    seen.add(p.symbol);
    const qty = BigInt(p.qty);
    const cost = BigInt(p.cost_quote_units ?? '0');
    positions.set(p.symbol, { qty, cost });
    const s = symState(p.symbol);
    if (s.entrySeq < 0) {
      s.entrySeq = batch.seq;
      s.peakClose = s.lastClose;
      s.adds = 0;
    }
    // Cost-implied entry price on the close scale: value(qty, price) = cost, and
    // value scales linearly in price, so entry = lastClose * cost / valueAtClose.
    const meta = (hello?.symbols ?? []).find((m: AnyObj) => m.symbol === p.symbol);
    if (meta && qty > 0n && s.lastClose > 0) {
      const quoteScale = BigInt(hello?.capital?.quote_scale ?? 6);
      const valueAtClose = (qty * BigInt(Math.round(s.lastClose)) * 10n ** quoteScale)
        / 10n ** BigInt(meta.qty_scale + meta.price_scale);
      if (valueAtClose > 0n) s.entryPrice = s.lastClose * (Number(cost) / Number(valueAtClose));
    }
  }
  for (const symbol of [...positions.keys()]) {
    if (!seen.has(symbol)) {
      positions.delete(symbol);
      const s = symState(symbol);
      s.entrySeq = -1;
      s.entryPrice = 0;
      s.peakClose = 0;
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: AnyObj;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg;
    cash = BigInt(msg.capital?.quote_units ?? '0');
    equity = cash;
    peakEquity = cash;
    return;
  }
  if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg.seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  // done: no reply
});
