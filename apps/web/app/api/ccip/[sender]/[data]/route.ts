// CCIP-Read gateway (EIP-3668) for live.<ENS_NAME>, inside runway-web. RunwayOffchainResolver's OffchainLookup
// points here: GET /api/ccip/{sender}/{data}.json (and POST {sender, data}). The runway is recomputed from Hedera +
// the ENS policy (liveRunway, the agent's own function), so it stays correct while the agent is down; the agent's
// /health (AGENT_HEALTH_URL) only adds its status line. Answers are signed with GATEWAY_SIGNER_PRIVATE_KEY, whose
// address the board Safe set as the resolver's signer; the resolver rejects anything unsigned, signed by another
// key, or expired (5 min).
import { gatewayAnswer, liveRecords, type AgentHealth, type ChainRunway, type Hex } from "@runway/ens";
import { errorText } from "@/lib/result";
import { getPolicy } from "@/lib/server/data";
import { gatewayRunway } from "@/lib/server/live";
import { privateKeyToAccount } from "viem/accounts";
import { webConfig } from "@/lib/server/config";

export const dynamic = "force-dynamic";
const TTL_SEC = 300;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" };

// /health is cached 20 s. A failed fetch (Render free tier: a cold start can take ~30-50 s) keeps the last good
// answer for up to 10 min before the gateway reports "agent unreachable", so one slow wake-up is not an outage.
const STALE_OK_MS = 10 * 60_000;
let cache: { at: number; health: AgentHealth | null } | null = null;
let lastGood: { at: number; health: AgentHealth } | null = null;
async function agentHealth(url: string): Promise<AgentHealth | null> {
  const now = Date.now();
  if (cache && now - cache.at < 20_000) return cache.health;
  let health: AgentHealth | null = null;
  try {
    const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (r.ok) health = (await r.json()) as AgentHealth;
  } catch {
    health = null;
  }
  if (health) lastGood = { at: now, health };
  else if (lastGood && now - lastGood.at < STALE_OK_MS) health = lastGood.health;
  cache = { at: now, health };
  return health;
}

async function answer(sender: string, data: string): Promise<Response> {
  const c = webConfig();
  const resolver = c.deployment?.ens?.offchainResolver;
  const key = process.env.GATEWAY_SIGNER_PRIVATE_KEY;
  const healthUrl = process.env.AGENT_HEALTH_URL;
  if (!resolver || !key || !healthUrl) {
    return Response.json({ message: "gateway not configured (offchain resolver, GATEWAY_SIGNER_PRIVATE_KEY, AGENT_HEALTH_URL)" }, { status: 503, headers: CORS });
  }
  const account = privateKeyToAccount(`0x${key.replace(/^0x/, "")}` as Hex);
  let chain: ChainRunway | null = null;
  let chainError = "chain read failed";
  try {
    const p = await getPolicy();
    if (p.state !== "ok") throw new Error(p.state === "empty" ? p.reason : p.error);
    const r = await gatewayRunway(p.data.policy, p.data.hash);
    const v = r.live.view;
    chain = { runwayMilliMonths: v.runwayMilliMonths, stressedMilliMonths: v.stressedRunwayMilliMonths, targetMilliMonths: v.targetMilliMonths, inputs: r.inputs, asOfSec: r.live.nowSec };
  } catch (e) {
    chainError = errorText(e);
  }
  const a = await gatewayAnswer({
    sender,
    callData: data.replace(/\.json$/, ""),
    resolver: resolver.address,
    liveName: resolver.name,
    records: liveRecords(chain, await agentHealth(healthUrl), healthUrl, chainError),
    nowSec: Math.floor(Date.now() / 1000),
    ttlSec: TTL_SEC,
    sign: (hash) => account.sign({ hash }),
  });
  return Response.json(a.body, { status: a.status, headers: { ...CORS, "cache-control": "no-store" } });
}

export async function GET(_req: Request, ctx: { params: Promise<{ sender: string; data: string }> }) {
  const { sender, data } = await ctx.params;
  return answer(sender, data);
}

export async function POST(req: Request) {
  const b = (await req.json().catch(() => null)) as { sender?: string; data?: string } | null;
  if (!b?.sender || !b.data) return Response.json({ message: "expected {sender, data}" }, { status: 400, headers: CORS });
  return answer(b.sender, b.data);
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
