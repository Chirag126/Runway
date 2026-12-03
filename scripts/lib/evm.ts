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
  const raw = parseEcdsaPrivateKey(opts.operatorKey).toStringRaw().replace(/^0x/, "");
  const account = privateKeyToAccount(`0x${raw}`);
  const op = await opts.mirror.getAccount(opts.operatorId);
  if (op?.evm_address?.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(`OPERATOR_PRIVATE_KEY's EVM address ${account.address} is not the EVM alias of ${opts.operatorId} (${op?.evm_address})`);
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
