// Thin wrappers over @hiero-ledger/sdk: client creation, ECDSA key parsing, and execute-with-receipt.
import { AccountId, Client, KeyList, PrivateKey, PublicKey, Status, type Transaction, type TransactionReceipt } from "@hiero-ledger/sdk";
import type { NetworkName } from "@runway/config";
import type { KeyNode } from "./keys.js";

const DER_ECDSA_PREFIX = "3030020100300706052b8104000a04220420";

/** Parse an ECDSA secp256k1 private key given as raw hex (optional 0x) or DER hex. */
export function parseEcdsaPrivateKey(raw: string): PrivateKey {
  const v = raw.trim().toLowerCase().replace(/^0x/, "");
  return v.startsWith(DER_ECDSA_PREFIX) ? PrivateKey.fromStringDer(v) : PrivateKey.fromStringECDSA(v);
}

export function createClient(network: NetworkName, operatorId: string, operatorKey: PrivateKey): Client {
  const client = network === "testnet" ? Client.forTestnet() : Client.forMainnet();
  client.setOperator(AccountId.fromString(operatorId), operatorKey);
  return client;
}

/** SDK PublicKey from a decoded mirror key; only single ECDSA keys are accepted. */
export function ecdsaPublicKeyFromNode(node: KeyNode | null, label: string): PublicKey {
  if (!node || node.type !== "ecdsa_secp256k1") {
    throw new Error(`${label}: expected an ECDSA secp256k1 account key, got ${node?.type ?? "none"}`);
  }
  return PublicKey.fromStringECDSA(node.hex);
}

/** Compressed hex of an SDK public key (as the mirror node reports it). */
export function publicKeyHex(pk: PublicKey): string {
  return pk.toStringRaw().toLowerCase();
}

export function thresholdKey(members: PublicKey[], threshold: number): KeyList {
  if (threshold < 1 || threshold > members.length) throw new Error(`threshold ${threshold} invalid for ${members.length} members`);
  return new KeyList(members, threshold);
}

export interface Executed {
  txId: string;
  receipt: TransactionReceipt;
}

/** Execute a (frozen and signed) transaction and require SUCCESS. */
export async function executeOk(tx: Transaction, client: Client, label: string): Promise<Executed> {
  const resp = await tx.execute(client);
  const receipt = await resp.getReceipt(client);
  if (receipt.status !== Status.Success) throw new Error(`${label}: status ${receipt.status.toString()}`);
  return { txId: resp.transactionId.toString(), receipt };
}

export function hashscanUrl(base: string, kind: "account" | "topic" | "transaction" | "token" | "contract" | "schedule", id: string): string {
  return `${base}/${kind}/${id}`;
}
