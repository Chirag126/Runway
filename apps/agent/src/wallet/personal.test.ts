import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parsePolicy, planHash } from "@runway/core";
import { personalJson, personalPlan } from "./personal.js";

const parsed = parsePolicy(JSON.parse(readFileSync(new URL("../../../../packages/config/ens/policy.testnet.json", import.meta.url), "utf8")) as Record<string, string>);
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const base = {
  network: "testnet" as const,
  account: "0.0.7777",
  protectTinybar: 1_000n * 100_000_000n,
  policy: parsed.policy,
  policyHash: `0x${"ab".repeat(32)}` as `0x${string}`,
  p0: 5_000_000n,
  poolK: 1_000_000_000_000_000n * 50_000_000_000n, // 10M HBAR x $50k
  oracle: { maxAgeSec: 172_800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 },
  version: 1,
  nowSec: Date.parse("2026-12-05T00:00:00Z") / 1000,
};

test("personal plan: the user's own account is the plan's treasury; a passing grid plan is picked and stress-tested", async () => {
  const r = await personalPlan({ ...base, llm: null });
  assert.ok(r.plan, r.errors.join("; "));
  assert.equal(r.plan!.treasury, "0.0.7777");
  assert.ok(BigInt(r.plan!.budgetTinybar) <= base.protectTinybar, "never sells more than the protected amount");
  assert.ok(r.report!.pass);
  assert.equal(r.report!.planHash, planHash(r.plan!));
  const j = personalJson(r);
  assert.ok(JSON.stringify(j).length > 100, "JSON-safe");
});

test("custom plan: validated and stress-tested the same way; nonsense is refused", async () => {
  const custom = { floorDropPct: 20, floorTranchePct: 10, floorTranches: 4, floorIntervalMin: 30, fallbackDropPct: 12, fallbackTranchePct: 10, fallbackTranches: 2, fallbackIntervalMin: 30, stopGapPct: 8, budgetPct: 40, note: "mine" };
  const r = await personalPlan({ ...base, custom });
  assert.equal(r.source, "custom");
  assert.equal(r.considered, 1);
  assert.ok(r.plan && r.report);
  const bad = await personalPlan({ ...base, custom: { ...custom, floorDropPct: 99 } });
  assert.equal(bad.plan, null);
  assert.match(bad.errors[0]!, /floorDropPct/);
});

test("staged demo: fallback triggers above today's price, 15-min checks, testnet only", async () => {
  const { stageDemo } = await import("./personal.js");
  const { planSchema } = await import("@runway/core");
  const base = planSchema.parse({
    schema: "runway.plan/1", network: "testnet", version: 1, treasury: "0.0.5", policyHash: `0x${"11".repeat(32)}`, budgetTinybar: "1000000000", heartbeatTimeoutSec: 3600,
    oracle: { maxAgeSec: 3600, maxMoveBps: 2000, recoveryReads: 2, dexBandBps: 500 },
    limits: { maxPerExecutionTinybar: "100000000", dailyCapTinybar: "500000000", maxSlippageBps: 100 },
    rules: [
      { id: "floor-30pct", mode: "ALWAYS", triggerBelowE8: "7000000", stopAboveE8: "7200000", action: "SELL_HBAR_FOR_USDC", trancheBps: 500, tranches: 2, intervalSec: 300 },
      { id: "fallback-3pct", mode: "FALLBACK", triggerBelowE8: "9700000", stopAboveE8: "9900000", action: "SELL_HBAR_FOR_USDC", trancheBps: 500, tranches: 2, intervalSec: 300 },
    ],
    summary: "s", notes: "n", createdAt: "2026-12-05T00:00:00Z",
  });
  const d = stageDemo(base, 10_000_000n);
  const fb = d.rules.find((r) => r.mode === "FALLBACK")!;
  assert.equal(fb.triggerBelowE8, "10200000");
  assert.equal(fb.stopAboveE8, "15000000");
  assert.deepEqual(d.checkIntervalsSec, [900, 900, 900, 900]);
  assert.match(d.summary, /STAGED OUTAGE DEMO/);
  assert.equal(d.rules.find((r) => r.mode === "ALWAYS")!.triggerBelowE8, "7000000");
});
