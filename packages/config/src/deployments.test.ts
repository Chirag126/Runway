import { test } from "node:test";
import assert from "node:assert/strict";
import { deploymentSchema, loadDeployment } from "./index.js";

test("committed deployment files parse for both networks", () => {
  assert.equal(loadDeployment("testnet").network, "testnet");
  assert.equal(loadDeployment("mainnet").network, "mainnet");
});

test("deployment schema accepts a full record and rejects bad IDs", () => {
  const full = {
    network: "testnet",
    treasury: { id: "0.0.5000", tx: "0.0.2@1764800000.000005001", at: "2026-12-04T00:00:00.000Z", threshold: 2, members: ["0.0.11", "0.0.12", "0.0.13"] },
    usdcAssociation: { tokenId: "0.0.429274", tx: "0.0.2@1764800000.000005002", at: "2026-12-04T00:00:01Z" },
    topics: { decisions: { id: "0.0.5003", tx: "0.0.2@1764800000.000005004", at: "2026-12-04T00:00:02Z" } },
  };
  assert.ok(deploymentSchema.safeParse(full).success);
  assert.ok(!deploymentSchema.safeParse({ ...full, treasury: { ...full.treasury, id: "5000" } }).success);
  assert.ok(!deploymentSchema.safeParse({ ...full, usdcAssociation: { ...full.usdcAssociation, tx: "abc" } }).success);
  assert.ok(!deploymentSchema.safeParse({ ...full, network: "devnet" }).success);
});
