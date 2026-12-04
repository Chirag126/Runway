// One decision cycle and its HCS record. The record is compact (one HCS chunk) and carries the price reading,
// so a restarted agent rebuilds the oracle guard's reference and recovery streak from its own log.
import { type Holdings, type Policy, TINYBAR_PER_HBAR } from "@runway/core";
import { observedBurn, type MirrorTx } from "./burn.js";
import { decide, liquidityCapUsd6, runwayView, spendableHbarUsd6, type Decision, type EngineContext, type LlmOutcome } from "./engine.js";
import { guardPrice, type FeedReading, type GuardConfig, type PastReading, type Pool } from "./price.js";
import { promptContext } from "./proposal.js";

/** HBAR the treasury keeps for gas: scheduled plan checks cost ~0.5 HBAR each (Phase 4/7 evidence). */
export const GAS_RESERVE_TINYBAR = 20n * TINYBAR_PER_HBAR;

export interface TreasuryObservation {
  treasuryId: string;
  usdcTokenId: string;
  holdings: Holdings;
  feed: FeedReading | null;
  pool: Pool | null;
  /** treasury transactions from the mirror (trailing 30 days) */
  txs: MirrorTx[];
  txsComplete: boolean;
  guard: GuardConfig;
}

export type Proposer = (context: unknown) => Promise<LlmOutcome>;

export async function runCycle(policy: Policy, t: TreasuryObservation, history: readonly PastReading[], nowSec: number, propose: Proposer | null, stressBps?: number): Promise<Decision> {
  const price = guardPrice(t.feed, t.pool, history, t.guard, nowSec);
  const burn = price.ok ? observedBurn(t.txs, t.treasuryId, t.usdcTokenId, price.priceE8, nowSec, t.txsComplete) : null;
  const view = runwayView(policy, t.holdings, price, burn, nowSec, stressBps);
  const ctx: EngineContext = { nowSec, policy, holdings: t.holdings, price, view, pool: t.pool, minHbarTinybar: GAS_RESERVE_TINYBAR };
  let llm: LlmOutcome = { kind: "off" };
  if (propose) {
    const spendable = price.ok ? spendableHbarUsd6(ctx, price.priceE8) : 0n;
    try {
      const liq = price.ok ? liquidityCapUsd6(ctx, price.priceE8) : null;
      llm = await propose(promptContext(policy, t.holdings, price, view, spendable, !!t.pool, nowSec, liq));
    } catch (e) {
      llm = { kind: "error", error: e instanceof Error ? e.message.slice(0, 80) : "unknown" };
    }
  }
  return decide(ctx, llm);
}

const plan = (id: string) => id.replace(/^0\.0\./, "t");
export const decisionKey = (treasuryId: string, bucket: number) => `dec-${plan(treasuryId)}-${bucket}`;

const s = (v: bigint | null | undefined) => (v === null || v === undefined ? null : v.toString());

/** HCS payload (strings for every integer amount). Kept well under 1 KB together with the envelope. */
export function decisionPayload(d: Decision, bucket: number, periodSec: number): Record<string, unknown> {
  const p = d.price;
  const v = d.view;
  return {
    bucket,
    periodSec,
    status: d.status,
    action: d.chosen.action,
    amountUsd6: d.chosen.amountUsd6.toString(),
    source: d.chosen.source,
    venue: d.chosen.venue,
    slipBps: d.chosen.maxSlippageBps,
    note: d.chosen.note.slice(0, 120),
    llm: d.llm,
    ...(d.llmError ? { llmError: d.llmError.slice(0, 120) } : {}),
    rejected: d.considered.filter((c) => c.codes.length).map((c) => `${c.source}:${c.action}:${c.codes.join("+")}`),
    price: p.ok ? { ok: true, e8: s(p.priceE8), round: s(p.roundId), age: p.ageSec } : { ok: false, code: p.code, e8: s(p.priceE8), round: s(p.roundId) },
    runway: {
      mm: s(v.runwayMilliMonths),
      stressedMm: s(v.stressedRunwayMilliMonths),
      stressBps: v.stressBps,
      targetMm: s(v.targetMilliMonths),
      burnUsd6: s(v.burnUsd6),
      burnSrc: v.burnSource,
      observedUsd6: s(v.observedBurnUsd6),
      protectedUsd6: s(v.protectedUsd6),
      shortfallUsd6: s(v.shortfallUsd6),
    },
    ...(d.validation.expectedOut !== undefined ? { quote: { in: s(d.validation.amountIn), out: s(d.validation.expectedOut), min: s(d.validation.minOut), impactBps: d.validation.impactBps } } : {}),
  };
}

/** Price reading from a logged decision payload (for the guard's reference and recovery streak). */
export function readingFromPayload(payload: Record<string, unknown>): PastReading | null {
  const p = payload.price as { ok?: unknown; e8?: unknown; round?: unknown; code?: unknown } | undefined;
  if (!p || typeof p.e8 !== "string" || typeof p.round !== "string") return null;
  try {
    return { ok: p.ok === true, priceE8: BigInt(p.e8), roundId: BigInt(p.round), ...(typeof p.code === "string" ? { code: p.code } : {}) };
  } catch {
    return null;
  }
}

/**
 * Make an HCS envelope fit one chunk (<= 1 KB) by dropping optional detail in a fixed order: the LLM error text,
 * the note, the quote, the observed burn. Never drops the decision itself (status, action, amount, price, runway).
 * `size` returns the encoded size; the envelope is returned unchanged when it already fits.
 */
export function fitPayload<T extends { payload: Record<string, unknown> }>(env: T, size: (e: T) => number, limit = 1024): T {
  let e = env;
  const drops: ((p: Record<string, unknown>) => Record<string, unknown>)[] = [
    (p) => (typeof p.llmError === "string" ? { ...p, llmError: p.llmError.slice(0, 40) } : p),
    (p) => (typeof p.note === "string" ? { ...p, note: p.note.slice(0, 40) } : p),
    (p) => {
      const { llmError: _a, ...rest } = p;
      return rest;
    },
    (p) => {
      const { quote: _q, ...rest } = p;
      return rest;
    },
    (p) => {
      const { note: _n, ...rest } = p;
      return rest;
    },
    (p) => (p.runway && typeof p.runway === "object" ? { ...p, runway: { ...(p.runway as Record<string, unknown>), observedUsd6: undefined } } : p),
  ];
  for (const drop of drops) {
    if (size(e) <= limit) return e;
    e = { ...e, payload: drop(e.payload) };
  }
  return e;
}
