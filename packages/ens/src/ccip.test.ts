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

test("gateway: answers live.<name> with the chain-computed runway, signed so the resolver accepts them", async () => {
  const { gatewayAnswer, liveRecords } = await import("./ccip-gateway.js");
  const health = { status: "ok", lastTick: { at: "2026-12-04T15:00:59Z", status: "ok: healthy, heartbeating; plan 0.0.11729685 active" }, decision: { at: "2026-12-04T15:00:22Z" } };
  const chain = { runwayMilliMonths: 12n, stressedMilliMonths: 8n, targetMilliMonths: 12000n, inputs: "hbar=1;usd6=2", asOfSec: 1796403600 };
  const records = liveRecords(chain, health, "https://runway-agent.example/health");
  assert.equal(records["runway.status"], health.lastTick.status);
  assert.equal(records["runway.inputs"], "hbar=1;usd6=2");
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
  // agent down: the runway is still served (it comes from the chains); only the status says so
  const down = liveRecords(chain, null, "u");
  assert.equal(down.runway, "0.012 months");
  assert.equal(down["runway.stressed"], "0.008 months");
  assert.match(down["runway.status"]!, /agent unreachable/);
  assert.match(liveRecords(null, null, "u", "mirror timeout").runway ?? "", /unavailable: mirror timeout/);
});

test("recomputed runway equals the CCIP value: chain inputs -> liveRunway -> signed answer == local recomputation, agent down", async () => {
  const { formatMonths, liveRunway, parsePolicy, runwayInputs } = await import("@runway/core");
  const { gatewayAnswer, liveRecords } = await import("./ccip-gateway.js");
  const records = JSON.parse(readFileSync(new URL("../../config/ens/policy.testnet.json", import.meta.url), "utf8")) as Record<string, string>;
  const p = parsePolicy(records);
  assert.ok(p.ok);
  const now = Date.parse("2026-12-05T00:00:00Z") / 1000;
  const obs = {
    treasuryId: "0.0.11718021",
    usdcTokenId: "0.0.11728533",
    holdings: { usd6: 5_000_000_000n, tinybar: 10_000_000_000_000n },
    feed: { answerE8: 20_000_000n, roundId: 100n, updatedAt: now - 60 },
    pool: { reserveTinybar: 1_000_000_000_000_000n, reserveUsd6: 2_000_000_000_000n },
    txs: [{ consensus_timestamp: `${now - 86_400}.000000001`, result: "SUCCESS", transfers: [{ account: "0.0.11718021", amount: -300_000_000_000 }], token_transfers: [] }],
    txsComplete: true,
    guard: { maxAgeSec: 172_800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 },
  };
  // the gateway's computation (agent unreachable: health = null)
  const g = liveRunway(p.policy, obs, now);
  const served = liveRecords(
    { runwayMilliMonths: g.view.runwayMilliMonths, stressedMilliMonths: g.view.stressedRunwayMilliMonths, targetMilliMonths: g.view.targetMilliMonths, inputs: runwayInputs(obs, g), asOfSec: now },
    null,
    "u",
  );
  const base = { sender: V.target, resolver: V.target, liveName: "live.runwayagent.eth", records: served, nowSec: V.now, ttlSec: 300, sign: async (h: Hex) => signHashForTests(h, VECTOR_KEY) };
  const read = async (key: string) => {
    const req = textRequest("live.runwayagent.eth", key);
    const a = await gatewayAnswer({ ...base, callData: req });
    const v = verifyResponse({ target: V.target, request: req, response: (a.body as { data: Hex }).data, signer: V.signer, nowSec: V.now });
    assert.ok(v.ok, "the resolver accepts the signed answer");
    // text() returns abi.encode(string)
    const r = v.result;
    const len = Number(BigInt(toHex(r.slice(32, 64))));
    return new TextDecoder().decode(r.slice(64, 64 + len));
  };
  // the profile page's independent recomputation from the same chain state, a few seconds later
  const local = liveRunway(p.policy, obs, now + 5);
  assert.equal(await read("runway"), formatMonths(local.view.runwayMilliMonths));
  assert.equal(await read("runway.inputs"), runwayInputs(obs, local));
  assert.match(await read("runway.status"), /agent unreachable/);
  assert.notEqual(await read("runway"), "unknown");
  // a different chain state gives different inputs (the page labels that "moved", not a mismatch)
  const moved = { ...obs, holdings: { ...obs.holdings, usd6: obs.holdings.usd6 + 1_000_000n } };
  assert.notEqual(runwayInputs(moved, liveRunway(p.policy, moved, now)), runwayInputs(obs, local));
});
