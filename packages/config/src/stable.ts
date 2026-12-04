// The stablecoin side of Runway on a network: real USDC, or on testnet only "Runway Test USD" when the operator
// had no testnet USDC to seed the pool with (pnpm dex:seed decides and records it in deployments/<net>.json).
// Every component (pool, guards, agent, scripts, web) resolves the token here, so the switch is consistent.
// Precedence: USDC_TOKEN_ID env override > deployments.stable > the network's USDC constant.
import type { Deployment } from "./deployments.js";
import type { NetworkConstants, NetworkName } from "./networks.js";

export interface StableToken {
  id: string;
  decimals: 6;
  kind: "usdc" | "runway-test-usd";
  /** short label for logs and UI, e.g. "USDC" or "rtUSD (testnet stand-in for USDC)" */
  label: string;
}

export const TEST_USD = { name: "Runway Test USD", symbol: "rtUSD" } as const;

export function stableToken(
  cfg: { network: NetworkName; constants: NetworkConstants; env: Record<string, string | undefined> | object },
  d: Pick<Deployment, "stable"> | null | undefined,
): StableToken {
  const override = (cfg.env as Record<string, string | undefined>).USDC_TOKEN_ID;
  if (override) return { id: override, decimals: 6, kind: "usdc", label: "USDC" };
  if (d?.stable?.kind === "runway-test-usd") {
    if (cfg.network !== "testnet") throw new Error("Runway Test USD is testnet-only; mainnet must use USDC");
    return { id: d.stable.tokenId, decimals: 6, kind: "runway-test-usd", label: `${TEST_USD.symbol} (testnet stand-in for USDC)` };
  }
  return { id: cfg.constants.tokens.usdc.id, decimals: 6, kind: "usdc", label: "USDC" };
}
