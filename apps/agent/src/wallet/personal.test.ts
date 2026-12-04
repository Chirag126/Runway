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
