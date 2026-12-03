// Tests for the secret scanner and the pre-commit hook.
// Fake keys are generated at runtime so no key-like string is ever committed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanText } from "./secret-scan.mjs";

const fakeHex = () => randomBytes(32).toString("hex");
const rules = (findings) => findings.map((f) => f.rule);

test("flags a 32-byte hex private key in an env assignment", () => {
  const f = scanText(`AGENT_PRIVATE_KEY=0x${fakeHex()}\n`, "config.txt");
  assert.ok(rules(f).includes("hex-private-key-assignment"));
});

test("flags DER-encoded ECDSA and ED25519 Hedera keys", () => {
  const ecdsa = "3030020100300706052b8104000a04220420" + fakeHex();
  const ed = "302e020100300506032b657004220420" + fakeHex();
  assert.ok(rules(scanText(`const k = "${ecdsa}";`, "a.ts")).includes("der-ecdsa-private-key"));
  assert.ok(rules(scanText(`const k = "${ed}";`, "a.ts")).includes("der-ed25519-private-key"));
});

test("does not flag hashes, addresses or tx hashes", () => {
  const text = [
    `const planHash = "0x${fakeHex()}";`,
    `const txHash = "0x${fakeHex()}";`,
    `const feed = "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a";`,
    `export const SELECTOR = "0xfeaf968c";`,
  ].join("\n");
  assert.deepEqual(scanText(text, "hashes.ts"), []);
});

test("blocks .env files but allows .env.example with empty values", () => {
  assert.ok(rules(scanText("", ".env")).includes("env-file"));
  assert.ok(rules(scanText("", "apps/agent/.env.local")).includes("env-file"));
  assert.deepEqual(scanText("AGENT_PRIVATE_KEY=\nLLM_API_KEY=\n", ".env.example"), []);
});

test("flags API keys and an Alchemy URL containing a key", () => {
  const llm = "sk-ant-" + randomBytes(24).toString("base64url");
  const alchemy = "https://eth-sepolia.g.alchemy.com/v2/" + randomBytes(18).toString("base64url");
  assert.ok(rules(scanText(`key: ${llm}`, "x.md")).includes("llm-api-key"));
  assert.ok(rules(scanText(alchemy, "x.md")).includes("alchemy-url-with-key"));
});

test("the allow marker skips a single line", () => {
  const line = `TEST_PRIVATE_KEY=${fakeHex()} # secret-scan:allow`;
  assert.deepEqual(scanText(line, "fixture.txt"), []);
});

test("pre-commit hook blocks a commit containing a fake key", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const hooksDir = resolve(here, "..", ".githooks");
  const dir = mkdtempSync(join(tmpdir(), "runway-hook-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    g("init", "-q");
    g("config", "user.email", "test@example.com");
    g("config", "user.name", "test");
    g("config", "core.hooksPath", hooksDir);

    writeFileSync(join(dir, "clean.txt"), "hello\n");
    g("add", "clean.txt");
    const ok = spawnSync("git", ["commit", "-q", "-m", "clean"], { cwd: dir, encoding: "utf8" });
    assert.equal(ok.status, 0, `clean commit should pass: ${ok.stderr}`);

    writeFileSync(join(dir, "leak.txt"), `OPERATOR_PRIVATE_KEY=0x${fakeHex()}\n`);
    g("add", "leak.txt");
    const bad = spawnSync("git", ["commit", "-q", "-m", "leak"], { cwd: dir, encoding: "utf8" });
    assert.notEqual(bad.status, 0, "commit with a fake key must be blocked");
    assert.match(bad.stderr, /secret-scan: BLOCKED/);
    assert.doesNotMatch(bad.stderr, /[0-9a-f]{64}/, "the key value must not be printed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
