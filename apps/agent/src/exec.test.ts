import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { keccak256, parsePolicy, type Policy } from "@runway/core";
import { encodeEnvelope, type HcsEnvelope } from "@runway/hedera";
import type { TreasuryObservation } from "./engine/cycle.js";
import type { Decision, LlmOutcome } from "./engine/engine.js";
import type { Pool } from "./engine/price.js";
import { decisionRef, routeSwap, swapIntentKey, swapKey, type ExecLimits } from "./exec.js";
import type { Observation } from "./gating.js";
import type { LoggedMessage } from "./state.js";
import { Agent, type ExecutionPorts, type Ports } from "./tick.js";

const RECORDS = JSON.parse(readFileSync(new URL("../../../packages/config/ens/policy.testnet.json", import.meta.url), "utf8")) as Record<string, string>;
const parsed = parsePolicy(RECORDS);
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const POLICY: Policy = parsed.policy; // auto-approve 100, max-trade 500, slippage 100 bps
const NOW = Date.parse("2026-12-05T00:00:00Z") / 1000;
const PRICE = 20_000_000n; // $0.20
const TREASURY = "0.0.11718021";
const AGENT = "0.0.11713608";
const HASH = "0x" + "ab".repeat(32);
const DEEP: Pool = { reserveTinybar: 1_000_000_000_000_000n, reserveUsd6: 2_000_000_000_000n };
const HBAR = 100_000_000n;
const usdc = (n: number) => BigInt(Math.round(n * 1e6));

const LIMITS: ExecLimits = { swapGuard: true, allowanceCapTinybar: 1000n * HBAR, allowanceRemainingTinybar: 1000n * HBAR, boardSwapCapTinybar: 5000n * HBAR };
const OK_BOARD = { ok: true, reason: "2-of-3 matches" };

const decision = (status: Decision["status"], amountUsd: number, action: Decision["chosen"]["action"] = "derisk"): Decision =>
  ({
    status,
    chosen: { source: "llm", action, amountUsd6: usdc(amountUsd), maxSlippageBps: 100, venue: "saucerswap-v1", note: "" },
    validation: { ok: true, codes: [], amountIn: (usdc(amountUsd) * 10_000_000_000n) / PRICE },
    llm: "ok",
    considered: [],
  }) as unknown as Decision;

// ---------------------------------------------------------------- routing
test("routing: small (auto-approve) -> allowance; large (needs approval) -> schedule", () => {
  const small = routeSwap(decision("execute", 80), OK_BOARD, LIMITS);
  assert.deepEqual(small, { path: "allowance", amountTinybar: 400n * HBAR });
  const large = routeSwap(decision("needs-approval", 400), OK_BOARD, LIMITS);
  assert.ok(large?.path === "schedule" && large.amountTinybar === 2000n * HBAR && /auto-approve/.test(large.why));
  assert.equal(routeSwap(decision("hold", 0, "hold"), OK_BOARD, LIMITS), null, "hold executes nothing");
});

test("routing: over SwapGuard's cap or the remaining allowance falls back to the board schedule", () => {
  const overCap = routeSwap(decision("execute", 80), OK_BOARD, { ...LIMITS, allowanceCapTinybar: 50n * HBAR });
  assert.ok(overCap?.path === "schedule" && /per-swap cap/.test(overCap.why));
  const exhausted = routeSwap(decision("execute", 80), OK_BOARD, { ...LIMITS, allowanceRemainingTinybar: 4n * HBAR });
  assert.ok(exhausted?.path === "schedule" && /allowance exhausted/.test(exhausted.why));
  const noGuard = routeSwap(decision("execute", 80), OK_BOARD, { ...LIMITS, swapGuard: false });
  assert.equal(noGuard?.path, "schedule");
  const tooBig = routeSwap(decision("needs-approval", 400), OK_BOARD, { ...LIMITS, boardSwapCapTinybar: 100n * HBAR });
  assert.ok(tooBig?.path === "refused" && /BoardSwap per-swap cap/.test(tooBig.reason));
  const noBoardSwap = routeSwap(decision("needs-approval", 400), OK_BOARD, { ...LIMITS, boardSwapCapTinybar: null });
  assert.ok(noBoardSwap?.path === "refused" && /not deployed/.test(noBoardSwap.reason));
});

test("routing: signer mismatch (or unreadable board binding) is refused on every path", () => {
  for (const d of [decision("execute", 80), decision("needs-approval", 400)]) {
    const r = routeSwap(d, { ok: false, reason: "treasury key differs from the ENS board" }, LIMITS);
    assert.ok(r?.path === "refused" && /^signer-mismatch/.test(r.reason));
    const u = routeSwap(d, null, LIMITS);
    assert.ok(u?.path === "refused" && /^board-unknown/.test(u.reason));
  }
  const rebuy = routeSwap(decision("execute", 80, "rebuy"), OK_BOARD, LIMITS);
  assert.ok(rebuy?.path === "refused" && /rebuy/.test(rebuy.reason));
});

test("keys and the on-chain ref are derived from the decision key", () => {
  assert.equal(swapKey("dec-t11718021-498996"), "swp-t11718021-498996");
  assert.equal(swapIntentKey("dec-t11718021-498996"), "swpi-t11718021-498996");
  assert.equal(decisionRef("dec-t11718021-498996"), keccak256("dec-t11718021-498996"));
});

// ---------------------------------------------------------------- full cycle through the agent
function world(o: { proposal: LlmOutcome; board?: { ok: boolean; reason: string }; failSwap?: boolean }) {
  const w = { now: NOW, log: [] as LoggedMessage[], swaps: [] as bigint[], schedules: [] as { amountTinybar: bigint; ref: string; notAfter: number }[], board: o.board ?? OK_BOARD };
  const treasury = (): TreasuryObservation => ({
    treasuryId: TREASURY,
    usdcTokenId: "0.0.429274",
    holdings: { usd6: usdc(5000), tinybar: 100_000n * HBAR },
    feed: { answerE8: PRICE, roundId: 1n, updatedAt: w.now - 60 },
    pool: DEEP,
    txs: [],
    txsComplete: true,
    guard: { maxAgeSec: 172_800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 },
  });
  const obs = (): Observation & { planHash: string | null } => ({
    nowSec: w.now,
    policy: { ok: true, hash: HASH, heartbeatTimeoutSec: 3600, policy: POLICY },
    board: w.board,
    plan: null,
    treasuryReadable: true,
    agentTinybar: 10n * HBAR,
    canWrite: true,
    planHash: null,
  });
  const execution: ExecutionPorts = {
    limits: async () => LIMITS,
    swapAllowance: async (amt) => {
      if (o.failSwap) throw new Error("CONTRACT_REVERT_EXECUTED");
      w.swaps.push(amt);
      return { tx: `0xswap${w.swaps.length}`, outUsd6: usdc(79) };
    },
    createSchedule: async (a) => {
      w.schedules.push(a);
      return { scheduleId: `0.0.9${w.schedules.length}`, tx: "0.0.1@1.2" };
    },
  };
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
    decisions: { treasuryId: TREASURY, periodSec: 3600, observeTreasury: async () => treasury(), propose: async () => o.proposal },
    execution,
  });
  const boot = async () => {
    const a = new Agent(ports());
    await a.start();
    return a;
  };
  return { w, boot };
}
const types = (log: LoggedMessage[]) => log.filter((m) => m.envelope.topic === "decisions").map((m) => m.envelope.type);
const llm = (amount: number): LlmOutcome => ({ kind: "ok", proposal: { source: "llm", action: "derisk", amountUsd6: usdc(amount), maxSlippageBps: 100, venue: "saucerswap-v1", note: "stress" } });

test("AI-decided small swap runs through the allowance path and is logged to HCS (intent, then result)", async () => {
  const { w, boot } = world({ proposal: llm(80) });
  const first = await (await boot()).tick();
  assert.deepEqual(types(w.log), ["decision", "swap-intent", "swap-executed"], JSON.stringify(first?.actions));
  assert.deepEqual(w.swaps, [400n * HBAR]);
  const dl = w.log.filter((m) => m.envelope.topic === "decisions");
  const ex = dl[2]!.envelope;
  assert.equal(ex.id, "swp-t11718021-" + Math.floor(NOW / 3600));
  assert.deepEqual([(ex.payload as { path: string }).path, (ex.payload as { decision: string }).decision], ["allowance", dl[0]!.envelope.id]);
  // restarts in the same period: nothing is re-decided, re-executed or re-logged
  for (let i = 0; i < 2; i++) await (await boot()).tick();
  assert.equal(w.swaps.length, 1);
  assert.equal(types(w.log).length, 3);
});

test("large decision goes to a board schedule (BoardSwap, 24 h window, decision ref); never swapped directly", async () => {
  const { w, boot } = world({ proposal: llm(400) });
  await (await boot()).tick();
  assert.deepEqual(types(w.log), ["decision", "swap-intent", "swap-scheduled"]);
  assert.equal(w.swaps.length, 0);
  assert.equal(w.schedules.length, 1);
  assert.equal(w.schedules[0]!.amountTinybar, 2000n * HBAR);
  assert.equal(w.schedules[0]!.notAfter, NOW + 24 * 3600);
  assert.equal(w.schedules[0]!.ref, decisionRef(w.log.find((m) => m.envelope.type === "decision")!.envelope.id));
});

test("signer mismatch: the decision is logged, the swap is refused and logged, nothing is sent", async () => {
  const { w, boot } = world({ proposal: llm(400), board: { ok: false, reason: "treasury key differs" } });
  await (await boot()).tick();
  assert.deepEqual(types(w.log), ["decision", "swap-refused"]);
  assert.match((w.log.find((m) => m.envelope.type === "swap-refused")!.envelope.payload as { reason: string }).reason, /^signer-mismatch/);
  assert.equal(w.swaps.length + w.schedules.length, 0);
});

test("a failed swap is logged once as refused and never retried (at most once)", async () => {
  const { w, boot } = world({ proposal: llm(80), failSwap: true });
  const a = await boot();
  await a.tick();
  await a.tick();
  await (await boot()).tick();
  assert.deepEqual(types(w.log), ["decision", "swap-intent", "swap-refused"]);
  assert.match((w.log.find((m) => m.envelope.type === "swap-refused")!.envelope.payload as { reason: string }).reason, /CONTRACT_REVERT_EXECUTED/);
});
