// Plan candidates. A candidate is a small set of human-scale parameters (percent drops, tranche sizes, intervals);
// `compile` turns it into a full runway.plan/1 document relative to the current guarded price. Candidates come
// from the LLM (structured output, strictly parsed) and from a deterministic grid, so the planner works with the
// LLM off. Limits never come from the LLM: per-execution size is the smaller of the ENS max-trade and what the pool
// absorbs within max-slippage (same V1 maths as the agent's sizing), and the daily cap follows from it.
import { hbarValueUsd6, minBig, planSchema, type Plan, type Policy } from "@runway/core";
import { v1MaxInForImpact } from "@runway/dex";
import { z } from "zod";
import { FEE_AND_MARGIN_BPS } from "../engine/engine.js";
import { poolAt } from "./sim.js";

export const candidateSchema = z
  .object({
    floorDropPct: z.number().int().min(5).max(60),
    floorTranchePct: z.number().int().min(1).max(50),
    floorTranches: z.number().int().min(1).max(20),
    floorIntervalMin: z.number().int().min(5).max(1440),
    fallbackDropPct: z.number().int().min(3).max(60),
    fallbackTranchePct: z.number().int().min(1).max(50),
    fallbackTranches: z.number().int().min(1).max(20),
    fallbackIntervalMin: z.number().int().min(5).max(1440),
    /** how far the price must recover above a trigger before the rule disarms, percent points */
    stopGapPct: z.number().int().min(2).max(30),
    /** share of the plan-spendable HBAR the plan may sell in total */
    budgetPct: z.number().int().min(5).max(100),
    note: z.string().max(240),
  })
  .strict();
export type Candidate = z.infer<typeof candidateSchema> & { source: "llm" | "grid" };

/** JSON schema for the LLM: an object with an array of candidates (limits are not the LLM's to choose). */
export const CANDIDATES_JSON_SCHEMA = {
  type: "object",
  properties: {
    candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          floorDropPct: { type: "integer", description: "HBAR drop from today's price (5..60) that arms the main rule" },
          floorTranchePct: { type: "integer", description: "percent (1..50) of the plan's HBAR sold per tranche" },
          floorTranches: { type: "integer", description: "max tranches of the main rule (1..20)" },
          floorIntervalMin: { type: "integer", description: "minutes between tranches (5..1440)" },
          fallbackDropPct: { type: "integer", description: "drop (3..60) that arms the fallback rule, which runs only if the agent is silent" },
          fallbackTranchePct: { type: "integer", description: "percent (1..50) per fallback tranche" },
          fallbackTranches: { type: "integer", description: "max fallback tranches (1..20)" },
          fallbackIntervalMin: { type: "integer", description: "minutes between fallback tranches (5..1440)" },
          stopGapPct: { type: "integer", description: "percent points (2..30) the price must recover above a trigger to disarm" },
          budgetPct: { type: "integer", description: "percent (5..100) of plan-spendable HBAR the plan may sell in total" },
          note: { type: "string", description: "one short sentence on the idea" },
        },
        required: ["floorDropPct", "floorTranchePct", "floorTranches", "floorIntervalMin", "fallbackDropPct", "fallbackTranchePct", "fallbackTranches", "fallbackIntervalMin", "stopGapPct", "budgetPct", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["candidates"],
  additionalProperties: false,
} as const;

export const PLANNER_SYSTEM = [
  "You design crisis plans for a small treasury holding HBAR and USDC on Hedera.",
  "A plan sells HBAR for USDC in tranches when HBAR falls: a main rule that always runs, and a fallback rule that runs only if the agent stops sending heartbeats.",
  "Every candidate is stress-tested (gap down, slow bleed, crash and recovery, chop, agent silent, oracle outage, a historical window) and rejected if it fails to protect in crashes, overtrades in chop, or exceeds pool slippage.",
  "Propose 3 diverse candidates as JSON. Keep notes to one short sentence.",
].join(" ");

/** Strict parse of the LLM's answer; invalid candidates are dropped (with reasons). */
export function parseCandidates(text: string): { ok: Candidate[]; rejected: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: [], rejected: ["not JSON"] };
  }
  const arr = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(arr)) return { ok: [], rejected: ["no candidates array"] };
  const ok: Candidate[] = [];
  const rejected: string[] = [];
  arr.slice(0, 6).forEach((c, i) => {
    const r = candidateSchema.safeParse(c);
    if (r.success) ok.push({ ...r.data, source: "llm" });
    else rejected.push(`#${i}: ${r.error.issues[0]?.path.join(".")}: ${r.error.issues[0]?.message}`);
  });
  return { ok, rejected };
}

/** Deterministic candidates (LLM off, and always as a baseline to beat). */
export function gridCandidates(): Candidate[] {
  const out: Candidate[] = [];
  for (const floorDropPct of [15, 20, 25])
    for (const floorTranchePct of [10, 20])
      for (const floorTranches of [3, 5])
        for (const floorIntervalMin of [30, 60])
          out.push({ floorDropPct, floorTranchePct, floorTranches, floorIntervalMin, fallbackDropPct: 10, fallbackTranchePct: 10, fallbackTranches: 3, fallbackIntervalMin: 30, stopGapPct: 8, budgetPct: 50, note: "grid", source: "grid" });
  return out;
}

export interface CompileContext {
  network: "testnet" | "mainnet";
  version: number;
  treasury: string;
  policy: Policy;
  policyHash: `0x${string}`;
  oracle: { maxAgeSec: number; maxMoveBps: number; recoveryReads: number; dexBandBps: number };
  /** current guarded price, e8 */
  p0: bigint;
  /** HBAR the plan could spend (above the gas reserve), tinybar */
  spendableTinybar: bigint;
  /** pool liquidity k (reserveTinybar * reserveUsd6) */
  poolK: bigint;
  nowIso: string;
}

/** Per-execution cap: min(ENS max-trade, what the pool absorbs within max-slippage at today's price), tinybar. */
export function perExecutionCap(c: CompileContext): bigint {
  const fromPolicy = (c.policy.maxTradeUsd6 * 10_000_000_000n) / c.p0;
  const budget = c.policy.maxSlippageBps - FEE_AND_MARGIN_BPS;
  const fromPool = budget > 0 ? v1MaxInForImpact(poolAt(c.poolK, c.p0).reserveTinybar, BigInt(budget)) : 0n;
  return minBig(fromPolicy, fromPool);
}

const fmt = (e8: bigint) => `$${(Number(e8) / 1e8).toFixed(5)}`;

export function compile(cand: Candidate, c: CompileContext): Plan {
  const at = (dropPct: number) => ((c.p0 * BigInt(100 - dropPct)) / 100n).toString();
  const maxPer = perExecutionCap(c);
  if (maxPer <= 0n) throw new Error("the pool cannot absorb any sale within max-slippage");
  const budget = (c.spendableTinybar * BigInt(cand.budgetPct)) / 100n;
  if (budget <= 0n) throw new Error("no spendable HBAR for a plan budget");
  const dailyCap = minBig(budget, maxPer * 6n);
  const fl = { id: `floor-${cand.floorDropPct}pct`, mode: "ALWAYS" as const, triggerBelowE8: at(cand.floorDropPct), stopAboveE8: at(Math.max(0, cand.floorDropPct - cand.stopGapPct)), action: "SELL_HBAR_FOR_USDC" as const, trancheBps: cand.floorTranchePct * 100, tranches: cand.floorTranches, intervalSec: cand.floorIntervalMin * 60 };
  const fb = { id: `fallback-${cand.fallbackDropPct}pct`, mode: "FALLBACK" as const, triggerBelowE8: at(cand.fallbackDropPct), stopAboveE8: at(Math.max(0, cand.fallbackDropPct - cand.stopGapPct)), action: "SELL_HBAR_FOR_USDC" as const, trancheBps: cand.fallbackTranchePct * 100, tranches: cand.fallbackTranches, intervalSec: cand.fallbackIntervalMin * 60 };
  const maxPerUsd = Number(hbarValueUsd6(maxPer, c.p0)) / 1e6;
  return planSchema.parse({
    schema: "runway.plan/1",
    network: c.network,
    version: c.version,
    treasury: c.treasury,
    policyHash: c.policyHash,
    budgetTinybar: budget.toString(),
    heartbeatTimeoutSec: c.policy.heartbeatTimeoutSec,
    oracle: c.oracle,
    limits: { maxPerExecutionTinybar: maxPer.toString(), dailyCapTinybar: dailyCap.toString(), maxSlippageBps: c.policy.maxSlippageBps },
    rules: [fl, fb],
    summary:
      `Reference ${fmt(c.p0)}. At -${cand.floorDropPct}% (${fmt(BigInt(fl.triggerBelowE8))}) sell ${cand.floorTranchePct}% of the plan's HBAR every ${cand.floorIntervalMin} min, max ${cand.floorTranches}. ` +
      `If Runway is silent > ${c.policy.heartbeatTimeoutSec}s and HBAR is -${cand.fallbackDropPct}%, sell ${cand.fallbackTranchePct}% every ${cand.fallbackIntervalMin} min, max ${cand.fallbackTranches}. ` +
      `Each sale <= ${(Number(maxPer) / 1e8).toFixed(2)} HBAR (~$${maxPerUsd.toFixed(2)}, pool depth within ${c.policy.maxSlippageBps / 100}% slippage). Budget ${(Number(budget) / 1e8).toFixed(2)} HBAR.`.slice(0, 1000),
    notes: `planner candidate (${cand.source}): ${cand.note}`.slice(0, 2000),
    createdAt: c.nowIso,
  });
}
