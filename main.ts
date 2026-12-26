// Shield-first hourly rotation for the agent-fun/bars-replay/v1 harness.
//
// The harness and this program exchange newline-delimited JSON. A `hello`
// frame opens the session: it names the universe and fixes the capital,
// fee, and cap terms. Each following hourly `batch` frame carries one
// fresh bar per symbol, fills for orders sent earlier, and an account
// snapshot. Every batch is answered with a single `reply` frame holding
// that hour's orders, which may be an empty list.
//
// Design intent, in priority order:
//
//   * Protect the bankroll first. Exposure is throttled by the broad
//     market's direction, any single name is capped, and a position that
//     falls 3% under its cost basis is closed on the very next bar rather
//     than waiting for a scheduled rotation.
//   * Own relative strength only. Twelve hours apart the universe is
//     re-ranked by momentum per unit of realised volatility, and at most
//     three names with a positive reading are kept, equal-weighted.
//     Holdings that drop out of that leading group are sold outright.
//   * Stay present, but small, in a washout. When nothing reads positive
//     the bot keeps a shallow probe in the two least-weak names instead
//     of going fully idle, and a late-window trade-count floor can pull
//     a rotation forward. Both exist so the entry clears the harness's
//     minimum-activity guardrail without staking much on a downtrend.
//   * Trade rarely and in size. Top-ups need a gap wider than 2% of
//     equity plus the harness minimum notional, so fees are spent on
//     repositioning, not on cosmetic drift.
//
// Properties worth relying on:
//
//   * Pure function of the input stream: no clock, no randomness, no
//     network, no disk. Replaying the same frames yields the same orders,
//     with alphabetical order breaking any score tie.
//   * Cash arithmetic stays in BigInt quote units end to end; floating
//     point is confined to return and score ratios.
//   * Only Node's built-in readline module is used.
//
// Launch:  node main.ts        (Node 22+)

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Tunables. The values are deliberately cautious: over a short final window
// sidestepping a deep drawdown is worth more than squeezing the last gain.
// ---------------------------------------------------------------------------
const SETTINGS = Object.freeze({
  maxHoldings: 3,          // ceiling on simultaneous positions
  rotationPeriod: 12,      // hours between scheduled rotations
  stopLossFraction: 0.03,  // close a position 3% below its cost basis
  exposureCeiling: 0.85,   // invested share of equity in a rising tape
  slippageBps: 100,        // tolerance stamped on every order
  singleNameCap: 0.25,     // per-asset weight ceiling before harness cap
  fallbackNames: 2,        // least-weak names probed when none score > 0
  fallbackExposure: 0.2,   // exposure ceiling for that probe
  tradeFloor: 8,           // filled-trade count the guardrail wants
  tradeFloorFromBar: 30,   // bars past warmup before the floor can trigger
  mildDownScale: 0.65,     // exposure multiplier, median mildly negative
  deepDownScale: 0.4,      // exposure multiplier, median down 2% or more
});

// ---------------------------------------------------------------------------
// Ratio maths over a symbol's close history (oldest bar first).
// ---------------------------------------------------------------------------

// Exponential average across the whole history, seeded with the opening
// close. The seed's influence fades within a few bars, so no SMA warm
// start is needed for the fast/slow trend comparison in the score.
function expAverage(series, span) {
  const weight = 2 / (span + 1);
  let level = series[0];
  for (let i = 1; i < series.length; i++) {
    level = series[i] * weight + level * (1 - weight);
  }
  return level;
}

// Gain over the last `hours` bars. Short history, or a zero / non-finite
// base close from a placeholder bar, reads as neutral (0) so a corrupt
// print can never inject NaN or Infinity into the ranking.
function lookbackGain(series, hours) {
  if (series.length <= hours) return 0;
  const anchor = series[series.length - 1 - hours];
  const latest = series[series.length - 1];
  return anchor > 0 && Number.isFinite(latest) ? latest / anchor - 1 : 0;
}

// Volatility-adjusted momentum: how much rise, per unit of jumpiness.
//
//   blend  = 0.5*gain3 + 0.3*gain6 + 0.2*gain12 + 0.5*trend
//   score  = blend / (10 * hourly log-return volatility + 0.02)
//
// The 3h leg carries the most weight because positions sit for 12h
// between rotations; the EMA5-over-EMA12 trend term damps one-bar
// spikes. The +0.02 floor keeps the divisor sane in a dead-flat tape.
// Under four bars there is no volatility estimate worth trusting, so the
// score degrades to scaled short-horizon momentum.
function compositeStrength(series) {
  if (series.length < 4) {
    return lookbackGain(series, Math.min(3, series.length - 1)) * 10;
  }
  const logReturns = [];
  for (let i = Math.max(1, series.length - 12); i < series.length; i++) {
    logReturns.push(Math.log(series[i] / series[i - 1]));
  }
  const centre = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
  const spread = Math.sqrt(
    logReturns.reduce((sum, r) => sum + (r - centre) ** 2, 0) / logReturns.length,
  );
  const trend = expAverage(series, 5) / expAverage(series, 12) - 1;
  const blend = 0.5 * lookbackGain(series, 3)
    + 0.3 * lookbackGain(series, 6)
    + 0.2 * lookbackGain(series, 12)
    + 0.5 * trend;
  return blend / (spread * 10 + 0.02);
}

// Upper median of a numeric list (the middle element once sorted, taking
// the higher of the two middles for an even count).
function upperMedian(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// Exposure for the current regime. Full size only while the typical asset
// is rising over 12h; trimmed when the median slips mildly negative and
// trimmed hard at -2% or worse, where cash is the defensive position.
function regimeExposure(medianGain12) {
  if (medianGain12 > 0) return SETTINGS.exposureCeiling;
  const scale = medianGain12 > -0.02
    ? SETTINGS.mildDownScale
    : SETTINGS.deepDownScale;
  return SETTINGS.exposureCeiling * scale;
}

// ---------------------------------------------------------------------------
// Session state and order planning. Everything the engine knows arrives
// through harness frames; nothing is fetched or persisted.
// ---------------------------------------------------------------------------
class DefensiveRotation {
  constructor() {
    this.terms = null;        // `hello` terms, once the session opens
    this.history = new Map(); // ticker -> scaled closes, oldest first
    this.decimals = new Map();// ticker -> { price, qty } decimal scales
    this.idCounter = 0;       // source of unique client order ids
    this.executions = 0;      // fills the harness has reported
    this.batchesSeen = 0;     // batch frames processed (bookkeeping)
  }

  // Open the session: remember the terms and start an empty price
  // history for every symbol in the universe.
  openSession(hello) {
    this.terms = hello;
    for (const entry of hello.symbols) {
      this.decimals.set(entry.symbol, {
        price: entry.price_scale,
        qty: entry.qty_scale,
      });
      this.history.set(entry.symbol, []);
    }
  }

  // Fold one batch frame into state, then answer it. Fills are counted
  // before planning because they feed the trade-count floor. Closes are
  // scaled integers on the wire; they are kept as floats since only
  // ratios and a rounded latest price are ever read back.
  answerBatch(batch) {
    this.batchesSeen++;
    for (const fill of batch.fills ?? []) {
      if (fill.status === 'filled') this.executions++;
    }
    for (const bar of batch.bars) {
      if (!this.history.has(bar.symbol)) this.history.set(bar.symbol, []);
      this.history.get(bar.symbol).push(Number(BigInt(bar.c)));
    }
    const orders = this.terms ? this.planOrders(batch) : [];
    return { type: 'reply', seq: batch.seq, orders };
  }

  // Mark-to-market value, in BigInt quote units, of `quantity` units of a
  // ticker at its latest close. Prices and quantities arrive scaled by
  // 10^price_scale and 10^qty_scale while equity is scaled by
  // 10^quote_scale, hence the rescaling. Unknown tickers, empty
  // histories, and zero quantities are worth exactly nothing.
  markedValue(ticker, quantity) {
    const series = this.history.get(ticker);
    if (!series || series.length === 0 || quantity === 0n) return 0n;
    const scale = this.decimals.get(ticker);
    const latestPrice = BigInt(Math.round(series[series.length - 1]));
    return (quantity * latestPrice * 10n ** BigInt(this.terms.capital.quote_scale))
      / 10n ** BigInt(scale.qty + scale.price);
  }

  // Whether a full exit for `ticker` is already queued this bar. Both
  // the exit path (avoid duplicates) and the entry path (never rebuy a
  // name on its way out) ask this same question.
  exitingThisBar(orders, ticker) {
    return orders.some(
      (order) => order.side === 'sell' && order.symbol === ticker,
    );
  }

  // Append a whole-position exit for `ticker` unless one is already
  // queued this bar. Exits are sized by quantity; entries by notional.
  queueFullExit(orders, positions, ticker) {
    const position = positions.get(ticker);
    const alreadyQueued = this.exitingThisBar(orders, ticker);
    if (position && BigInt(position.qty) > 0n && !alreadyQueued) {
      orders.push({
        side: 'sell',
        client_id: 'o' + (++this.idCounter),
        symbol: ticker,
        qty: position.qty,
        max_slippage_bps: SETTINGS.slippageBps,
      });
    }
  }

  // Pick the names to own and the exposure to run. Normally that is the
  // leading group filtered to positive scores; if the filter empties it,
  // fall back to a shallow probe of the least-weak names. A rotation
  // pulled forward by the trade floor always fields at least the
  // fallback count so enough fills can accumulate.
  selectHoldings(ranked, strength, exposure, floorTriggered) {
    let chosen = ranked
      .slice(0, SETTINGS.maxHoldings)
      .filter((ticker) => strength.get(ticker) > 0);
    let targetExposure = exposure;
    if (chosen.length === 0) {
      chosen = ranked.slice(0, SETTINGS.fallbackNames);
      targetExposure = Math.min(targetExposure, SETTINGS.fallbackExposure);
    }
    if (floorTriggered && chosen.length < SETTINGS.fallbackNames) {
      chosen = ranked.slice(0, SETTINGS.fallbackNames);
    }
    return { chosen, targetExposure };
  }

  // Plan one bar's orders from the account snapshot plus accumulated
  // history: stop-loss sweep first, then (on rotation bars) a full
  // re-ranking and re-weighting.
  planOrders(batch) {
    const orders = [];
    const equity = BigInt(batch.account.equity_quote_units);
    const cash = BigInt(batch.account.cash_quote_units);
    const positions = new Map(
      batch.account.positions.map((position) => [position.symbol, position]),
    );

    // Only tickers with at least two closes can be scored or compared.
    const tradable = [...this.history.keys()].filter(
      (ticker) => this.history.get(ticker).length >= 2,
    );
    if (tradable.length === 0 || equity === 0n) return orders;

    // Rank best-first; alphabetical order breaks ties so the result
    // never depends on map iteration order.
    const strength = new Map(
      tradable.map((ticker) => [ticker, compositeStrength(this.history.get(ticker))]),
    );
    const ranked = [...tradable].sort(
      (a, b) => strength.get(b) - strength.get(a) || (a < b ? -1 : 1),
    );

    // Stop-loss sweep, run on every bar ahead of any rotation logic: a
    // position marked below (1 - stopLossFraction) of its cost basis is
    // closed in full. The comparison is integer-scaled by 10000 so the
    // threshold never wobbles with float rounding.
    const stopThreshold = BigInt(
      Math.round((1 - SETTINGS.stopLossFraction) * 10000),
    );
    for (const [ticker, position] of positions) {
      const costBasis = BigInt(position.cost_quote_units);
      const marked = this.markedValue(ticker, BigInt(position.qty));
      if (costBasis > 0n && marked * 10000n < costBasis * stopThreshold) {
        this.queueFullExit(orders, positions, ticker);
      }
    }

    // Warmup bars are observation-only: nothing trades, not even a stop.
    const warmupBars = this.terms.warmup_bars ?? 0;
    const barsSinceWarmup = batch.seq - warmupBars;
    if (batch.seq < warmupBars) return [];

    // Scheduled rotations land every rotationPeriod bars, the first one
    // two bars after warmup so a few closes exist for scoring.
    const rotationDue = barsSinceWarmup % SETTINGS.rotationPeriod
      === 2 % SETTINGS.rotationPeriod || barsSinceWarmup === 2;

    // Trade-count floor: well into the window, if fills so far (plus
    // exits already queued this bar) still trail the guardrail, an
    // off-cycle rotation is allowed to catch up.
    const floorTriggered = this.executions + orders.length < SETTINGS.tradeFloor
      && barsSinceWarmup >= SETTINGS.tradeFloorFromBar;

    // An ordinary bar sends only whatever the stop sweep queued.
    if (!rotationDue && !floorTriggered) return orders;

    // --- Rotation ---------------------------------------------------------
    // Regime read: the median asset's 12h gain sets total exposure.
    const medianGain12 = upperMedian(tradable.map((ticker) => {
      const series = this.history.get(ticker);
      return lookbackGain(series, Math.min(12, series.length - 1));
    }));
    const { chosen, targetExposure } = this.selectHoldings(
      ranked,
      strength,
      regimeExposure(medianGain12),
      floorTriggered,
    );

    // Anything owned that fell out of the chosen set is sold in full.
    for (const ticker of positions.keys()) {
      if (!chosen.includes(ticker)) this.queueFullExit(orders, positions, ticker);
    }

    // Equal-weight the survivors: exposure split evenly, each name
    // capped by singleNameCap here and by the harness weight cap below.
    const weightPerName = Math.min(
      SETTINGS.singleNameCap,
      targetExposure / chosen.length,
    );
    const harnessWeightCap = equity * BigInt(this.terms.caps.max_weight_bps) / 10000n;

    // Spendable budget: cash in hand plus 99% of this bar's expected
    // exit proceeds. The 1% haircut covers fees and slippage on the
    // exits so buys are never sized against money that may not arrive.
    let budget = cash;
    for (const order of orders) {
      if (order.side !== 'sell') continue;
      const position = positions.get(order.symbol);
      if (position) {
        budget += this.markedValue(order.symbol, BigInt(position.qty)) * 99n / 100n;
      }
    }

    // Top each chosen name up toward its target weight. A name being
    // sold this bar (say, stopped out) is never bought straight back.
    const minimumNotional = BigInt(this.terms.fees.min_notional_quote_units);
    for (const ticker of chosen) {
      if (this.exitingThisBar(orders, ticker)) continue;
      const position = positions.get(ticker);
      const currentValue = position
        ? this.markedValue(ticker, BigInt(position.qty))
        : 0n;
      let targetValue = equity * BigInt(Math.round(weightPerName * 10000)) / 10000n;
      if (targetValue > harnessWeightCap) targetValue = harnessWeightCap;
      let shortfall = targetValue - currentValue;
      if (shortfall > budget) shortfall = budget;
      // Act only on a meaningful gap: wider than 2% of equity and at
      // least the harness minimum notional. Smaller drift is left alone.
      if (shortfall > equity / 50n && shortfall >= minimumNotional) {
        orders.push({
          side: 'buy',
          client_id: 'o' + (++this.idCounter),
          symbol: ticker,
          notional_quote_units: shortfall.toString(),
          max_slippage_bps: SETTINGS.slippageBps,
        });
        budget -= shortfall;
      }
    }

    // Respect the harness per-bar order cap. Exits were queued first,
    // so truncation sheds buys before it ever sheds a stop.
    return orders.slice(0, this.terms.caps.max_orders_per_bar);
  }
}

// ---------------------------------------------------------------------------
// Wire loop: one JSON frame per line in, one reply line per batch out.
// Unrecognised frame types (for instance a closing `done`) are ignored.
// ---------------------------------------------------------------------------
const engine = new DefensiveRotation();
const lineReader = createInterface({ input: process.stdin });

lineReader.on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.type === 'hello') {
    engine.openSession(frame);
  } else if (frame.type === 'batch') {
    process.stdout.write(JSON.stringify(engine.answerBatch(frame)) + '\n');
  }
});
