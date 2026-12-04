// The CCIP-Read gateway's answer (pure; the runway-web route reads the chains, fetches /health and signs). It serves
// one name, live.<root>:
//   text "runway"           "<months> months": the treasury's runway, recomputed from Hedera + ENS on every request
//                           with liveRunway() from @runway/core (the agent's own engine), so it stays correct
//                           while the agent is down
//   text "runway.stressed"  runway under the -30% HBAR scenario
//   text "runway.target"    the ENS policy target
//   text "runway.inputs"    the inputs the figure was computed from (balances, feed price and round, burn, reserve)
//   text "runway.asof"      when it was computed (ISO)
//   text "runway.status"    the agent's status line from /health, or "agent unreachable"
//   text "runway.updated"   the agent's last decision or tick (ISO; empty when unreachable)
//   text "url" / "description"
//   addr(60)/addr           the agent's address is NOT served (that lives on agent.<root>); empty answers
// Every answer is signed for (resolver address, request, expiry) and expires after `ttlSec`.
import { formatMonths } from "@runway/core";
import { type Hex } from "./abi.js";
import { decodeInner, decodeResolveCall, dnsDecode, encodeBytesResult, encodeResponse, encodeTextResult, signatureHash } from "./ccip.js";

export interface AgentHealth {
  status?: string;
  lastTick?: { at?: string; status?: string } | null;
  decision?: { at?: string } | null;
}

/** The chain-computed runway (from liveRunway) the gateway serves; null when the chains could not be read. */
export interface ChainRunway {
  runwayMilliMonths: bigint | null;
  stressedMilliMonths: bigint | null;
  targetMilliMonths: bigint;
  inputs: string;
  asOfSec: number;
}

export function liveRecords(chain: ChainRunway | null, h: AgentHealth | null, healthUrl: string, chainError = "chain read failed"): Record<string, string> {
  return {
    runway: chain ? formatMonths(chain.runwayMilliMonths) : `unavailable: ${chainError}`,
    "runway.stressed": chain ? formatMonths(chain.stressedMilliMonths) : "unavailable",
    "runway.target": chain ? formatMonths(chain.targetMilliMonths) : "unavailable",
    "runway.inputs": chain?.inputs ?? "",
    "runway.asof": chain ? new Date(chain.asOfSec * 1000).toISOString() : "",
    "runway.status": h?.lastTick?.status ?? (h ? "no tick yet" : "agent unreachable (runway is computed from the chains)"),
    "runway.updated": h?.decision?.at ?? h?.lastTick?.at ?? "",
    url: healthUrl,
    description: "Live treasury runway, recomputed from Hedera + ENS on each request, served by CCIP-Read and signed by the Runway gateway. UNAUDITED.",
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
