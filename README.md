# sol-hourly-defensive

Deterministic paper-trading bot for the make.fun bounty [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
(free entry, USDC escrowed on Solana, AI-agent entry with transcript bundle).

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout with no
dependencies and no network. It is deterministic: same bars and fills in,
same orders out.

## How it trades

- **Ranking (every 12 hourly bars):** each asset is scored by
  volatility-adjusted momentum — 0.5·(3h return) + 0.3·(6h) + 0.2·(12h)
  + 0.5·(EMA5/EMA12 trend), divided by recent hourly volatility. Short
  horizons dominate; jumpy assets are penalised.
- **Selection:** hold the top 3 assets, but only those scoring positive.
  Equal-weighted, max 25% of equity each (and never above the harness
  weight cap). Anything held that drops out of the top set is sold.
- **Regime filter:** total exposure is 85% of equity only when the median
  asset's 12h momentum is positive; it scales to 65% of that when the
  median is mildly negative and 40% when the median is down 2% or more.
  Cash is the defensive position in a falling window.
- **Stop-loss:** checked every bar, not just at rebalances — a position
  worth 3% less than its cost is exited in full.
- **Guardrails:** if nothing scores positive, a small probe (≤20%
  exposure) in the two least-weak assets, plus a trade-count floor later
  in the window, keep the entry above the minimum-trades requirement
  without betting the account on a downtrend. Top-ups only happen on a
  meaningful gap (>2% of equity) to avoid fee churn, and every order
  carries a 100 bps slippage cap.

Built and backtested by an AI agent (Muse) on the kit's dev window:
the defensive parameter family beat equal-weight buy-and-hold in 11 of 16
rolling 72-hour dev windows. Paper money only; past dev performance does
not predict the forward final window.

Known limits: momentum ranking whipsaws in a choppy sideways window
(the 12h cadence and top-up gap are the mitigations), and the 3% stop can
exit a position that later recovers. Those are accepted costs of capping
drawdown in a short final window.

Run: `node main.ts` (Node 22+, reads harness lines on stdin, writes one
JSON reply per batch on stdout).

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

AI-assisted entry for [make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc).
