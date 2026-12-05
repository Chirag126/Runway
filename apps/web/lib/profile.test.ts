import assert from "node:assert/strict";
import { test } from "node:test";
import { etherscan, hashscan, mirrorMessage } from "./links";
import { checksLeftDays, executionItem, runwayMatch, shockResponse } from "./profile";

test("match badge: equal figures match; different inputs = chain moved; same inputs, different figure = mismatch", () => {
  const a = { runway: "3.456 months", inputs: "hbar=1;usd6=2" };
  assert.deepEqual(runwayMatch(a, { ...a }), { kind: "match", runway: "3.456 months" });
  assert.equal(runwayMatch({ runway: "3.400 months", inputs: "hbar=1;usd6=3" }, a).kind, "moved");
  assert.equal(runwayMatch({ runway: "9.999 months", inputs: a.inputs }, a).kind, "mismatch");
  assert.equal(runwayMatch(null, a).kind, "unavailable");
  assert.equal(runwayMatch({ runway: "", inputs: "" }, a).kind, "unavailable");
  assert.equal(runwayMatch(a, null).kind, "unavailable");
});

test("checks left: funded checks x cadence, in days", () => {
  assert.equal(checksLeftDays(4n, 21_600n), 1); // 4 checks every 6 h
  assert.equal(checksLeftDays(10n, 3600n), 0.4);
  assert.equal(checksLeftDays(0n, 3600n), 0);
  assert.equal(checksLeftDays(5n, 0n), null);
});

const PLAN = {
  budgetTinybar: "9719762296",
  limits: { maxPerExecutionTinybar: "250008867", dailyCapTinybar: "1500053202", maxSlippageBps: 100 },
  rules: [
    { id: "floor-15pct", mode: "ALWAYS", triggerBelowE8: "4090982", stopAboveE8: "4476015", action: "SELL_HBAR_FOR_USDC", trancheBps: 1000, tranches: 5, intervalSec: 1800 },
    { id: "fallback-10pct", mode: "FALLBACK", triggerBelowE8: "4331628", stopAboveE8: "4716661", action: "SELL_HBAR_FOR_USDC", trancheBps: 1000, tranches: 3, intervalSec: 1800 },
  ],
} as const;

test("-30%: the plan's always-on rule fires, sales are capped by per-execution x tranches, runway improves", () => {
  const h = { tinybar: 20_000_000_000n, usd6: 10_000_000n }; // 200 HBAR + $10
  const s = shockResponse(PLAN as never, h, 4_813_000n, 2_000_000_000n);
  assert.equal(s.shockedPriceE8, 3_369_100n);
  assert.deepEqual(s.fires.map((f) => f.id), ["floor-15pct"]);
  assert.deepEqual(s.fallback.map((f) => f.id), ["fallback-10pct"]);
  assert.equal(s.maxSellTinybar, 5n * 250_008_867n);
  assert.ok(s.withPlan.runwayMilliMonths >= s.without.runwayMilliMonths);
  // a mild price: nothing fires, nothing is sold
  const calm = shockResponse(PLAN as never, h, 10_000_000n, 2_000_000_000n);
  assert.equal(calm.fires.length, 0);
  assert.equal(calm.maxSellTinybar, 0n);
  assert.equal(calm.withPlan.runwayMilliMonths, calm.without.runwayMilliMonths);
});

test("execution items: summaries and on-chain refs from HCS payloads", () => {
  const sw = executionItem("decisions", "0.0.11718228", 17, "swap-executed", "2026-12-04T15:00:00Z", { path: "allowance", tx: `0x${"ab".repeat(32)}`, amountTinybar: "100000000", outUsd6: "48000" });
  assert.equal(sw.summary, "allowance path · sell 1.00 HBAR · got $0.05");
  assert.deepEqual(sw.refs, [{ kind: "transaction", id: `0x${"ab".repeat(32)}` }]);
  const sc = executionItem("decisions", "0.0.11718228", 12, "swap-scheduled", "2026-12-04T14:00:00Z", { path: "schedule", scheduleId: "0.0.11729493", tx: "0.0.11044318@1796387946.817728065" });
  assert.deepEqual(sc.refs.map((r) => r.kind), ["transaction", "schedule"]);
  const sup = executionItem("plans", "0.0.11718230", 18, "plan-superseded", "2026-12-04T14:30:00Z", { oldVersion: 2, oldPlanId: "0.0.11723712", newVersion: 3, newPlanId: "0.0.11729685" });
  assert.equal(sup.summary, "v2 paused, v3 active");
  assert.deepEqual(sup.refs.map((r) => r.id), ["0.0.11723712", "0.0.11729685"]);
});

test("explorer links", () => {
  assert.equal(hashscan("https://hashscan.io/testnet/", "account", "0.0.11718021"), "https://hashscan.io/testnet/account/0.0.11718021");
  assert.equal(hashscan("https://hashscan.io/testnet", "transaction", "0.0.1@2.3"), "https://hashscan.io/testnet/transaction/0.0.1-2-3");
  assert.equal(hashscan("https://hashscan.io/testnet", "transaction", "0.0.11713608@1796457799.890168035"), "https://hashscan.io/testnet/transaction/0.0.11713608-1796457799-890168035");
  assert.equal(etherscan("sepolia", "tx", "0xabc"), "https://sepolia.etherscan.io/tx/0xabc");
  assert.equal(etherscan("mainnet", "address", "0xabc"), "https://etherscan.io/address/0xabc");
  assert.equal(mirrorMessage("https://testnet.mirrornode.hedera.com", "0.0.7", 3), "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.7/messages/3");
});
