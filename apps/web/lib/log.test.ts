import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePage, FILTERS, summarize, type RawMessage } from "./log";

const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64");
const env = (type: string, payload: Record<string, unknown>) => ({ schema: "runway.hcs/1", type, id: `${type}-1`, ts: "2026-12-05T00:00:00Z", agent: "0.0.1", payload });
const decode = (s: string) => {
  try {
    const j = JSON.parse(Buffer.from(s, "base64").toString("utf8"));
    return j?.schema === "runway.hcs/1" ? (j as ReturnType<typeof env>) : null;
  } catch {
    return null;
  }
};
const msg = (seq: number, body: unknown): RawMessage => ({ sequence_number: seq, consensus_timestamp: `17964${seq}.000000001`, message: b64(body) });

test("log page: newest first, malformed messages skipped and counted, next page cursor", () => {
  const raw = [
    msg(10, env("decision", { status: "execute", action: "hold", source: "baseline", runway: { mm: "4", stressBps: 3000 } })),
    msg(11, "not json at all"),
    msg(12, { schema: "someone-else/1", type: "decision" }),
    msg(13, env("purchase-receipt", { product: "hbar-news", seller: "runway-seller.onrender.com", amountTinybar: "5000000", tx: "0.0.7162784@1796400000.000000003", extraction: "ok" })),
  ];
  const p = decodePage(raw, decode, null, 4);
  assert.deepEqual(p.entries.map((e) => e.sequence), [13, 10]);
  assert.equal(p.skipped, 2);
  assert.equal(p.nextBefore, 10, "full page: older messages may exist before seq 10");
  assert.deepEqual(p.entries[0]!.refs, [{ kind: "transaction", id: "0.0.7162784@1796400000.000000003" }]);
  assert.equal(decodePage(raw.slice(0, 2), decode, null, 4).nextBefore, null, "short page: no older page");
});

test("log filters and summaries", () => {
  const raw = [msg(1, env("decision", { status: "execute", action: "hold", source: "llm", runway: { mm: "12345", stressBps: 5000 } })), msg(2, env("purchase-skipped", { product: "hbar-volatility", code: "FRESH" }))];
  const p = decodePage(raw, decode, FILTERS.purchases, 50);
  assert.deepEqual(p.entries.map((e) => e.type), ["purchase-skipped"]);
  assert.match(summarize("decision", { status: "execute", action: "hold", source: "llm", runway: { mm: "12345", stressBps: 5000 } }), /execute: hold · by llm · runway 12\.345 mo · stress −50%/);
  assert.match(p.entries[0]!.summary, /hbar-volatility · FRESH/);
});
