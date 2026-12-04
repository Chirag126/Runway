import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyVolBps, fetchDailyRates } from "./vol.js";

test("daily volatility: zero for a flat series, positive and symmetric for a zigzag", () => {
  const flat = [0, 1, 2, 3].map((d) => ({ at: d * 86_400, centsPerHbar: 5 }));
  assert.equal(dailyVolBps(flat), 0);
  const zig = [5, 5.25, 5, 5.25, 5].map((c, d) => ({ at: d * 86_400, centsPerHbar: c }));
  const v = dailyVolBps(zig);
  assert.ok(v > 400 && v < 600, String(v)); // |ln(1.05)| ~ 488 bps per day
  assert.throws(() => dailyVolBps(flat.slice(0, 2)), /at least 3/);
});

test("rates are read from the mirror's exchangerate endpoint, one per day", async () => {
  const urls: string[] = [];
  const pts = await fetchDailyRates("https://m", 1_000_000, 3, async (u) => {
    urls.push(u);
    return { current_rate: { cent_equivalent: 50, hbar_equivalent: 10 } };
  });
  assert.deepEqual(urls, ["https://m/api/v1/network/exchangerate?timestamp=827200", "https://m/api/v1/network/exchangerate?timestamp=913600", "https://m/api/v1/network/exchangerate?timestamp=1000000"]);
  assert.equal(pts[0]!.centsPerHbar, 5);
});
