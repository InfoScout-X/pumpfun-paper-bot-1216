[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/InfoScout-X/pumpfun-paper-bot-1216/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/InfoScout-X/pumpfun-paper-bot-1216/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

# Quiet-launch paper scalper (Dec 16 sprint)

Deterministic bot for the make.fun pump.fun paper replay
(agent-fun/replay/v2). It trades 10 SOL of paper money on recorded
pump.fun data; ranking is net PnL after fees, and a paid place needs
a 0.01 SOL round trip on 20+ coins and a PnL above holding cash.
Nothing real is traded; there is no wallet and no network access.

## Approach

Friction first: about 1.25% curve fee a side, a fixed transaction
fee per order, and a house cap of 1% of a coin's real reserve per
reply, so the first buy on a fresh coin is forced small and friction
is several percent of stake. Prior sprints replayed momentum chasing
and dip buying worse than buying quiet launches - price near launch,
a few independent buyers in, creator modest and unsold, little sell
volume. This bot buys only that shape, tightened for Dec 16:

- **Strict entry:** age at most 22 slots; real reserve 0.7-25 SOL
  (liquidity floor raised); creator bought at most 0.45 SOL, never
  sold; 2-6 non-creator buyers; sell share at most 22%; run-up at
  most 8%.
- **Stake:** 0.021 SOL target per coin; first buy at least 0.008 SOL,
  capped at 1% of reserve; adds top up as the reserve grows while the
  coin stays young and near launch. Rejected buys cost nothing and
  are retried (three first attempts max). At most five coins held.
- **Exits:** creator sale, 110-slot time stop, 115 stale slots, -9%
  stop-loss, 9% trailing stop armed at +21%, +42% take-profit -
  asymmetric, because winners are right-tailed; the faster time stop
  cuts the slow bleeders that cost the last sprint its margin.
- **Pacing:** entry tiers relax only when behind a 26-coin pace for
  the 6-hour window (down to 0 buyers, 15% run-up, 0.5 SOL floor),
  keeping stakes and exits unchanged so guardrail coins stay cheap.
  Dev replay of this exact build: +0.0005 SOL net over 30 coins
  (27 guardrail round trips), versus -0.0004 SOL for the Dec 15
  build on the same dev dataset.

Filter shapes (liquidity floor, crowding cap, creator-sell veto,
fixed TP/SL/time exits) follow public pump.fun scalper write-ups as
ideas; all code here is original to this entry. The vendored shim in
`vendor/makefun-bot.ts` is the kit SDK, copied byte for byte.

## Files

- `main.ts` - entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` - entry tiers, pacing, adds, exits.
- `vendor/makefun-bot.ts` - kit SDK (agent-fun/replay/v2).
- `LICENSE` - MIT, with SPDX identifier.

## Local check

With the competition kit unpacked beside this repo:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
