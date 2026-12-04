// Test-only secp256k1 signer for CCIP-Read vectors (Node only; never imported by the web app or the package
// index). Deterministic nonce from HMAC-SHA256(key, hash || counter). The gateway itself signs with viem.
import { createHmac } from "node:crypto";
import { toBytes, toHex, type Hex } from "./abi.js";
import { big, cat, G, inv, mod, mul, N, u256 } from "./ccip.js";

export function signHashForTests(hash: Hex, privKey: Hex): Hex {
  const d = big(toBytes(privKey));
  const e = big(toBytes(hash));
  for (let ctr = 0; ; ctr++) {
    const k = mod(big(createHmac("sha256", toBytes(privKey)).update(toBytes(hash)).update(Uint8Array.of(ctr)).digest()), N);
    if (k === 0n) continue;
    const R = mul(k, G)!;
    const r = mod(R.x, N);
    if (r === 0n) continue;
    let s = mod(inv(k, N) * (e + r * d), N);
    let recid = Number(R.y & 1n) | (R.x >= N ? 2 : 0);
    if (s > N / 2n) {
      s = N - s;
      recid ^= 1;
    }
    if (s === 0n || recid > 1) continue;
    return toHex(cat(u256(r), u256(s), Uint8Array.of(27 + recid)));
  }
}

