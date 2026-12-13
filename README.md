# Dip-Buy Mean Reversion Paper Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/berkahmuse/engine-berkahmuse-pump1213/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/berkahmuse/engine-berkahmuse-pump1213/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay`
harness (`agent-fun/replay/v2`), trading 10 SOL of paper money. No real
funds, no network.

## Strategy: buy the dip only when fresh money confirms it

Most pump.fun coins spike, retrace hard, and either die quietly or bounce
once more while flow is still alive. This bot only buys the second kind:

- The coin already proved demand: at least 30 trades and at least 2.5 SOL
  of real reserves in the curve.
- It retraced to 38–72% of its own peak spot price, then bounced at least
  7% off its recent low, with buyers at least half of the recent tape and
  a tape that is active but not chaotic (recent high/low range at most 35%).
- Fresh SOL is flowing in: real reserves are at least 15% higher than
  thirty trades ago. A price wiggle without money behind it is ignored.
- Stake is a small fixed clip of 0.015 SOL (capped by the harness size
  cap), because curve fees of about 1.25% per side plus transaction fees
  are the main opponent, and bigger clips pay too much price impact. A
  graded sweep on 2026-12-13 (0.05/0.03/0.02/0.015 SOL) improved net PnL
  at every step down, so the clip sits just above the 0.01 SOL
  round-trip guardrail bar.
- Slippage caps are wide on purpose: a tight buy cap only fills entries
  whose price fell during the fill latency, and a tight sell cap traps a
  stopped position in a falling curve.
- Exits are quick: take profit at +18%, a very tight stop at −4%, a
  breakeven lock once the bounce reaches +6% (leave at +1%), a trailing
  give-back exit after +10%, a 2000-slot time stop, or an immediate exit
  if real reserves collapse below 1.5 SOL.
- A mint is not revisited for a 25000-slot cooldown, spreading round trips
  across many distinct coins. Only a long entry drought loosens the
  filters, as guardrail insurance for a quiet final window.

## Run

The grader runs `node main.ts`; the bot speaks the replay protocol on
stdin/stdout via the vendored SDK shim in `vendor/`. Decisions use only
batch data in batch order: no clock, no environment, no randomness, so two
executions produce byte-identical action logs.

## License

MIT, see `LICENSE`.
