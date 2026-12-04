// Stress simulator: replays a price path through the SAME evaluator RunwayPlan runs on-chain
// (packages/core evaluateCheck, which passes test-vectors/evaluator.json together with RunwayPlan.sol), so a plan
// behaves in simulation exactly as it will on Hedera, check by check.
// Around it, two models (disclosed):
//   - slippage: a SaucerSwap V1 constant-product pool with fixed liquidity k that arbitrage keeps at the path price
//     before every check (reserves sqrt(k/p), sqrt(k*p)); a tranche's output is the V1 formula with the 0.30% fee.
//     A tranche whose output is below the oracle minOut reverts, and the accounting is rolled back exactly as
//     RunwayPlan._act does (executed, lastExecAt, daily spend, budget; the latch and snapshot stay);
//   - checks: one check every `checkEverySec`; the oracle is valid unless the scenario marks a gap.
import { evaluateCheck, hbarValueUsd6, minBig, type EvalPlan, type PlanState } from "@runway/core";
import { v1AmountOut } from "@runway/dex";

export interface PricePoint {
  /** seconds from the start of the scenario */
  t: number;
  priceE8: bigint;
  /** oracle unusable at this point (stale / band / jump): the check does nothing */
  invalid?: boolean;
}

export interface SimConfig {
  /** HBAR the plan may spend (treasury allowance or escrow), tinybar */
  spendableTinybar: bigint;
  budgetTinybar: bigint;
  /** treasury's other holdings, for the value comparison */
  usd6: bigint;
  hbarTinybar: bigint;
  /** pool liquidity k = reserveTinybar * reserveUsd6 (constant; arbitrage re-centres the price) */
  poolK: bigint;
  /** agent alive (heartbeats) or dead (FALLBACK rules may fire) */
  agentAlive: boolean;
  checkEverySec: number;
  /** unix seconds of t = 0 (any value; only differences and UTC days matter) */
  t0: number;
}

export interface SimSwap {
  t: number;
  rule: string;
  tranche: number;
  amountTinybar: bigint;
  priceE8: bigint;
  minOutUsd6: bigint;
  outUsd6: bigint;
  impactBps: number;
  ok: boolean;
}

export interface SimResult {
  swaps: SimSwap[];
  soldTinybar: bigint;
  securedUsd6: bigint;
  failedSwaps: number;
  maxImpactBps: number;
  /** treasury value at the end with the plan vs without it, usd6 */
  endValueUsd6: bigint;
  endValueNoPlanUsd6: bigint;
  /** lowest treasury value along the path with the plan, usd6 */
  minValueUsd6: bigint;
  checks: number;
}

export function freshState(rules: number, budgetTinybar: bigint): PlanState {
  return {
    paused: false,
    budgetRemainingTinybar: budgetTinybar.toString(),
    dailySpentTinybar: "0",
    spentDay: "0",
    rules: Array.from({ length: rules }, () => ({ executed: 0, lastExecAt: "0", active: false, trancheTinybar: "0" })),
  };
}

/** Pool reserves at price p (e8) for liquidity k: rH = sqrt(k*1e10/p), rU = sqrt(k*p/1e10). */
export function poolAt(k: bigint, priceE8: bigint): { reserveTinybar: bigint; reserveUsd6: bigint } {
  const sqrt = (n: bigint): bigint => {
    if (n < 2n) return n;
    let x = BigInt(Math.floor(Math.sqrt(Number(n))));
    while (x * x > n) x--;
    while ((x + 1n) * (x + 1n) <= n) x++;
    return x;
  };
  return { reserveTinybar: sqrt((k * 10_000_000_000n) / priceE8), reserveUsd6: sqrt((k * priceE8) / 10_000_000_000n) };
}

/** Price at time t: the last path point at or before t (step function). */
function priceAt(path: readonly PricePoint[], t: number): PricePoint {
  let cur = path[0]!;
  for (const p of path) {
    if (p.t <= t) cur = p;
    else break;
  }
  return cur;
}

export function simulate(plan: EvalPlan, path: readonly PricePoint[], c: SimConfig): SimResult {
  if (!path.length) throw new Error("empty path");
  const end = path[path.length - 1]!.t;
  let state = freshState(plan.rules.length, c.budgetTinybar);
  let spendable = c.spendableTinybar;
  let hbar = c.hbarTinybar;
  let usd6 = c.usd6;
  const swaps: SimSwap[] = [];
  let minValue = hbarValueUsd6(hbar, path[0]!.priceE8) + usd6;
  let checks = 0;
  for (let t = 0; t <= end; t += c.checkEverySec) {
    const p = priceAt(path, t);
    const now = c.t0 + t;
    checks++;
    const res = evaluateCheck(plan, state, {
      now: String(now),
      price: { valid: !p.invalid, e8: p.priceE8.toString() },
      lastHeartbeat: String(c.agentAlive ? now : c.t0 - plan.heartbeatTimeoutSec - 1),
      balanceTinybar: spendable.toString(),
    });
    let next = res.state;
    if (res.action) {
      const amount = BigInt(res.action.amountTinybar);
      const minOut = BigInt(res.action.minOutUsd6);
      const pool = poolAt(c.poolK, p.priceE8);
      const out = v1AmountOut(amount, { reserveIn: pool.reserveTinybar, reserveOut: pool.reserveUsd6 });
      const fair = hbarValueUsd6(amount, p.priceE8);
      const impactBps = fair > 0n && out < fair ? Number(((fair - out) * 10_000n) / fair) : 0;
      const ok = out >= minOut;
      const idx = plan.rules.findIndex((r) => r.id === res.action!.rule);
      if (ok) {
        spendable -= amount;
        hbar -= amount;
        usd6 += out;
      } else {
        // RunwayPlan._act: roll back the execution accounting; the latch and snapshot stay as evaluated.
        const rs = next.rules[idx]!;
        next = {
          ...next,
          dailySpentTinybar: (BigInt(next.dailySpentTinybar) - amount).toString(),
          budgetRemainingTinybar: (BigInt(next.budgetRemainingTinybar) + amount).toString(),
          rules: next.rules.map((r, i) => (i === idx ? { ...rs, executed: rs.executed - 1, lastExecAt: state.rules[idx]!.lastExecAt } : r)),
        };
      }
      swaps.push({ t, rule: res.action.rule, tranche: res.action.tranche, amountTinybar: amount, priceE8: p.priceE8, minOutUsd6: minOut, outUsd6: ok ? out : 0n, impactBps, ok });
    }
    state = next;
    const v = hbarValueUsd6(hbar, p.priceE8) + usd6;
    minValue = minBig(minValue, v);
  }
  const last = path[path.length - 1]!.priceE8;
  const done = swaps.filter((s) => s.ok);
  return {
    swaps,
    soldTinybar: done.reduce((a, s) => a + s.amountTinybar, 0n),
    securedUsd6: done.reduce((a, s) => a + s.outUsd6, 0n),
    failedSwaps: swaps.length - done.length,
    maxImpactBps: swaps.reduce((a, s) => Math.max(a, s.impactBps), 0),
    endValueUsd6: hbarValueUsd6(hbar, last) + usd6,
    endValueNoPlanUsd6: hbarValueUsd6(c.hbarTinybar, last) + c.usd6,
    minValueUsd6: minValue,
    checks,
  };
}
