// Real-crypto round trip (viem): fresh keys sign ENSIP-28 Consent typed data; our pure digest must equal viem's
// hashTypedData, and verifyConsents must recover every signer. Needs the real viem package (pnpm install).
import assert from "node:assert/strict";
import { test } from "node:test";
import { namehash } from "@runway/core";
import { hashTypedData, recoverAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { consentDigest, consentTypedData, encodeListing, encodeProof, verifyConsents, type Hex } from "./index.js";

test("signature round-trip: viem-signed consents verify; tampering fails", async () => {
  const node = namehash("runwayagent.eth") as Hex;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const expiresAt = now + 90n * 86_400n;
  const accounts = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()));
  const proofs: Record<string, string> = {};
  for (const a of accounts) {
    const c = { node, accountChainId: 296n, account: a.address.toLowerCase() as Hex, expiresAt };
    const td = consentTypedData(11155111n, c);
    assert.equal(consentDigest(11155111n, c), hashTypedData(td), "pure digest == viem EIP-712 digest");
    proofs[a.address.toLowerCase()] = encodeProof(expiresAt, await a.signTypedData(td));
  }
  const checks = {
    recover: async (h: Hex, s: Hex) => (await recoverAddress({ hash: h, signature: s })) as Hex,
    hasCode: async () => false,
    isValid1271: async () => false,
  };
  const listing = encodeListing(accounts.map((a) => a.address));
  const ok = await verifyConsents({ nameChainId: 11155111n, node, accountChainId: 296n, listing, proofs, nowSec: now, checks });
  assert.deepEqual(ok.map((r) => r.ok), [true, true, true]);

  // same proofs on another ENS chain (mainnet domain) or another name: all fail
  const otherChain = await verifyConsents({ nameChainId: 1n, node, accountChainId: 296n, listing, proofs, nowSec: now, checks });
  assert.ok(otherChain.every((r) => r.failure === "BAD_SIGNATURE"));
  const otherName = await verifyConsents({ nameChainId: 11155111n, node: namehash("other.eth") as Hex, accountChainId: 296n, listing, proofs, nowSec: now, checks });
  assert.ok(otherName.every((r) => r.failure === "BAD_SIGNATURE"));
  // swapped proofs: account 0 carries account 1's signature
  const swapped = { ...proofs, [accounts[0]!.address.toLowerCase()]: proofs[accounts[1]!.address.toLowerCase()]! };
  const sw = await verifyConsents({ nameChainId: 11155111n, node, accountChainId: 296n, listing, proofs: swapped, nowSec: now, checks });
  assert.deepEqual(sw.map((r) => r.ok), [false, true, true]);
});
