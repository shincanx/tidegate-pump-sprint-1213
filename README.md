# Tidegate — Crowd-Dip Entries for the Pump.fun Paper Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/shincanx/tidegate-pump-sprint-1213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/shincanx/tidegate-pump-sprint-1213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

An entry for the [make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
bounty "Pump.fun Paper Sprint: Sharpest 6h Trader Wins" (harness `pumpfun-replay/v2`):
a paper-trading bot that starts with 10 SOL and trades pump.fun bonding curves on a
replay of chain data, ranked on net PnL after fees.

## Strategy

Chasing a curve at its highs makes you the exit liquidity — by the time demand looks
confirmed, the move is mostly over and the ~1.25%-a-side fees do the rest. Tidegate
instead buys the **crowd dip**:

- **Entry** — a coin that already proved broad demand (16+ distinct buyers, 5+ SOL of
  real reserve), sold off to 45–72% of its peak price, and now sees buy flow return
  (last 3 minutes: 0.5+ SOL of buys, buys ≥ 1.4× sells, 5+ distinct recent buyers).
- **Sizing** — one probe per coin, sized by the per-batch cap (1% of real reserve)
  up to 0.3 SOL. No averaging into strength, no pyramiding: on the dev window every
  add-on variant lost more than the single probe.
- **Exits** — bank half at +40%, trail the rest 12% below the peak since entry, cut
  at −15%, leave when sell flow overwhelms buy flow, drop anything stale after
  ten minutes. Entries pause if portfolio drawdown passes 30%.

Everything is deterministic: no clocks, no randomness; time comes from event
`block_time`, ties break on mint address.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is)
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim
- `prompt.txt` — the task prompt this entry was built from

## License

MIT
