import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ConfigError, loadConfig, loadEnv, NETWORKS, hederaIdToEvmAddress, ROLES } from "./index.js";

// Fake keys are generated at runtime; nothing key-like is committed.
const fakeKey = () => "0x" + randomBytes(32).toString("hex");
const addr = () => "0x" + randomBytes(20).toString("hex");

function baseEnv(): Record<string, string> {
  return {
    NETWORK: "testnet",
    OPERATOR_ID: "0.0.1001",
    OPERATOR_PRIVATE_KEY: fakeKey(),
    BOARD1_ID: "0.0.2001",
    BOARD1_EVM: addr(),
    BOARD2_ID: "0.0.2002",
    BOARD2_EVM: addr(),
    BOARD3_ID: "0.0.2003",
    BOARD3_EVM: addr(),
    AGENT_ID: "0.0.3001",
    AGENT_PRIVATE_KEY: fakeKey(),
    SELLER_ID: "0.0.4001",
    SELLER_PRIVATE_KEY: fakeKey(),
    GATEWAY_SIGNER_PRIVATE_KEY: fakeKey(),
    ENS_NAME: "runwayagent.eth",
    SEPOLIA_RPC_URL: "https://sepolia.example.org/rpc",
    NEXT_PUBLIC_SEPOLIA_RPC_URL: "https://sepolia.example.org/rpc",
    NEXT_PUBLIC_REOWN_PROJECT_ID: "proj",
    LLM_API_KEY: "llm",
    COINGECKO_API_KEY: "cg",
  };
}

test("network constants validate and differ per network", () => {
  assert.equal(NETWORKS.testnet.hedera.chainId, 296);
  assert.equal(NETWORKS.mainnet.hedera.chainId, 295);
  assert.equal(NETWORKS.testnet.ens.chainName, "sepolia");
  assert.notEqual(NETWORKS.testnet.tokens.usdc.id, NETWORKS.mainnet.tokens.usdc.id);
  assert.notEqual(NETWORKS.testnet.saucerswap.v2SwapRouter, NETWORKS.mainnet.saucerswap.v2SwapRouter);
  assert.equal(NETWORKS.mainnet.oracle.hbarUsdFeed, null, "mainnet feed must come from env");
});

test("agent role loads and sees only its own variables", () => {
  const cfg = loadConfig("agent", baseEnv());
  assert.equal(cfg.network, "testnet");
  assert.equal(cfg.ensRpcUrl, "https://sepolia.example.org/rpc");
  const keys = Object.keys(cfg.env);
  assert.ok(keys.includes("AGENT_PRIVATE_KEY"));
  for (const forbidden of ["OPERATOR_PRIVATE_KEY", "GATEWAY_SIGNER_PRIVATE_KEY", "SELLER_PRIVATE_KEY"]) {
    assert.ok(!keys.includes(forbidden), `agent config must not contain ${forbidden}`);
  }
});

test("seller and web roles are isolated from the agent key", () => {
  assert.ok(!Object.keys(loadEnv("seller", baseEnv())).includes("AGENT_PRIVATE_KEY"));
  const web = loadEnv("web", baseEnv());
  assert.ok(!Object.keys(web).includes("AGENT_PRIVATE_KEY"));
  assert.ok(Object.keys(web).includes("GATEWAY_SIGNER_PRIVATE_KEY"));
});

test("missing variables are all named, values never printed", () => {
  const env = baseEnv();
  const secret = env.AGENT_PRIVATE_KEY!;
  delete env.ENS_NAME;
  env.AGENT_ID = "not-an-id";
  try {
    loadEnv("agent", env);
    assert.fail("should throw");
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.match(e.message, /ENS_NAME/);
    assert.match(e.message, /AGENT_ID/);
    assert.ok(!e.message.includes(secret.slice(2)));
    assert.ok(!e.message.includes("not-an-id"), "invalid values are not echoed");
  }
});

test("ENS RPC resolves per network", () => {
  const env = { ...baseEnv(), NETWORK: "mainnet", RUNWAY_ALLOW_MAINNET: "yes" };
  assert.throws(() => loadEnv("verify", env), /MAINNET_RPC_URL/);
  const ok = loadConfig("verify", { ...env, MAINNET_RPC_URL: "https://eth.example.org" });
  assert.equal(ok.ensRpcUrl, "https://eth.example.org");
});

test("mainnet needs an explicit second switch", () => {
  const env = { ...baseEnv(), NETWORK: "mainnet", MAINNET_RPC_URL: "https://eth.example.org" };
  assert.throws(() => loadEnv("verify", env), /RUNWAY_ALLOW_MAINNET/);
});

test("NETWORK is required and validated", () => {
  const env = baseEnv();
  delete env.NETWORK;
  assert.throws(() => loadEnv("agent", env), /missing: NETWORK/);
  assert.throws(() => loadEnv("agent", { ...baseEnv(), NETWORK: "devnet" }), /NETWORK/);
});

test("ED25519 keys are rejected, DER ECDSA keys accepted", () => {
  const ed = "302e020100300506032b657004220420" + randomBytes(32).toString("hex");
  assert.throws(() => loadEnv("agent", { ...baseEnv(), AGENT_PRIVATE_KEY: ed }), /ED25519/);
  const der = "3030020100300706052b8104000a04220420" + randomBytes(32).toString("hex");
  assert.doesNotThrow(() => loadEnv("agent", { ...baseEnv(), AGENT_PRIVATE_KEY: der }));
});

test("plain http is rejected except for localhost", () => {
  assert.throws(() => loadEnv("agent", { ...baseEnv(), SEPOLIA_RPC_URL: "http://rpc.example.org" }), /SEPOLIA_RPC_URL/);
  assert.doesNotThrow(() => loadEnv("agent", { ...baseEnv(), SEPOLIA_RPC_URL: "http://localhost:8545" }));
});

test("env overrides replace public constants without mutating the table", () => {
  const feed = addr();
  const cfg = loadConfig("agent", { ...baseEnv(), HBAR_USD_FEED_ADDRESS: feed, USDC_TOKEN_ID: "0.0.777" });
  assert.equal(cfg.constants.oracle.hbarUsdFeed, feed);
  assert.equal(cfg.constants.tokens.usdc.id, "0.0.777");
  assert.equal(NETWORKS.testnet.tokens.usdc.id, "0.0.429274");
  assert.throws(() => {
    (cfg.constants.tokens.usdc as { id: string }).id = "0.0.1";
  });
});

test("every role lists only known variables", () => {
  for (const [role, spec] of Object.entries(ROLES)) {
    for (const v of [...spec.required, ...spec.optional]) {
      assert.match(v, /^[A-Z0-9_]+$/, `${role}: ${v}`);
    }
  }
});

test("hederaIdToEvmAddress produces long-zero addresses", () => {
  assert.equal(hederaIdToEvmAddress("0.0.429274"), "0x0000000000000000000000000000000000068cda");
  assert.equal(hederaIdToEvmAddress("0.0.1"), "0x0000000000000000000000000000000000000001");
  assert.throws(() => hederaIdToEvmAddress("1.0.5"));
  assert.throws(() => hederaIdToEvmAddress("abc"));
});

test("stableToken: env override > recorded testnet stand-in > network USDC; the stand-in is testnet-only", async () => {
  const { stableToken, NETWORKS } = await import("./index.js");
  const cfg = (network: "testnet" | "mainnet", env: Record<string, string> = {}) => ({ network, constants: NETWORKS[network], env });
  const rt = { stable: { kind: "runway-test-usd" as const, tokenId: "0.0.777", reason: "faucet down", at: "2026-12-04T00:00:00Z" } };
  assert.equal(stableToken(cfg("testnet"), null).id, NETWORKS.testnet.tokens.usdc.id);
  assert.equal(stableToken(cfg("testnet"), null).kind, "usdc");
  const t = stableToken(cfg("testnet"), rt);
  assert.deepEqual([t.id, t.kind], ["0.0.777", "runway-test-usd"]);
  assert.match(t.label, /stand-in for USDC/);
  assert.equal(stableToken(cfg("testnet", { USDC_TOKEN_ID: "0.0.123" }), rt).id, "0.0.123", "explicit override wins");
  assert.throws(() => stableToken(cfg("mainnet"), rt), /testnet-only/);
});
