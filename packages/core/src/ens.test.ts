import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredTree, dnsEncode, encodeMultiSend, ENS_ALL_ROLES, ethLabel, labelhash, namehash, POLICY_KEYS, REPORT_KEYS } from "./index.js";

test("namehash / labelhash match EIP-137 known values", () => {
  assert.equal(namehash(""), "0x" + "00".repeat(32));
  assert.equal(namehash("eth"), "0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae");
  assert.equal(namehash("foo.eth"), "0xde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f");
  assert.equal(labelhash("eth"), "0x4f5b812789fc606be1b3b16908db13fc7a9adf7ca72641f84d75b47069d3d7f0");
});

test("DNS wire encoding used by ENSv2 setters", () => {
  assert.equal(dnsEncode("foo.eth"), "0x03666f6f0365746800");
  assert.equal(dnsEncode(""), "0x00");
  assert.equal(ethLabel("runwayagent.eth"), "runwayagent");
  assert.throws(() => ethLabel("a.b.eth"));
});

test("ALL roles = one bit per nybble (regular + admin)", () => {
  assert.equal(ENS_ALL_ROLES.toString(16), "1".repeat(64));
});

test("MultiSendCallOnly packing", () => {
  const enc = encodeMultiSend([{ to: "0x00000000000000000000000000000000000000aa", data: "0xdeadbeef" }]);
  assert.equal(enc, "0x00" + "00".repeat(19) + "aa" + "00".repeat(32) + "00".repeat(31) + "04" + "deadbeef");
});

test("desired tree: policy on the root, agent identity on agent.<root>, no report keys written by the board", () => {
  const records = Object.fromEntries(POLICY_KEYS.map((k) => [k, "1"])) as never;
  const t = desiredTree({
    root: "runwayagent.eth",
    policyRecords: records,
    policyHash: "0x" + "11".repeat(32),
    agentEvm: "0x00000000000000000000000000000000000000aa",
    agentHederaId: "0.0.5",
    treasuryHederaId: "0.0.6",
    hederaNetwork: "testnet",
  });
  for (const k of POLICY_KEYS) assert.ok(t.texts.some((x) => x.name === "runwayagent.eth" && x.key === k));
  assert.ok(t.texts.some((x) => x.key === "policy-hash"));
  assert.ok(!t.texts.some((x) => (REPORT_KEYS as readonly string[]).includes(x.key)));
  assert.deepEqual(t.subnames, ["agent.runwayagent.eth", "treasuries.runwayagent.eth"]);
  assert.equal(t.addrs[0]!.name, "agent.runwayagent.eth");
});
