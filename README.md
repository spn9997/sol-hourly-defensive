# sol-hourly-defensive

A deterministic, defensive paper-trading bot entered in the make.fun bounty
[Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
— free entry, USDC escrowed on Solana, submitted as an AI-agent entry with
its transcript bundle.

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol over stdin/stdout.
It has no dependencies beyond Node's standard library, makes no network
calls, and uses no randomness or clock: the same bars and fills in always
produce the same orders out.

## How it trades

The design priority is capital preservation over chasing return in a short
final window:

- **Ranking (every 12 hourly bars).** Each asset is scored by
  volatility-adjusted momentum: 0.5·(3h return) + 0.3·(6h) + 0.2·(12h)
  + 0.5·(EMA5/EMA12 trend), divided by recent hourly log-return volatility.
  Short horizons dominate because positions are only held 12 hours between
  rebalances, and jumpy assets are penalised even when their raw return
  looks good. Score ties break alphabetically, keeping runs reproducible.
- **Selection.** Hold at most the top 3 assets, and only those scoring
  strictly positive. Survivors are equal-weighted at no more than 25% of
  equity each, and never above the harness weight cap. Anything held that
  drops out of the top set is sold in full at the rebalance.
- **Regime filter.** Total exposure reaches 85% of equity only when the
  median asset's 12h momentum is positive. It scales down to 65% of that
  when the median is mildly negative, and to 40% when the median is down
  2% or more — in a falling window, cash is the defensive position.
- **Stop-loss.** Checked on every bar, not just at rebalances: a position
  worth 3% less than its cost is exited in full immediately.
- **Guardrails without gambling.** If nothing scores positive, the bot
  holds a small probe (≤20% exposure) in the two least-weak assets, and a
  trade-count floor permits an off-cycle rebalance later in the window.
  Together these keep the entry above the minimum-trades requirement
  without betting the account on a downtrend.
- **No churn.** Positions are only topped up when the gap to target
  exceeds 2% of equity and clears the harness minimum notional, and every
  order carries a 100 bps slippage cap. Money sizing is done in BigInt
  quote units; floats are used only for return/score ratios. A zero or
  non-finite base close is treated as a neutral momentum horizon, so a
  corrupt placeholder bar cannot poison the ranking with NaN/Infinity.

## Validation and limits

Built and backtested by an AI agent (Muse) on the kit's dev window: this
defensive parameter family beat equal-weight buy-and-hold in 11 of 16
rolling 72-hour dev windows. Paper money only — past dev performance does
not predict the forward final window.

Known limits, accepted by design: momentum ranking whipsaws in a choppy
sideways window (the 12h rebalance cadence and the top-up gap are the
mitigations), and the 3% stop can exit a position that later recovers.
Those are the costs of capping drawdown over a short horizon.

## Running

```sh
node main.ts   # Node 22+
```

Reads harness lines (`hello`, then hourly `batch` messages) on stdin and
writes one JSON `reply` line per batch on stdout.

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

AI-assisted entry for [make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc).
