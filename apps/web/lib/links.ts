// Explorer links for every on-chain item the pages show (pure; unit-tested).

export type HashscanKind = "account" | "contract" | "token" | "topic" | "transaction" | "schedule";

/** HashScan link. `base` is the network's hashscanUrl (https://hashscan.io/testnet). Transactions: a Hedera
 *  transaction id (0.0.x@s.ns) or an EVM transaction hash (0x...). */
export function hashscan(base: string, kind: HashscanKind, id: string): string {
  return `${base.replace(/\/$/, "")}/${kind}/${kind === "transaction" ? txLoc(id) : id}`;
}

/** HashScan does not resolve the SDK form `0.0.x@s.ns` (empty page); it takes the mirror form `0.0.x-s-ns`. */
export function txLoc(id: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(id.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : id;
}

/** One HCS message as the mirror node serves it (GET /api/v1/topics/{topicId}/messages/{sequenceNumber}). */
export function mirrorMessage(mirrorUrl: string, topicId: string, sequence: number): string {
  return `${mirrorUrl.replace(/\/$/, "")}/api/v1/topics/${encodeURIComponent(topicId)}/messages/${sequence}`;
}

/** Etherscan link for the ENS chain (Sepolia for testnet, Ethereum mainnet otherwise). */
export function etherscan(chainName: string, kind: "address" | "tx", value: string): string {
  const host = chainName === "mainnet" ? "etherscan.io" : `${chainName}.etherscan.io`;
  return `https://${host}/${kind}/${value}`;
}

/** The ENS app's page for a name on the ENS chain. */
export function ensApp(chainName: string, name: string): string {
  return chainName === "mainnet" ? `https://app.ens.domains/${name}` : `https://${chainName}.app.ens.domains/${name}`;
}
