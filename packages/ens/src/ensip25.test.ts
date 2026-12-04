import assert from "node:assert/strict";
import { test } from "node:test";
import { agentRegistrationKey, ERC8004_IDENTITY_REGISTRY } from "./ensip25.js";

test("ENSIP-25 record key matches the official example (ERC-8004 on mainnet, agent 26433)", () => {
  assert.equal(agentRegistrationKey(1n, ERC8004_IDENTITY_REGISTRY.mainnet, 26433), "agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][26433]");
  assert.equal(agentRegistrationKey(1n, ERC8004_IDENTITY_REGISTRY.mainnet, 167n), "agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]");
});
