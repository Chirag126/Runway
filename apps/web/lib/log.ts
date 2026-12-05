// Decision log and data marketplace (pure; unit-tested). One page of an HCS topic, newest first: every message is
// decoded against the runway.hcs/1 schema, anything malformed (not JSON, wrong schema, foreign writer) is skipped and
// counted, never shown as if it were Runway's.
export interface RawMessage {
  sequence_number: number;
  consensus_timestamp: string;
  /** base64 */
  message: string;
}

export interface LogEntry {
  sequence: number;
  consensusTimestamp: string;
  type: string;
  id: string;
  ts: string;
  agent: string;
  summary: string;
  /** EVM tx hash / Hedera tx id / schedule / contract references in the payload */
  refs: { kind: "transaction" | "schedule" | "contract"; id: string }[];
  payload: Record<string, unknown>;
}

export const FILTERS = {
  all: null,
  decisions: ["decision"],
  purchases: ["purchase-intent", "purchase-receipt", "purchase-skipped"],
  swaps: ["swap-intent", "swap-executed", "swap-scheduled", "swap-refused"],
  dca: ["dca-intent", "dca-executed", "dca-skipped"],
  plans: ["plan-deployed", "plan-activated", "plan-superseded", "plan-executed", "heartbeat-sent", "heartbeat-withheld", "plan-rearmed"],
} as const;
export type Filter = keyof typeof FILTERS;

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? String(v) : null);
const months = (mm: unknown) => {
  const v = str(mm);
  return v && /^-?\d+$/.test(v) ? `${(Number(v) / 1000).toFixed(3)} mo` : null;
};
const hbar = (t: unknown) => {
  const v = str(t);
  return v && /^\d+$/.test(v) ? `${(Number(v) / 1e8).toFixed(2)} HBAR` : null;
};
const usd = (u: unknown) => {
  const v = str(u);
  return v && /^\d+$/.test(v) ? `$${(Number(v) / 1e6).toFixed(4)}` : null;
};

export function summarize(type: string, p: Record<string, unknown>): string {
  const parts: (string | null)[] = [];
  if (type === "decision") {
    const r = (p.runway ?? {}) as Record<string, unknown>;
    parts.push(`${str(p.status) ?? "?"}: ${str(p.action) ?? "?"}`, usd(p.amountUsd6) && p.action !== "hold" ? usd(p.amountUsd6) : null, `by ${str(p.source) ?? "?"}`, `runway ${months(r.mm) ?? "?"}`, r.stressBps ? `stress −${Number(r.stressBps) / 100}%` : null);
    if (p.llmError) parts.push(`llm: ${String(p.llmError).slice(0, 60)}`);
    if (Array.isArray(p.rejected) && p.rejected.length) parts.push(`rejected ${p.rejected.length}`);
  } else if (type.startsWith("purchase-")) {
    parts.push(str(p.product) ?? "hbar-volatility", str(p.seller), hbar(p.amountTinybar), p.code ? String(p.code) : null, p.extraction ? `extraction ${String(p.extraction).slice(0, 40)}` : null, p.injectionStripped === true ? "injection stripped" : null, p.reason ? String(p.reason).slice(0, 80) : null);
  } else if (type.startsWith("swap-") || type.startsWith("dca-")) {
    parts.push(str(p.path) ?? str(p.direction), hbar(p.amountTinybar) ?? (p.direction === "buy-hbar" ? usd(p.amount) : hbar(p.amount)), usd(p.outUsd6) ? `got ${usd(p.outUsd6)}` : null, p.code ? String(p.code) : null, p.user ? `user ${String(p.user).slice(0, 10)}…` : null, p.reason ? String(p.reason).slice(0, 80) : p.why ? String(p.why).slice(0, 80) : null);
  } else {
    parts.push(str(p.planId), p.version !== undefined ? `v${str(p.version)}` : null, p.personal === true ? "personal plan" : null, p.reason ? String(p.reason).slice(0, 80) : null);
  }
  return parts.filter(Boolean).join(" · ");
}

export function refsOf(p: Record<string, unknown>): LogEntry["refs"] {
  const refs: LogEntry["refs"] = [];
  const tx = str(p.tx);
  if (tx && (/^0x[0-9a-fA-F]{64}$/.test(tx) || /^\d+\.\d+\.\d+@\d+\.\d+$/.test(tx))) refs.push({ kind: "transaction", id: tx });
  const sched = str(p.scheduleId);
  if (sched && /^\d+\.\d+\.\d+$/.test(sched)) refs.push({ kind: "schedule", id: sched });
  for (const k of ["planId", "oldPlanId", "newPlanId"]) {
    const v = str(p[k]);
    if (v && /^\d+\.\d+\.\d+$/.test(v)) refs.push({ kind: "contract", id: v });
  }
  return refs;
}

/**
 * Decode one page (newest first). `decode` returns null for anything that is not a valid runway.hcs/1 envelope;
 * those are skipped and counted. `nextBefore` is the sequence number to request the next (older) page with.
 */
export function decodePage<E extends { type: string; id: string; ts: string; agent: string; payload: Record<string, unknown> }>(
  raw: readonly RawMessage[],
  decode: (b64: string) => E | null,
  types: readonly string[] | null,
  pageSize: number,
): { entries: LogEntry[]; skipped: number; nextBefore: number | null } {
  const sorted = [...raw].sort((a, b) => b.sequence_number - a.sequence_number);
  const entries: LogEntry[] = [];
  let skipped = 0;
  for (const m of sorted) {
    const e = decode(m.message);
    if (!e) {
      skipped++;
      continue;
    }
    if (types && !types.includes(e.type)) continue;
    entries.push({ sequence: m.sequence_number, consensusTimestamp: m.consensus_timestamp, type: e.type, id: e.id, ts: e.ts, agent: e.agent, summary: summarize(e.type, e.payload), refs: refsOf(e.payload), payload: e.payload });
  }
  const last = sorted.at(-1)?.sequence_number ?? null;
  return { entries, skipped, nextBefore: raw.length >= pageSize && last !== null && last > 1 ? last : null };
}
