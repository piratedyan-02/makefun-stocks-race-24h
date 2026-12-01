// Quad Rider — a 4-asset tokenized-stocks trading bot for make.fun.
//
// Bounty: stocks-race-24h-20261201-0400 ("Race a tokenized stock trading bot
// live for 24 hours", $100, 50 paid places, 1st $20). Protocol:
// agent-fun/bars-replay/v1, one JSON line per 1-minute bar, orders fill at
// the next bar's open. Long only, $1,000 paper USDC, fee 10 bps + slippage
// 5 bps + own price impact, min notional $1, at most 50% of equity in one
// position, at least 20 trades and max drawdown <= 25% on the race window.
//
// Strategy (built from scratch for THIS kit's dev window; no baseline or
// earlier-entry logic is copied):
//
// The four assets behave very differently on the dev window (2026-11-30
// 04:00 -> 2026-12-01 04:00 UTC, 1,440 bars, all four drifting up):
//   NVDAX +228 bps, 1-min stdev 8.7 bps — dip-bounces work: 5-bar dips
//     <= -20 bps average +25 bps over the next 60 bars (68% positive),
//     and 60-bar excursions reach +80 bps 67% of the time.
//   TSLAX +172 bps, 1-min stdev 7.0 bps — fresh 60-bar highs keep running:
//     closes clearing the prior 60-bar high average +26 bps over the next
//     30 bars (68% positive); dips are continuation, not bounces.
//   QQQX  +66 bps, 1-min stdev 2.4 bps — quiet; 30-bar dips <= -30 bps
//     bounce +28 bps over 60 bars (100% positive) and never fall a further
//     50 bps, so small dip legs with tight rungs.
//   SPYX  +28 bps, 1-min stdev 1.4 bps — the quietest; only the deepest
//     30-bar dips (<= -15 bps) are worth a small leg.
//
// So each asset gets its own trigger and exit shape, all long-only:
//   - NVDAX: dip entries (5-bar <= -20 bps or 30-bar <= -30 bps).
//   - TSLAX: momentum entries (a close that freshly clears the prior
//     60-bar high).
//   - QQQX / SPYX: dip entries (30-bar <= -25 / -15 bps).
// Exits are a wide 10-rung ladder (+40/+70/+100/+130/+170/+210/+260/+320/
// +390/+470 bps, 10% of the remaining quantity each) so one leg produces
// many fills, a wide -100 bps stop for the two volatile names (-40/-30 for
// the quiet ones), a 480-bar maximum hold (the edge needs time: the
// round trip costs ~35 bps, so short holds lose to fees), and one
// scale-in buy of $150 when a runner leg is -40 bps under water, which
// lowers its average entry. A 15-bar cooldown after a leg closes keeps a
// stopped-out runner from re-entering the same spike top.
//
// Everything is a pure function of the bars seen so far: no wall clock,
// no network, no randomness. Float-free: all decisions use BigInt
// basis-point math on the closes and the position's cost basis.
import {
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from "./vendor/makefun-bars.ts";

const BPS = 10000n;
const USD = 1_000_000n; // one USDC in quote units
const MAX_SLIP_BPS = 150;
const HIST = 130; // closes kept per symbol (60-bar high needs 61)

// [gainBps, percentOfRemainingQty]
type Rung = [number, number];

interface SymCfg {
  sizeUsd: number;
  ladder: Rung[];
  stopBps: number;
  maxHold: number;
  coolBars: number;
  addDropBps: number; // 0 = no scale-in
  addUsd: number;
  trigger: (h: bigint[]) => boolean;
}

function retBps(h: bigint[], n: number): bigint {
  const i = h.length - 1;
  if (i < n) return 0n;
  return ((h[i] - h[i - n]) * BPS) / h[i - n];
}

// A close that freshly clears the prior n-bar high: the previous close
// had not cleared it, so the signal fires once per breakout, not on
// every bar of a run of new highs.
function freshHigh(h: bigint[], n: number): boolean {
  const i = h.length - 1;
  if (i < n + 1) return false;
  let hi = h[i - n];
  for (let j = i - n + 1; j < i; j++) if (h[j] > hi) hi = h[j];
  if (h[i] <= hi) return false;
  let prevHi = h[i - n - 1];
  for (let j = i - n; j < i - 1; j++) if (h[j] > prevHi) prevHi = h[j];
  return h[i - 1] <= prevHi;
}

const RUNNER_LADDER: Rung[] = [
  [40, 10],
  [70, 10],
  [100, 10],
  [130, 10],
  [170, 10],
  [210, 10],
  [260, 10],
  [320, 10],
  [390, 10],
  [470, 10],
];

const CFG: Record<string, SymCfg> = {
  NVDAX: {
    sizeUsd: 300,
    ladder: RUNNER_LADDER,
    stopBps: 100,
    maxHold: 480,
    coolBars: 15,
    addDropBps: 40,
    addUsd: 150,
    trigger: (h) => retBps(h, 5) <= -20n || retBps(h, 30) <= -30n,
  },
  TSLAX: {
    sizeUsd: 300,
    ladder: RUNNER_LADDER,
    stopBps: 100,
    maxHold: 480,
    coolBars: 15,
    addDropBps: 40,
    addUsd: 150,
    trigger: (h) => freshHigh(h, 60),
  },
  QQQX: {
    sizeUsd: 200,
    ladder: [
      [45, 50],
      [75, 50],
    ],
    stopBps: 40,
    maxHold: 480,
    coolBars: 5,
    addDropBps: 0,
    addUsd: 0,
    trigger: (h) => retBps(h, 30) <= -25n,
  },
  SPYX: {
    sizeUsd: 150,
    ladder: [
      [30, 50],
      [55, 50],
    ],
    stopBps: 30,
    maxHold: 480,
    coolBars: 5,
    addDropBps: 0,
    addUsd: 0,
    trigger: (h) => retBps(h, 30) <= -15n,
  },
};

interface Leg {
  rung: number;
  peak: bigint;
  age: number;
  adds: number;
  // Volume-weighted average FILL price (price units) of the open leg.
  // Tracked from the fills themselves, not from the position's cost basis:
  // the cost basis includes the buy fee, which would overstate the entry
  // by ~10 bps and shift every rung and the stop.
  entry: bigint;
}

const history = new Map<string, bigint[]>();
const legs = new Map<string, Leg>();
const lastExit = new Map<string, number>();
const pendingEntry = new Map<string, bigint>();

function sellAll(
  state: BarsState,
  symbol: string,
  orders: OrderInput[],
): void {
  const p = state.positions.get(symbol);
  if (!p || p.qty === 0n) return;
  orders.push({
    side: "sell",
    symbol,
    qty: p.qty,
    max_slippage_bps: MAX_SLIP_BPS,
  });
}

function buy(
  state: BarsState,
  symbol: string,
  usd: number,
  planned: bigint,
): OrderInput | null {
  // All-or-nothing sizing: a leg enters at its full size or not at all.
  // A capped partial leg would ride the same ladder on a smaller base and
  // change the timing of every later leg; the dev-window tuning was done
  // with full-size legs only.
  const notional = BigInt(usd) * USD;
  const cashLeft = state.cash - planned;
  if (notional > cashLeft) return null;
  if (notional > state.weightRoom(symbol)) return null;
  return {
    side: "buy",
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIP_BPS,
  };
}

const bot = {
  onBatch(state: BarsState, batch): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let planned = 0n;

    // Fold this batch's fills into the legs' average entry prices. The
    // batch account already reflects these fills, so a buy fill's
    // pre-fill quantity is the current quantity minus the filled qty.
    // An initial buy's fill lands before its leg exists; park it here so
    // the leg below starts from the true fill price.
    for (const f of batch.fills) {
      if (f.status !== "filled" || f.side !== "buy") continue;
      const fillQty = BigInt(f.qty);
      if (fillQty === 0n) continue;
      const leg = legs.get(f.symbol);
      const pos = state.positions.get(f.symbol);
      const curQty = pos ? pos.qty : 0n;
      if (leg) {
        const preQty = curQty - fillQty;
        if (curQty > 0n) {
          leg.entry =
            (leg.entry * preQty + BigInt(f.price) * fillQty) / curQty;
        }
      } else {
        pendingEntry.set(f.symbol, BigInt(f.price));
      }
    }

    // Fold this batch's closes into history first (all symbols share t).
    for (const sym of Object.keys(CFG)) {
      const b = state.latest.get(sym);
      if (!b) continue;
      let h = history.get(sym);
      if (!h) {
        h = [];
        history.set(sym, h);
      }
      h.push(BigInt(b.c));
      if (h.length > HIST) h.splice(0, h.length - HIST);
    }

    for (const sym of Object.keys(CFG)) {
      const cfg = CFG[sym];
      const close = state.close(sym);
      if (close === null) continue;
      const h = history.get(sym) ?? [];
      const pos = state.positions.get(sym);
      const leg = legs.get(sym);

      if (pos && pos.qty > 0n) {
        // Leg open (or just filled): sync leg state.
        let l = leg;
        if (!l) {
          l = {
            rung: 0,
            peak: close,
            age: 0,
            adds: 0,
            entry: pendingEntry.get(sym) ?? close,
          };
          pendingEntry.delete(sym);
          legs.set(sym, l);
        }
        l.age += 1;
        if (close > l.peak) l.peak = close;
        const entry = l.entry;
        if (entry === 0n) continue;
        const gainBps = ((close - entry) * BPS) / entry;
        const ladder = cfg.ladder;

        if (l.rung < ladder.length && gainBps >= BigInt(ladder[l.rung]![0])) {
          const last = l.rung === ladder.length - 1;
          if (last) {
            sellAll(state, sym, orders);
            legs.delete(sym);
            lastExit.set(sym, state.seq);
          } else {
            const pct = BigInt(ladder[l.rung]![1]);
            const q = (pos.qty * pct) / 100n;
            // A partial sell must be worth >= $1 unless it empties.
            if (state.value(sym, q, close) >= USD) {
              orders.push({
                side: "sell",
                symbol: sym,
                qty: q,
                max_slippage_bps: MAX_SLIP_BPS,
              });
              l.rung += 1;
            }
          }
          continue;
        }
        if (gainBps <= BigInt(-cfg.stopBps)) {
          sellAll(state, sym, orders);
          legs.delete(sym);
          lastExit.set(sym, state.seq);
          continue;
        }
        if (l.age >= cfg.maxHold) {
          sellAll(state, sym, orders);
          legs.delete(sym);
          lastExit.set(sym, state.seq);
          continue;
        }
        if (
          cfg.addDropBps > 0 &&
          l.adds === 0 &&
          gainBps <= BigInt(-cfg.addDropBps)
        ) {
          const o = buy(state, sym, cfg.addUsd, planned);
          if (o) {
            orders.push(o);
            planned += BigInt(o.notional_quote_units as string);
            l.adds += 1;
          }
          continue;
        }
      } else {
        // No position: a leg we tracked has closed (fill confirmed).
        if (leg) {
          legs.delete(sym);
          lastExit.set(sym, state.seq);
        }
        const sinceExit = state.seq - (lastExit.get(sym) ?? -1000000);
        if (sinceExit < cfg.coolBars) continue;
        if (h.length < 61) continue;
        if (!cfg.trigger(h)) continue;
        const o = buy(state, sym, cfg.sizeUsd, planned);
        if (o) {
          orders.push(o);
          planned += BigInt(o.notional_quote_units as string);
        }
      }
    }
    return orders;
  },
};

await runBars(bot);
