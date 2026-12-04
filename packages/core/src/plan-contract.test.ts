import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  bytes32ToRuleId,
  defaultIntervals,
  diffPlanOnChain,
  planContractArgs,
  planHash,
  planSchema,
  ruleIdToBytes32,
  PLAN_REASON_CODES,
  type OnChainPlan,
} from "./index.js";

const vectors = JSON.parse(readFileSync(new URL("../test-vectors/evaluator.json", import.meta.url), "utf8"));
const base = vectors.plans.base;
const plan = planSchema.parse({
  schema: "runway.plan/1",
  network: "testnet",
  version: 1,
  treasury: "0.0.11718021",
  policyHash: "0x" + "11".repeat(32),
  budgetTinybar: "100000000000",
  heartbeatTimeoutSec: base.heartbeatTimeoutSec,
  oracle: { maxAgeSec: 172800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 },
  limits: base.limits,
  rules: base.rules,
  summary: "test",
  createdAt: "2026-12-04T00:00:00Z",
});
const T = "0x0000000000000000000000000000000000b2cd85" as const;
const opts = {
  treasury: T,
  agent: "0x00000000000000000000000000000000000a9e47" as const,
  fundingMode: "allowance" as const,
  feed: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a" as const,
  router: "0x0000000000000000000000000000000000004b40" as const,
  whbar: "0x0000000000000000000000000000000000003ad2" as const,
  usdc: "0x0000000000000000000000000000000000068cda" as const,
  pair: "0x0000000000000000000000000000000000000000" as const,
  checkGasLimit: 5_000_000,
  estCheckCostTinybar: 260_000_000n,
  lowBalanceChecks: 10,
};

test("rule ids map to the same bytes32 Solidity makes from a string literal", () => {
  assert.equal(ruleIdToBytes32("floor-040"), "0x666c6f6f722d3034300000000000000000000000000000000000000000000000");
  assert.equal(bytes32ToRuleId(ruleIdToBytes32("fallback-045")), "fallback-045");
  assert.throws(() => ruleIdToBytes32("x".repeat(33)));
});

test("plan -> constructor args keeps every field and binds the plan hash", () => {
  const { params, rules, planHash: h } = planContractArgs(plan, opts);
  assert.equal(h, planHash(plan));
  assert.equal(params.planHash, h);
  assert.equal(params.budgetTinybar, 100000000000n);
  assert.equal(params.heartbeatTimeoutSec, 3600);
  assert.equal(params.fundingMode, 0);
  assert.equal(rules.length, 2);
  assert.equal(rules[1]!.mode, 1);
  assert.equal(rules[0]!.triggerBelowE8, 4000000n);
});

test("default intervals are non-increasing and the armed interval never skips a tranche", () => {
  const iv = defaultIntervals(plan);
  // fastest rule interval 1800 s -> armed 900 s, so a check always lands inside each tranche window
  assert.deepEqual(iv, [21600, 3600, 900, 900]);
  assert.deepEqual(defaultIntervals({ rules: [{ ...plan.rules[0]!, intervalSec: 60 }] }), [21600, 3600, 900, 60]);
});

test("on-chain verification flags any altered field", () => {
  const { params, rules } = planContractArgs(plan, opts);
  const good: OnChainPlan = {
    planHash: params.planHash,
    version: params.version,
    treasury: T,
    heartbeatTimeoutSec: params.heartbeatTimeoutSec,
    budgetTinybar: params.budgetTinybar,
    limits: params.limits,
    oracle: plan.oracle,
    rules,
    intervalsSec: params.intervalsSec,
  };
  assert.deepEqual(diffPlanOnChain(plan, T, good), []);
  const bad = { ...good, rules: rules.map((r, i) => (i === 0 ? { ...r, triggerBelowE8: 3_000_000n } : r)) };
  assert.deepEqual(diffPlanOnChain(plan, T, bad), ["rules[0].triggerBelowE8: contract 3000000 != plan 4000000"]);
  assert.equal(diffPlanOnChain(plan, T, { ...good, heartbeatTimeoutSec: 60 }).length, 1);
});

test("an explicit cadence in the plan is hashed and used by the contract args", () => {
  const fast = planSchema.parse({ ...plan, checkIntervalsSec: [1800, 900, 240, 120] });
  assert.notEqual(planHash(fast), planHash(plan));
  assert.deepEqual(planContractArgs(fast, opts).params.intervalsSec, [1800, 900, 240, 120]);
  assert.equal(planSchema.safeParse({ ...plan, checkIntervalsSec: [60, 120, 240, 30] }).success, false);
});

test("reason code table matches the shared vectors' vocabulary", () => {
  const used = new Set<string>();
  for (const c of vectors.cases) for (const r of c.expect.reasons) used.add(r.code);
  for (const u of used) assert.ok((PLAN_REASON_CODES as readonly string[]).includes(u), u);
});
