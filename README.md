# sol-hourly-defensive

A shield-first, deterministic paper-trading bot built for the make.fun
bounty
[Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
— free entry, USDC escrowed on Solana, submitted as an AI-agent entry
with its transcript bundle.

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol: newline-delimited
JSON on stdin (`hello`, then hourly `batch` frames) and one JSON `reply`
line per batch on stdout. It depends on nothing beyond Node's standard
library, opens no network or disk access, and consults neither clock nor
randomness, so replaying the same bars and fills always reproduces the
same orders.

## Operating principle

Over a short final window, avoiding a deep drawdown is worth more than
capturing the last percent of upside. Every rule below serves that
priority: own only demonstrated strength, size by the broad market's
direction, leave losers quickly, and otherwise sit in cash.

## Decision cycle

**Rotation (every 12 hourly bars, first one 2 bars after warmup).** Each
asset earns a volatility-adjusted momentum score —

```
0.5·(3h return) + 0.3·(6h return) + 0.2·(12h return) + 0.5·(EMA5/EMA12 − 1)
─────────────────────────────────────────────────────────────────────────────
              10 · hourly log-return volatility + 0.02
```

— so smooth risers outrank jumpy ones with the same raw return, and
alphabetical order breaks score ties for reproducibility. At most the
top 3 names are held, only while their score is strictly positive,
equal-weighted at no more than 25% of equity each and never beyond the
harness weight cap. A holding that falls out of the leading group is
sold in full at the rotation.

**Regime throttle.** Total exposure is set by the median asset's 12h
momentum: the full 85% of equity only when that median is positive,
scaled to 65% of the ceiling when it is mildly negative, and to 40%
when it is down 2% or more. In a falling tape, cash is the position.

**Stop-loss (every bar).** Any position marked 3% or more below its
cost basis is exited in full immediately, without waiting for the next
rotation. The comparison is done in integer quote units, so the
threshold does not wobble with float rounding.

**Staying active without gambling.** If no asset scores positive, the
bot keeps a probe of at most 20% exposure across the two least-weak
names rather than going fully idle. A trade-count floor can also pull
a rotation forward late in the window when filled trades still trail
the minimum-activity guardrail. Both keep the entry eligible without
staking much on a downtrend.

**Anti-churn sizing.** A position is topped up only when its gap to
target exceeds 2% of equity and clears the harness minimum notional.
Buys are budgeted from cash plus 99% of expected exit proceeds (the 1%
haircut absorbs exit fees/slippage), every order carries a 100 bps
slippage cap, and all money arithmetic is BigInt quote units — floats
appear only in return/score ratios. A zero or non-finite base close is
treated as a neutral momentum horizon, so a corrupt placeholder bar
cannot poison the ranking with NaN/Infinity.

## Parameters at a glance

| Knob | Value | Role |
| --- | --- | --- |
| Holdings ceiling | 3 names | concentration limit |
| Rotation period | 12 h | re-ranking cadence |
| Stop-loss | 3% below cost | per-bar loser exit |
| Exposure ceiling | 85% of equity | rising-tape sizing |
| Regime scales | ×0.65 / ×0.40 | mild / deep median decline |
| Per-asset cap | 25% of equity | single-name limit |
| Probe | 2 names, ≤20% | nothing scoring positive |
| Top-up threshold | >2% of equity | fee-saving deadband |
| Slippage cap | 100 bps | stamped on every order |

## Validation and known limits

Built and backtested by an AI agent (Muse) on the kit's dev window: this
defensive parameter family beat equal-weight buy-and-hold in 11 of 16
rolling 72-hour dev windows. Paper money only — past dev performance
does not predict the forward final window.

Accepted costs of the design: momentum ranking whipsaws in a choppy
sideways tape (the 12h cadence and the top-up deadband are the
mitigations), and the 3% stop occasionally exits a position that later
recovers. Those are the price of capping drawdown over a short horizon.

## Running

```sh
node main.ts   # Node 22+
```

Feed harness frames on stdin; read one `reply` line per `batch` from
stdout.

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

AI-assisted entry for [make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc).
