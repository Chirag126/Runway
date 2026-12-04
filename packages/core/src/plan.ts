// Crisis Plan document. The plan's hash (hashCanonical of the JSON below) is what the board
// approves in ENS and what RunwayPlan on Hedera is activated with. All big numbers are decimal
// strings so the JSON hashes identically in TypeScript and is readable by Foundry tests.
import { z } from "zod";
import { hashCanonical, type Hex32 } from "./hash.js";
import { bps, positiveUintString, seconds } from "./units.js";

export const RULE_MODES = ["ALWAYS", "FALLBACK"] as const;
export type RuleMode = (typeof RULE_MODES)[number];

/** Rule ids fit in a Solidity bytes32 and an ENS label. */
export const ruleId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/, "rule id: lowercase letters, digits, '-', max 31 chars");

export const ruleSchema = z
  .object({
    id: ruleId,
    mode: z.enum(RULE_MODES),
    /** Fires when the guarded price is at or below this (USD per HBAR, e8). */
    triggerBelowE8: positiveUintString,
    /** Once fired, keeps executing tranches until the price is at or above this; then re-arms. */
    stopAboveE8: positiveUintString,
    action: z.literal("SELL_HBAR_FOR_USDC"),
    /**
     * Tranche size as basis points of the plan's spendable HBAR (treasury allowance or crisis
     * escrow), snapshotted when the rule arms and fixed for that armed cycle. Scales with any
     * treasury size; still capped by maxPerExecution, the daily cap and the remaining budget.
     */
    trancheBps: z.number().int().min(1).max(10_000),
    tranches: z.number().int().min(1).max(100),
    /** Minimum seconds between tranches of this rule. */
    intervalSec: seconds,
  })
  .strict()
  .superRefine((r, ctx) => {
    if (BigInt(r.stopAboveE8) <= BigInt(r.triggerBelowE8)) {
      ctx.addIssue({ code: "custom", message: `rule ${r.id}: stopAboveE8 must be greater than triggerBelowE8` });
    }
  });
export type Rule = z.infer<typeof ruleSchema>;

export const limitsSchema = z.object({
  maxPerExecutionTinybar: positiveUintString,
  dailyCapTinybar: positiveUintString,
  maxSlippageBps: bps,
}).strict();
export type Limits = z.infer<typeof limitsSchema>;

/** The part of a plan the evaluator (TS and Solidity) needs. */
export const evalPlanSchema = z
  .object({
    heartbeatTimeoutSec: seconds,
    limits: limitsSchema,
    rules: z.array(ruleSchema).min(1).max(16),
  })
  .superRefine((p, ctx) => {
    const ids = p.rules.map((r) => r.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) ctx.addIssue({ code: "custom", message: `duplicate rule id ${dup}` });
  });
export type EvalPlan = z.infer<typeof evalPlanSchema>;

export const oracleGuardSchema = z.object({
  /** Max age of the oracle's updatedAt, seconds. */
  maxAgeSec: seconds,
  /** Max move since the last accepted reading before N confirmations are needed, bps. */
  maxMoveBps: bps,
  /** Consecutive fresh, agreeing readings needed to accept a large move. */
  recoveryReads: z.number().int().min(1).max(10),
  /** Max distance between oracle and DEX pool price, bps. */
  dexBandBps: bps,
}).strict();

const hex32 = z.string().regex(/^0x[0-9a-f]{64}$/);

export const planSchema = z.object({
  schema: z.literal("runway.plan/1"),
  network: z.enum(["testnet", "mainnet"]),
  /** Monotonic plan version for this treasury. */
  version: z.number().int().min(1),
  /** Hedera treasury account the plan protects. */
  treasury: z.string().regex(/^\d+\.\d+\.\d+$/),
  /** Policy the plan was compiled against. */
  policyHash: hex32,
  /** Total HBAR the plan may sell across all rules, tinybar (the plan contract's budget). */
  budgetTinybar: positiveUintString,
  heartbeatTimeoutSec: seconds,
  oracle: oracleGuardSchema,
  limits: limitsSchema,
  rules: z.array(ruleSchema).min(1).max(16),
  /**
   * Optional check cadence [calm, near (<=10% above a trigger), close (<=2%), armed], seconds,
   * non-increasing with armed >= 30. Hashed like everything else, so the board approves the cadence
   * too. Absent = defaultIntervals(plan).
   */
  checkIntervalsSec: z
    .tuple([seconds, seconds, seconds, seconds])
    .refine((iv) => iv[3] >= 30 && iv[2] >= iv[3] && iv[1] >= iv[2] && iv[0] >= iv[1], "checkIntervalsSec must be non-increasing with armed >= 30")
    .optional(),
  /** Plain-language summary written into ENS for humans ("what happens at -30%"). */
  summary: z.string().max(1000),
  /** Optional free-form notes; hashed like everything else. */
  notes: z.string().max(2000).optional(),
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
}).strict(); // unknown keys are rejected: everything hashed is validated
export type Plan = z.infer<typeof planSchema>;

/** Validate a plan and return its commitment hash. Unknown keys are rejected, so the hash covers only validated fields. */
export function planHash(plan: unknown): Hex32 {
  const parsed = planSchema.parse(plan);
  const ev = evalPlanSchema.safeParse({ heartbeatTimeoutSec: parsed.heartbeatTimeoutSec, limits: parsed.limits, rules: parsed.rules });
  if (!ev.success) throw new Error(ev.error.issues.map((i) => i.message).join("; "));
  return hashCanonical(plan);
}

/**
 * A plan may only be approved if it was compiled against the board's current policy:
 * heartbeat timeout copied from the ENS `heartbeat-timeout` record (never hard-coded),
 * slippage within `max-slippage`, and `policyHash` equal to the verified policy hash.
 */
export function checkPlanAgainstPolicy(
  plan: Plan,
  policy: { heartbeatTimeoutSec: number; maxSlippageBps: number },
  policyHash: Hex32,
): string[] {
  const errors: string[] = [];
  if (plan.heartbeatTimeoutSec !== policy.heartbeatTimeoutSec) {
    errors.push(`heartbeatTimeoutSec ${plan.heartbeatTimeoutSec} differs from policy heartbeat-timeout ${policy.heartbeatTimeoutSec}`);
  }
  if (plan.limits.maxSlippageBps > policy.maxSlippageBps) {
    errors.push(`maxSlippageBps ${plan.limits.maxSlippageBps} exceeds policy max-slippage ${policy.maxSlippageBps}`);
  }
  if (plan.policyHash !== policyHash) errors.push(`policyHash ${plan.policyHash} is not the current policy ${policyHash}`);
  return errors;
}
