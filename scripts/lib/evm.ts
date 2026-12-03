// Operator EVM wallet through the Hashio JSON-RPC relay (EthereumTransaction: gas-only fees,
// unused gas refunded). Shared by spike, seed-pool and dex-swap.
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hedera, hederaTestnet } from "viem/chains";
import type { MirrorClient } from "@runway/hedera";
import { parseEcdsaPrivateKey } from "@runway/hedera/sdk";

/** The relay presents HBAR with 18 decimals (weibar); contracts see tinybar (8). */
export const WEIBAR_PER_TINYBAR = 10_000_000_000n;

export async function operatorEvm(opts: { network: "testnet" | "mainnet"; rpcUrl: string; operatorId: string; operatorKey: string; mirror: MirrorClient }) {
  return evmWalletFor({ ...opts, accountId: opts.operatorId, key: opts.operatorKey, label: "OPERATOR" });
}

/** EVM wallet for any ECDSA account (operator, agent, ...), checked against its mirror EVM alias. */
export async function evmWalletFor(opts: { network: "testnet" | "mainnet"; rpcUrl: string; accountId: string; key: string; label: string; mirror: MirrorClient }) {
  const raw = parseEcdsaPrivateKey(opts.key).toStringRaw().replace(/^0x/, "");
  const account = privateKeyToAccount(`0x${raw}`);
  const op = await opts.mirror.getAccount(opts.accountId);
  if (op?.evm_address?.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(`${opts.label}_PRIVATE_KEY's EVM address ${account.address} is not the EVM alias of ${opts.accountId} (${op?.evm_address})`);
  }
  const chain = opts.network === "testnet" ? hederaTestnet : hedera;
  const transport = http(opts.rpcUrl, { timeout: 60_000 });
  return {
    account,
    wallet: createWalletClient({ account, chain, transport }),
    pub: createPublicClient({ chain, transport }),
    mirrorAccount: op,
  };
}
