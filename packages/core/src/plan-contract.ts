// Plan JSON -> RunwayPlan constructor arguments, and back. The same mapping is used to deploy a plan
// and to verify a deployed contract against the board-approved JSON (no field may be lost or altered).
import type { Plan } from "./plan.js";
import { planHash } from "./plan.js";
import type { Hex32 } from "./hash.js";

export const MODE_CODE = { ALWAYS: 0, FALLBACK: 1 } as const;
export const FUNDING_CODE = { allowance: 0, escrow: 1 } as const;
export type FundingMode = keyof typeof FUNDING_CODE;

/** Reason codes emitted by RunwayPlan.CheckRan (same order as PlanEvaluator.sol and the shared vectors). */
export const PLAN_REASON_CODES = [
  "ORACLE_INVALID",
  "PAUSED",
  "DONE",
  "HEARTBEAT_FRESH",
  "NOT_TRIGGERED",
  "STOPPED_ABOVE",
  "INTERVAL",
  "BUDGET_EMPTY",
  "CAP_REACHED",
  "NO_BALANCE",
  "SKIPPED_ONE_PER_CHECK",
  "EXECUTE",
] as const;

type Addr = `0x${string}`;

/** ASCII rule id, right-padded with zeros into a bytes32 (as Solidity's string-literal conversion). */
export function ruleIdToBytes32(id: string): Hex32 {
  if (!/^[\x20-\x7e]{1,32}$/.test(id)) throw new Error(`rule id ${JSON.stringify(id)} must be 1-32 printable ASCII chars`);
  const hex = Array.from(id, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return `0x${hex.padEnd(64, "0")}` as Hex32;
}

export function bytes32ToRuleId(b: string): string {
  const hex = b.replace(/^0x/, "").replace(/(00)+$/, "");
  let s = "";
  for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return s;
}

export interface ContractRule {
  id: Hex32;
  mode: number;
  triggerBelowE8: bigint;
  stopAboveE8: bigint;
  trancheBps: number;
  tranches: number;
  intervalSec: number;
}

export interface PlanDeployOptions {
  treasury: Addr;
  agent: Addr;
  fundingMode: FundingMode;
  feed: Addr;
  router: Addr;
  whbar: Addr;
  usdc: Addr;
  /** Zero address until the pool exists; checks then return NO_DEX (no action). */
  pair: Addr;
  checkGasLimit: number;
  estCheckCostTinybar: bigint;
  lowBalanceChecks: number;
}

export interface ContractParams {
  planHash: Hex32;
  version: number;
  treasury: Addr;
  agent: Addr;
  fundingMode: number;
  budgetTinybar: bigint;
  heartbeatTimeoutSec: number;
  limits: { maxPerExecutionTinybar: bigint; dailyCapTinybar: bigint; maxSlippageBps: number };
  oracle: { feed: Addr; maxAgeSec: number; maxMoveBps: number; recoveryReads: number; dexBandBps: number };
  router: Addr;
  whbar: Addr;
  usdc: Addr;
  pair: Addr;
  intervalsSec: readonly [number, number, number, number];
  checkGasLimit: number;
  estCheckCostTinybar: bigint;
  lowBalanceChecks: number;
}

export function toContractRules(plan: Pick<Plan, "rules">): ContractRule[] {
  return plan.rules.map((r) => ({
    id: ruleIdToBytes32(r.id),
    mode: MODE_CODE[r.mode],
    triggerBelowE8: BigInt(r.triggerBelowE8),
    stopAboveE8: BigInt(r.stopAboveE8),
    trancheBps: r.trancheBps,
    tranches: r.tranches,
    intervalSec: r.intervalSec,
  }));
}

/**
 * Check cadence. Armed = half the fastest rule interval (scheduled checks can land 1-2 s early, so a
 * cadence equal to the rule interval could miss a tranche by one period), clamped to >= 60 s;
 * close/near/calm widen from there. Mirrors RunwayPlan's constructor checks (non-increasing, armed >= 30).
 */
export function defaultIntervals(plan: Pick<Plan, "rules">): [number, number, number, number] {
  const armed = Math.max(60, Math.floor(Math.min(...plan.rules.map((r) => r.intervalSec)) / 2));
  const close = Math.max(armed, 900);
  const near = Math.max(close, 3600);
  const calm = Math.max(near, 21_600);
  return [calm, near, close, armed];
}

/** The cadence the contract will use: the plan's own checkIntervalsSec, else the defaults. */
export function effectiveIntervals(plan: Pick<Plan, "rules" | "checkIntervalsSec">): [number, number, number, number] {
  return plan.checkIntervalsSec ? [...plan.checkIntervalsSec] : defaultIntervals(plan);
}

/** Constructor args for RunwayPlan(Params, Rule[]). Validates the plan and binds its hash. */
export function planContractArgs(plan: Plan, o: PlanDeployOptions): { params: ContractParams; rules: ContractRule[]; planHash: Hex32 } {
  const h = planHash(plan);
  const iv = effectiveIntervals(plan);
  if (!(iv[3] >= 30 && iv[2] >= iv[3] && iv[1] >= iv[2] && iv[0] >= iv[1])) throw new Error(`intervals must be non-increasing with armed >= 30 s: ${iv.join(",")}`);
  const params: ContractParams = {
    planHash: h,
    version: plan.version,
    treasury: o.treasury,
    agent: o.agent,
    fundingMode: FUNDING_CODE[o.fundingMode],
    budgetTinybar: BigInt(plan.budgetTinybar),
    heartbeatTimeoutSec: plan.heartbeatTimeoutSec,
    limits: {
      maxPerExecutionTinybar: BigInt(plan.limits.maxPerExecutionTinybar),
      dailyCapTinybar: BigInt(plan.limits.dailyCapTinybar),
      maxSlippageBps: plan.limits.maxSlippageBps,
    },
    oracle: { feed: o.feed, ...plan.oracle },
    router: o.router,
    whbar: o.whbar,
    usdc: o.usdc,
    pair: o.pair,
    intervalsSec: iv,
    checkGasLimit: o.checkGasLimit,
    estCheckCostTinybar: o.estCheckCostTinybar,
    lowBalanceChecks: o.lowBalanceChecks,
  };
  return { params, rules: toContractRules(plan), planHash: h };
}

/** What a deployed RunwayPlan reports (viem readContract results, normalised). */
export interface OnChainPlan {
  planHash: string;
  version: number;
  treasury: string;
  heartbeatTimeoutSec: number;
  budgetTinybar: bigint;
  limits: { maxPerExecutionTinybar: bigint; dailyCapTinybar: bigint; maxSlippageBps: number };
  oracle: { maxAgeSec: number; maxMoveBps: number; recoveryReads: number; dexBandBps: number };
  rules: ContractRule[];
  intervalsSec: readonly number[];
}

/** Every mismatch between a deployed plan and the approved JSON (empty = the contract enforces exactly this plan). */
export function diffPlanOnChain(plan: Plan, treasury: Addr, onchain: OnChainPlan): string[] {
  const out: string[] = [];
  const eq = (what: string, a: unknown, b: unknown) => {
    if (String(a).toLowerCase() !== String(b).toLowerCase()) out.push(`${what}: contract ${String(a)} != plan ${String(b)}`);
  };
  eq("planHash", onchain.planHash, planHash(plan));
  eq("version", onchain.version, plan.version);
  eq("treasury", onchain.treasury, treasury);
  eq("heartbeatTimeoutSec", onchain.heartbeatTimeoutSec, plan.heartbeatTimeoutSec);
  eq("budgetTinybar", onchain.budgetTinybar, plan.budgetTinybar);
  eq("limits.maxPerExecutionTinybar", onchain.limits.maxPerExecutionTinybar, plan.limits.maxPerExecutionTinybar);
  eq("limits.dailyCapTinybar", onchain.limits.dailyCapTinybar, plan.limits.dailyCapTinybar);
  eq("limits.maxSlippageBps", onchain.limits.maxSlippageBps, plan.limits.maxSlippageBps);
  for (const k of ["maxAgeSec", "maxMoveBps", "recoveryReads", "dexBandBps"] as const) eq(`oracle.${k}`, onchain.oracle[k], plan.oracle[k]);
  eq("checkIntervalsSec", onchain.intervalsSec.join(","), effectiveIntervals(plan).join(","));
  const want = toContractRules(plan);
  if (onchain.rules.length !== want.length) out.push(`rules: contract has ${onchain.rules.length}, plan has ${want.length}`);
  want.forEach((w, i) => {
    const g = onchain.rules[i];
    if (!g) return;
    for (const k of Object.keys(w) as (keyof ContractRule)[]) eq(`rules[${i}].${k}`, g[k], w[k]);
  });
  return out;
}
