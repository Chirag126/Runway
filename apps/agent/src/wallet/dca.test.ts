import assert from "node:assert/strict";
import { test } from "node:test";
import { BUY_HBAR, dcaSize, SELL_HBAR } from "./dca.js";

const base = { weeklyBudget: 70_000_000n, maxPerBuy: 20_000_000n, remainingThisWeek: 70_000_000n, priceE8: 5_000_000n, avgE8: 5_000_000n, dailyVolBps: 300 };

test("DCA sizing: budget/7, tilted by price, halved in high volatility, clipped to the user's caps", () => {
  assert.equal(dcaSize({ ...base, direction: BUY_HBAR }).amount, 10_000_000n, "flat market: budget / 7");
  assert.equal(dcaSize({ ...base, direction: BUY_HBAR, priceE8: 4_000_000n }).amount, 12_500_000n, "cheaper HBAR: buy more");
  assert.equal(dcaSize({ ...base, direction: SELL_HBAR, priceE8: 4_000_000n }).amount, 8_000_000n, "cheaper HBAR: sell less");
  assert.equal(dcaSize({ ...base, direction: BUY_HBAR, priceE8: 1_000_000n }).amount, 20_000_000n, "tilt capped at 2x, then max per buy");
  assert.equal(dcaSize({ ...base, direction: BUY_HBAR, dailyVolBps: 900 }).amount, 5_000_000n, "high volatility: half");
  assert.equal(dcaSize({ ...base, direction: BUY_HBAR, remainingThisWeek: 3_000_000n }).amount, 3_000_000n, "week remainder");
  const used = dcaSize({ ...base, direction: BUY_HBAR, remainingThisWeek: 0n });
  assert.ok(used.amount === 0n && "skip" in used && used.skip === "BUDGET_USED");
  const tiny = dcaSize({ ...base, direction: BUY_HBAR, remainingThisWeek: 100_000n });
  assert.ok(tiny.amount === 0n && "skip" in tiny && tiny.skip === "TOO_SMALL");
});
