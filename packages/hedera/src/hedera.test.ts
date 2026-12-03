import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  checkTreasury,
  decodeKey,
  decodeMirrorMessage,
  describeKey,
  encodeEnvelope,
  encodeKey,
  HCS_MAX_BYTES,
  isThresholdOf,
  MirrorClient,
  mirrorKeyToNode,
  type HcsEnvelope,
  type KeyNode,
} from "./index.js";

// Fake compressed secp256k1 public keys (33 bytes, 02/03 prefix). Public data, generated per run.
const fakePub = () => (Math.random() < 0.5 ? "02" : "03") + randomBytes(32).toString("hex");
const ecdsa = (hex: string): KeyNode => ({ type: "ecdsa_secp256k1", hex });
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

// ---------------- keys ----------------

test("threshold key protobuf round-trips and starts with field 5 (0x2a)", () => {
  const members = [fakePub(), fakePub(), fakePub()];
  const node: KeyNode = { type: "threshold", threshold: 2, keys: members.map(ecdsa) };
  const bytes = encodeKey(node);
  assert.equal(bytes[0], 0x2a);
  assert.deepEqual(decodeKey(bytes), node);
});

test("decodes a hand-assembled 1-of-1 threshold key byte for byte", () => {
  const pub = "02" + "11".repeat(32);
  // ECDSA key: 3a 21 <33 bytes>  (field 7, len 33) -> 35 bytes
  // KeyList:   0a 23 <35 bytes>  (field 1, len 35) -> 37 bytes
  // Threshold: 08 01 12 25 <37>  -> 41 bytes;  Key: 2a 29 <41>
  const manual = "2a29" + "0801" + "1225" + "0a23" + "3a21" + pub;
  assert.equal(hex(encodeKey({ type: "threshold", threshold: 1, keys: [ecdsa(pub)] })), manual);
  assert.deepEqual(decodeKey(Buffer.from(manual, "hex")), { type: "threshold", threshold: 1, keys: [ecdsa(pub)] });
});

test("mirror key JSON maps to nodes", () => {
  const pub = fakePub();
  assert.deepEqual(mirrorKeyToNode({ _type: "ECDSA_SECP256K1", key: pub.toUpperCase() }), ecdsa(pub));
  const thr: KeyNode = { type: "threshold", threshold: 2, keys: [ecdsa(fakePub()), ecdsa(fakePub())] };
  assert.deepEqual(mirrorKeyToNode({ _type: "ProtobufEncoded", key: hex(encodeKey(thr)) }), thr);
  assert.equal(mirrorKeyToNode(null), null);
  assert.throws(() => mirrorKeyToNode({ _type: "RSA", key: "00" }));
});

test("isThresholdOf: order-insensitive match, rejects wrong threshold, members and types", () => {
  const [a, b, c] = [fakePub(), fakePub(), fakePub()];
  const key: KeyNode = { type: "threshold", threshold: 2, keys: [ecdsa(a), ecdsa(b), ecdsa(c)] };
  assert.equal(isThresholdOf(key, 2, [c, a, b]).ok, true);
  assert.equal(isThresholdOf(key, 3, [a, b, c]).ok, false);
  assert.equal(isThresholdOf(key, 2, [a, b, fakePub()]).ok, false);
  assert.equal(isThresholdOf(key, 2, [a, b]).ok, false);
  assert.equal(isThresholdOf(ecdsa(a), 1, [a]).ok, false);
  assert.equal(isThresholdOf({ type: "list", keys: [ecdsa(a)] }, 1, [a]).ok, false);
  assert.match(describeKey(key), /^2-of-3\[ECDSA/);
});

test("decoder rejects truncated input", () => {
  const bytes = encodeKey({ type: "threshold", threshold: 2, keys: [ecdsa(fakePub()), ecdsa(fakePub())] });
  assert.throws(() => decodeKey(bytes.subarray(0, bytes.length - 5)));
  assert.throws(() => decodeKey(new Uint8Array()));
});

// ---------------- HCS envelope ----------------

function envelope(over: Partial<HcsEnvelope> = {}): HcsEnvelope {
  return {
    schema: "runway.hcs/1",
    network: "testnet",
    topic: "decisions",
    type: "selftest",
    id: randomUUID(),
    ts: "2026-12-04T00:00:00.000Z",
    agent: "0.0.3001",
    policyHash: null,
    planHash: null,
    payload: { note: "round-trip" },
    ...over,
  };
}

test("envelope encodes, and the mirror base64 form decodes to the same object", () => {
  const e = envelope({ planHash: "0x" + "ab".repeat(32) });
  const b64 = Buffer.from(encodeEnvelope(e)).toString("base64");
  assert.deepEqual(decodeMirrorMessage(b64), e);
});

test("envelope rejects types on the wrong topic, bad hashes and oversized messages", () => {
  assert.throws(() => encodeEnvelope(envelope({ topic: "decisions", type: "plan-approved" })), /not allowed/);
  assert.doesNotThrow(() => encodeEnvelope(envelope({ topic: "plans", type: "plan-approved" })));
  assert.throws(() => encodeEnvelope(envelope({ policyHash: "0xABC" })));
  assert.throws(() => encodeEnvelope(envelope({ payload: { big: "x".repeat(HCS_MAX_BYTES) } })), /limit 1024/);
  assert.equal(decodeMirrorMessage(Buffer.from("not json").toString("base64")), null);
  assert.equal(decodeMirrorMessage(Buffer.from('{"hello":1}').toString("base64")), null);
});

// ---------------- treasury check against a mocked mirror ----------------

function fakeMirror(routes: Record<string, unknown>): MirrorClient {
  return new MirrorClient("https://mirror.test", async (url) => {
    const path = url.replace("https://mirror.test", "");
    if (!(path in routes)) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(routes[path]), { status: 200 });
  });
}

test("checkTreasury passes for the expected 2-of-3, USDC and agent-keyed topics", async () => {
  const [b1, b2, b3, agent] = [fakePub(), fakePub(), fakePub(), fakePub()];
  const thr = hex(encodeKey({ type: "threshold", threshold: 2, keys: [ecdsa(b1), ecdsa(b2), ecdsa(b3)] }));
  const acct = (key: unknown) => ({ account: "x", evm_address: null, key, balance: null, deleted: false, memo: "", max_automatic_token_associations: 0 });
  const topic = (id: string) => ({
    topic_id: id,
    memo: "runway",
    admin_key: { _type: "ProtobufEncoded", key: thr },
    submit_key: { _type: "ECDSA_SECP256K1", key: agent },
    deleted: false,
    created_timestamp: "1.1",
  });
  const routes: Record<string, unknown> = {
    "/api/v1/accounts/0.0.11": acct({ _type: "ECDSA_SECP256K1", key: b1 }),
    "/api/v1/accounts/0.0.12": acct({ _type: "ECDSA_SECP256K1", key: b2 }),
    "/api/v1/accounts/0.0.13": acct({ _type: "ECDSA_SECP256K1", key: b3 }),
    "/api/v1/accounts/0.0.30": acct({ _type: "ECDSA_SECP256K1", key: agent }),
    "/api/v1/accounts/0.0.99": acct({ _type: "ProtobufEncoded", key: thr }),
    "/api/v1/accounts/0.0.99/tokens?token.id=0.0.429274": { tokens: [{ token_id: "0.0.429274", balance: 0 }] },
    "/api/v1/topics/0.0.201": topic("0.0.201"),
    "/api/v1/topics/0.0.202": topic("0.0.202"),
    "/api/v1/topics/0.0.203": topic("0.0.203"),
  };
  const exp = {
    treasuryId: "0.0.99",
    threshold: 2,
    boardIds: ["0.0.11", "0.0.12", "0.0.13"],
    usdcTokenId: "0.0.429274",
    agentId: "0.0.30",
    topics: { decisions: "0.0.201", plans: "0.0.202", governance: "0.0.203" },
  };
  const checks = await checkTreasury(fakeMirror(routes), exp);
  assert.equal(checks.length, 5);
  assert.ok(checks.every((c) => c.status === "pass"), JSON.stringify(checks, null, 1));

  // A topic whose submit key is not the agent fails.
  routes["/api/v1/topics/0.0.202"] = { ...topic("0.0.202"), submit_key: { _type: "ECDSA_SECP256K1", key: b1 } };
  // A treasury with a different member fails.
  routes["/api/v1/accounts/0.0.99"] = acct({
    _type: "ProtobufEncoded",
    key: hex(encodeKey({ type: "threshold", threshold: 2, keys: [ecdsa(b1), ecdsa(b2), ecdsa(fakePub())] })),
  });
  const bad = await checkTreasury(fakeMirror(routes), exp);
  assert.equal(bad.find((c) => c.name.startsWith("treasury 0.0.99 key"))!.status, "fail");
  assert.equal(bad.find((c) => c.name.includes("plans"))!.status, "fail");
});

test("mirror client: 404 -> null, other errors throw", async () => {
  const m = new MirrorClient("https://m", async (u) => new Response("{}", { status: u.includes("boom") ? 500 : 404 }));
  assert.equal(await m.getAccount("0.0.1"), null);
  await assert.rejects(() => m.get("/boom"), /HTTP 500/);
});
