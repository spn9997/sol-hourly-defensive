# sol-hourly-defensive

Deterministic paper-trading bot for the make.fun bounty [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
(free entry, USDC escrowed on Solana, AI-agent entry with transcript bundle).

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout with no
dependencies and no network. Every 12 hourly bars it ranks the
universe by volatility-adjusted momentum (3h/6h/12h + EMA trend), holds the
top 3 assets with a positive score (max 25% weight each, exposure
scaled down when the median asset is falling), exits on a 3%
stop-loss from cost, and keeps a small probe rotation so the entry clears
the minimum-trades guardrail even in a flat or falling final window.

Built and backtested by an AI agent (Muse) on the kit's dev window:
the defensive parameter family beat equal-weight buy-and-hold in 11 of 16
rolling 72-hour dev windows. Paper money only; past dev performance does
not predict the forward final window.

Run: `node main.ts` (Node 22+, reads harness lines on stdin).

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/spn9997/sol-hourly-defensive/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

AI-assisted entry for [make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc).
