// HCS-14 Universal Agent ID (UAID), AID target (hol.org/docs/libraries/standards-sdk/hcs-14/generation):
//   id     = Base58( SHA-384( JSON with sorted keys of the six canonical fields ) )
//            fields: registry, name, version, protocol, nativeId, skills (numbers, ascending)
//            registry and protocol are lowercased and trimmed, the other strings trimmed
//   params = uid, registry, proto, nativeId, domain   (in that order; uid required, "0" when not applicable)
//   uaid:aid:{id};uid=...;registry=...;proto=...;nativeId=...;domain=...
// nativeId uses CAIP-10 for Hedera/EVM accounts (hedera:testnet:0.0.123).
import { sha384 } from "./hash.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 (Bitcoin alphabet), leading zero bytes as "1". */
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)]! + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export interface AidInput {
  registry: string;
  name: string;
  version: string;
  protocol: string;
  nativeId: string;
  skills: number[];
}

/** The canonical JSON that is hashed (sorted keys, normalised fields). */
export function aidCanonical(a: AidInput): string {
  const n = {
    name: a.name.trim(),
    nativeId: a.nativeId.trim(),
    protocol: a.protocol.trim().toLowerCase(),
    registry: a.registry.trim().toLowerCase(),
    skills: [...a.skills].sort((x, y) => x - y),
    version: a.version.trim(),
  };
  return JSON.stringify(n); // keys above are already in sorted order
}

export function uaidAid(a: AidInput, p: { uid: string; domain?: string }): string {
  const id = base58(sha384(aidCanonical(a)));
  const params = [`uid=${p.uid || "0"}`, `registry=${a.registry.trim().toLowerCase()}`, `proto=${a.protocol.trim().toLowerCase()}`, `nativeId=${a.nativeId.trim()}`, ...(p.domain ? [`domain=${p.domain}`] : [])];
  return `uaid:aid:${id};${params.join(";")}`;
}

/** Runway's own agent identity (stable: changes only if the agent account or the version changes). */
export function runwayAgentUaid(o: { network: "testnet" | "mainnet"; agentId: string; ensName: string; version?: string }): { uaid: string; input: AidInput } {
  const input: AidInput = { registry: "runway", name: "Runway treasury agent", version: o.version ?? "1.0.0", protocol: "erc-8004", nativeId: `hedera:${o.network}:${o.agentId}`, skills: [] };
  return { uaid: uaidAid(input, { uid: o.agentId, domain: o.ensName }), input };
}
