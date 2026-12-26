// sol-hourly-defensive
// ====================
//
// A deterministic, defensive, relative-strength paper-trading bot for the
// `agent-fun/bars-replay/v1` harness. The harness speaks newline-delimited
// JSON over stdin/stdout: it first sends a `hello` message describing the
// tradable universe, capital, fee schedule and position caps, then a stream
// of hourly `batch` messages, each carrying the latest bar for every symbol,
// any fills from earlier orders, and the current account state. For every
// batch this program replies with exactly one `reply` line containing the
// orders it wants placed (possibly none).
//
// Strategy summary
// ----------------
// Capital preservation comes first; return-seeking is deliberately modest.
//
//   1. Rank, don't predict. Every REBAL hours the whole universe is ranked
//      by volatility-adjusted momentum: a blend of 3h / 6h / 12h returns
//      plus an EMA5-over-EMA12 trend term, divided by recent realised
//      volatility. Fast, smooth risers score highest; jumpy assets are
//      penalised even when their raw return looks attractive.
//
//   2. Hold only strength. At most K assets are held, and only those whose
//      score is strictly positive. Survivors are equal-weighted, subject to
//      a per-asset weight cap (and the harness's own weight cap). Anything
//      held that falls out of the top set is sold in full at the rebalance.
//
//   3. Respect the regime. Total exposure is scaled by the median asset's
//      12h momentum. Full exposure (INVEST of equity) is used only when the
//      typical asset is rising; exposure is cut when the median is mildly
//      negative, and cut harder when it is down 2% or more. In a falling
//      window, cash is the defensive position.
//
//   4. Cut losers promptly. A stop-loss is checked on every bar, not just
//      at rebalances: any position worth STOP (3%) less than its cost is
//      exited in full immediately.
//
//   5. Keep trading, lightly, when nothing qualifies. If no asset scores
//      positive, a small probe position (at most PROBE_FRACTION of equity)
//      is held in the two least-weak assets instead of sitting completely
//      idle. Together with a trade-count floor that permits an off-cycle
//      rebalance late in the window, this keeps the entry above the
//      minimum-trades guardrail without betting the account on a downtrend.
//
//   6. Avoid churn. Existing positions are only topped up when the gap to
//      target exceeds 2% of equity and clears the harness minimum notional,
//      so fees are not spent on cosmetic rebalancing. Every order carries
//      a MAX_SLIPPAGE_BPS slippage tolerance.
//
// Invariants
// ----------
//   * No network access, no filesystem access, no randomness, no clock.
//   * No dependencies beyond Node's built-in `node:readline`.
//   * State is only what the harness has sent: the `hello` terms, the close
//      history per symbol, and a count of filled trades.
//   * Deterministic: identical input lines produce identical orders. Score
//      ties are broken alphabetically by symbol so ranking never depends on
//      map iteration order.
//   * Money arithmetic uses BigInt quote units throughout, so sizing never
//      suffers floating-point drift; floats are used only for ratios
//      (returns, scores), where exactness does not matter.
//
// Run with:  node main.ts        (Node 22+)
import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Tuned constants (defensive parameter family; see README for the dev-window
// backtest note). These are intentionally conservative: a short final window
// rewards avoiding a large drawdown more than chasing the last percent.
// ---------------------------------------------------------------------------
const K = 3;                  // maximum number of assets held at once
const REBAL = 12;             // hours between scheduled rebalances
const STOP = 0.03;            // stop-loss: exit at 3% below cost
const INVEST = 0.85;          // max fraction of equity invested when rising
const MAX_SLIPPAGE_BPS = 100; // slippage tolerance attached to every order
const MAX_PER_ASSET = 0.25;   // per-asset weight cap (before harness cap)
const PROBE_ASSETS = 2;       // least-weak assets held when nothing scores > 0
const PROBE_FRACTION = 0.2;   // exposure ceiling for that defensive probe
const MIN_TRADES = 8;         // trade-count floor target (guardrail)
const MIN_TRADES_AFTER = 30;  // bars after warmup before the floor activates
// Regime multipliers applied to INVEST, keyed by the median 12h momentum
// across the universe (see decide()).
const REGIME_FLAT = 0.65;     // median mildly negative (above -2%)
const REGIME_DOWN = 0.4;      // median at or below -2%

// ---------------------------------------------------------------------------
// Mutable state, populated purely from harness messages.
// ---------------------------------------------------------------------------
let hello = null;             // the harness `hello` terms, once received
const closes = new Map();     // symbol -> number[] of scaled closes (ratios only)
const scales = new Map();     // symbol -> { price, qty } decimal scales
let orderSeq = 0;             // counter for unique client order ids
let filledTrades = 0;         // fills reported by the harness so far
let batches = 0;              // batches seen so far (bookkeeping)

// ---------------------------------------------------------------------------
// Small numeric helpers. `xs` is a symbol's close history, oldest first.
// ---------------------------------------------------------------------------

// Exponential moving average over the full history, seeded at the first
// close. With span 5 vs 12 this gives the short/long trend comparison used
// in the score; seeding (rather than an SMA warm start) is fine because the
// seed's influence decays within a few bars.
function ema(xs, span) {
  const k = 2 / (span + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}

// Simple h-hour return (latest close vs the close h bars ago).
// Returns 0 when there is not enough history yet, so early bars contribute
// a neutral term instead of throwing or fabricating a move.
function mom(xs, h) {
  if (xs.length <= h) return 0;
  const base = xs[xs.length - 1 - h];
  // A zero/non-finite base (corrupt or placeholder bar) must not poison
  // the ranking with NaN/Infinity; treat that horizon as neutral.
  return base > 0 && Number.isFinite(xs[xs.length - 1])
    ? xs[xs.length - 1] / base - 1
    : 0;
}

// Volatility-adjusted momentum score for one asset.
//
//   numerator   = 0.5*mom3 + 0.3*mom6 + 0.2*mom12 + 0.5*trend
//   denominator = 10 * hourly log-return volatility + 0.02
//
// Short horizons dominate because the holding period between rebalances is
// only 12 hours; the EMA5/EMA12 trend term smooths single-bar spikes. The
// denominator penalises jumpy assets, and the +0.02 floor keeps it away
// from zero in a dead-flat window (where every numerator is ~0 anyway).
// With fewer than 4 bars there is no usable volatility estimate, so the
// score falls back to scaled short momentum.
function score(xs) {
  if (xs.length < 4) return mom(xs, Math.min(3, xs.length - 1)) * 10;
  const rets = [];
  for (let i = Math.max(1, xs.length - 12); i < xs.length; i++) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(
    rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length,
  );
  const trend = ema(xs, 5) / ema(xs, 12) - 1;
  return (0.5 * mom(xs, 3) + 0.3 * mom(xs, 6) + 0.2 * mom(xs, 12) + 0.5 * trend)
    / (vol * 10 + 0.02);
}

// Current value, in quote units (BigInt), of `qty` units of `symbol` at its
// latest close. The harness quotes prices and quantities as integers scaled
// by 10^price_scale and 10^qty_scale, and equity in units scaled by
// 10^quote_scale, hence the rescaling below. Returns 0n for an unknown
// symbol, no bars yet, or a zero quantity.
function positionValue(symbol, qty) {
  const xs = closes.get(symbol);
  if (!xs || xs.length === 0 || qty === 0n) return 0n;
  const s = scales.get(symbol);
  const price = BigInt(Math.round(xs[xs.length - 1]));
  return (qty * price * 10n ** BigInt(hello.capital.quote_scale))
    / 10n ** BigInt(s.qty + s.price);
}

// ---------------------------------------------------------------------------
// decide(batch) -> orders[]
//
// The whole strategy in one pure-ish step: given the account state in the
// batch and the close history accumulated so far, produce this bar's orders.
// Called once per batch; see the strategy summary at the top of the file.
// ---------------------------------------------------------------------------
function decide(batch) {
  const orders = [];
  const equity = BigInt(batch.account.equity_quote_units);
  const cash = BigInt(batch.account.cash_quote_units);
  const held = new Map(batch.account.positions.map((p) => [p.symbol, p]));

  // Only symbols with at least two closes can be scored or compared.
  const symbols = [...closes.keys()].filter((s) => closes.get(s).length >= 2);
  if (symbols.length === 0 || equity === 0n) return orders;

  // Rank the universe best-first; alphabetical tie-break for determinism.
  const scores = new Map(symbols.map((s) => [s, score(closes.get(s))]));
  const ranked = [...symbols].sort(
    (a, b) => scores.get(b) - scores.get(a) || (a < b ? -1 : 1),
  );

  // Queue a full exit of `symbol`, at most once per bar. Sells are sized by
  // quantity (the whole position), buys below by notional.
  const sellAll = (symbol) => {
    const p = held.get(symbol);
    if (p && BigInt(p.qty) > 0n
      && !orders.some((o) => o.side === 'sell' && o.symbol === symbol)) {
      orders.push({
        side: 'sell',
        client_id: 'o' + (++orderSeq),
        symbol,
        qty: p.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  };

  // Stop-loss exits are evaluated on every bar, ahead of any rebalance
  // logic: a position now worth less than (1 - STOP) of its cost is sold.
  // Compared in integers (scaled by 10000) to avoid float rounding at the
  // threshold.
  for (const [symbol, p] of held) {
    const cost = BigInt(p.cost_quote_units);
    const value = positionValue(symbol, BigInt(p.qty));
    if (cost > 0n && value * 10000n < cost * BigInt(Math.round((1 - STOP) * 10000))) {
      sellAll(symbol);
    }
  }

  // Warmup bars are for observation only: never trade, even to stop out
  // (there should be no positions yet in any case).
  const seq = batch.seq;
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return [];

  // Scheduled rebalances run every REBAL bars, the first one 2 bars after
  // warmup ends so at least a few closes exist for scoring.
  const isRebal = (seq - warmup) % REBAL === 2 % REBAL || seq - warmup === 2;

  // Trade-count floor: if filled trades (plus exits already queued this
  // bar) are still below MIN_TRADES well into the window, permit an
  // off-cycle rebalance so the minimum-trades guardrail is met.
  const needTrades = filledTrades + orders.length < MIN_TRADES
    && seq - warmup >= MIN_TRADES_AFTER;

  // On an ordinary bar, only the stop-loss exits above are sent.
  if (!isRebal && !needTrades) return orders;

  // --- Rebalance -----------------------------------------------------------
  // Regime filter: median 12h momentum across the universe (upper median
  // for an even count). Full exposure only when the typical asset is
  // rising; scale down as the median weakens.
  const med12 = symbols
    .map((s) => mom(closes.get(s), Math.min(12, closes.get(s).length - 1)))
    .sort((a, b) => a - b)[Math.floor(symbols.length / 2)];
  let frac = INVEST * (med12 > 0 ? 1 : med12 > -0.02 ? REGIME_FLAT : REGIME_DOWN);

  // Hold the top K assets, but only names actually scoring positive.
  let top = ranked.slice(0, K).filter((s) => scores.get(s) > 0);
  if (top.length === 0) {
    // Nothing is trending up: hold a small probe in the least-weak assets
    // so the entry still trades (guardrail) without betting the account
    // on a falling market.
    top = ranked.slice(0, PROBE_ASSETS);
    frac = Math.min(frac, PROBE_FRACTION);
  }
  // If the trade-count floor triggered this rebalance, make sure at least
  // PROBE_ASSETS names are in play so enough fills can accumulate.
  if (needTrades && top.length < PROBE_ASSETS) top = ranked.slice(0, PROBE_ASSETS);

  // Anything held that fell out of the top set is sold in full.
  for (const symbol of held.keys()) if (!top.includes(symbol)) sellAll(symbol);

  // Equal-weight the survivors: total exposure `frac` of equity split
  // evenly, capped per asset by MAX_PER_ASSET (the harness weight cap is
  // applied again per order below).
  const maxWeight = BigInt(hello.caps.max_weight_bps);
  const perAsset = Math.min(MAX_PER_ASSET, frac / top.length);

  // Spendable budget: cash on hand plus 99% of the expected proceeds of
  // this bar's sells (the 1% haircut covers fees/slippage on the exits, so
  // buys are never sized against money that may not quite arrive).
  let budget = cash;
  for (const o of orders) {
    if (o.side === 'sell') {
      const p = held.get(o.symbol);
      if (p) budget += positionValue(o.symbol, BigInt(p.qty)) * 99n / 100n;
    }
  }

  // Top each survivor up toward its target weight. A name being sold this
  // bar (e.g. stopped out) is never immediately rebought.
  for (const symbol of top) {
    if (orders.some((o) => o.side === 'sell' && o.symbol === symbol)) continue;
    const p = held.get(symbol);
    const current = p ? positionValue(symbol, BigInt(p.qty)) : 0n;
    let target = equity * BigInt(Math.round(perAsset * 10000)) / 10000n;
    const cap = equity * maxWeight / 10000n;
    if (target > cap) target = cap;
    let want = target - current;
    if (want > budget) want = budget;
    // Only trade on a meaningful gap (>2% of equity) that also clears the
    // harness minimum notional; smaller drifts are left alone to save fees.
    if (want > equity / 50n && want >= BigInt(hello.fees.min_notional_quote_units)) {
      orders.push({
        side: 'buy',
        client_id: 'o' + (++orderSeq),
        symbol,
        notional_quote_units: want.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      budget -= want;
    }
  }

  // Never exceed the harness per-bar order cap (stop-loss exits were
  // queued first, so they survive truncation ahead of buys).
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// ---------------------------------------------------------------------------
// Harness I/O: one JSON object per line in, one reply line per batch out.
// Unknown message types (e.g. a final `done`) are ignored.
// ---------------------------------------------------------------------------
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    // Record the terms and initialise an empty close history per symbol.
    hello = msg;
    for (const s of msg.symbols) {
      scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    batches++;
    // Count fills first: they feed the trade-count floor in decide().
    for (const f of msg.fills ?? []) if (f.status === 'filled') filledTrades++;
    // Append this bar's closes. Closes arrive as scaled integers; they are
    // stored as floats because only ratios (returns/scores) and a rounded
    // latest price are ever taken from them.
    for (const b of msg.bars) {
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      closes.get(b.symbol).push(Number(BigInt(b.c)));
    }
    const orders = hello ? decide(msg) : [];
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
