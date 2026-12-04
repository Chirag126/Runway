// Pure logic behind /n/[ensName] and the dashboard (unit-tested; no network).
import { scenarios, type Holdings, type Plan, type Scenario } from "@runway/core";

/** The live.<name> CCIP-Read answer vs. this page's own recomputation from the chains. */
export type RunwayMatch =
  | { kind: "match"; runway: string }
  /** different figures, but the chain moved between the two reads (different inputs): not a disagreement */
  | { kind: "moved"; ccip: string; local: string; ccipInputs: string; localInputs: string }
  /** same inputs, different figure: the gateway and the recomputation disagree */
  | { kind: "mismatch"; ccip: string; local: string; inputs: string }
  | { kind: "unavailable"; reason: string };

export function runwayMatch(ccip: { runway: string; inputs: string } | null, local: { runway: string; inputs: string } | null, why = "CCIP-Read answer unavailable"): RunwayMatch {
  if (!local) return { kind: "unavailable", reason: "could not recompute from the chains" };
  if (!ccip || !ccip.runway) return { kind: "unavailable", reason: why };
  if (ccip.runway === local.runway) return { kind: "match", runway: local.runway };
  if (ccip.inputs !== local.inputs) return { kind: "moved", ccip: ccip.runway, local: local.runway, ccipInputs: ccip.inputs, localInputs: local.inputs };
  return { kind: "mismatch", ccip: ccip.runway, local: local.runway, inputs: local.inputs };
}

/** How long the plan's funded checks last at its current cadence, in days (one decimal), or null if unknown. */
export function checksLeftDays(checksFunded: bigint, intervalSec: bigint): number | null {
  if (intervalSec <= 0n) return null;
  return Math.floor(Number(checksFunded * intervalSec * 10n) / 86_400) / 10;
}

export interface ShockResponse {
  dropBps: number;
  shockedPriceE8: bigint;
  /** ALWAYS rules whose trigger is crossed at the shocked price */
  fires: { id: string; triggerBelowE8: bigint; trancheBps: number; tranches: number; intervalSec: number }[];
  /** FALLBACK rules that would also fire if the agent stops heartbeating */
  fallback: { id: string; triggerBelowE8: bigint }[];
  /** upper bound on HBAR the plan can sell for this shock: min(budget, tranches x per-execution cap), tinybar */
  maxSellTinybar: bigint;
  without: Scenario;
  /** runway if the plan sells maxSellTinybar at the shocked price, worst slippage */
  withPlan: Scenario;
}

/**
 * "What happens at -30%": the runway after the shock with and without the plan's sales. The plan's own rules decide
 * what fires; the sale is bounded by the plan's limits (per-execution cap x tranches, total budget) and valued at
 * the shocked price minus the plan's max slippage. An upper bound, labelled as such on the page.
 */
export function shockResponse(plan: Pick<Plan, "rules" | "limits" | "budgetTinybar">, h: Holdings, priceE8: bigint, burnUsd6: bigint, dropBps = 3000): ShockResponse {
  const shocked = (priceE8 * BigInt(10_000 - dropBps)) / 10_000n;
  const fires = plan.rules
    .filter((r) => r.mode === "ALWAYS" && r.action === "SELL_HBAR_FOR_USDC" && shocked < BigInt(r.triggerBelowE8))
    .map((r) => ({ id: r.id, triggerBelowE8: BigInt(r.triggerBelowE8), trancheBps: r.trancheBps, tranches: r.tranches, intervalSec: r.intervalSec }));
  const fallback = plan.rules.filter((r) => r.mode === "FALLBACK" && shocked < BigInt(r.triggerBelowE8)).map((r) => ({ id: r.id, triggerBelowE8: BigInt(r.triggerBelowE8) }));
  const perExec = BigInt(plan.limits.maxPerExecutionTinybar);
  const tranches = fires.reduce((n, r) => n + r.tranches, 0);
  let sell = perExec * BigInt(tranches);
  const budget = BigInt(plan.budgetTinybar);
  if (sell > budget) sell = budget;
  if (sell > h.tinybar) sell = h.tinybar;
  const [without] = scenarios(h, priceE8, burnUsd6, [dropBps]);
  const proceeds = (sell * shocked * BigInt(10_000 - plan.limits.maxSlippageBps)) / 10_000n / 10_000_000_000n;
  // valued after the drop: shift the sold HBAR into stable at the shocked price, then apply the same drop to the rest
  const after: Holdings = { tinybar: h.tinybar - sell, usd6: h.usd6 + proceeds };
  const [withPlan] = scenarios(after, priceE8, burnUsd6, [dropBps]);
  return { dropBps, shockedPriceE8: shocked, fires, fallback, maxSellTinybar: sell, without: without!, withPlan: withPlan! };
}

/** HCS message types that are executions (shown on the profile and as "recent swaps" on the dashboard). */
export const EXECUTION_TYPES = ["swap-executed", "swap-scheduled", "swap-refused", "plan-deployed", "plan-activated", "plan-superseded", "plan-executed", "purchase-receipt", "dca-executed"] as const;
export const SWAP_TYPES = ["swap-executed", "swap-scheduled", "swap-refused"] as const;

export interface ExecutionItem {
  topic: string;
  topicId: string;
  sequence: number;
  type: string;
  at: string;
  /** one-line human summary of the payload */
  summary: string;
  /** on-chain references in the payload (EVM tx hash, Hedera tx id, schedule id, contract id) */
  refs: { kind: "transaction" | "schedule" | "contract"; id: string }[];
}

const s = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? String(v) : null);
const hbar = (tinybar: string | null) => (tinybar && /^\d+$/.test(tinybar) ? `${(Number(tinybar) / 1e8).toFixed(2)} HBAR` : null);
const usd = (usd6: string | null) => (usd6 && /^\d+$/.test(usd6) ? `$${(Number(usd6) / 1e6).toFixed(2)}` : null);

export function executionItem(topic: string, topicId: string, sequence: number, type: string, at: string, payload: Record<string, unknown>): ExecutionItem {
  const p = payload;
  const refs: ExecutionItem["refs"] = [];
  for (const k of ["tx"]) {
    const v = s(p[k]);
    if (v && (/^0x[0-9a-fA-F]{64}$/.test(v) || /^\d+\.\d+\.\d+@\d+\.\d+$/.test(v))) refs.push({ kind: "transaction", id: v });
  }
  const sched = s(p.scheduleId);
  if (sched && /^\d+\.\d+\.\d+$/.test(sched)) refs.push({ kind: "schedule", id: sched });
  for (const k of ["planId", "oldPlanId", "newPlanId"]) {
    const v = s(p[k]);
    if (v && /^\d+\.\d+\.\d+$/.test(v)) refs.push({ kind: "contract", id: v });
  }
  const amount = hbar(s(p.amountTinybar));
  const parts: string[] = [];
  if (type.startsWith("dca-")) {
    if (p.direction) parts.push(String(p.direction));
    const a = s(p.amount);
    if (a && /^\d+$/.test(a)) parts.push(p.direction === "buy-hbar" ? `${(Number(a) / 1e6).toFixed(2)} stable` : `${(Number(a) / 1e8).toFixed(2)} HBAR`);
    if (p.code) parts.push(String(p.code));
    if (p.why) parts.push(String(p.why).slice(0, 80));
    else if (p.reason) parts.push(String(p.reason).slice(0, 80));
  } else if (type.startsWith("swap-")) {
    if (p.path) parts.push(`${s(p.path)} path`);
    if (amount) parts.push(`sell ${amount}`);
    const out = usd(s(p.outUsd6));
    if (out) parts.push(`got ${out}`);
    if (p.reason) parts.push(String(p.reason).slice(0, 80));
  } else if (type === "purchase-receipt") {
    if (amount) parts.push(`paid ${amount}`);
    const voi = usd(s(p.voiUsd6));
    if (voi) parts.push(`value of information ${voi}`);
    if (p.extraction) parts.push(`extraction ${String(p.extraction).slice(0, 40)}`);
  } else if (type === "plan-superseded") {
    parts.push(`v${s(p.oldVersion) ?? "?"} paused, v${s(p.newVersion) ?? "?"} active`);
  } else {
    const v = s(p.version);
    if (v) parts.push(`v${v}`);
    if (p.equal === true) parts.push("ENS approved-hash = contract planHash");
    if (p.by) parts.push(String(p.by).slice(0, 40));
  }
  return { topic, topicId, sequence, type, at, summary: parts.join(" · "), refs };
}
