import assert from "node:assert/strict";
import { test } from "node:test";
import { nextDelaySec, planStatus, statusLine } from "./status.js";

const A = "0x00000000000000000000000000000000000000aa" as const;
const base = { active: true, paused: false, agent: A, heartbeatTimeoutSec: 3600n, nextCheckAt: 1_000_600n, checksFunded: 41n };

test("status: fallback arms only when the client's agent is silent past the timeout", () => {
  const now = 1_000_000;
  const alive = planStatus({ ...base, lastHeartbeat: BigInt(now - 600) }, now);
  assert.equal(alive.fallbackArmed, false);
  assert.equal(statusLine(alive, now), "protected · heartbeat 10m ago (timeout 60m) · next check in 10m · 41 checks funded");
  const silent = planStatus({ ...base, lastHeartbeat: BigInt(now - 4000) }, now);
  assert.equal(silent.fallbackArmed, true);
  assert.match(statusLine(silent, now), /^agent silent: fallback armed/);
  assert.equal(planStatus({ ...base, lastHeartbeat: 0n }, now).fallbackArmed, true, "never heartbeated");
  assert.equal(statusLine(planStatus({ ...base, paused: true, lastHeartbeat: 0n }, now), now), "plan paused");
});

test("heartbeat cadence: half the timeout (60 s .. 1 h); failures retry sooner with backoff", () => {
  assert.equal(nextDelaySec(3600, 0), 1800);
  assert.equal(nextDelaySec(60, 0), 60);
  assert.equal(nextDelaySec(86_400, 0), 3600);
  assert.equal(nextDelaySec(3600, 1), 30);
  assert.equal(nextDelaySec(3600, 3), 120);
  assert.equal(nextDelaySec(3600, 20), 1800);
});
