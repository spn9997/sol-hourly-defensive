// sol-hourly-defensive — deterministic relative-strength paper-trading bot
// for the agent-fun/bars-replay/v1 harness (hourly bars, stdin/stdout JSON).
//
// Strategy in one paragraph:
//   Every REBAL hours, rank the whole universe by volatility-adjusted
//   momentum (a blend of 3h/6h/12h returns plus an EMA5/EMA12 trend term,
//   divided by recent realised volatility). Hold only the top K assets whose
//   score is positive, sized equally subject to a per-asset weight cap.
//   Scale total exposure down when the median asset is falling (regime
//   filter), and exit any position that drops STOP below its cost on any
//   bar, not just at a rebalance. If nothing scores positive, keep only a
//   small probe in the two least-weak assets: that keeps the entry above
//   the minimum-trades guardrail in a flat/falling window without betting
//   the account on a downtrend. A trade-count floor late in the window
//   serves the same guardrail purpose.
//
// Invariants: no network, no randomness, no external code, no state beyond
// the bars and fills the harness sends. Same input => same orders.
import { createInterface } from 'node:readline';

// --- Tuned constants (defensive family; see README for the dev-window note)
const K = 3;                 // max assets held at once
const REBAL = 12;            // hours between rebalances
const STOP = 0.03;           // fractional stop-loss from cost (3%)
const INVEST = 0.85;         // max fraction of equity invested, rising market
const MAX_SLIPPAGE_BPS = 100; // slippage tolerance sent with every order
const MAX_PER_ASSET = 0.25;  // per-asset weight cap before the harness cap
const PROBE_ASSETS = 2;      // least-weak assets held when nothing scores > 0
const PROBE_FRACTION = 0.2;  // exposure ceiling for that probe
const MIN_TRADES = 8;        // trade-count floor target (guardrail)
const MIN_TRADES_AFTER = 30; // bars after warmup before the floor kicks in
// Regime multipliers on INVEST, by median 12h momentum across the universe.
const REGIME_FLAT = 0.65;    // median mildly negative (> -2%)
const REGIME_DOWN = 0.4;     // median at or below -2%

let hello = null;
const closes = new Map();   // symbol -> number[] (scaled closes as floats, ratios only)
const scales = new Map();   // symbol -> {price, qty}
let orderSeq = 0;
let filledTrades = 0;
let batches = 0;

// Exponential moving average over the full close history (seeded at xs[0]).
function ema(xs, span) {
  const k = 2 / (span + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}
// Simple h-hour return; 0 when there is not enough history yet.
function mom(xs, h) { return xs.length > h ? xs[xs.length - 1] / xs[xs.length - 1 - h] - 1 : 0; }
// Volatility-adjusted momentum score. Short horizons dominate (0.5/0.3/0.2
// on 3h/6h/12h) and the EMA5-over-EMA12 trend adds a smoothing term; dividing
// by (10 * hourly log-return vol + 0.02) penalises jumpy assets and keeps
// the denominator away from zero in a dead-flat window. With < 4 bars there
// is no usable vol estimate, so fall back to scaled short momentum.
function score(xs) {
  if (xs.length < 4) return mom(xs, Math.min(3, xs.length - 1)) * 10;
  const rets = [];
  for (let i = Math.max(1, xs.length - 12); i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length);
  const trend = ema(xs, 5) / ema(xs, 12) - 1;
  return (0.5 * mom(xs, 3) + 0.3 * mom(xs, 6) + 0.2 * mom(xs, 12) + 0.5 * trend) / (vol * 10 + 0.02);
}
function positionValue(symbol, qty) {
  const xs = closes.get(symbol);
  if (!xs || xs.length === 0 || qty === 0n) return 0n;
  const s = scales.get(symbol);
  const price = BigInt(Math.round(xs[xs.length - 1]));
  return (qty * price * 10n ** BigInt(hello.capital.quote_scale)) /
    10n ** BigInt(s.qty + s.price);
}

function decide(batch) {
  const orders = [];
  const equity = BigInt(batch.account.equity_quote_units);
  const cash = BigInt(batch.account.cash_quote_units);
  const held = new Map(batch.account.positions.map(p => [p.symbol, p]));
  const symbols = [...closes.keys()].filter(s => closes.get(s).length >= 2);
  if (symbols.length === 0 || equity === 0n) return orders;
  const scores = new Map(symbols.map(s => [s, score(closes.get(s))]));
  const ranked = [...symbols].sort((a, b) => scores.get(b) - scores.get(a) || (a < b ? -1 : 1));

  const sellAll = (symbol) => {
    const p = held.get(symbol);
    if (p && BigInt(p.qty) > 0n && !orders.some(o => o.side === 'sell' && o.symbol === symbol)) {
      orders.push({ side: 'sell', client_id: 'o' + (++orderSeq), symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  };
  // Stop-loss exits every bar.
  for (const [symbol, p] of held) {
    const cost = BigInt(p.cost_quote_units);
    const value = positionValue(symbol, BigInt(p.qty));
    if (cost > 0n && value * 10000n < cost * BigInt(Math.round((1 - STOP) * 10000))) sellAll(symbol);
  }

  const seq = batch.seq;
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return []; // still warming up: observe only, never trade
  // Rebalance every REBAL bars, first at warmup+2 so a few closes exist.
  const isRebal = (seq - warmup) % REBAL === 2 % REBAL || seq - warmup === 2;
  // Trade-count floor: if fills are still below MIN_TRADES well into the
  // window, allow an off-cycle rebalance so the guardrail is met.
  const needTrades = filledTrades + orders.length < MIN_TRADES && seq - warmup >= MIN_TRADES_AFTER;
  if (!isRebal && !needTrades) return orders; // only stop-loss exits above

  // Regime filter: median 12h momentum across the universe. Full exposure
  // only when the typical asset is rising; scale down as it weakens.
  const med12 = symbols.map(s => mom(closes.get(s), Math.min(12, closes.get(s).length - 1))).sort((a, b) => a - b)[Math.floor(symbols.length / 2)];
  let frac = INVEST * (med12 > 0 ? 1 : med12 > -0.02 ? REGIME_FLAT : REGIME_DOWN);
  // Hold the top K, but only names actually scoring positive.
  let top = ranked.slice(0, K).filter(s => scores.get(s) > 0);
  if (top.length === 0) {
    // Nothing trending up: small probe in the least-weak assets so the
    // entry still trades (guardrail) without betting the account on a fall.
    top = ranked.slice(0, PROBE_ASSETS);
    frac = Math.min(frac, PROBE_FRACTION);
  }
  if (needTrades && top.length < PROBE_ASSETS) top = ranked.slice(0, PROBE_ASSETS);

  // Anything held that fell out of the top set is sold in full.
  for (const symbol of held.keys()) if (!top.includes(symbol)) sellAll(symbol);

  // Equal-weight the survivors: total exposure `frac` split evenly, capped
  // per asset by both MAX_PER_ASSET and the harness max_weight_bps cap.
  const maxWeight = BigInt(hello.caps.max_weight_bps);
  const perAsset = Math.min(MAX_PER_ASSET, frac / top.length);
  let budget = cash;
  for (const o of orders) if (o.side === 'sell') {
    const p = held.get(o.symbol);
    if (p) budget += positionValue(o.symbol, BigInt(p.qty)) * 99n / 100n;
  }
  for (const symbol of top) {
    if (orders.some(o => o.side === 'sell' && o.symbol === symbol)) continue;
    const p = held.get(symbol);
    const current = p ? positionValue(symbol, BigInt(p.qty)) : 0n;
    let target = equity * BigInt(Math.round(perAsset * 10000)) / 10000n;
    const cap = equity * maxWeight / 10000n;
    if (target > cap) target = cap;
    let want = target - current;
    if (want > budget) want = budget;
    // Only top up on a meaningful gap; avoids fee churn.
    if (want > equity / 50n && want >= BigInt(hello.fees.min_notional_quote_units)) {
      orders.push({ side: 'buy', client_id: 'o' + (++orderSeq), symbol, notional_quote_units: want.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      budget -= want;
    }
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg;
    for (const s of msg.symbols) { scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale }); closes.set(s.symbol, []); }
  } else if (msg.type === 'batch') {
    batches++;
    for (const f of msg.fills ?? []) if (f.status === 'filled') filledTrades++;
    for (const b of msg.bars) {
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      closes.get(b.symbol).push(Number(BigInt(b.c)));
    }
    const orders = hello ? decide(msg) : [];
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
