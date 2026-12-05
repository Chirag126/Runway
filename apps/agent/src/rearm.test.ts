import assert from "node:assert/strict";
import { test } from "node:test";
import { rearmDue } from "./gating.js";

test("re-arm: only an active, unpaused, funded plan overdue past the grace", () => {
  const p = { active: true, paused: false, nextCheckAt: 1000, checksFunded: 5 };
  assert.equal(rearmDue(p, 1500).due, false); // within grace
  assert.equal(rearmDue(p, 900).due, false); // not due yet
  assert.equal(rearmDue(p, 1700).due, true);
  assert.equal(rearmDue({ ...p, paused: true }, 5000).due, false);
  assert.equal(rearmDue({ ...p, active: false }, 5000).due, false);
  assert.match(rearmDue({ ...p, checksFunded: 0 }, 5000).reason, /fund/);
  assert.equal(rearmDue(null, 5000).due, false);
  assert.equal(rearmDue({ active: true, paused: false }, 5000).due, false); // nextCheckAt unknown
});
