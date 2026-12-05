// Stateless rebuild: the agent keeps nothing on disk. On every start it reads its own HCS audit log back from
// the mirror and derives what it has already done. Replaying the same log (or a log with duplicates) yields
// the same state.
import type { HcsEnvelope } from "@runway/hedera";
import { readingFromPayload } from "./engine/cycle.js";
import type { PastReading } from "./engine/price.js";
import type { Receipt } from "./data/budget.js";
import type { NewsSignal } from "./data/news.js";
import type { SellerReceipt } from "./data/sellers.js";
import type { VolSignal } from "./data/signal.js";

export interface AgentState {
  /** Every idempotency key already written to HCS by this agent. */
  done: Set<string>;
  /** Highest heartbeat bucket logged per plan. */
  lastHeartbeatBucket: Map<string, number>;
  /** Highest topic sequence read per topic (to read only new messages next time). */
  cursor: Map<string, number>;
  messages: number;
  /** Price readings from this agent's logged decisions, oldest first (last 10): the oracle guard's memory. */
  readings: PastReading[];
  /** purchase-receipts (data budget accounting) */
  receipts: Receipt[];
  /** newest purchased signal (numbers only, as logged) */
  latestSignal: VolSignal | null;
  /** newest purchased news numbers (news category) */
  latestNews: NewsSignal | null;
  /** per-seller outcomes, for seller scores */
  sellerReceipts: SellerReceipt[];
  /** board-approval schedules this agent created (swap-scheduled), so a new one is not stacked on an open one */
  openSchedules: { scheduleId: string; notAfter: number }[];
}

export function emptyState(): AgentState {
  return { done: new Set(), lastHeartbeatBucket: new Map(), cursor: new Map(), messages: 0, readings: [], receipts: [], latestSignal: null, latestNews: null, sellerReceipts: [], openSchedules: [] };
}

export interface LoggedMessage {
  topicId: string;
  sequence: number;
  envelope: HcsEnvelope;
}

/** Fold messages into state. Idempotent: applying a message twice changes nothing. Only this agent's messages count. */
export function applyMessages(s: AgentState, msgs: LoggedMessage[], agentId: string): AgentState {
  for (const m of msgs) {
    const prev = s.cursor.get(m.topicId) ?? 0;
    if (m.sequence > prev) s.cursor.set(m.topicId, m.sequence);
    if (m.envelope.agent !== agentId) continue;
    if (s.done.has(m.envelope.id)) continue;
    s.done.add(m.envelope.id);
    s.messages++;
    if (m.envelope.type === "heartbeat-sent") {
      const p = m.envelope.payload as { planId?: unknown; bucket?: unknown };
      if (typeof p.planId === "string" && typeof p.bucket === "number") {
        s.lastHeartbeatBucket.set(p.planId, Math.max(s.lastHeartbeatBucket.get(p.planId) ?? -1, p.bucket));
      }
    }
    if (m.envelope.type === "decision") addReading(s, m.envelope.payload);
    if (m.envelope.type === "purchase-receipt") addReceipt(s, m.envelope.payload);
    if (m.envelope.type === "swap-scheduled") {
      const p = m.envelope.payload as { scheduleId?: unknown; notAfter?: unknown };
      if (typeof p.scheduleId === "string" && typeof p.notAfter === "number") s.openSchedules.push({ scheduleId: p.scheduleId, notAfter: p.notAfter });
    }
  }
  return s;
}

export function rebuild(msgs: LoggedMessage[], agentId: string): AgentState {
  return applyMessages(emptyState(), msgs, agentId);
}

/** Record a decision's price reading (also called right after this process logs one). */
export function addReading(s: AgentState, payload: Record<string, unknown>): void {
  const r = readingFromPayload(payload);
  if (!r) return;
  s.readings.push(r);
  if (s.readings.length > 10) s.readings.splice(0, s.readings.length - 10);
}

/**
 * Record a purchase-receipt: its USD cost for the budget, its (already validated) numbers, and the seller's outcome.
 * Phase-15 receipts have no `product` field: they are volatility purchases.
 */
export function addReceipt(s: AgentState, payload: Record<string, unknown>): void {
  const p = payload as { at?: unknown; amountUsd6?: unknown; signal?: unknown; news?: unknown; product?: unknown; seller?: unknown; extraction?: unknown; injectionStripped?: unknown; latencyMs?: unknown };
  if (typeof p.at === "number" && typeof p.amountUsd6 === "string" && /^\d+$/.test(p.amountUsd6)) s.receipts.push({ at: p.at, amountUsd6: BigInt(p.amountUsd6) });
  const sig = p.signal as VolSignal | undefined;
  if (sig && typeof sig.asOf === "number" && typeof sig.dailyVolBps === "number" && typeof sig.validForSec === "number") {
    if (!s.latestSignal || sig.asOf >= s.latestSignal.asOf) s.latestSignal = sig;
  }
  const news = p.news as NewsSignal | undefined;
  if (news && typeof news.asOf === "number" && typeof news.riskBps === "number" && typeof news.validForSec === "number") {
    if (!s.latestNews || news.asOf >= s.latestNews.asOf) s.latestNews = news;
  }
  if (typeof p.seller === "string" && typeof p.at === "number") {
    s.sellerReceipts.push({
      seller: p.seller,
      product: typeof p.product === "string" ? p.product : "hbar-volatility",
      at: p.at,
      ok: p.extraction === "ok",
      injection: p.injectionStripped === true,
      value: sig && typeof sig.dailyVolBps === "number" ? sig.dailyVolBps : null,
      latencyMs: typeof p.latencyMs === "number" ? p.latencyMs : null,
    });
  }
}
