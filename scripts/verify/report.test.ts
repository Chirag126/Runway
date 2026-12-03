import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeLatestRoundData,
  decodeString,
  encodeAddress,
  encodeUint,
  formatFixed,
  freshnessStatus,
  rangeMajor,
  renderMarkdown,
  summarize,
  supportsNetwork,
  toInt256,
  wordToAddress,
  type CheckResult,
} from "./report.js";

const w = (n: bigint) => (n < 0n ? (1n << 256n) + n : n).toString(16).padStart(64, "0");

test("decodes Chainlink latestRoundData including the int256 answer", () => {
  const data = "0x" + w(10n) + w(8_123_456n) + w(1_700_000_000n) + w(1_700_000_100n) + w(10n);
  const r = decodeLatestRoundData(data);
  assert.equal(r.answer, 8_123_456n);
  assert.equal(r.updatedAt, 1_700_000_100n);
  const neg = decodeLatestRoundData("0x" + w(1n) + w(-5n) + w(0n) + w(0n) + w(1n));
  assert.equal(neg.answer, -5n);
});

test("rejects short or misaligned return data", () => {
  assert.throws(() => decodeLatestRoundData("0x" + w(1n)));
  assert.throws(() => decodeLatestRoundData("0x1234"));
});

test("decodes an ABI string", () => {
  const text = "HBAR / USD";
  const hex = Buffer.from(text).toString("hex").padEnd(64, "0");
  assert.equal(decodeString("0x" + w(32n) + w(BigInt(text.length)) + hex), text);
});

test("encodes addresses and uints as 32-byte words", () => {
  assert.equal(encodeAddress("0x00000000000000000000000000000000000Abc12"), "0".repeat(58) + "abc12".padStart(6, "0"));
  assert.equal(encodeUint(3000), "0".repeat(61) + "bb8");
  assert.throws(() => encodeAddress("0x123"));
  assert.equal(wordToAddress(0xabcn), "0x0000000000000000000000000000000000000abc");
  assert.equal(toInt256((1n << 256n) - 1n), -1n);
});

test("formats fixed-point prices without floats", () => {
  assert.equal(formatFixed(8_123_456n, 8), "0.08123456");
  assert.equal(formatFixed(1_234_500_000n, 8), "12.34500000");
  assert.equal(formatFixed(-50n, 2), "-0.50");
});

test("freshness and semver helpers", () => {
  assert.equal(freshnessStatus(100, 3600), "pass");
  assert.equal(freshnessStatus(7200, 3600), "warn");
  assert.equal(rangeMajor("^4.1.0"), 4);
  assert.equal(rangeMajor("~2.38"), 2);
  assert.equal(rangeMajor("workspace:*"), null);
});

test("facilitator /supported parsing", () => {
  const body = { kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet" }, { scheme: "exact", network: "eip155:84532" }] };
  assert.deepEqual(supportsNetwork(body, "hedera:testnet"), { ok: true, schemes: ["exact"] });
  assert.equal(supportsNetwork(body, "hedera:mainnet").ok, false);
  assert.equal(supportsNetwork({ nope: 1 }, "hedera:testnet").ok, false);
});

test("summary and markdown escape pipes", () => {
  const rs: CheckResult[] = [
    { group: "g", name: "a", status: "pass", detail: "ok" },
    { group: "g", name: "b|c", status: "warn", detail: "x", fallback: "y" },
    { group: "g", name: "d", status: "pending", detail: "later" },
  ];
  assert.deepEqual(summarize(rs), { pass: 1, warn: 1, fail: 0, pending: 1 });
  const md = renderMarkdown(rs, { network: "testnet", at: "2026-12-03T00:00:00Z" });
  assert.match(md, /b\\\|c/);
  assert.match(md, /1 pass · 1 warn · 0 fail · 1 pending/);
});
