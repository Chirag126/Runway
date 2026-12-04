// ERC-8004 registration file (registration-v1) for Runway's agent: the agentURI its IdentityRegistry entry points
// to. Built from public deployment records only: the HCS-14 UAID, the Hedera agent account, the ENS name (linked
// back with an ENSIP-25 agent-registration record) and the ERC-8004 registration itself (pnpm agent:id).
import { erc8004AgentRegistry } from "@runway/ens";
import { webConfig } from "@/lib/server/config";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  const c = webConfig();
  const id = c.deployment?.agentIdentity;
  const origin = new URL(req.url).origin;
  const nativeId = id?.uaid.match(/;nativeId=([^;]+)/)?.[1] ?? null;
  const body = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Runway treasury agent",
    description: `AI treasury agent for ${c.ensName}: guarded-price decisions, x402 data purchases, a board-approved crisis plan that runs on Hedera even when the agent is down. UNAUDITED.`,
    image: `${origin}/icon.svg`,
    services: [
      { name: "web", endpoint: `${origin}/n/${c.ensName}` },
      { name: "ENS", endpoint: c.ensName },
      ...(id?.uaid ? [{ name: "DID", endpoint: id.uaid }] : []),
      ...(nativeId ? [{ name: "hedera", endpoint: nativeId }] : []),
    ],
    x402Support: true,
    active: true,
    registrations: id?.erc8004 ? [{ agentId: Number(id.erc8004.agentId), agentRegistry: erc8004AgentRegistry(BigInt(id.erc8004.chainId), id.erc8004.registry) }] : [],
    supportedTrust: ["reputation"],
  };
  return Response.json(body, { headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" } });
}
