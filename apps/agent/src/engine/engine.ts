// Decision engine. One cycle:
//   guarded price -> runway view (ENS burn vs observed outflows, payroll reserve, shock scenarios)
//   -> LLM proposal (structured output) and deterministic baseline
//   -> validator -> downgrade ladder: LLM proposal -> baseline -> hold
//   -> status: execute (within auto-approve-limit) | needs-approval (above it, within max-trade) | hold
// Everything here is pure and integer-only except the injected LLM call. Nothing is executed in Phase 13:
// the decision is logged; Phase 14 adds the execution paths.
import {
  effectiveBurnUsd6,
  hbarValueUsd6,
  minBig,
  protectedUsd6,
  runwayMilliMonths,
  scenarios,
  stableShortfallUsd6,
  treasuryValueUsd6,
  type Holdings,
  type Policy,
  type Scenario,
} from "@runway/core";
import { oracleMinOut, v1AmountOut, v1MaxInForImpact } from "@runway/dex";
import type { ObservedBurn } from "./burn.js";
import type { Pool, PriceSnapshot } from "./price.js";

/** Default stress: HBAR -30%. A fresh purchased volatility signal (Phase 15) can make it harsher, never milder. */
export const STRESS_DROP_BPS = 3000;
export const ACTIONS = ["hold", "derisk", "rebuy"] as const;
export type Action = (typeof ACTIONS)[number];
/** derisk = sell HBAR for USDC; rebuy = buy HBAR with USDC. */

export interface Proposal {
  source: "llm" | "baseline";
  action: Action;
  /** trade size in USD, 6-dec (0 for hold) */
  amountUsd6: bigint;
  maxSlippageBps: number;
  venue: string;
  note: string;
}

export interface RunwayView {
  priceE8: bigint | null;
  valueUsd6: bigint | null;
  hbarValueUsd6: bigint | null;
  policyBurnUsd6: bigint;
  observedBurnUsd6: bigint | null;
  burnUsd6: bigint;
  burnSource: "policy" | "observed";
  protectedUsd6: bigint;
  shortfallUsd6: bigint;
  runwayMilliMonths: bigint | null;
  stressedRunwayMilliMonths: bigint | null;
  targetMilliMonths: bigint;
  /** the HBAR drop (bps) that drives de-risking: 3000, or more when a purchased signal says so */
  stressBps: number;
  scenarios: Scenario[];
}

export function runwayView(policy: Policy, h: Holdings, price: PriceSnapshot, burn: ObservedBurn | null, nowSec: number, stressBps: number = STRESS_DROP_BPS): RunwayView {
  const stress = Math.min(9000, Math.max(STRESS_DROP_BPS, Math.round(stressBps)));
  const observed = burn?.monthlyUsd6 ?? null;
  const burnUsd6 = effectiveBurnUsd6(policy.monthlyBurnUsd6, observed ?? 0n);
  const prot = protectedUsd6(policy, nowSec);
  const base = {
    policyBurnUsd6: policy.monthlyBurnUsd6,
    observedBurnUsd6: observed,
    burnUsd6,
    burnSource: observed !== null && observed > policy.monthlyBurnUsd6 ? ("observed" as const) : ("policy" as const),
    protectedUsd6: prot,
    shortfallUsd6: stableShortfallUsd6(h, prot),
    targetMilliMonths: policy.runwayTargetMilliMonths,
    stressBps: stress,
  };
  if (!price.ok) {
    // Without a usable price only the stable side is known: runway counts USDC alone (conservative).
    return { ...base, priceE8: null, valueUsd6: null, hbarValueUsd6: null, runwayMilliMonths: runwayMilliMonths(h.usd6, burnUsd6), stressedRunwayMilliMonths: null, scenarios: [] };
  }
  const sc = scenarios(h, price.priceE8, burnUsd6, [...new Set([0, 1000, STRESS_DROP_BPS, 5000, stress])].sort((a, b) => a - b));
  return {
    ...base,
    priceE8: price.priceE8,
    valueUsd6: treasuryValueUsd6(h, price.priceE8),
    hbarValueUsd6: hbarValueUsd6(h.tinybar, price.priceE8),
    runwayMilliMonths: sc[0]!.runwayMilliMonths,
    stressedRunwayMilliMonths: sc.find((s) => s.dropBps === stress)!.runwayMilliMonths,
    scenarios: sc,
  };
}

export interface EngineContext {
  nowSec: number;
  policy: Policy;
  holdings: Holdings;
  price: PriceSnapshot;
  view: RunwayView;
  /** SaucerSwap V1 WHBAR/USDC pool, null when none exists */
  pool: Pool | null;
  /** HBAR the treasury must keep for gas (scheduled plan checks), tinybar */
  minHbarTinybar: bigint;
}

/** V1 fee (30 bps) plus a 10 bps margin: what is left of max-slippage for price impact. */
export const FEE_AND_MARGIN_BPS = 40;

/**
 * Largest HBAR sale (USD value) the pool can absorb within the policy's max slippage, or null with no pool.
 * Slippage is measured against the ORACLE, so a pool whose mid price is already below the oracle uses up part of the
 * budget: impact budget = max-slippage - fee - margin - (oracle - pool mid, when the pool is lower). Same
 * constant-product maths as @runway/dex. 0 means even a tiny sale would breach max slippage.
 */
export function liquidityCapUsd6(c: Pick<EngineContext, "pool" | "policy">, priceE8: bigint): bigint | null {
  if (!c.pool) return null;
  const mid = (c.pool.reserveUsd6 * 10_000_000_000n) / c.pool.reserveTinybar;
  const gapBps = mid < priceE8 ? Number(((priceE8 - mid) * 10_000n + priceE8 - 1n) / priceE8) : 0;
  const budget = c.policy.maxSlippageBps - FEE_AND_MARGIN_BPS - gapBps;
  if (budget <= 0) return 0n;
  return hbarValueUsd6(v1MaxInForImpact(c.pool.reserveTinybar, BigInt(budget)), priceE8);
}

/** USD value of the HBAR the treasury may sell (above the gas reserve). */
export function spendableHbarUsd6(c: Pick<EngineContext, "holdings" | "minHbarTinybar">, priceE8: bigint): bigint {
  const t = c.holdings.tinybar - c.minHbarTinybar;
  return t > 0n ? hbarValueUsd6(t, priceE8) : 0n;
}

const hold = (source: Proposal["source"], note: string, policy: Policy): Proposal => ({ source, action: "hold", amountUsd6: 0n, maxSlippageBps: policy.maxSlippageBps, venue: "none", note });

/**
 * Deterministic baseline (also the LLM-down path):
 *  1. no usable price -> hold;
 *  2. USDC below the protected amount (min reserve + payments due in 30 days) -> sell HBAR for the shortfall;
 *  3. runway under the stress scenario (-30%, or harsher per a fresh purchased signal) below target -> sell enough
 *     HBAR that the stressed runway reaches the target (each USD moved to USDC adds `stress` USD of stressed value);
 *  4. otherwise hold.
 * Sizes are clamped to max-trade, to the HBAR above the gas reserve and to what the pool can absorb within the
 * policy's max slippage (so a thin pool gets a smaller trade instead of a refused one).
 */
export function baseline(c: EngineContext): Proposal {
  const { policy, view } = c;
  if (!c.price.ok || view.priceE8 === null) return hold("baseline", `no usable price (${c.price.ok ? "" : c.price.code})`, policy);
  const venue = policy.allowedProtocols[0] ?? "none";
  const spendable = spendableHbarUsd6(c, view.priceE8);
  const liq = liquidityCapUsd6(c, view.priceE8);
  const size = (want: bigint) => (liq === null ? minBig(want, policy.maxTradeUsd6, spendable) : minBig(want, policy.maxTradeUsd6, spendable, liq));

  if (view.shortfallUsd6 > 0n) {
    const amt = size(view.shortfallUsd6);
    if (amt > 0n) return { source: "baseline", action: "derisk", amountUsd6: amt, maxSlippageBps: policy.maxSlippageBps, venue, note: "USDC below reserve + payments due in 30 days" };
    return hold("baseline", liq === 0n ? "reserve shortfall but the pool is too far from the oracle to sell within max slippage" : "reserve shortfall but no spendable HBAR", policy);
  }
  const stressed = view.stressedRunwayMilliMonths!;
  if (stressed < view.targetMilliMonths) {
    const stressedValue = view.scenarios.find((s) => s.dropBps === view.stressBps)!.valueUsd6;
    const needValue = (view.targetMilliMonths * view.burnUsd6 + 999n) / 1000n;
    const gain = needValue - stressedValue;
    const want = (gain * 10_000n + BigInt(view.stressBps) - 1n) / BigInt(view.stressBps);
    const amt = size(want);
    if (amt > 0n) return { source: "baseline", action: "derisk", amountUsd6: amt, maxSlippageBps: policy.maxSlippageBps, venue, note: "stressed runway (-30%) below target" };
    return hold("baseline", liq === 0n ? "stressed runway below target but the pool is too far from the oracle to sell within max slippage" : "stressed runway below target but no spendable HBAR", policy);
  }
  return hold("baseline", "runway at or above target under -30% stress", policy);
}

export type RejectCode =
  | "MALFORMED"
  | "PRICE_INVALID"
  | "AMOUNT_ZERO"
  | "OVER_CAP"
  | "PROTOCOL"
  | "SLIPPAGE_PARAM"
  | "INSUFFICIENT"
  | "GAS_RESERVE"
  | "RESERVE_BREACH"
  | "RUNWAY_RISK"
  | "NO_LIQUIDITY"
  | "SLIPPAGE";

export interface Validation {
  ok: boolean;
  codes: RejectCode[];
  /** for swaps: input in tinybar (derisk) or usd6 (rebuy), pool output and oracle-derived minimum */
  amountIn?: bigint;
  expectedOut?: bigint;
  minOut?: bigint;
  impactBps?: number;
}

/** Every rule a proposal must pass; returns ALL violations (so the log shows each reason). */
export function validate(p: Proposal, c: EngineContext): Validation {
  if (p.action === "hold") return { ok: true, codes: [] };
  const { policy, holdings: h, view } = c;
  const codes: RejectCode[] = [];
  if (!c.price.ok || view.priceE8 === null) return { ok: false, codes: ["PRICE_INVALID"] };
  const price = view.priceE8;
  if (p.amountUsd6 <= 0n) codes.push("AMOUNT_ZERO");
  if (p.amountUsd6 > policy.maxTradeUsd6) codes.push("OVER_CAP");
  if (!policy.allowedProtocols.includes(p.venue.toLowerCase())) codes.push("PROTOCOL");
  if (!Number.isInteger(p.maxSlippageBps) || p.maxSlippageBps < 0 || p.maxSlippageBps > policy.maxSlippageBps) codes.push("SLIPPAGE_PARAM");

  let amountIn = 0n;
  if (p.action === "derisk") {
    amountIn = (p.amountUsd6 * 10_000_000_000n) / price; // usd6 -> tinybar
    if (amountIn > h.tinybar) codes.push("INSUFFICIENT");
    else if (h.tinybar - amountIn < c.minHbarTinybar) codes.push("GAS_RESERVE");
  } else {
    amountIn = p.amountUsd6;
    if (amountIn > h.usd6) codes.push("INSUFFICIENT");
    else if (h.usd6 - amountIn < view.protectedUsd6) codes.push("RESERVE_BREACH");
    // Buying HBAR adds shock exposure: the stressed runway must stay at or above target afterwards.
    const stressedAfter = view.scenarios.find((s) => s.dropBps === view.stressBps)!.valueUsd6 - (p.amountUsd6 * BigInt(view.stressBps)) / 10_000n;
    if (runwayMilliMonths(stressedAfter > 0n ? stressedAfter : 0n, view.burnUsd6) < view.targetMilliMonths) codes.push("RUNWAY_RISK");
  }

  if (!c.pool) {
    codes.push("NO_LIQUIDITY");
    return { ok: false, codes, amountIn };
  }
  if (amountIn > 0n) {
    const dir = p.action === "derisk" ? "HBAR_TO_TOKEN" : "TOKEN_TO_HBAR";
    const reserves = dir === "HBAR_TO_TOKEN" ? { reserveIn: c.pool.reserveTinybar, reserveOut: c.pool.reserveUsd6 } : { reserveIn: c.pool.reserveUsd6, reserveOut: c.pool.reserveTinybar };
    const expectedOut = v1AmountOut(amountIn, reserves);
    const fair = oracleMinOut(dir, amountIn, price, 0);
    const minOut = oracleMinOut(dir, amountIn, price, Math.min(p.maxSlippageBps, policy.maxSlippageBps));
    const impactBps = fair > 0n && expectedOut < fair ? Number(((fair - expectedOut) * 10_000n + fair - 1n) / fair) : 0;
    if (expectedOut < minOut) codes.push("SLIPPAGE");
    return { ok: codes.length === 0, codes, amountIn, expectedOut, minOut, impactBps };
  }
  return { ok: codes.length === 0, codes, amountIn };
}

export type LlmOutcome =
  | { kind: "off" }
  | { kind: "error"; error: string }
  | { kind: "malformed"; error: string }
  | { kind: "ok"; proposal: Proposal };

export interface Decision {
  status: "execute" | "needs-approval" | "hold";
  chosen: Proposal;
  validation: Validation;
  llm: LlmOutcome["kind"];
  llmError?: string;
  /** every proposal considered, in ladder order, with its rejection codes */
  considered: { source: Proposal["source"]; action: Action; amountUsd6: bigint; codes: RejectCode[] }[];
  view: RunwayView;
  price: PriceSnapshot;
}

/** The downgrade ladder: first valid of [LLM proposal, baseline], else hold. Then auto-approve vs approval. */
export function decide(c: EngineContext, llm: LlmOutcome): Decision {
  const considered: Decision["considered"] = [];
  const ladder: Proposal[] = [];
  if (llm.kind === "ok") ladder.push(llm.proposal);
  if (llm.kind === "malformed") considered.push({ source: "llm", action: "hold", amountUsd6: 0n, codes: ["MALFORMED"] });
  ladder.push(baseline(c));

  let chosen: Proposal | null = null;
  let validation: Validation = { ok: true, codes: [] };
  for (const p of ladder) {
    const v = validate(p, c);
    considered.push({ source: p.source, action: p.action, amountUsd6: p.amountUsd6, codes: v.codes });
    if (v.ok) {
      chosen = p;
      validation = v;
      break;
    }
  }
  if (!chosen) chosen = hold("baseline", "every proposal was rejected", c.policy);

  const status: Decision["status"] = chosen.action === "hold" ? "hold" : chosen.amountUsd6 > c.policy.autoApproveLimitUsd6 ? "needs-approval" : "execute";
  return {
    status,
    chosen,
    validation,
    llm: llm.kind,
    ...(llm.kind === "error" || llm.kind === "malformed" ? { llmError: llm.error } : {}),
    considered,
    view: c.view,
    price: c.price,
  };
}
