import assert from "node:assert/strict";
import { test } from "node:test";
import { namehash } from "@runway/core";
import type { KeyNode } from "@runway/hedera";
import {
  accountsKey,
  checkWindow,
  consentDigest,
  consentTypeHash,
  decodeInteropList,
  decodeListing,
  decodeProof,
  domainSeparator,
  domainTypeHash,
  eip155Interop,
  encodeInterop,
  encodeListing,
  encodePaymentPreference,
  encodeProof,
  evmAddressOfPublicKey,
  MAX_PROOF_WINDOW_SEC,
  parsePaymentPreference,
  proofKey,
  signerMatch,
  uncompressedXY,
  verifyConsents,
  type ConsentChecks,
  type Hex,
} from "./index.js";

// ---------------- ENSIP-28 constants (docs.ens.domains/ensip/28 §3) ----------------
test("ENSIP-28 type hashes and domain separators match the spec", () => {
  assert.equal(consentTypeHash(), "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d");
  assert.equal(domainTypeHash(), "0xc2f8787176b8ac6bf7215b4adcc1e069bf4ab82d9ab1df05a57a91d425935b6e");
  assert.equal(domainSeparator(1n), "0xefbd5fd6831eeaf1b039217878898cb25c5afb12a1789321e1e4b870d56bdab0");
  assert.equal(domainSeparator(11155111n), "0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6");
});

test("ENSIP-28 record keys", () => {
  assert.equal(accountsKey(296), "accounts[296]");
  assert.equal(proofKey(296, "0xD8DA6BF26964AF9D7EED9E03E53415D37AA96045"), "accounts[296][0xd8da6bf26964af9d7eed9e03e53415d37aa96045]");
});

// ---------------- ERC-7930 / ENSIP-31 vectors ----------------
test("ERC-7930 examples 1 and 3, and Hedera chain 296", () => {
  assert.equal(eip155Interop(1n, "0xd8da6bf26964af9d7eed9e03e53415d37aa96045"), "0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045");
  assert.equal(encodeInterop({ chainType: 0, chainReference: "0x", address: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045" }), "0x000100000014d8da6bf26964af9d7eed9e03e53415d37aa96045");
  assert.equal(eip155Interop(296n), "0x00010000020128" + "00");
  assert.throws(() => encodeInterop({ chainType: 0, chainReference: "0x", address: "0x" }));
  // Solana chain identifier (example 4) parses (non-eip155, empty address)
  const sol = decodeInteropList("0x000100022045296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef000");
  assert.equal(sol[0]!.chainType, 2);
  assert.equal(sol[0]!.address, "0x");
});

test("ENSIP-31 example record round-trips byte for byte", () => {
  const rec = encodePaymentPreference([
    { chainId: 1n, token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
    { chainId: 8453n, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
    { chainId: 1n, token: null },
  ]);
  assert.equal(rec, "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100");
  assert.equal(parsePaymentPreference(rec)!.length, 3);
  assert.equal(parsePaymentPreference("0x")!.length, 0);
  assert.equal(parsePaymentPreference(rec.slice(0, -2)), null, "truncated record is ignored entirely");
  assert.equal(parsePaymentPreference("0x0002000001011400"), null, "unknown version is ignored");
  assert.throws(() => encodePaymentPreference([{ chainId: 1n, token: null }, { chainId: 1n, token: null }]), /duplicate/);
});

// ---------------- secp256k1 public key -> address (well-known keys 1, 2, 3) ----------------
const G1 = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const G2 = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const G3 = "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const A1 = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const A2 = "0x2b5ad5c4795c026514f8317c7a215e218dccd6cf";
const A3 = "0x6813eb9362372eef6200f3b1dbc3f819671cba69";

test("compressed public keys map to their Ethereum addresses", () => {
  assert.equal(evmAddressOfPublicKey(G1), A1);
  assert.equal(evmAddressOfPublicKey(G2), A2);
  assert.equal(evmAddressOfPublicKey(G3), A3);
  assert.equal(evmAddressOfPublicKey("04" + uncompressedXY(G1)), A1);
  const P = 2n ** 256n - 2n ** 32n - 977n;
  const y02 = BigInt("0x" + uncompressedXY(G1).slice(64));
  const y03 = BigInt("0x" + uncompressedXY("03" + G1.slice(2)).slice(64));
  assert.equal(y02 + y03, P, "03-prefix picks the other root");
});

// ---------------- consent verification with injected checks ----------------
const NODE = namehash("runwayagent.eth") as Hex;
const NOW = 1_800_000_000n;
const EXP = NOW + 180n * 86_400n;
// Fake signatures: "sig:<address>" stands for a signature by <address> over the right digest.
const fakeSig = (acct: string, digest: Hex) => `0x${Buffer.from(`${acct.toLowerCase()}|${digest}`).toString("hex")}` as Hex;
const checks = (codeAccounts: string[] = []): ConsentChecks => ({
  async recover(digest, signature) {
    const [acct, d] = Buffer.from(signature.slice(2), "hex").toString().split("|");
    return d === digest ? (acct as Hex) : ("0x" + "ab".repeat(20)) as Hex;
  },
  async hasCode(a) {
    return codeAccounts.includes(a.toLowerCase());
  },
  async isValid1271() {
    return false;
  },
});
function proofsFor(accts: string[], exp = EXP, chainId = 296n) {
  const p: Record<string, string> = {};
  for (const a of accts) p[a.toLowerCase()] = encodeProof(exp, fakeSig(a, consentDigest(11155111n, { node: NODE, accountChainId: chainId, account: a as Hex, expiresAt: exp })));
  return p;
}
const verify = (listing: string[], proofs: Record<string, string>, extra: Partial<{ now: bigint; checks: ConsentChecks; chain: bigint }> = {}) =>
  verifyConsents({ nameChainId: 11155111n, node: NODE, accountChainId: extra.chain ?? 296n, listing: encodeListing(listing), proofs, nowSec: extra.now ?? NOW, checks: extra.checks ?? checks() });

test("three consents verify (signature round-trip through the record encoding)", async () => {
  const r = await verify([A1, A2, A3], proofsFor([A1, A2, A3]));
  assert.deepEqual(r.map((x) => x.ok), [true, true, true]);
  assert.ok(r.every((x) => x.method === "ecrecover"));
  const back = decodeProof(proofsFor([A1])[A1]!);
  assert.equal(back.expiresAt, EXP);
  assert.deepEqual(decodeListing(encodeListing([A1, A2])), [A1, A2]);
});

test("expired, zero-expiry and over-two-year proofs fail", async () => {
  assert.equal(checkWindow(EXP, EXP), "EXPIRED", "invalid AT expiresAt");
  assert.equal(checkWindow(0n, NOW), "ZERO_EXPIRY");
  assert.equal(checkWindow(NOW + MAX_PROOF_WINDOW_SEC + 1n, NOW), "WINDOW_TOO_LONG");
  assert.equal(checkWindow(NOW + MAX_PROOF_WINDOW_SEC, NOW), null);
  const r = await verify([A1], proofsFor([A1]), { now: EXP + 1n });
  assert.equal(r[0]!.failure, "EXPIRED");
});

test("a proof copied to another chain, a missing proof, or a contract account without ERC-1271 fails", async () => {
  const wrongChain = await verify([A1], proofsFor([A1], EXP, 295n));
  assert.equal(wrongChain[0]!.failure, "BAD_SIGNATURE");
  const missing = await verify([A1, A2], proofsFor([A1]));
  assert.deepEqual(missing.map((x) => x.failure ?? "ok"), ["ok", "MISSING_PROOF"]);
  const code = await verify([A1], proofsFor([A1]), { checks: checks([A1]) });
  assert.equal(code[0]!.failure, "ERC1271_REJECTED");
  const malformed = await verify([A1], { [A1]: "0x1234" });
  assert.equal(malformed[0]!.failure, "MALFORMED_PROOF");
});

// ---------------- board <-> treasury threshold key ----------------
const key = (threshold: number, pubs: string[]): KeyNode => ({ type: "threshold", threshold, keys: pubs.map((hex) => ({ type: "ecdsa_secp256k1", hex })) });

test("signer match: exactly the key members, with the board's threshold", () => {
  assert.equal(signerMatch({ consented: [A1, A2, A3], treasuryKey: key(2, [G1, G2, G3]), expectedThreshold: 2 }).ok, true);
});

test("missing signer -> signer-mismatch", () => {
  const m = signerMatch({ consented: [A1, A2], treasuryKey: key(2, [G1, G2, G3]), expectedThreshold: 2 });
  assert.equal(m.code, "signer-mismatch");
  assert.deepEqual(m.missing, [A3]);
});

test("extra signer -> signer-mismatch", () => {
  const m = signerMatch({ consented: [A1, A2, A3, "0x" + "cd".repeat(20)], treasuryKey: key(2, [G1, G2, G3]), expectedThreshold: 2 });
  assert.equal(m.code, "signer-mismatch");
  assert.deepEqual(m.extra, ["0x" + "cd".repeat(20)]);
});

test("wrong threshold -> signer-mismatch", () => {
  const m = signerMatch({ consented: [A1, A2, A3], treasuryKey: key(1, [G1, G2, G3]), expectedThreshold: 2 });
  assert.equal(m.code, "signer-mismatch");
  assert.match(m.reason, /wrong threshold: treasury key is 1-of-3, board requires 2/);
  assert.equal(signerMatch({ consented: [A1], treasuryKey: { type: "ecdsa_secp256k1", hex: G1 }, expectedThreshold: 2 }).ok, false);
});
