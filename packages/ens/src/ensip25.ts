// ENSIP-25 (docs.ens.domains/ensip/25): verify that an ENS name and an AI-agent registry entry belong together.
// The ENS name sets the text record  agent-registration[<registry>][<agentId>]  to a non-empty value, where
// <registry> is the ERC-7930 interoperable address of the registry contract (e.g. ERC-8004's IdentityRegistry).
import { eip155Interop } from "./erc7930.js";

export const ERC8004_IDENTITY_REGISTRY = {
  /** every mainnet (same address via CREATE2) */
  mainnet: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  /** every testnet, Sepolia included */
  testnet: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
} as const;

export function agentRegistrationKey(chainId: bigint, registry: string, agentId: bigint | number | string): string {
  return `agent-registration[${eip155Interop(chainId, registry).toLowerCase()}][${String(agentId)}]`;
}

/** ERC-8004 agentRegistry string: {namespace}:{chainId}:{identityRegistry}. */
export const erc8004AgentRegistry = (chainId: bigint, registry: string) => `eip155:${chainId}:${registry}`;
