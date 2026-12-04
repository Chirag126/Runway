// Personal crash protection ("Runway for your wallet"): the same planner and stress test as the board's plan, for
// one user's HBAR. The user picks how much HBAR to protect; the AI (LLM candidates, when the LLM is on) and the
// grid propose plans, each compiled against the board's ENS policy template (max-trade, slippage, heartbeat
// timeout), stress-tested on the user's amount with the contract-parity simulator, and ranked. A user may also send
// their own candidate (triggers, stop gap, tranche size), which goes through exactly the same compile + stress test.
import { hbarValueUsd6, type Hex32, type Plan, type Policy } from "@runway/core";
import { CANDIDATES_JSON_SCHEMA, candidateSchema, compile, gridCandidates, parseCandidates, PLANNER_SYSTEM, type Candidate, type CompileContext } from "../planner/candidates.js";
import { syntheticScenarios } from "../planner/scenarios.js";
import { rank, stressPlan, type StressReport } from "../planner/stress.js";
import type { JsonCaller } from "../engine/structured.js";

export interface PersonalInput {
  network: "testnet" | "mainnet";
  /** the user's Hedera account id (the plan's treasury) */
  account: string;
  protectTinybar: bigint;
  policy: Policy;
  policyHash: Hex32;
  p0: bigint;
  poolK: bigint;
  oracle: CompileContext["oracle"];
  version: number;
  nowSec: number;
  /** a user-chosen candidate (validated); when set, only it is compiled and tested */
  custom?: unknown;
  llm?: JsonCaller | null;
}

export interface PersonalResult {
  plan: Plan | null;
  report: StressReport | null;
  source: "llm" | "grid" | "custom" | null;
  considered: number;
  passed: number;
  errors: string[];
}

export async function personalPlan(i: PersonalInput): Promise<PersonalResult> {
  const errors: string[] = [];
  const ctx: CompileContext = {
    network: i.network,
    version: i.version,
    treasury: i.account,
    policy: i.policy,
    policyHash: i.policyHash,
    oracle: i.oracle,
    p0: i.p0,
    spendableTinybar: i.protectTinybar,
    poolK: i.poolK,
    nowIso: new Date(i.nowSec * 1000).toISOString().replace(/\.\d+Z$/, "Z"),
  };
  type Cand = Omit<Candidate, "source"> & { source: "llm" | "grid" | "custom" };
  let cands: Cand[] = [];
  if (i.custom !== undefined) {
    const c = candidateSchema.safeParse(i.custom);
    if (!c.success) return { plan: null, report: null, source: null, considered: 0, passed: 0, errors: [`custom plan: ${c.error.issues[0]?.path.join(".")}: ${c.error.issues[0]?.message}`] };
    cands = [{ ...c.data, source: "custom" }];
  } else {
    cands = [...gridCandidates()];
    if (i.llm) {
      try {
        const r = await i.llm({
          system: PLANNER_SYSTEM,
          user: `A single wallet (JSON): ${JSON.stringify({ priceUsd: Number(i.p0) / 1e8, protectHbar: Number(i.protectTinybar) / 1e8, protectValueUsd: Number(hbarValueUsd6(i.protectTinybar, i.p0)) / 1e6, maxSlippageBps: i.policy.maxSlippageBps })}\nPropose 3 candidates to protect this HBAR in a crash.`,
          schema: CANDIDATES_JSON_SCHEMA as unknown as Record<string, unknown>,
          maxTokens: 4096,
        });
        if (r.kind === "ok") cands.unshift(...parseCandidates(r.text).ok);
        else errors.push(`llm ${r.kind}: ${r.error}`);
      } catch (e) {
        errors.push(`llm: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  const scenarios = syntheticScenarios(i.p0);
  const env = { policy: i.policy, policyHash: i.policyHash, p0: i.p0, spendableTinybar: i.protectTinybar, hbarTinybar: i.protectTinybar, usd6: 0n, poolK: i.poolK, checkEverySec: 600, t0: i.nowSec, maxRegretBps: 1500 };
  const evaluated: { cand: Cand; plan: Plan; report: StressReport }[] = [];
  for (const cand of cands) {
    try {
      const plan = compile({ ...cand, source: cand.source === "custom" ? "grid" : cand.source }, ctx);
      evaluated.push({ cand, plan, report: stressPlan(plan, scenarios, env) });
    } catch (e) {
      errors.push(`${cand.source} candidate does not compile: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const ranked = rank(evaluated);
  const best = i.custom !== undefined ? ranked[0] : ranked.find((x) => x.report.pass);
  return {
    plan: best?.plan ?? null,
    report: best?.report ?? null,
    source: best?.cand.source ?? null,
    considered: evaluated.length,
    passed: evaluated.filter((x) => x.report.pass).length,
    errors,
  };
}

/** JSON-safe view (bigints as strings) for the web app. */
export function personalJson(r: PersonalResult) {
  return {
    plan: r.plan,
    source: r.source,
    considered: r.considered,
    passed: r.passed,
    errors: r.errors,
    report: r.report
      ? {
          planHash: r.report.planHash,
          pass: r.report.pass,
          failures: r.report.failures,
          scoreUsd6: r.report.scoreUsd6.toString(),
          scenarios: r.report.results.map((s) => ({ id: s.id, kind: s.kind, title: s.title, pass: s.pass, why: s.why, soldTinybar: s.sim.soldTinybar.toString(), deltaUsd6: s.deltaUsd6.toString(), maxImpactBps: s.sim.maxImpactBps })),
        }
      : null,
  };
}
