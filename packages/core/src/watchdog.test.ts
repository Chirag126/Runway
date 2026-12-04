import assert from "node:assert/strict";
import { test } from "node:test";
import { longZeroToId, watchdogDecision, type PlanChainState } from "./index.js";

const base: PlanChainState = {
  active: true,
  paused: false,
  nextCheckAt: 1000,
  pending: { id: "0.0.77", executed: false, deleted: false },
  gasBalanceTinybar: 10_0000_0000n,
  estCheckCostTinybar: 2_6000_0000n,
};

test("healthy chain: nothing to do", () => {
  assert.equal(watchdogDecision(base, 900).action, "none");
  assert.match(watchdogDecision(base, 900).reason, /fires in 100s/);
});

test("waits a grace period after the due second before re-arming", () => {
  assert.equal(watchdogDecision(base, 1030, 60).action, "none");
  assert.equal(watchdogDecision(base, 1061, 60).action, "rearm");
});

test("broken chain (schedule executed, no successor) is re-armed", () => {
  const d = watchdogDecision({ ...base, pending: { id: "0.0.77", executed: true, deleted: false } }, 1500);
  assert.equal(d.action, "rearm");
  assert.match(d.reason, /executed without scheduling a successor/);
  assert.equal(watchdogDecision({ ...base, pending: null }, 1500).action, "rearm");
});

test("nothing scheduled at all (just activated / unpaused): re-arm as soon as due, no grace", () => {
  assert.equal(watchdogDecision({ ...base, pending: null }, 1001, 60).action, "rearm");
  assert.equal(watchdogDecision({ ...base, pending: null }, 999, 60).action, "none");
  // a schedule not yet visible on the mirror still gets the grace period
  assert.equal(watchdogDecision({ ...base, pending: { id: "0.0.77", executed: null, deleted: null } }, 1030, 60).action, "none");
});

test("paused, inactive or unfunded plans are never re-armed", () => {
  assert.equal(watchdogDecision({ ...base, paused: true }, 5000).action, "none");
  assert.equal(watchdogDecision({ ...base, active: false }, 5000).action, "none");
  assert.equal(watchdogDecision({ ...base, gasBalanceTinybar: 1n }, 5000).action, "fund");
});

test("long-zero addresses map to Hedera ids", () => {
  assert.equal(longZeroToId("0x0000000000000000000000000000000000b2cd85"), "0.0.11718021");
  assert.equal(longZeroToId("0x0000000000000000000000000000000000000000"), null);
  assert.equal(longZeroToId("0x3536d23474dcb8325e3504d3f7daae44ad907d30"), null);
});
