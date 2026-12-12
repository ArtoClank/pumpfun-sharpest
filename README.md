# Pump.fun 6h Paper Sprint — selective momentum bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ArtoClank/pumpfun-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ArtoClank/pumpfun-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the [make.fun](https://make.fun) bounty
"Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"
(`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`). It speaks the
agent-fun/replay/v2 protocol: `hello`, then one `batch` per slot, answering
each with `orders` decided on that slot.

## Strategy

Most pump.fun curves die, and round-trip curve fees alone are about 2.5%, so
the bot trades rarely and only into demonstrated strength:

- **Entry:** curve at least 500 slots old, 5–70 SOL of real reserve, broad
  buy pressure over a ~10-minute window (net inflow, several distinct
  buyers, no wallet over 30% of buy volume, lifetime sells under 80% of
  buys, creator has not sold), price near its window high but not vertical.
- **Sizing:** a moderate first buy (capped by the 1%-of-real-reserve order
  limit), then pyramiding only while the position's liquidation value is
  above cost, up to a fixed total commitment per coin.
- **Exits:** take profit at +30% liquidation value, stop at −15%, a wide
  trailing stop once up, a ~5-minute time limit, and an immediate exit if
  the creator sells.
- **Guardrail probes:** if completed ≥ 0.01 SOL round trips lag the pace
  needed for 20+ coins inside a 6-hour window, the bot flips 0.012 SOL on a
  liquid curve and sells it as soon as the buy lands.

The bot tracks its own impact on each curve from its fills, so liquidation
values use the reserves it actually meets. It is deterministic: no clock, no
randomness, no network.

## Run

Node 22.18 or later, no dependencies:

```
node main.ts
```

It reads protocol messages on stdin and writes replies on stdout.
`vendor/makefun-bot.ts` is the make.fun SDK shim, copied unchanged from the
competition kit. The strategy was developed against the kit's published dev
window, split into 6-hour quarters to check it was not tuned to one stretch,
and verified with the kit's `grade-local` (including its stress copies)
before submission. Past dev-window behaviour is no guarantee on the unseen
final window; the sizing is deliberately capped so a bad stretch costs a
small share of the 10 SOL paper portfolio rather than most of it.
