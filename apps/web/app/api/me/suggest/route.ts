// "AI suggests a plan": forwards to the Runway agent's POST /plan (which holds the LLM key and the planner), for the
// connected wallet's Hedera account. Read-only; the user deploys the result themselves.
import { errorText } from "@/lib/result";
import { accountOf } from "@/lib/server/wallet";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const b = (await req.json().catch(() => null)) as { evm?: string; protectHbar?: number; custom?: unknown; demo?: boolean } | null;
  if (!b?.evm || !/^0x[0-9a-fA-F]{40}$/.test(b.evm)) return Response.json({ error: "evm address required" }, { status: 400 });
  if (typeof b.protectHbar !== "number" || !(b.protectHbar > 0) || b.protectHbar > 1e9) return Response.json({ error: "protectHbar must be a positive number" }, { status: 400 });
  const health = process.env.AGENT_HEALTH_URL;
  if (!health) return Response.json({ error: "AGENT_HEALTH_URL not set" }, { status: 503 });
  try {
    const acct = await accountOf(b.evm);
    if (!acct) return Response.json({ error: "this wallet is not a Hedera account yet: send it some testnet HBAR first" }, { status: 400 });
    const protectTinybar = BigInt(Math.floor(b.protectHbar * 1e8));
    if (protectTinybar > acct.tinybar) return Response.json({ error: `you hold ${(Number(acct.tinybar) / 1e8).toFixed(2)} HBAR; you cannot protect more than that` }, { status: 400 });
    const r = await fetch(health.replace(/\/health$/, "/plan"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: acct.id, protectTinybar: protectTinybar.toString(), ...(b.custom !== undefined ? { custom: b.custom } : {}), ...(b.demo === true ? { demo: true } : {}) }),
      signal: AbortSignal.timeout(90_000),
    });
    const j = await r.json().catch(() => ({ error: `agent answered HTTP ${r.status}` }));
    return Response.json({ account: acct.id, ...j }, { status: r.status });
  } catch (e) {
    return Response.json({ error: `agent unreachable: ${errorText(e)}` }, { status: 502 });
  }
}
