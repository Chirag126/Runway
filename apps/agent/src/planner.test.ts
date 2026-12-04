import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { evalPlanSchema, evaluateCheck, parsePolicy, type CheckInput, type PlanState, type Policy } from "@runway/core";
import { compile, gridCandidates, parseCandidates, perExecutionCap, type Candidate, type CompileContext } from "./planner/candidates.js";
import { historicalScenario, syntheticScenarios, worstWindow } from "./planner/scenarios.js";
import { freshState, simulate } from "./planner/sim.js";
import { diffPlans, rank, stressPlan, type StressEnv } from "./planner/stress.js";

const vectors = JSON.parse(readFileSync(new URL("../../../packages/core/test-vectors/evaluator.json", import.meta.url), "utf8")) as {
  plans: Record<string, unknown>;
  cases: { name: string; plan: string; state: PlanState; input: CheckInput; expect: unknown }[];
};
const parsed = parsePolicy(JSON.parse(readFileSync(new URL("../../../packages/config/ens/policy.testnet.json", import.meta.url), "utf8")) as Record<string, string>);
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const POLICY: Policy = parsed.policy;
const HASH = parsed.hash;
const HBAR = 100_000_000n;
const P0 = 4_881_162n; // live oracle at seeding
const K = 41_281_910_000n * 20_000_000n; // live pool after seeding (412.8 HBAR / 20 rtUSD)

const ctx: CompileContext = {
  network: "testnet",
  version: 3,
  treasury: "0.0.11718021",
  policy: POLICY,
  policyHash: HASH,
  oracle: { maxAgeSec: 172_800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 },
  p0: P0,
  spendableTinybar: 194n * HBAR,
  poolK: K,
  nowIso: "2026-12-04T14:00:00Z",
};
const env: StressEnv = { policy: POLICY, policyHash: HASH, p0: P0, spendableTinybar: 194n * HBAR, hbarTinybar: 214n * HBAR, usd6: 0n, poolK: K, checkEverySec: 600, t0: 1_796_400_000 };
const SCEN = syntheticScenarios(P0);
const cand = (over: Partial<Candidate> = {}): Candidate => ({ ...gridCandidates()[0]!, ...over });

// ---------------------------------------------------------------- parity with the contract evaluator
test("parity: every shared contract vector, replayed one check at a time through the simulator, gives the contract's answer", () => {
  // The simulator calls evaluateCheck, which RunwayPlan.sol matches on these same vectors (contracts/test/PlanEvaluatorVectors.t.sol).
  assert.ok(vectors.cases.length >= 20);
  for (const c of vectors.cases) {
    const plan = evalPlanSchema.parse(vectors.plans[c.plan]);
    assert.deepEqual(evaluateCheck(plan, c.state, c.input), c.expect, c.name);
  }
  // A one-point path through simulate() takes the same decision as the vector it mirrors.
  const plan = evalPlanSchema.parse(vectors.plans.base);
  const exec = vectors.cases.find((c) => c.plan === "base" && (c.expect as { action: unknown }).action && c.state.rules.every((r) => r.executed === 0 && !r.active))!;
  const sim = simulate(plan, [{ t: 0, priceE8: BigInt(exec.input.price.e8) }], {
    spendableTinybar: BigInt(exec.input.balanceTinybar), budgetTinybar: BigInt(exec.state.budgetRemainingTinybar), usd6: 0n, hbarTinybar: BigInt(exec.input.balanceTinybar),
    poolK: 10n ** 30n, agentAlive: Number(exec.input.now) - Number(exec.input.lastHeartbeat) <= plan.heartbeatTimeoutSec, checkEverySec: 60, t0: Number(exec.input.now),
  });
  const want = (exec.expect as { action: { rule: string; amountTinybar: string; minOutUsd6: string } }).action;
  assert.deepEqual([sim.swaps[0]!.rule, sim.swaps[0]!.amountTinybar.toString(), sim.swaps[0]!.minOutUsd6.toString()], [want.rule, want.amountTinybar, want.minOutUsd6], exec.name);
});

test("a tranche that misses the oracle minOut is rolled back exactly like RunwayPlan._act", () => {
  const plan = evalPlanSchema.parse(vectors.plans.base);
  const tinyPool = 1_000n * HBAR * 50_000_000n; // ~1,000 HBAR deep: a big tranche moves the price well past 1%
  const crash = [{ t: 0, priceE8: 3_000_000n }];
  const sim = simulate(plan, crash, { spendableTinybar: 3_000n * HBAR, budgetTinybar: 1_000n * HBAR, usd6: 0n, hbarTinybar: 3_000n * HBAR, poolK: tinyPool, agentAlive: true, checkEverySec: 60, t0: 1_000_000 });
  assert.equal(sim.failedSwaps, 1);
  assert.equal(sim.soldTinybar, 0n, "nothing left the treasury");
  assert.equal(sim.endValueUsd6, sim.endValueNoPlanUsd6);
  assert.ok(freshState(2, 1n).rules.every((r) => r.executed === 0));
});

// ---------------------------------------------------------------- compile, stress, filter, rank, diff
test("a grid candidate compiles to a valid plan sized to the pool and ENS limits, and passes the stress test", () => {
  const plan = compile(cand(), ctx);
  assert.equal(plan.heartbeatTimeoutSec, POLICY.heartbeatTimeoutSec, "copied from ENS, never hard-coded");
  assert.equal(plan.limits.maxSlippageBps, POLICY.maxSlippageBps);
  assert.equal(plan.limits.maxPerExecutionTinybar, perExecutionCap(ctx).toString());
  assert.ok(perExecutionCap(ctx) < 3n * HBAR, "the live 413-HBAR pool caps each sale at ~2.5 HBAR");
  const r = stressPlan(plan, SCEN, env);
  assert.ok(r.pass, r.failures.join("; "));
  assert.equal(r.results.length, SCEN.length);
  assert.ok(r.results.find((x) => x.id === "dead-35")!.sim.soldTinybar > 0n, "fallback sold while the agent was silent");
  assert.equal(r.results.find((x) => x.id === "chop-10")!.sim.soldTinybar, 0n);
  assert.ok(r.results.every((x) => x.sim.failedSwaps === 0));
});

test("bad plans are rejected, each with the reason", () => {
  const never = stressPlan(compile(cand({ floorDropPct: 60, fallbackDropPct: 60 }), ctx), SCEN, env);
  assert.ok(!never.pass && never.failures.some((f) => /gap-30: did not sell in a crash/.test(f)), never.failures.join("; "));
  assert.ok(never.failures.some((f) => /dead-35: fallback did not sell/.test(f)));

  const twitchy = stressPlan(compile(cand({ floorDropPct: 5, floorTranchePct: 50, floorTranches: 20, floorIntervalMin: 5, stopGapPct: 2 }), ctx), SCEN, env);
  assert.ok(!twitchy.pass && twitchy.failures.some((f) => /chop-10: overtraded/.test(f)), twitchy.failures.join("; "));

  const greedy = compile(cand(), ctx);
  const tooBig = { ...greedy, limits: { ...greedy.limits, maxPerExecutionTinybar: (50n * HBAR).toString(), dailyCapTinybar: (200n * HBAR).toString() } };
  const slip = stressPlan(tooBig, SCEN, env);
  assert.ok(!slip.pass && slip.failures.some((f) => /failed the slippage check/.test(f)), slip.failures.join("; "));

  const offPolicy = stressPlan({ ...greedy, heartbeatTimeoutSec: 60, limits: { ...greedy.limits, maxSlippageBps: 500 } }, SCEN, env);
  assert.ok(offPolicy.failures.some((f) => /heartbeatTimeoutSec 60 differs/.test(f)) && offPolicy.failures.some((f) => /exceeds policy max-slippage/.test(f)));

  const noFallback = stressPlan({ ...greedy, rules: [greedy.rules[0]!] }, SCEN, env);
  assert.ok(noFallback.failures.some((f) => /no FALLBACK rule/.test(f)));

  const ranked = rank([never, twitchy, stressPlan(greedy, SCEN, env)].map((report, i) => ({ report, plan: i === 2 ? greedy : greedy })));
  assert.equal(ranked[0]!.report.pass, true, "passing plans rank first");
});

test("diff against the deployed plan lists rule and limit changes", () => {
  const a = compile(cand(), ctx);
  const b = compile(cand({ floorDropPct: 20 }), ctx);
  const d = diffPlans(a, b);
  assert.ok(d.some((l) => l.startsWith("- rule floor-15pct")) && d.some((l) => l.startsWith("+ rule floor-20pct")));
  assert.deepEqual(diffPlans(null, b), ["no plan deployed yet: everything is new"]);
});

// ---------------------------------------------------------------- historical window + LLM candidates
test("historical: the worst 14-day drawdown is found and rescaled to today's price", () => {
  const day = 86_400_000;
  const daily: [number, number][] = Array.from({ length: 60 }, (_, i) => [i * day, i >= 20 && i <= 30 ? 0.1 - (i - 20) * 0.004 : 0.1]);
  const w = worstWindow(daily);
  assert.ok(w.drawdownBps >= 3_900 && w.drawdownBps <= 4_000, String(w.drawdownBps));
  const hourly: [number, number][] = [];
  for (let ms = w.startMs; ms <= w.endMs; ms += 3_600_000) hourly.push([ms, daily[Math.floor(ms / day)]![1]]);
  const s = historicalScenario(P0, hourly, w);
  assert.equal(s.path[0]!.priceE8, P0);
  assert.equal(s.source, "coingecko");
  assert.match(s.title, /CoinGecko/);
});

test("LLM candidates are parsed strictly; invalid ones are dropped with a reason", () => {
  const good = { ...gridCandidates()[0]!, note: "deeper floor" } as Record<string, unknown>;
  delete good.source;
  const r = parseCandidates(JSON.stringify({ candidates: [good, { ...good, floorDropPct: 99 }, { ...good, extra: 1 }, "x"] }));
  assert.equal(r.ok.length, 1);
  assert.equal(r.ok[0]!.source, "llm");
  assert.equal(r.rejected.length, 3);
  assert.deepEqual(parseCandidates("nope"), { ok: [], rejected: ["not JSON"] });
});
