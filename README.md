# Pump.fun 6h Paper Sprint — Grinder Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/hyrenk722/pumpfun-6h-paper-sprint-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/hyrenk722/pumpfun-6h-paper-sprint-entry/reward.svg)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve data.

## Strategy

Most coins spike at launch and die, but the few that keep grinding up over
100+ trades are the ones that run to completion. The bot enters only coins
that are already up ≥1.5x on their create price, still up ≥15% over their
last 100 trades, with ≥1 SOL of buy flow in the last 20 trades — one small
0.03 SOL entry per coin, at most 5 open positions.

Exits: sell half at +100%, trailing stop 20% below the peak, hard stop −30%
from entry. No clock, no randomness, no environment reads: every decision is
a pure function of the hello message and the batches seen so far, so two runs
produce byte-identical action logs.

## Layout

- `main.ts` — the entrypoint (Node 22 runs it as-is, no build step).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, copied verbatim.

## License

MIT — see [LICENSE](LICENSE).
