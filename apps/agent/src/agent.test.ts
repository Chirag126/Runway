import assert from "node:assert/strict";
import { test } from "node:test";
import type { HcsEnvelope } from "@runway/hedera";
import { decideHeartbeat, statusLine, type Observation } from "./gating.js";
import { bucketOf, heartbeatKey, heartbeatPeriodSec } from "./keys.js";
import { rebuild, type LoggedMessage } from "./state.js";
import { Agent, type Ports } from "./tick.js";

const AGENT = "0.0.11713608";
const PLAN = "0.0.11723712";
const HASH = "0x" + "ab".repeat(32);

/** A fake world: chain (plan.lastHeartbeat), HCS log served back by the "mirror", and the ENS report record. */
function world(over: Partial<{ policyOk: boolean; paused: boolean; boardOk: boolean; canWrite: boolean }> = {}) {
  const w = {
    now: 1_800_000_000,
    policyOk: over.policyOk ?? true,
    paused: over.paused ?? false,
    boardOk: over.boardOk ?? true,
    canWrite: over.canWrite ?? true,
    lastHeartbeat: 1_799_990_000,
    heartbeatTxs: 0,
    log: [] as LoggedMessage[],
    report: "",
    reportWrites: 0,
    /** Fail the next HCS submit (simulates a crash after the heartbeat tx). */
    failNextHcs: false,
  };
  const obs = (): Observation & { planHash: string | null } => ({
    nowSec: w.now,
    policy: w.policyOk ? { ok: true, hash: HASH, heartbeatTimeoutSec: 3600 } : { ok: false, reason: "missing record: max-trade" },
    board: { ok: w.boardOk, reason: w.boardOk ? "2-of-3" : "signers differ" },
    plan: { id: PLAN, active: true, paused: w.paused, heartbeatTimeoutSec: 3600, lastHeartbeat: w.lastHeartbeat },
    treasuryReadable: true,
    agentTinybar: 10_0000_0000n,
    canWrite: w.canWrite,
    planHash: HASH,
  });
  const ports = (): Ports => ({
    agentId: AGENT,
    network: "testnet",
    now: () => w.now,
    observe: async () => obs(),
    readLog: async (cursor) => w.log.filter((m) => m.sequence > (cursor.get(m.topicId) ?? 0)),
    sendHeartbeat: async () => {
      w.lastHeartbeat = w.now;
      w.heartbeatTxs++;
      return { tx: `0xhb${w.heartbeatTxs}` };
    },
    hcsSubmit: async (msg: HcsEnvelope) => {
      if (w.failNextHcs) {
        w.failNextHcs = false;
        throw new Error("process killed");
      }
      const sequence = w.log.length + 1;
      w.log.push({ topicId: "0.0.plans", sequence, envelope: msg });
      return { topicId: "0.0.plans", sequence };
    },
    readReport: async () => w.report,
    writeReport: async (s) => {
      w.report = s;
      w.reportWrites++;
      return { tx: `0xens${w.reportWrites}` };
    },
    log: () => {},
  });
  const boot = async () => {
    const a = new Agent(ports());
    await a.start();
    return a;
  };
  return { w, boot };
}

const count = (log: LoggedMessage[], type: string) => log.filter((m) => m.envelope.type === type).length;

// ---------------------------------------------------------------- gating
const healthy = (): Observation => ({
  nowSec: 1_800_000_000,
  policy: { ok: true, hash: HASH, heartbeatTimeoutSec: 3600 },
  board: { ok: true, reason: "" },
  plan: { id: PLAN, active: true, paused: false, heartbeatTimeoutSec: 3600, lastHeartbeat: 0 },
  treasuryReadable: true,
  agentTinybar: 10_0000_0000n,
  canWrite: true,
});

test("heartbeat gating: healthy and within policy sends; each failed check withholds with its reason", () => {
  assert.equal(decideHeartbeat(healthy()).send, true);
  const cases: [Partial<Observation>, RegExp][] = [
    [{ policy: { ok: false, reason: "missing record: max-trade" } }, /policy-unverified/],
    [{ board: { ok: false, reason: "x" } }, /signer-mismatch/],
    [{ board: null }, /board-unknown/],
    [{ plan: null }, /no-plan/],
    [{ plan: { ...healthy().plan!, paused: true } }, /plan-paused/],
    [{ plan: { ...healthy().plan!, active: false } }, /plan-inactive/],
    [{ plan: { ...healthy().plan!, heartbeatTimeoutSec: 60 } }, /plan-policy-mismatch/],
    [{ treasuryReadable: false }, /treasury-unreadable/],
    [{ agentTinybar: 1n }, /agent-unfunded/],
    [{ canWrite: false }, /read-only/],
  ];
  for (const [over, re] of cases) {
    const d = decideHeartbeat({ ...healthy(), ...over });
    assert.equal(d.send, false, String(re));
    assert.ok(!d.send && d.reasons.some((r) => re.test(r)), `expected ${re}`);
  }
});

test("one heartbeat per bucket; the contract's lastHeartbeat is the source of truth", () => {
  const o = healthy();
  const period = heartbeatPeriodSec(3600);
  assert.equal(period, 1200);
  const bucketStart = bucketOf(o.nowSec, period) * period;
  const d = decideHeartbeat({ ...o, plan: { ...o.plan!, lastHeartbeat: bucketStart + 5 } });
  assert.ok(!d.send && d.alreadySent);
  assert.match(statusLine(d, o.plan), /^ok: healthy/);
});

// ---------------------------------------------------------------- rebuild + replay
test("rebuild and replay: same log, duplicated log, or other agents' messages give the same state", () => {
  const env = (id: string, agent = AGENT): HcsEnvelope => ({ schema: "runway.hcs/1", network: "testnet", topic: "plans", type: "heartbeat-sent", id, ts: "2026-12-04T00:00:00Z", agent, policyHash: null, planHash: null, payload: { planId: PLAN, bucket: Number(id.split("-").at(-1)) } });
  const log: LoggedMessage[] = [1, 2, 3].map((b, i) => ({ topicId: "t", sequence: i + 1, envelope: env(heartbeatKey(PLAN, b)) }));
  const a = rebuild(log, AGENT);
  const b = rebuild([...log, ...log], AGENT);
  const c = rebuild([...log, { topicId: "t", sequence: 9, envelope: env(heartbeatKey(PLAN, 99), "0.0.999") }], AGENT);
  for (const s of [b, c]) {
    assert.deepEqual([...s.done].sort(), [...a.done].sort());
    assert.equal(s.lastHeartbeatBucket.get(PLAN), 3);
  }
  assert.equal(a.messages, 3);
});

// ---------------------------------------------------------------- restarts
test("two restarts produce no duplicates (heartbeats, HCS logs, ENS writes)", async () => {
  const { w, boot } = world();
  await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 1);
  assert.equal(count(w.log, "heartbeat-sent"), 1);
  assert.equal(w.reportWrites, 1);
  for (let restart = 0; restart < 2; restart++) {
    const a = await boot();
    await a.tick();
    await a.tick();
  }
  assert.equal(w.heartbeatTxs, 1, "no second heartbeat in the same bucket");
  assert.equal(count(w.log, "heartbeat-sent"), 1, "no duplicate HCS log");
  assert.equal(w.reportWrites, 1, "unchanged status is not rewritten to ENS");
  w.now += 1200; // next bucket
  await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 2);
  assert.equal(count(w.log, "heartbeat-sent"), 2);
});

test("crash between the heartbeat tx and its HCS log: the next instance logs it once, never resends", async () => {
  const { w, boot } = world();
  w.failNextHcs = true;
  const a = await boot();
  const r = await a.tick();
  assert.ok(r?.error, "tick reports the crash");
  assert.equal(w.heartbeatTxs, 1);
  assert.equal(count(w.log, "heartbeat-sent"), 0);
  await (await boot()).tick();
  await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 1, "heartbeat not resent");
  const logged = w.log.filter((m) => m.envelope.type === "heartbeat-sent");
  assert.equal(logged.length, 1, "logged exactly once");
  assert.equal((logged[0]!.envelope.payload as { reconciled?: boolean }).reconciled, true);
});

test("deleting a policy record stops heartbeats (withheld once per bucket, reported to ENS)", async () => {
  const { w, boot } = world();
  await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 1);
  w.policyOk = false; // a board policy record was deleted -> policy-hash no longer verifies
  w.now += 1200;
  const a = await boot();
  await a.tick();
  await a.tick();
  await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 1, "no heartbeat while the policy does not verify");
  assert.equal(count(w.log, "heartbeat-withheld"), 1, "withheld logged once per bucket across restarts");
  assert.match(w.report, /^withheld: policy-unverified/);
  w.policyOk = true;
  w.now += 3600;
  await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 2, "heartbeats resume when the policy verifies again");
  assert.match(w.report, /^ok: healthy/);
});

test("read-only mode (no key) observes but never writes", async () => {
  const { w, boot } = world({ canWrite: false });
  const r = await (await boot()).tick();
  assert.equal(w.heartbeatTxs, 0);
  assert.equal(w.log.length, 0);
  assert.equal(w.reportWrites, 0);
  assert.match(r!.status, /withheld: read-only/);
});

test("an ENS read that lags our own write does not cause a second write", async () => {
  const { w, boot } = world();
  const a = await boot();
  await a.tick();
  w.report = ""; // the next read still returns the pre-write value (lag)
  await a.tick();
  assert.equal(w.reportWrites, 1);
});
