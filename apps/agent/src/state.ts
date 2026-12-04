// Stateless rebuild: the agent keeps nothing on disk. On every start it reads its own HCS audit log back from
// the mirror and derives what it has already done. Replaying the same log (or a log with duplicates) yields
// the same state.
import type { HcsEnvelope } from "@runway/hedera";

export interface AgentState {
  /** Every idempotency key already written to HCS by this agent. */
  done: Set<string>;
  /** Highest heartbeat bucket logged per plan. */
  lastHeartbeatBucket: Map<string, number>;
  /** Highest topic sequence read per topic (to read only new messages next time). */
  cursor: Map<string, number>;
  messages: number;
}

export function emptyState(): AgentState {
  return { done: new Set(), lastHeartbeatBucket: new Map(), cursor: new Map(), messages: 0 };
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
  }
  return s;
}

export function rebuild(msgs: LoggedMessage[], agentId: string): AgentState {
  return applyMessages(emptyState(), msgs, agentId);
}
