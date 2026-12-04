import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { namehash } from "@runway/core";
import { toBytes, toHex, type Hex } from "./abi.js";
import { addressOfPrivateKey, decodeInner, decodeResolveCall, decodeResponse, dnsDecode, encodeResponse, recoverAddress, signatureHash, verifyResponse, N } from "./ccip.js";
import { signHashForTests } from "./ccip-test-signer.js";
import { buildVector, textRequest, VECTOR_KEY } from "./ccip-vector.js";
import { evmAddressOfPublicKey } from "./secp256k1.js";

const V = buildVector();

test("secp256k1: key 1 is the well-known address; public keys agree with Node's own secp256k1", () => {
  assert.equal(addressOfPrivateKey(`0x${"00".repeat(31)}01`), "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  for (let i = 0; i < 5; i++) {
    const k = randomBytes(32);
    const ecdh = createECDH("secp256k1");
    ecdh.setPrivateKey(k);
    assert.equal(addressOfPrivateKey(toHex(k)), evmAddressOfPublicKey(ecdh.getPublicKey("hex", "compressed")).toLowerCase());
  }
});

test("the committed vector is exactly what the code produces (contracts/test replays it on-chain)", () => {
  const file = JSON.parse(readFileSync(new URL("../test-vectors/ccip.json", import.meta.url), "utf8"));
  assert.deepEqual(file, JSON.parse(JSON.stringify(V)));
});

test("signature verify: a signed gateway answer recovers to the signer and the resolver accepts it", () => {
  assert.equal(recoverAddress(V.hash, toBytes(V.sig)), V.signer);
  const r = verifyResponse({ target: V.target, request: V.request, response: V.response, signer: V.signer, nowSec: V.now });
  assert.ok(r.ok);
  assert.equal(toHex(r.result), V.result);
  for (let i = 0; i < 5; i++) {
    const h = toHex(randomBytes(32));
    assert.equal(recoverAddress(h, toBytes(signHashForTests(h, VECTOR_KEY))), V.signer);
  }
});

test("expired response, wrong signer, tampered result, other resolver and malformed signatures are refused", () => {
  const base = { target: V.target, request: V.request, signer: V.signer, nowSec: V.now };
  const exp = verifyResponse({ ...base, response: V.expiredResponse });
  assert.ok(!exp.ok && exp.code === "EXPIRED");
  const wrong = verifyResponse({ ...base, response: V.wrongSignerResponse });
  assert.ok(!wrong.ok && wrong.code === "WRONG_SIGNER" && wrong.detail.includes(V.wrongSigner));
  const d = decodeResponse(V.response);
  const tampered = encodeResponse(new TextEncoder().encode("999 months"), d.expires, toHex(d.sig));
  assert.ok(!verifyResponse({ ...base, response: tampered }).ok, "a changed answer no longer matches the signature");
  assert.ok(!verifyResponse({ ...base, target: "0x00000000000000000000000000000000c0ffee02", response: V.response }).ok, "bound to one resolver");
  assert.ok(!verifyResponse({ ...base, request: textRequest(V.name, "url"), response: V.response }).ok, "bound to one question");
  const short = encodeResponse(d.result, d.expires, toHex(d.sig.slice(0, 64)));
  const bad = verifyResponse({ ...base, response: short });
  assert.ok(!bad.ok && bad.code === "BAD_SIGNATURE");
  const s = BigInt(toHex(d.sig.slice(32, 64)));
  const high = new Uint8Array(d.sig);
  high.set(toBytes(`0x${(N - s).toString(16).padStart(64, "0")}`), 32);
  high[64] = high[64] === 27 ? 28 : 27;
  assert.equal(recoverAddress(V.hash, high), null, "high-s (malleable) signatures are refused, as on-chain");
});

test("gateway request decoding: resolve(name, text(node, key))", () => {
  const { name, data } = decodeResolveCall(V.request as Hex);
  assert.equal(dnsDecode(name), "live.runwayagent.eth");
  const inner = decodeInner(data);
  assert.deepEqual(inner, { kind: "text", node: namehash("live.runwayagent.eth"), key: "runway" });
  assert.equal(signatureHash(V.target, BigInt(V.expires), V.request, toBytes(V.result)), V.hash);
});

test("gateway: answers live.<name> text records from the agent's /health, signed so the resolver accepts them", async () => {
  const { gatewayAnswer, liveRecords } = await import("./ccip-gateway.js");
  const health = { status: "ok", lastTick: { at: "2026-12-04T15:00:59Z", status: "ok: healthy, heartbeating; plan 0.0.11729685 active" }, decision: { at: "2026-12-04T15:00:22Z", runway: { milliMonths: "12", stressedMilliMonths: "8", targetMilliMonths: "12000" } } };
  const records = liveRecords(health, "https://runway-agent.example/health");
  assert.equal(records.runway, "0.012 months");
  assert.equal(records["runway.target"], "12.000 months");
  const base = { sender: V.target, callData: V.request, resolver: V.target, liveName: "live.runwayagent.eth", records, nowSec: V.now, ttlSec: 300, sign: async (h: Hex) => signHashForTests(h, VECTOR_KEY) };
  const a = await gatewayAnswer(base);
  assert.equal(a.status, 200);
  const v = verifyResponse({ target: V.target, request: V.request, response: (a.body as { data: Hex }).data, signer: V.signer, nowSec: V.now });
  assert.ok(v.ok);
  const { abiEncode } = await import("./ccip.js");
  assert.equal(toHex(v.result), toHex(abiEncode([{ t: "bytes", v: new TextEncoder().encode("0.012 months") }])));
  // the answer expires: the same response is refused after ttl
  assert.ok(!verifyResponse({ target: V.target, request: V.request, response: (a.body as { data: Hex }).data, signer: V.signer, nowSec: V.now + 301 }).ok);
  // other resolvers / names / garbage are refused without signing
  assert.equal((await gatewayAnswer({ ...base, sender: "0x00000000000000000000000000000000c0ffee02" })).status, 404);
  assert.equal((await gatewayAnswer({ ...base, callData: textRequest("agent.runwayagent.eth", "runway") })).status, 404);
  assert.equal((await gatewayAnswer({ ...base, callData: "0xzz" })).status, 400);
  assert.equal(liveRecords(null, "u").runway, "agent unreachable");
});
