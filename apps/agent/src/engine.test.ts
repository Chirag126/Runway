import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parsePolicy, type Policy } from "@runway/core";
import { encodeEnvelope, type HcsEnvelope } from "@runway/hedera";
import { observedBurn, type MirrorTx } from "./engine/burn.js";
import { decisionKey, GAS_RESERVE_TINYBAR, runCycle, type Proposer, type TreasuryObservation } from "./engine/cycle.js";
import { baseline, decide, liquidityCapUsd6, runwayView, validate, type EngineContext, type LlmOutcome, type Proposal } from "./engine/engine.js";
import { geminiProposer } from "./engine/gemini.js";
import { anthropicProposer, llmProvider } from "./engine/llm.js";
import { guardPrice, type FeedReading, type GuardConfig, type Pool } from "./engine/price.js";
import { parseProposal } from "./engine/proposal.js";
import type { Observation } from "./gating.js";
import { rebuild, type LoggedMessage } from "./state.js";
import { Agent, type Ports } from "./tick.js";

// ---------------------------------------------------------------- fixtures (the live testnet policy records)
const RECORDS = JSON.parse(readFileSync(new URL("../../../packages/config/ens/policy.testnet.json", import.meta.url), "utf8")) as Record<string, string>;
const parsed = parsePolicy(RECORDS);
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const POLICY: Policy = parsed.policy; // max-trade 500, auto-approve 100, reserve 1000, slippage 100 bps, burn 2000, target 12 mo
const NOW = Date.parse("2026-12-05T00:00:00Z") / 1000; // payroll 1500 due 2027-01-01 is inside 30 days
const PRICE = 20_000_000n; // $0.20 per HBAR (e8)
const TREASURY = "0.0.11718021";
const USDC = "0.0.429274";
const GUARD: GuardConfig = { maxAgeSec: 172_800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 };
const HOLD = { usd6: 5_000_000_000n, tinybar: 10_000_000_000_000n }; // 5,000 USDC + 100,000 HBAR ($20,000)
const DEEP: Pool = { reserveTinybar: 1_000_000_000_000_000n, reserveUsd6: 2_000_000_000_000n }; // 10M HBAR / 2M USDC
const THIN: Pool = { reserveTinybar: 1_000_000_000_000n, reserveUsd6: 2_000_000_000n }; // 10k HBAR / 2k USDC
const feed = (over: Partial<FeedReading> = {}): FeedReading => ({ answerE8: PRICE, roundId: 100n, updatedAt: NOW - 60, ...over });
const usdc = (n: number) => BigInt(Math.round(n * 1e6));

function ctx(over: { pool?: Pool | null; holdings?: typeof HOLD; feed?: FeedReading | null } = {}): EngineContext {
  const holdings = over.holdings ?? HOLD;
  const pool = over.pool === undefined ? DEEP : over.pool;
  const price = guardPrice(over.feed === undefined ? feed() : over.feed, pool, [], GUARD, NOW);
  return { nowSec: NOW, policy: POLICY, holdings, price, view: runwayView(POLICY, holdings, price, null, NOW), pool, minHbarTinybar: GAS_RESERVE_TINYBAR };
}
const llm = (action: Proposal["action"], amount: number, over: Partial<Proposal> = {}): LlmOutcome => ({
  kind: "ok",
  proposal: { source: "llm", action, amountUsd6: usdc(amount), maxSlippageBps: 100, venue: "saucerswap-v1", note: "test", ...over },
});

const prop = (action: Proposal["action"], amount: number): Proposal => (llm(action, amount) as { kind: "ok"; proposal: Proposal }).proposal;

// ---------------------------------------------------------------- guarded price snapshot
test("price guard: stale, future, non-positive, missing feed and pool outside the band are unusable", () => {
  assert.equal(guardPrice(feed(), DEEP, [], GUARD, NOW).ok, true);
  const code = (f: FeedReading | null, pool: Pool | null = DEEP) => {
    const r = guardPrice(f, pool, [], GUARD, NOW);
    return r.ok ? "ok" : r.code;
  };
  assert.equal(code(null), "NO_FEED");
  assert.equal(code(feed({ answerE8: 0n })), "NON_POSITIVE");
  assert.equal(code(feed({ updatedAt: NOW + 600 })), "FUTURE");
  assert.equal(code(feed({ updatedAt: NOW - 172_801 })), "STALE");
  assert.equal(code(feed({ answerE8: 21_000_000n })), "DEX_BAND"); // pool at $0.20, feed $0.21 = 500 bps > 300
  assert.equal(code(feed(), null), "ok", "no pool: usable for valuation (swaps are refused later)");
});

test("price guard: a >20% move needs 3 agreeing readings from distinct rounds; any other failure resets", () => {
  const ref = [{ ok: true, priceE8: PRICE, roundId: 1n }];
  const crash = 14_000_000n; // -30%
  const f = (round: bigint) => feed({ answerE8: crash, roundId: round });
  const first = guardPrice(f(2n), null, ref, GUARD, NOW);
  assert.ok(!first.ok && first.code === "MAX_MOVE");
  const h2 = [...ref, { ok: false, priceE8: crash, roundId: 2n, code: "MAX_MOVE" }];
  assert.equal(guardPrice(f(3n), null, h2, GUARD, NOW).ok, false, "2 of 3");
  const h3 = [...h2, { ok: false, priceE8: crash, roundId: 3n, code: "MAX_MOVE" }];
  const third = guardPrice(f(4n), null, h3, GUARD, NOW);
  assert.ok(third.ok && third.recovered, "3 distinct agreeing rounds confirm the move");
  assert.equal(guardPrice(f(3n), null, h3, GUARD, NOW).ok, false, "re-reading the same round adds no evidence");
  const reset = [...h2, { ok: false, priceE8: crash, roundId: 3n, code: "STALE" }];
  assert.equal(guardPrice(f(4n), null, reset, GUARD, NOW).ok, false, "a failed read resets the streak");
});

// ---------------------------------------------------------------- runway engine
const tx = (ts: number, hbar: number, usd6 = 0, result = "SUCCESS"): MirrorTx => ({
  consensus_timestamp: `${ts}.000000001`,
  result,
  transfers: hbar ? [{ account: TREASURY, amount: hbar }, { account: "0.0.98", amount: -hbar }] : [],
  token_transfers: usd6 ? [{ token_id: USDC, account: TREASURY, amount: usd6 }] : [],
});

test("observed burn: payments and gas count, swaps count only their loss, old and duplicate txs are ignored", () => {
  const txs = [
    tx(NOW - 86_400, 0, -1_500_000_000), // 1,500 USDC payroll out
    tx(NOW - 3_600, -52_200_000), // 0.522 HBAR scheduled-check gas = $0.1044
    tx(NOW - 7_200, -50_000_000_000, 99_000_000), // swap 500 HBAR ($100) -> 99 USDC: $1 lost
    tx(NOW - 7_300, 0, 2_000_000_000), // inflow
    tx(NOW - 40 * 86_400, 0, -9_000_000_000), // outside the 30-day window
  ];
  const b = observedBurn([...txs, txs[0]!], TREASURY, USDC, PRICE, NOW);
  assert.equal(b.outflowUsd6, 1_500_000_000n + 104_400n + 1_000_000n);
  assert.equal(b.outflowTxs, 3);
  assert.equal(b.monthlyUsd6, b.outflowUsd6);
});

test("runway view: the higher of ENS burn and observed burn is used; payroll due in 30 days is protected", () => {
  const c = ctx();
  assert.equal(c.view.burnSource, "policy");
  assert.equal(c.view.protectedUsd6, usdc(1000 + 1500), "reserve + payroll due 2027-01-01 (infra on 01-15 is outside 30 days)");
  assert.equal(c.view.runwayMilliMonths, 12_500n); // $25,000 / $2,000
  assert.equal(c.view.stressedRunwayMilliMonths, 9_500n); // HBAR -30% -> $19,000
  const high = runwayView(POLICY, HOLD, c.price, { monthlyUsd6: usdc(2500), outflowUsd6: usdc(2500), outflowTxs: 4, windowSec: 2_592_000, complete: true }, NOW);
  assert.equal(high.burnSource, "observed");
  assert.equal(high.runwayMilliMonths, 10_000n);
  const noPrice = runwayView(POLICY, HOLD, guardPrice(null, null, [], GUARD, NOW), null, NOW);
  assert.equal(noPrice.runwayMilliMonths, 2_500n, "without a price only USDC counts");
});

// ---------------------------------------------------------------- validator
test("validator: over-cap is rejected", () => {
  assert.deepEqual(validate(prop("derisk", 600), ctx()).codes, ["OVER_CAP"]);
});

test("validator: reserve breach is rejected (rebuy would take USDC below reserve + payroll)", () => {
  const p = prop("rebuy", 300);
  const rich = { usd6: usdc(2700), tinybar: HOLD.tinybar }; // protected is 2,500
  const v = validate(p, ctx({ holdings: rich }));
  assert.ok(v.codes.includes("RESERVE_BREACH"), v.codes.join());
});

test("validator: slippage is rejected (thin pool vs oracle) and so is a slippage limit above policy", () => {
  const p = prop("derisk", 80);
  const thin = validate(p, ctx({ pool: THIN }));
  assert.deepEqual(thin.codes, ["SLIPPAGE"]);
  assert.ok(thin.impactBps! > 100);
  const ok = validate(p, ctx());
  assert.ok(ok.ok && ok.expectedOut! >= ok.minOut!);
  assert.deepEqual(validate({ ...p, maxSlippageBps: 300 }, ctx()).codes, ["SLIPPAGE_PARAM"]);
});

test("validator: protocol, balance, gas reserve, missing liquidity and unusable price", () => {
  const p = prop("derisk", 80);
  assert.deepEqual(validate({ ...p, venue: "uniswap" }, ctx()).codes, ["PROTOCOL"]);
  assert.ok(validate(p, ctx({ holdings: { usd6: HOLD.usd6, tinybar: 10n * 100_000_000n + 40_000_000_000n } })).codes.includes("GAS_RESERVE"));
  assert.ok(validate(p, ctx({ holdings: { usd6: HOLD.usd6, tinybar: 1n } })).codes.includes("INSUFFICIENT"));
  assert.deepEqual(validate(p, ctx({ pool: null })).codes, ["NO_LIQUIDITY"]);
  assert.deepEqual(validate(p, ctx({ feed: feed({ updatedAt: 1 }) })).codes, ["PRICE_INVALID"]);
  assert.ok(validate({ ...p, action: "hold", amountUsd6: 0n }, ctx({ pool: null })).ok, "hold is always valid");
});

// ---------------------------------------------------------------- downgrade ladder
test("baseline: stressed runway below target -> derisk, clamped to max-trade", () => {
  const b = baseline(ctx());
  assert.equal(b.action, "derisk");
  assert.equal(b.amountUsd6, POLICY.maxTradeUsd6);
  const shortfall = baseline(ctx({ holdings: { usd6: usdc(2000), tinybar: HOLD.tinybar } }));
  assert.match(shortfall.note, /reserve/);
  const comfy = baseline(ctx({ holdings: { usd6: usdc(30_000), tinybar: HOLD.tinybar } }));
  assert.equal(comfy.action, "hold");
});

test("decide: a valid LLM proposal within auto-approve executes; above it needs approval", () => {
  const small = decide(ctx(), llm("derisk", 80));
  assert.equal(small.status, "execute");
  assert.equal(small.chosen.source, "llm");
  const big = decide(ctx(), llm("derisk", 400));
  assert.equal(big.status, "needs-approval");
});

test("decide: over-cap LLM proposal is rejected and downgraded to the baseline", () => {
  const d = decide(ctx(), llm("derisk", 5000));
  assert.equal(d.chosen.source, "baseline");
  assert.deepEqual(d.considered[0], { source: "llm", action: "derisk", amountUsd6: usdc(5000), codes: ["OVER_CAP"] });
  assert.equal(d.chosen.amountUsd6, POLICY.maxTradeUsd6);
});

test("decide: LLM off -> deterministic baseline; LLM error -> baseline; everything rejected -> hold", () => {
  const off = decide(ctx(), { kind: "off" });
  assert.equal(off.llm, "off");
  assert.equal(off.chosen.source, "baseline");
  assert.equal(off.status, "needs-approval");
  const err = decide(ctx(), { kind: "error", error: "HTTP 529" });
  assert.equal(err.chosen.source, "baseline");
  // thin pool: the LLM's 80 USDC is refused for slippage; the baseline sizes to what the pool absorbs
  const thin = decide(ctx({ pool: THIN }), llm("derisk", 80));
  assert.deepEqual(thin.considered.map((c) => c.codes), [["SLIPPAGE"], []]);
  assert.equal(thin.chosen.source, "baseline");
  assert.ok(thin.chosen.amountUsd6 > 0n && thin.chosen.amountUsd6 <= liquidityCapUsd6(ctx({ pool: THIN }), PRICE)!);
  assert.equal(thin.status, "execute", "small enough for the allowance path");
  assert.ok(thin.validation.expectedOut! >= thin.validation.minOut!);
  const testnetToday = decide(ctx({ pool: null }), { kind: "off" });
  assert.equal(testnetToday.status, "hold");
  assert.deepEqual(testnetToday.considered[0]!.codes, ["NO_LIQUIDITY"]);
});

// ---------------------------------------------------------------- malformed LLM output
test("malformed LLM output is rejected and the baseline decides", () => {
  const good = { action: "derisk", amount_usdc: "80.5", max_slippage_bps: 50, venue: "SaucerSwap-V1", note: "stress" };
  const ok = parseProposal(JSON.stringify(good));
  assert.ok(ok.ok && ok.proposal.amountUsd6 === 80_500_000n && ok.proposal.venue === "saucerswap-v1");
  const bad: unknown[] = [
    "not json",
    "[]",
    { ...good, action: "yolo" },
    { ...good, amount_usdc: "1e3" },
    { ...good, amount_usdc: "-5" },
    { ...good, amount_usdc: "1.0000001" },
    { ...good, amount_usdc: 80 },
    { ...good, max_slippage_bps: 1.5 },
    { ...good, extra: "x" },
    { ...good, action: "hold", amount_usdc: "10" },
    { action: "derisk" },
  ];
  for (const b of bad) assert.equal(parseProposal(typeof b === "string" ? b : JSON.stringify(b)).ok, false, JSON.stringify(b));
  const d = decide(ctx(), { kind: "malformed", error: "amount_usdc: plain decimal" });
  assert.equal(d.chosen.source, "baseline");
  assert.deepEqual(d.considered[0]!.codes, ["MALFORMED"]);
});

test("anthropic client: structured-output request; refusal, max_tokens, HTTP errors and timeouts are handled", async () => {
  let sent: Record<string, unknown> = {};
  const reply = (status: number, body: unknown) => async (_u: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    assert.equal((init.headers as Record<string, string>)["anthropic-version"], "2023-06-01");
    return new Response(JSON.stringify(body), { status });
  };
  const text = (t: string, stop = "end_turn") => ({ stop_reason: stop, content: [{ type: "text", text: t }] });
  const good = JSON.stringify({ action: "hold", amount_usdc: "0", max_slippage_bps: 0, venue: "none", note: "fine" });
  const run = (f: Parameters<typeof anthropicProposer>[0]["fetchImpl"]) => anthropicProposer({ apiKey: "k", fetchImpl: f })({});
  assert.equal((await run(reply(200, text(good)))).kind, "ok");
  const fmt = (sent.output_config as { format: { type: string; schema: { additionalProperties: boolean } } }).format;
  assert.equal(fmt.type, "json_schema");
  assert.equal(fmt.schema.additionalProperties, false);
  assert.equal((await run(reply(200, text(good, "refusal")))).kind, "malformed");
  assert.equal((await run(reply(200, text("{\"action\":", "max_tokens")))).kind, "malformed");
  assert.equal((await run(reply(200, text("{\"action\":\"sell everything\"}")))).kind, "malformed");
  assert.equal((await run(reply(200, { stop_reason: "end_turn", content: [] }))).kind, "malformed");
  const e = await run(reply(529, { type: "error", error: { type: "overloaded_error", message: "x" } }));
  assert.ok(e.kind === "error" && /529 overloaded_error/.test(e.error));
  const t = await run(async () => {
    throw new DOMException("timed out", "TimeoutError");
  });
  assert.ok(t.kind === "error" && /TimeoutError/.test(t.error));
});

// ---------------------------------------------------------------- one full cycle through the agent
const AGENT = "0.0.11713608";
const HASH = "0x" + "ab".repeat(32);

function world(over: { canWrite?: boolean; pool?: Pool | null; propose?: Proposer | null } = {}) {
  const w = { now: NOW, log: [] as LoggedMessage[], llmCalls: 0, observeCalls: 0 };
  const treasury = (): TreasuryObservation => ({
    treasuryId: TREASURY,
    usdcTokenId: USDC,
    holdings: HOLD,
    feed: feed({ updatedAt: w.now - 60 }),
    pool: over.pool === undefined ? DEEP : over.pool,
    txs: [tx(w.now - 3600, -52_200_000)],
    txsComplete: true,
    guard: GUARD,
  });
  const obs = (): Observation & { planHash: string | null } => ({
    nowSec: w.now,
    policy: { ok: true, hash: HASH, heartbeatTimeoutSec: 3600, policy: POLICY },
    board: { ok: true, reason: "" },
    plan: null, // heartbeats are covered by agent.test.ts; this world only decides
    treasuryReadable: true,
    agentTinybar: 10_0000_0000n,
    canWrite: over.canWrite ?? true,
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
      encodeEnvelope(msg); // schema + 1 KB limit, exactly as the real port
      const sequence = w.log.length + 1;
      w.log.push({ topicId: msg.topic, sequence, envelope: msg });
      return { topicId: msg.topic, sequence };
    },
    readReport: async () => "",
    writeReport: async () => ({ tx: "0x" }),
    log: () => {},
    decisions: {
      treasuryId: TREASURY,
      periodSec: 3600,
      observeTreasury: async () => {
        w.observeCalls++;
        return treasury();
      },
      propose:
        over.propose === undefined
          ? async () => {
              w.llmCalls++;
              return llm("derisk", 80);
            }
          : over.propose,
    },
  });
  const boot = async () => {
    const a = new Agent(ports());
    await a.start();
    return a;
  };
  return { w, boot };
}
const decisions = (log: LoggedMessage[]) => log.filter((m) => m.envelope.type === "decision");

test("one full cycle produces a validated decision on runway.decisions, once per period, across restarts", async () => {
  const { w, boot } = world();
  const a = await boot();
  await a.tick();
  await a.tick();
  assert.equal(decisions(w.log).length, 1);
  const m = decisions(w.log)[0]!.envelope;
  assert.equal(m.topic, "decisions");
  assert.equal(m.id, decisionKey(TREASURY, Math.floor(NOW / 3600)));
  assert.equal(m.policyHash, HASH);
  const p = m.payload as { status: string; action: string; amountUsd6: string; source: string; llm: string; price: { ok: boolean }; runway: { burnSrc: string }; quote: { out: string; min: string } };
  assert.deepEqual([p.status, p.action, p.amountUsd6, p.source, p.llm], ["execute", "derisk", "80000000", "llm", "ok"]);
  assert.ok(p.price.ok && BigInt(p.quote.out) >= BigInt(p.quote.min));
  assert.ok(new TextEncoder().encode(JSON.stringify(m)).length <= 1024);
  assert.equal(w.llmCalls, 1, "the LLM is asked once per period");

  for (let i = 0; i < 2; i++) await (await boot()).tick(); // two restarts, same period
  assert.equal(decisions(w.log).length, 1, "no duplicate decision after restarts");
  assert.equal(w.llmCalls, 1);
  assert.equal(rebuild(w.log, AGENT).readings.length, 1, "the oracle guard's memory is rebuilt from HCS");

  w.now += 3600;
  await (await boot()).tick();
  assert.equal(decisions(w.log).length, 2, "next period, next decision");
});

test("full cycle with the LLM off, and with malformed LLM output, still logs a validated baseline decision", async () => {
  for (const propose of [null, async () => ({ kind: "malformed" as const, error: "not JSON" })]) {
    const { w, boot } = world({ propose });
    await (await boot()).tick();
    const p = decisions(w.log)[0]!.envelope.payload as { source: string; status: string; llm: string; rejected: string[] };
    assert.equal(p.source, "baseline");
    assert.equal(p.status, "needs-approval", "baseline 500 USDC > auto-approve 100");
    assert.equal(p.llm, propose ? "malformed" : "off");
    if (propose) assert.deepEqual(p.rejected, ["llm:hold:MALFORMED"]);
  }
});

test("testnet today (no pool): the cycle holds with NO_LIQUIDITY recorded; read-only computes but never logs", async () => {
  const { w, boot } = world({ pool: null });
  await (await boot()).tick();
  const p = decisions(w.log)[0]!.envelope.payload as { status: string; rejected: string[] };
  assert.equal(p.status, "hold");
  assert.deepEqual(p.rejected, ["llm:derisk:NO_LIQUIDITY", "baseline:derisk:NO_LIQUIDITY"]);

  const ro = world({ canWrite: false });
  const a = await ro.boot();
  await a.tick();
  await a.tick();
  assert.equal(ro.w.log.length, 0);
  assert.equal(a.lastDecision?.decision.status, "execute");
  assert.equal(ro.w.llmCalls, 1, "computed once per period even when it cannot be logged");
});

test("runCycle: a price crash beyond the guard holds until confirmed (no trading on one reading)", async () => {
  const t: TreasuryObservation = { treasuryId: TREASURY, usdcTokenId: USDC, holdings: HOLD, feed: feed({ answerE8: 10_000_000n, roundId: 7n }), pool: null, txs: [], txsComplete: true, guard: GUARD };
  const d = await runCycle(POLICY, t, [{ ok: true, priceE8: PRICE, roundId: 6n }], NOW, async () => llm("derisk", 80));
  assert.equal(d.status, "hold");
  assert.ok(!d.price.ok && d.price.code === "MAX_MOVE");
  assert.deepEqual(d.considered[0]!.codes, ["PRICE_INVALID"]);
});

test("gemini client: structured-output request; blocked, truncated, HTTP errors and timeouts are handled", async () => {
  let url = "";
  let sent: Record<string, unknown> = {};
  const reply = (status: number, body: unknown) => async (u: string, init: RequestInit) => {
    url = u;
    sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    assert.equal((init.headers as Record<string, string>)["x-goog-api-key"], "AIzaTEST");
    return new Response(JSON.stringify(body), { status });
  };
  const cand = (t: string, finishReason = "STOP") => ({ candidates: [{ finishReason, content: { parts: [{ text: "thinking...", thought: true }, { text: t }] } }] });
  const good = JSON.stringify({ action: "derisk", amount_usdc: "80", max_slippage_bps: 100, venue: "saucerswap-v1", note: "stress" });
  const run = (f: Parameters<typeof geminiProposer>[0]["fetchImpl"]) => geminiProposer({ apiKey: "AIzaTEST", fetchImpl: f })({});
  const ok = await run(reply(200, cand(good)));
  assert.ok(ok.kind === "ok" && ok.proposal.amountUsd6 === 80_000_000n, "thought parts are ignored");
  assert.match(url, /\/v1beta\/models\/gemini-3\.5-flash:generateContent$/);
  assert.ok(!url.includes("AIza"), "the key never goes in the URL");
  const rf = (sent.generationConfig as { responseFormat: { text: { mimeType: string; schema: { additionalProperties: boolean } } } }).responseFormat.text;
  assert.equal(rf.mimeType, "application/json");
  assert.equal(rf.schema.additionalProperties, false);
  assert.equal((await run(reply(200, cand(good, "MAX_TOKENS")))).kind, "malformed");
  assert.equal((await run(reply(200, cand(good, "SAFETY")))).kind, "malformed");
  assert.equal((await run(reply(200, { promptFeedback: { blockReason: "SAFETY" } }))).kind, "malformed");
  assert.equal((await run(reply(200, cand("{\"action\":\"moon\"}")))).kind, "malformed");
  assert.equal((await run(reply(200, { candidates: [] }))).kind, "malformed");
  const e = await run(reply(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }));
  assert.ok(e.kind === "error" && /429 RESOURCE_EXHAUSTED: quota/.test(e.error));

  // HTTP 400 on responseFormat -> one retry with the legacy responseMimeType + responseSchema form
  const bodies: Record<string, unknown>[] = [];
  const legacyOk = async (_u: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body)) as { generationConfig: Record<string, unknown> };
    bodies.push(b.generationConfig);
    return b.generationConfig.responseFormat
      ? new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: 'Unknown name "responseFormat"' } }), { status: 400 })
      : new Response(JSON.stringify(cand(good)), { status: 200 });
  };
  assert.equal((await run(legacyOk)).kind, "ok");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1]!.responseMimeType, "application/json");
  assert.equal((bodies[1]!.responseSchema as Record<string, unknown>).additionalProperties, undefined);
  const both400 = await run(reply(400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid" } }));
  assert.ok(both400.kind === "error" && /INVALID_ARGUMENT: API key not valid \| legacy: HTTP 400/.test(both400.error), both400.kind === "error" ? both400.error : "");
  const t = await run(async () => {
    throw new DOMException("timed out", "TimeoutError");
  });
  assert.ok(t.kind === "error" && /TimeoutError/.test(t.error));
  assert.equal(llmProvider("AIzaSyExample"), "gemini");
  assert.equal(llmProvider("sk-ant-example"), "anthropic");
});

test("sizing counts the pool's gap below the oracle: the live 75 bps gap leaves no room, so the baseline holds", () => {
  // the live testnet pool after seeding: 412.8191 HBAR / 20 rtUSD, oracle $0.04881162
  const live: Pool = { reserveTinybar: 41_281_910_000n, reserveUsd6: 20_000_000n };
  const p = 4_881_162n;
  const c = ctx({ pool: live, feed: feed({ answerE8: p }) });
  assert.equal(liquidityCapUsd6(c, p), 0n);
  const b = baseline(c);
  assert.equal(b.action, "hold");
  assert.match(b.note, /too far from the oracle/);
  // aligned pool (same depth, mid = oracle): a small derisk fits
  const aligned: Pool = { reserveTinybar: 41_281_910_000n, reserveUsd6: (41_281_910_000n * p) / 10_000_000_000n };
  const c2 = ctx({ pool: aligned, feed: feed({ answerE8: p }) });
  const b2 = baseline(c2);
  assert.equal(b2.action, "derisk");
  assert.ok(validate(b2, c2).ok, validate(b2, c2).codes.join());
});

test("an oversize decision is trimmed to one HCS chunk (live 1,048-byte decision), keeping the decision itself", async () => {
  const { fitPayload } = await import("./engine/cycle.js");
  const env = {
    schema: "runway.hcs/1" as const, network: "testnet" as const, topic: "decisions" as const, type: "decision", id: "dec-t11718021-498998", ts: "2026-12-04T14:03:13Z",
    agent: "0.0.11713608", policyHash: "0x" + "ab".repeat(32), planHash: "0x" + "cd".repeat(32),
    payload: { status: "execute", action: "derisk", amountUsd6: "119931", note: "x".repeat(120), llmError: "HTTP 400 INVALID_ARGUMENT: " + "y".repeat(100), quote: { in: "1", out: "2", min: "1", impactBps: 80 }, price: { ok: true, e8: "4881162" }, runway: { mm: "1", observedUsd6: "317298" }, rejected: [] },
  };
  const size = (e: typeof env) => new TextEncoder().encode(JSON.stringify(e)).length;
  const big = { ...env, payload: { ...env.payload, note: "n".repeat(400), llmError: "e".repeat(400) } };
  assert.ok(size(big) > 1024);
  const fit = fitPayload(big, size);
  assert.ok(size(fit) <= 1024, String(size(fit)));
  assert.deepEqual([fit.payload.status, fit.payload.action, fit.payload.amountUsd6], ["execute", "derisk", "119931"]);
  assert.ok(encodeEnvelope(fit as unknown as HcsEnvelope).length <= 1024);
  assert.equal(fitPayload(env, size), env, "fitting envelopes are untouched");
});
