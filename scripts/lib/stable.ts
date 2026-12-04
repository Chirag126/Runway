// Testnet fallback when there is no testnet USDC: create "Runway Test USD" (6 decimals, HTS) once, held by the
// operator (its token treasury), and associate the Runway treasury with it (board-signed: the treasury has no
// automatic association slots). Idempotent: reuses deployments.testUsd and an existing association.
import { AccountId, Hbar, TokenAssociateTransaction, TokenCreateTransaction, TokenId, type Client, type PrivateKey } from "@hiero-ledger/sdk";
import { saveDeployment, TEST_USD, type Deployment } from "@runway/config";
import type { MirrorClient } from "@runway/hedera";
import { executeOk } from "@runway/hedera/sdk";

/** 1,000,000 rtUSD: plenty for seeding and demos; the operator's supply key can mint more. */
export const TEST_USD_INITIAL_SUPPLY = 1_000_000n * 1_000_000n;

export async function ensureTestUsd(o: {
  client: Client;
  d: Deployment;
  operatorId: string;
  operatorKey: PrivateKey;
  boardSigners: PrivateKey[];
  mirror: MirrorClient;
  reason: string;
  log?: (s: string) => void;
}): Promise<Deployment> {
  if (o.d.network !== "testnet") throw new Error("Runway Test USD is testnet-only");
  if (!o.d.treasury) throw new Error("no treasury: run pnpm hedera:setup first");
  const log = o.log ?? console.log;
  const now = () => new Date().toISOString();
  let d = o.d;

  if (!d.testUsd) {
    const tx = new TokenCreateTransaction()
      .setTokenName(TEST_USD.name)
      .setTokenSymbol(TEST_USD.symbol)
      .setDecimals(6)
      .setInitialSupply(Number(TEST_USD_INITIAL_SUPPLY)) // 1e12 < 2^53: exact as a number
      .setTreasuryAccountId(AccountId.fromString(o.operatorId))
      .setSupplyKey(o.operatorKey.publicKey)
      .setTokenMemo("Runway testnet stand-in for USDC (Circle faucet unavailable); not money")
      .setMaxTransactionFee(new Hbar(50));
    const r = await executeOk(tx, o.client, "create Runway Test USD");
    const tokenId = r.receipt.tokenId?.toString();
    if (!tokenId) throw new Error("TokenCreate receipt has no token id");
    d = { ...d, testUsd: { tokenId, symbol: TEST_USD.symbol, name: TEST_USD.name, tx: r.txId, at: now(), treasuryAssociationTx: null } };
    saveDeployment(d);
    log(`  created ${TEST_USD.name} (${TEST_USD.symbol}) ${tokenId}: ${TEST_USD_INITIAL_SUPPLY / 1_000_000n} held by the operator ${o.operatorId}`);
  } else log(`  [skip] ${TEST_USD.name} exists: ${d.testUsd.tokenId}`);
  const tokenId = d.testUsd!.tokenId;

  const assoc = await o.mirror.isTokenAssociated(d.treasury!.id, tokenId);
  if (!assoc.associated) {
    if (o.boardSigners.length < d.treasury!.threshold) throw new Error(`associating the treasury needs ${d.treasury!.threshold} board keys in .env`);
    const tx = new TokenAssociateTransaction().setAccountId(AccountId.fromString(d.treasury!.id)).setTokenIds([TokenId.fromString(tokenId)]).freezeWith(o.client);
    for (const s of o.boardSigners.slice(0, d.treasury!.threshold)) await tx.sign(s);
    const r = await executeOk(tx, o.client, `associate treasury with ${TEST_USD.symbol}`);
    d = { ...d, testUsd: { ...d.testUsd!, treasuryAssociationTx: r.txId } };
    log(`  treasury ${d.treasury!.id} associated with ${tokenId} (board-signed)  tx ${r.txId}`);
  } else log(`  [skip] treasury already associated with ${tokenId}`);

  d = { ...d, stable: { kind: "runway-test-usd", tokenId, reason: o.reason.slice(0, 200), at: now() } };
  saveDeployment(d);
  return d;
}
