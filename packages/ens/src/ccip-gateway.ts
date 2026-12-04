// The CCIP-Read gateway's answer (pure; the runway-web route only fetches /health and signs). It serves one name,
// live.<root>, from the agent's live /health JSON:
//   text "runway"           "<months> months" (treasury runway, from the agent's last decision)
//   text "runway.stressed"  runway under the decision's stress scenario
//   text "runway.target"    the ENS policy target
//   text "runway.status"    the agent's status line (heartbeating / withheld + reasons)
//   text "runway.updated"   when the agent decided (ISO)
//   text "url" / "description"
//   addr(60)/addr           the agent's address is NOT served (that lives on agent.<root>); empty answers
// Every answer is signed for (resolver address, request, expiry) and expires after `ttlSec`.
import { type Hex } from "./abi.js";
import { decodeInner, decodeResolveCall, dnsDecode, encodeBytesResult, encodeResponse, encodeTextResult, signatureHash } from "./ccip.js";

export interface AgentHealth {
  status?: string;
  lastTick?: { at?: string; status?: string } | null;
  decision?: {
    at?: string;
    runway?: { milliMonths?: string | null; stressedMilliMonths?: string | null; targetMilliMonths?: string | null };
  } | null;
}

const months = (mm: string | null | undefined) => (mm && /^\d+$/.test(mm) ? `${(Number(mm) / 1000).toFixed(3)} months` : "unknown");

export function liveRecords(h: AgentHealth | null, healthUrl: string): Record<string, string> {
  const r = h?.decision?.runway;
  return {
    runway: h ? months(r?.milliMonths) : "agent unreachable",
    "runway.stressed": h ? months(r?.stressedMilliMonths) : "agent unreachable",
    "runway.target": h ? months(r?.targetMilliMonths) : "unknown",
    "runway.status": h?.lastTick?.status ?? (h ? "no tick yet" : "agent unreachable"),
    "runway.updated": h?.decision?.at ?? h?.lastTick?.at ?? "",
    url: healthUrl,
    description: "Live treasury runway from the Runway agent, served by CCIP-Read and signed by the Runway gateway. UNAUDITED.",
  };
}

export type GatewayAnswer = { status: 200; body: { data: Hex } } | { status: 400 | 404; body: { message: string } };

export async function gatewayAnswer(o: {
  sender: string;
  callData: string;
  resolver: string;
  liveName: string;
  records: Record<string, string>;
  nowSec: number;
  ttlSec: number;
  sign: (hash: Hex) => Promise<Hex>;
}): Promise<GatewayAnswer> {
  if (o.sender.toLowerCase() !== o.resolver.toLowerCase()) return { status: 404, body: { message: `unknown resolver ${o.sender}` } };
  if (!/^0x[0-9a-fA-F]*$/.test(o.callData)) return { status: 400, body: { message: "callData must be hex" } };
  let name: string;
  let inner;
  try {
    const d = decodeResolveCall(o.callData as Hex);
    name = dnsDecode(d.name);
    inner = decodeInner(d.data);
  } catch (e) {
    return { status: 400, body: { message: `bad request: ${e instanceof Error ? e.message : String(e)}` } };
  }
  if (name !== o.liveName) return { status: 404, body: { message: `${name} is not served here (only ${o.liveName})` } };
  const result =
    inner.kind === "text" ? encodeTextResult(o.records[inner.key] ?? "") : inner.kind === "addr-coin" ? encodeBytesResult(new Uint8Array()) : inner.kind === "addr" ? new Uint8Array(32) : encodeBytesResult(new Uint8Array());
  const expires = BigInt(o.nowSec + o.ttlSec);
  const sig = await o.sign(signatureHash(o.resolver as Hex, expires, o.callData as Hex, result));
  return { status: 200, body: { data: encodeResponse(result, expires, sig) } };
}
