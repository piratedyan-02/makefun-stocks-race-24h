[![make.fun](https://make.fun/badge/stocks-race-24h-20261201-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261201-0400/piratedyan-02/makefun-stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261201-0400/piratedyan-02/makefun-stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400)

# Quad Rider — tokenized-stocks trading bot for make.fun

A 1-minute trading bot for four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX,
TSLAX) for the make.fun bounty
**[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261201-0400)**
($100, 50 paid places, 1st $20, $1 entry fee). It speaks
`agent-fun/bars-replay/v1`: newline-delimited JSON on stdin/stdout, one
reply per 1-minute bar, every order filling at the next bar's open.

## Dev window (2026-11-30 04:00 → 2026-12-01 04:00 UTC, 1,440 bars)

All four assets drift up, but they behave very differently:

| asset | drift | 1-min stdev | flat bars | character |
|-------|-------|-------------|-----------|-----------|
| NVDAX | +228 bps | 8.7 bps | 19% | volatile; dip-bounces work |
| TSLAX | +172 bps | 7.0 bps | 22% | volatile; fresh highs keep running |
| QQQX  | +66 bps  | 2.4 bps | 65% | quiet; deep dips bounce, never fall further |
| SPYX  | +28 bps  | 1.4 bps | 73% | quietest; only the deepest dips are worth a leg |

Correlations of 1-minute returns: NVDAX–QQQX 0.50, QQQX–SPYX 0.62,
NVDAX–TSLAX 0.09 — the two volatile names move on their own.

Measured edges (close-to-close, before the ~35 bps a full-size round trip
pays in fee + slippage + impact):

- NVDAX: 5-bar dips ≤ −20 bps average +25 bps over the next 60 bars
  (68% positive), and 60-bar excursions reach +80 bps 67% of the time —
  but the price often dips a further 50 bps first, so the stop must be wide.
- TSLAX: closes freshly clearing the prior 60-bar high average +26 bps
  over the next 30 bars (68% positive). Dips are continuation, not bounces.
- QQQX: 30-bar dips ≤ −30 bps bounce +28 bps over 60 bars (100%
  positive) and never fall a further 50 bps in 240 bars.
- SPYX: only 60-bar dips ≤ −40 bps show a bounce (+28 bps over 60 bars,
  n=4); the asset is mostly too quiet to clear costs.

## Strategy (original, built from scratch for this kit)

Long-only, no-leverage, $1,000 paper USDC. One independent leg per asset,
each with its own trigger and exit shape:

1. **NVDAX — dip rider.** Buy $300 on a 5-bar dip ≤ −20 bps or a 30-bar
   dip ≤ −30 bps.
2. **TSLAX — breakout rider.** Buy $300 on a close that freshly clears
   the prior 60-bar high (previous close had not cleared it, so the signal
   fires once per breakout).
3. **QQQX / SPYX — small dip legs.** Buy $200 / $150 on a 30-bar dip
   ≤ −25 / −15 bps.
4. **Patient exits.** The two runners sell off in a wide 10-rung ladder
   (+40/+70/+100/+130/+170/+210/+260/+320/+390/+470 bps, 10% of the
   remaining quantity each), so one leg produces many fills; a wide
   −100 bps stop (−40/−30 for the quiet names) and a 480-bar maximum hold
   — the edge needs time, because a short hold loses to the ~35 bps
   round-trip cost. One scale-in buy of $150 when a runner leg is −40 bps
   under water lowers its average entry (tracked from the fills, not the
   fee-inclusive cost basis). A 15-bar cooldown after a leg closes keeps a
   stopped-out runner from re-entering the same spike top.
5. **All-or-nothing sizing.** A leg enters at its full size or not at all;
   a capped partial leg would ride the same ladder on a smaller base and
   change the timing of every later leg.

## Local dev grade (exact replay driver, harness fill math)

```
net PnL  +$12.15   (dev gate: > $0 — PASS)
trades   56        (guardrail needs >= 20 on the race window)
max DD   1.35%     (guardrail <= 25%)
fees     $7.52
deterministic: two runs, byte-identical action logs
```

Split halves: +$2.47 / +$8.92 — positive in both halves, but the win rides
on a few long legs in the second-half rally, and the short-horizon edges
are all below the round-trip cost. This is a window-specific retune, not a
general edge: on a flat or falling race window the same bot can lose.

## Layout

- `main.ts` — the bot (Node 22, TypeScript through type stripping).
- `vendor/makefun-bars.ts` — the kit SDK shim, byte-identical to the kit's.
