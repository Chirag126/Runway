import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeEnvelope, type HcsEnvelope } from "@runway/hedera";
import type { Observation } from "../gating.js";
import type { LoggedMessage } from "../state.js";
import { Agent, type Ports, type WalletUser } from "../tick.js";

const NOW = Date.parse("2026-12-05T06:00:00Z") / 1000;
const AGENT = "0.0.11713608";
const USER = "0x00000000000000000000000000000000000a11ce";

function world(o: { failExec?: boolean } = {}) {
  const w = { now: NOW, log: [] as LoggedMessage[], execs: [] as bigint[], heartbeats: 0, statuses: [] as string[] };
  const user = (): WalletUser => ({
    evm: USER,
    accountId: "0.0.4242",
    dca: { direction: 1, weeklyBudget: 70_000_000n, maxPerBuy: 20_000_000n, remaining: 70_000_000n, active: true },
    plan: { id: "0.0.5555", address: "0x0000000000000000000000000000000000005555", active: true, paused: false, lastHeartbeat: w.now - 7200, heartbeatTimeoutSec: 3600 },
  });
  // one accepted price reading in the log (the oracle memory the DCA sizing uses)
  w.log.push({ topicId: "decisions", sequence: 1, envelope: { schema: "runway.hcs/1", network: "testnet", topic: "decisions", type: "decision", id: "dec-t11718021-1", ts: "2026-12-05T05:00:00Z", agent: AGENT, policyHash: null, planHash: null, payload: { price: { ok: true, e8: "5000000", round: "7", age: 30 } } } });
  const obs = (): Observation & { planHash: string | null } => ({
    nowSec: w.now,
    policy: { ok: false, hash: null, heartbeatTimeoutSec: null, policy: null } as never,
    board: { ok: true, reason: "" },
    plan: null,
    treasuryReadable: true,
    agentTinybar: 10n * 100_000_000n,
    canWrite: true,
    planHash: null,
  });
  const ports = (): Ports => ({
    agentId: AGENT,
    network: "testnet",
    now: () => w.now,
    observe: async () => obs(),
    readLog: async (cursor) => w.log.filter((m) => m.sequence > (cursor.get(m.topicId) ?? 0)),
    sendHeartbeat: async () => ({ tx: "0x" }),
    hcsSubmit: async (msg: HcsEnvelope) => {
      encodeEnvelope(msg);
      const sequence = w.log.length + 1;
      w.log.push({ topicId: msg.topic, sequence, envelope: msg });
      return { topicId: msg.topic, sequence };
    },
    readReport: async () => "",
    writeReport: async () => ({ tx: "0x" }),
    log: () => {},
    wallet: {
      users: async () => [user()],
      executeDca: async (_evm, amount) => {
        if (o.failExec) throw new Error("CONTRACT_REVERT_EXECUTED");
        w.execs.push(amount);
        return { tx: `0x${"cd".repeat(32)}` };
      },
      heartbeatPlan: async () => {
        w.heartbeats++;
        return { tx: "0xhb" };
      },
      writeStatus: async (_evm, status) => {
        w.statuses.push(status);
        return { tx: "0xstatus" };
      },
    },
  });
  const boot = async () => {
    const a = new Agent(ports());
    await a.start();
    return a;
  };
  return { w, boot };
}
const types = (log: LoggedMessage[]) => log.map((m) => m.envelope.type);

test("wallet user: one DCA buy per day (intent first, then executed, tagged with the user), plan heartbeat, status on ENS", async () => {
  const { w, boot } = world();
  await (await boot()).tick();
  assert.deepEqual(w.execs, [10_000_000n], "budget / 7 in a flat market");
  assert.ok(types(w.log).indexOf("dca-intent") < types(w.log).indexOf("dca-executed"), "intent is logged before the transaction");
  const ex = w.log.find((m) => m.envelope.type === "dca-executed")!.envelope.payload as { user: string; account: string };
  assert.equal(ex.user, USER);
  assert.equal(ex.account, "0.0.4242");
  assert.equal(w.heartbeats, 1, "personal plan heartbeat (last one older than half the timeout)");
  assert.match(w.statuses[0]!, /protected by plan 0\.0\.5555; DCA buy-hbar 10000000 today/);
  // restarts the same day: nothing is bought again
  await (await boot()).tick();
  await (await boot()).tick();
  assert.equal(w.execs.length, 1);
  // next day: one more
  w.now += 86_400;
  await (await boot()).tick();
  assert.equal(w.execs.length, 2);
});

test("a failed DCA execution is logged once and never retried that day", async () => {
  const { w, boot } = world({ failExec: true });
  await (await boot()).tick();
  await (await boot()).tick();
  assert.equal(w.log.filter((m) => m.envelope.type === "dca-intent").length, 1);
  const s = w.log.filter((m) => m.envelope.type === "dca-skipped");
  assert.equal(s.length, 1);
  assert.equal((s[0]!.envelope.payload as { code: string }).code, "EXECUTION_FAILED");
});

test("Runway Protect client: no heartbeat, no signing; status reports the client's own agent", async () => {
  const { w, boot } = world();
  const a = await boot();
  // swap in a client user: the plan's agent is theirs
  (a as unknown as { p: Ports }).p.wallet!.users = async () => [
    { evm: USER, accountId: "0.0.4242", dca: null, client: true, plan: { id: "0.0.6666", address: "0x0000000000000000000000000000000000006666", active: true, paused: false, lastHeartbeat: w.now - 5000, heartbeatTimeoutSec: 3600, checksFunded: 12 } },
  ];
  await a.tick();
  assert.equal(w.heartbeats, 0, "Runway never heartbeats a client's plan");
  assert.equal(w.execs.length, 0);
  assert.match(w.statuses.at(-1)!, /client plan 0\.0\.6666 agent silent: fallback armed, heartbeat 83m ago \(timeout 60m\), 12 checks funded/);
});
