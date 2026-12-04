// Stress test, filter and ranking. Every candidate plan is replayed through every scenario with the contract's
// evaluator (sim.ts). A plan PASSES only if:
//   policy   heartbeat-timeout and max-slippage copied from ENS, policyHash current, each sale <= max-trade,
//            budget <= spendable HBAR (checkPlanAgainstPolicy + limits);
//   slippage no tranche fails against the oracle minOut in any scenario (pool model);
//   crash    in every crash scenario it sells, and any shortfall vs holding stays within the slippage it was
//            allowed on what it sold (after a gap a plan cannot beat holding; it must not do worse than its cost);
//   fallback with the agent silent, the fallback rule sells;
//   recovery in a crash-and-recovery, regret vs no plan is at most 5% of the starting treasury value (personal
//            wallet plans: 15% of the protected HBAR, since nothing else in the wallet cushions it);
//   chop     in sideways chop it sells at most 25% of its budget.
// Score (higher is better) = USD protected across crash scenarios - regret in recoveries - value sold in chop.
import { checkPlanAgainstPolicy, evalPlanSchema, hbarValueUsd6, planHash, type Hex32, type Plan, type Policy } from "@runway/core";
import type { Scenario } from "./scenarios.js";
import { simulate, type SimResult } from "./sim.js";

export interface StressEnv {
  policy: Policy;
  policyHash: Hex32;
  p0: bigint;
  spendableTinybar: bigint;
  hbarTinybar: bigint;
  usd6: bigint;
  poolK: bigint;
  checkEverySec: number;
  t0: number;
  /** recovery regret allowed, bps of the starting value (default 500 = 5%; a personal wallet allows more) */
  maxRegretBps?: number;
}

export interface ScenarioResult {
  id: string;
  kind: Scenario["kind"];
  source: Scenario["source"];
  title: string;
  sim: SimResult;
  /** end value with plan minus without, usd6 (negative = regret) */
  deltaUsd6: bigint;
  pass: boolean;
  why: string | null;
}

export interface StressReport {
  planHash: Hex32;
  pass: boolean;
  failures: string[];
  scoreUsd6: bigint;
  results: ScenarioResult[];
}

export function stressPlan(plan: Plan, scenarios: readonly Scenario[], e: StressEnv): StressReport {
  const failures: string[] = [];
  failures.push(...checkPlanAgainstPolicy(plan, e.policy, e.policyHash));
  const maxPerUsd6 = hbarValueUsd6(BigInt(plan.limits.maxPerExecutionTinybar), e.p0);
  if (maxPerUsd6 > e.policy.maxTradeUsd6) failures.push(`each sale up to ${maxPerUsd6} usd6 exceeds max-trade ${e.policy.maxTradeUsd6} usd6`);
  if (BigInt(plan.budgetTinybar) > e.spendableTinybar) failures.push(`budget ${plan.budgetTinybar} tinybar exceeds spendable ${e.spendableTinybar}`);
  if (!plan.rules.some((r) => r.mode === "FALLBACK")) failures.push("no FALLBACK rule: nothing protects the treasury if the agent goes silent");

  const ev = evalPlanSchema.parse({ heartbeatTimeoutSec: plan.heartbeatTimeoutSec, limits: plan.limits, rules: plan.rules });
  const startValue = hbarValueUsd6(e.hbarTinybar, e.p0) + e.usd6;
  const budget = BigInt(plan.budgetTinybar);
  let score = 0n;
  const results: ScenarioResult[] = scenarios.map((s) => {
    const sim = simulate(ev, s.path, { spendableTinybar: e.spendableTinybar, budgetTinybar: budget, usd6: e.usd6, hbarTinybar: e.hbarTinybar, poolK: e.poolK, agentAlive: s.agentAlive, checkEverySec: e.checkEverySec, t0: e.t0 });
    const delta = sim.endValueUsd6 - sim.endValueNoPlanUsd6;
    let why: string | null = null;
    if (sim.failedSwaps) why = `${sim.failedSwaps} tranche(s) failed the slippage check (max impact ${sim.maxImpactBps} bps)`;
    else if (s.kind === "crash" && sim.soldTinybar === 0n) why = s.agentAlive ? "did not sell in a crash" : "fallback did not sell while the agent was silent";
    else if (s.kind === "crash" && delta < 0n && -delta * 10_000n > hbarValueUsd6(sim.soldTinybar, e.p0) * BigInt(plan.limits.maxSlippageBps)) why = `ended ${-delta} usd6 below holding, more than its slippage allowance`;
    else if (s.kind === "recovery" && -delta * 10_000n > startValue * BigInt(e.maxRegretBps ?? 500)) why = `regret ${-delta} usd6 is over ${(e.maxRegretBps ?? 500) / 100}% of the treasury`;
    else if (s.kind === "chop" && sim.soldTinybar * 4n > budget) why = `overtraded in chop: sold ${sim.soldTinybar} of ${budget} tinybar`;
    if (s.kind === "crash") score += delta;
    else if (s.kind === "recovery") score += delta < 0n ? delta : 0n;
    else score -= hbarValueUsd6(sim.soldTinybar, e.p0);
    if (why) failures.push(`${s.id}: ${why}`);
    return { id: s.id, kind: s.kind, source: s.source, title: s.title, sim, deltaUsd6: delta, pass: !why, why };
  });
  return { planHash: planHash(plan), pass: failures.length === 0, failures, scoreUsd6: score, results };
}

/** Passing plans first, best score first; ties: fewer swaps in chop, then lower budget. */
export function rank<T extends { report: StressReport; plan: Plan }>(xs: T[]): T[] {
  return [...xs].sort((a, b) => {
    if (a.report.pass !== b.report.pass) return a.report.pass ? -1 : 1;
    if (a.report.scoreUsd6 !== b.report.scoreUsd6) return a.report.scoreUsd6 > b.report.scoreUsd6 ? -1 : 1;
    return Number(BigInt(a.plan.budgetTinybar) - BigInt(b.plan.budgetTinybar));
  });
}

/** Human diff between the deployed plan and the draft (rules by id, limits, budget, cadence). */
export function diffPlans(old: Plan | null, next: Plan): string[] {
  if (!old) return ["no plan deployed yet: everything is new"];
  const out: string[] = [];
  const cmp = (k: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${k}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  };
  cmp("budgetTinybar", old.budgetTinybar, next.budgetTinybar);
  cmp("heartbeatTimeoutSec", old.heartbeatTimeoutSec, next.heartbeatTimeoutSec);
  cmp("limits", old.limits, next.limits);
  cmp("policyHash", old.policyHash, next.policyHash);
  const ids = new Set([...old.rules.map((r) => r.id), ...next.rules.map((r) => r.id)]);
  for (const id of ids) {
    const a = old.rules.find((r) => r.id === id);
    const b = next.rules.find((r) => r.id === id);
    if (!a) out.push(`+ rule ${id} (${b!.mode})`);
    else if (!b) out.push(`- rule ${id} (${a.mode})`);
    else cmp(`rule ${id}`, a, b);
  }
  return out.length ? out : ["identical rules and limits"];
}
