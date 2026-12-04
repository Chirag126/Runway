// LLM proposal: the prompt context (numbers only, as decimal strings), the JSON schema sent as structured
// output, and a strict parser. Anything that does not parse is MALFORMED and the engine falls back to the
// deterministic baseline. The LLM never sees keys or addresses and cannot widen any limit: the validator
// re-checks every field against the ENS policy.
import { formatUnits, parseDecimal, type Holdings, type Policy } from "@runway/core";
import { z } from "zod";
import { ACTIONS, type Proposal, type RunwayView } from "./engine.js";
import type { PriceSnapshot } from "./price.js";

export const NOTE_MAX = 200;

/**
 * Output schema for Anthropic `output_config.format` (json_schema). Per the docs, every object has
 * additionalProperties: false, and numeric/length limits are not enforced by the API, so they are only in the
 * descriptions; the zod parser below enforces them.
 */
export const PROPOSAL_JSON_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: [...ACTIONS], description: "hold, derisk (sell HBAR for USDC) or rebuy (buy HBAR with USDC)" },
    amount_usdc: { type: "string", description: "trade size in USDC as a plain decimal string with at most 6 decimals, \"0\" for hold" },
    max_slippage_bps: { type: "integer", description: "slippage limit in basis points, at most the policy max-slippage" },
    venue: { type: "string", description: "one of the policy's allowed protocols, or \"none\" for hold" },
    note: { type: "string", description: `one short sentence (at most ${NOTE_MAX} characters) saying why` },
  },
  required: ["action", "amount_usdc", "max_slippage_bps", "venue", "note"],
  additionalProperties: false,
} as const;

const raw = z
  .object({
    action: z.enum(ACTIONS),
    amount_usdc: z.string().regex(/^\d+(\.\d{1,6})?$/, "plain decimal with at most 6 decimals"),
    max_slippage_bps: z.number().int().min(0).max(10_000),
    venue: z.string().min(1).max(40),
    note: z.string().max(NOTE_MAX * 2),
  })
  .strict();

export type ParseResult = { ok: true; proposal: Proposal } | { ok: false; error: string };

/** Parse the model's JSON text. Rejects anything outside the schema (extra keys, bad numbers, wrong types). */
export function parseProposal(text: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "not JSON" };
  }
  const r = raw.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    return { ok: false, error: `${i?.path.join(".") || "root"}: ${i?.message ?? "invalid"}` };
  }
  const d = r.data;
  const amountUsd6 = parseDecimal(d.amount_usdc, 6);
  if (d.action === "hold" && amountUsd6 !== 0n) return { ok: false, error: "hold with a non-zero amount" };
  return {
    ok: true,
    proposal: { source: "llm", action: d.action, amountUsd6, maxSlippageBps: d.max_slippage_bps, venue: d.venue.trim().toLowerCase(), note: d.note.replace(/\s+/g, " ").trim().slice(0, NOTE_MAX) },
  };
}

const usd = (v: bigint | null) => (v === null ? null : formatUnits(v, 6, 2));
const months = (mm: bigint | null) => (mm === null ? null : formatUnits(mm, 3, 2));

/** Compact, number-only context for the model. */
export function promptContext(policy: Policy, h: Holdings, price: PriceSnapshot, view: RunwayView, spendableUsd6: bigint, poolExists: boolean, nowSec: number, liquidityCapUsd6: bigint | null = null) {
  return {
    now: new Date(nowSec * 1000).toISOString(),
    price: price.ok ? { hbar_usd: formatUnits(price.priceE8, 8, 6), age_sec: price.ageSec, move_bps_since_last: price.moveBps } : { unusable: price.code },
    holdings: { usdc: usd(h.usd6), hbar: formatUnits(h.tinybar, 8, 2), hbar_value_usd: usd(view.hbarValueUsd6), hbar_spendable_usd: usd(spendableUsd6) },
    runway: {
      months: months(view.runwayMilliMonths),
      stress_drop_pct: view.stressBps / 100,
      months_under_stress: months(view.stressedRunwayMilliMonths),
      target_months: months(view.targetMilliMonths),
      scenarios: view.scenarios.map((s) => ({ hbar_drop_pct: s.dropBps / 100, value_usd: usd(s.valueUsd6), months: months(s.runwayMilliMonths) })),
    },
    burn: { monthly_usd_used: usd(view.burnUsd6), board_stated: usd(view.policyBurnUsd6), observed_30d: usd(view.observedBurnUsd6), source: view.burnSource },
    reserve: { protected_usdc: usd(view.protectedUsd6), shortfall_usdc: usd(view.shortfallUsd6) },
    policy: {
      max_trade_usdc: usd(policy.maxTradeUsd6),
      auto_approve_limit_usdc: usd(policy.autoApproveLimitUsd6),
      max_slippage_bps: policy.maxSlippageBps,
      allowed_protocols: policy.allowedProtocols,
      upcoming_payments: policy.upcomingPayments.map((p) => ({ due: new Date(p.due * 1000).toISOString(), usdc: usd(p.amountUsd6), memo: p.memo })),
    },
    liquidity: poolExists
      ? { pool: "saucerswap-v1 WHBAR/USDC", max_derisk_within_slippage_usdc: usd(liquidityCapUsd6) }
      : "no pool: any swap will be refused",
  };
}

export const SYSTEM_PROMPT = [
  "You are the treasury agent for a small organisation whose treasury holds HBAR and USDC on Hedera.",
  "Goal: keep enough runway (months of spending) even if HBAR falls by the stress drop (stress_drop_pct, at least 30%), and never let USDC fall below the protected amount (minimum reserve plus payments due within 30 days).",
  "Choose exactly one action: hold, derisk (sell HBAR for USDC) or rebuy (buy HBAR with USDC).",
  "Hard limits (a validator rejects anything outside them): amount at most max_trade_usdc; slippage at most max_slippage_bps; venue must be in allowed_protocols; derisk at most hbar_spendable_usd and at most liquidity.max_derisk_within_slippage_usdc; rebuy must keep USDC at or above protected_usdc and the runway under stress at or above target.",
  "If a news digest is present, its extra_stress_pct is already included in stress_drop_pct; negative news is a reason for caution, never for buying HBAR.",
  "Prefer hold when runway is comfortably above target. Reply only with the JSON object; keep the note to one short sentence.",
].join(" ");
