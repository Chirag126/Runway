// CCIP-Read (EIP-3668 / ENSIP-10) for live.<name>: the gateway answers resolve(name, data) off-chain and signs the
// answer; RunwayOffchainResolver.resolveWithProof verifies it on-chain. Same scheme as ENS's reference offchain
// resolver (SignatureVerifier):
//   hash     = keccak256(0x1900 || resolver address || uint64 expires || keccak256(request) || keccak256(result))
//   response = abi.encode(bytes result, uint64 expires, bytes signature)      signature = r || s || v (65 bytes)
// `request` is the callData the resolver put in OffchainLookup (resolve(name, data) calldata); binding the resolver
// address and the request means a signature cannot be replayed for another resolver or another question.
// This module is pure (no network, no private-key storage). `verifyResponse` mirrors the contract's checks so the
// gateway and tests reject exactly what the chain would: bad signature, wrong signer, expired.
import { keccak256 } from "@runway/core";
import { strip, toBytes, toHex, type Hex } from "./abi.js";

export const SELECTORS = {
  resolve: "0x9061b923", // resolve(bytes,bytes)
  resolveWithProof: "0xf4d4d2f8", // resolveWithProof(bytes,bytes)
  text: "0x59d1d43c", // text(bytes32,string)
  addr: "0x3b3b57de", // addr(bytes32)
  addrCoin: "0xf1cb7e06", // addr(bytes32,uint256)
} as const;

// ---------------------------------------------------------------- minimal ABI (head/tail) helpers
const W = 32;
export const u256 = (v: bigint) => {
  const b = new Uint8Array(W);
  let x = v;
  for (let i = W - 1; i >= 0; i--) {
    b[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return b;
};
const readU = (b: Uint8Array, off: number): bigint => {
  if (off + W > b.length) throw new Error("ABI: out of bounds");
  let x = 0n;
  for (let i = 0; i < W; i++) x = (x << 8n) | BigInt(b[off + i]!);
  return x;
};
export const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const padded = (b: Uint8Array) => cat(u256(BigInt(b.length)), b, new Uint8Array((W - (b.length % W)) % W));

type Arg = { t: "bytes"; v: Uint8Array } | { t: "uint"; v: bigint } | { t: "word"; v: Uint8Array };
/** abi.encode for a tuple of uint / 32-byte words / bytes (strings as their UTF-8 bytes). */
export function abiEncode(args: Arg[]): Uint8Array {
  const heads: Uint8Array[] = [];
  const tails: Uint8Array[] = [];
  let tailOff = args.length * W;
  for (const a of args) {
    if (a.t === "uint") heads.push(u256(a.v));
    else if (a.t === "word") heads.push(cat(new Uint8Array(W - a.v.length), a.v));
    else {
      heads.push(u256(BigInt(tailOff)));
      const t = padded(a.v);
      tails.push(t);
      tailOff += t.length;
    }
  }
  return cat(...heads, ...tails);
}
/** Read a dynamic `bytes`/`string` argument whose head is at slot `i` (offsets relative to `base`). */
function readDyn(b: Uint8Array, i: number, base = 0): Uint8Array {
  const off = Number(readU(b, base + i * W)) + base;
  const len = Number(readU(b, off));
  if (off + W + len > b.length) throw new Error("ABI: bad dynamic length");
  return b.slice(off + W, off + W + len);
}

// ---------------------------------------------------------------- request decoding
/** resolve(bytes name, bytes data) calldata -> the DNS-encoded name and the inner resolver call. */
export function decodeResolveCall(callData: Hex): { name: Uint8Array; data: Uint8Array } {
  const b = toBytes(callData);
  if (toHex(b.slice(0, 4)) !== SELECTORS.resolve) throw new Error("not resolve(bytes,bytes)");
  const args = b.slice(4);
  return { name: readDyn(args, 0), data: readDyn(args, 1) };
}

/** DNS wire format -> dotted name. */
export function dnsDecode(b: Uint8Array): string {
  const labels: string[] = [];
  let i = 0;
  while (i < b.length && b[i] !== 0) {
    const n = b[i]!;
    labels.push(new TextDecoder().decode(b.slice(i + 1, i + 1 + n)));
    i += 1 + n;
  }
  return labels.join(".");
}

export type InnerCall =
  | { kind: "text"; node: Hex; key: string }
  | { kind: "addr"; node: Hex }
  | { kind: "addr-coin"; node: Hex; coinType: bigint }
  | { kind: "other"; selector: Hex };

export function decodeInner(data: Uint8Array): InnerCall {
  const sel = toHex(data.slice(0, 4));
  const a = data.slice(4);
  const node = toHex(a.slice(0, W));
  if (sel === SELECTORS.text) return { kind: "text", node, key: new TextDecoder().decode(readDyn(a, 1)) };
  if (sel === SELECTORS.addr) return { kind: "addr", node };
  if (sel === SELECTORS.addrCoin) return { kind: "addr-coin", node, coinType: readU(a, W) };
  return { kind: "other", selector: sel };
}

/** ABI-encoded return values for the supported calls. */
export const encodeTextResult = (value: string): Uint8Array => abiEncode([{ t: "bytes", v: new TextEncoder().encode(value) }]);
export const encodeAddrResult = (addr: Hex): Uint8Array => abiEncode([{ t: "word", v: toBytes(addr) }]);
export const encodeBytesResult = (v: Uint8Array): Uint8Array => abiEncode([{ t: "bytes", v }]);

// ---------------------------------------------------------------- signing hash + response envelope
export function signatureHash(target: Hex, expires: bigint, request: Hex | Uint8Array, result: Uint8Array): Hex {
  const req = typeof request === "string" ? toBytes(request) : request;
  const exp = new Uint8Array(8);
  let x = expires;
  for (let i = 7; i >= 0; i--) {
    exp[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return keccak256(cat(Uint8Array.of(0x19, 0x00), toBytes(target), exp, toBytes(keccak256(req)), toBytes(keccak256(result)))) as Hex;
}

export function encodeResponse(result: Uint8Array, expires: bigint, sig: Hex): Hex {
  return toHex(abiEncode([{ t: "bytes", v: result }, { t: "uint", v: expires }, { t: "bytes", v: toBytes(sig) }]));
}

export function decodeResponse(response: Hex): { result: Uint8Array; expires: bigint; sig: Uint8Array } {
  const b = toBytes(response);
  return { result: readDyn(b, 0), expires: readU(b, W), sig: readDyn(b, 2) };
}

// ---------------------------------------------------------------- secp256k1 (verification; test-only signing)
const P = 2n ** 256n - 2n ** 32n - 977n;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const G = { x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n };
type Pt = { x: bigint; y: bigint } | null;
export const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
function pow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
export const inv = (a: bigint, m: bigint) => pow(a, m - 2n, m);
function add(a: Pt, b: Pt): Pt {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x && mod(a.y + b.y, P) === 0n) return null;
  const l = a.x === b.x ? mod(3n * a.x * a.x * inv(2n * a.y, P), P) : mod((b.y - a.y) * inv(b.x - a.x, P), P);
  const x = mod(l * l - a.x - b.x, P);
  return { x, y: mod(l * (a.x - x) - a.y, P) };
}
export function mul(k: bigint, p: Pt): Pt {
  let r: Pt = null;
  let q = p;
  while (k > 0n) {
    if (k & 1n) r = add(r, q);
    q = add(q, q);
    k >>= 1n;
  }
  return r;
}
export const big = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).toString("hex") || "0"}`);
const addrOf = (q: { x: bigint; y: bigint }): Hex => {
  const xy = cat(u256(q.x), u256(q.y));
  return `0x${strip(keccak256(xy)).slice(24)}` as Hex;
};

/** ecrecover with the contract's rules: 65 bytes, v in {27, 28} (or {0, 1}), low s. null when invalid. */
export function recoverAddress(hash: Hex, sig: Uint8Array): Hex | null {
  if (sig.length !== 65) return null;
  const r = big(sig.slice(0, 32));
  const s = big(sig.slice(32, 64));
  let v = sig[64]!;
  if (v < 27) v += 27;
  if (v !== 27 && v !== 28) return null;
  if (r === 0n || r >= N || s === 0n || s > N / 2n) return null;
  const y2 = mod(r * r * r + 7n, P);
  let y = pow(y2, (P + 1n) / 4n, P);
  if (mod(y * y, P) !== y2) return null;
  if ((y & 1n) !== BigInt(v - 27)) y = P - y;
  const e = big(toBytes(hash));
  const ri = inv(r, N);
  const q = add(mul(mod(s * ri, N), { x: r, y }), mul(mod(-e * ri, N), G));
  return q ? addrOf(q) : null;
}

/** The address of a private key (pure; used to print the gateway signer and in tests). */
export function addressOfPrivateKey(privKey: Hex): Hex {
  return addrOf(mul(big(toBytes(privKey)), G)!);
}

export type Verify = { ok: true; result: Uint8Array } | { ok: false; code: "EXPIRED" | "BAD_SIGNATURE" | "WRONG_SIGNER"; detail: string };

/** Exactly RunwayOffchainResolver.resolveWithProof's checks. */
export function verifyResponse(o: { target: Hex; request: Hex; response: Hex; signer: Hex; nowSec: number }): Verify {
  const { result, expires, sig } = decodeResponse(o.response);
  if (expires < BigInt(o.nowSec)) return { ok: false, code: "EXPIRED", detail: `expired at ${expires}, now ${o.nowSec}` };
  const who = recoverAddress(signatureHash(o.target, expires, o.request, result), sig);
  if (!who) return { ok: false, code: "BAD_SIGNATURE", detail: "signature does not recover" };
  if (who.toLowerCase() !== o.signer.toLowerCase()) return { ok: false, code: "WRONG_SIGNER", detail: `signed by ${who}, resolver trusts ${o.signer}` };
  return { ok: true, result };
}
