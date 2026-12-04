// Public IDs of what our setup scripts created on each network (treasury, topics, later contracts).
// Committed to the repo so every service and reviewer reads the same values. No secrets here.
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { NETWORK_NAMES, type NetworkName } from "./networks.js";

export const TOPIC_NAMES = ["decisions", "plans", "governance"] as const;
export type TopicNameConfig = (typeof TOPIC_NAMES)[number];

const hederaId = z.string().regex(/^\d+\.\d+\.\d+$/);
const txId = z.string().regex(/^\d+\.\d+\.\d+@\d+\.\d+(\/\d+)?$/, "expected a Hedera transaction ID like 0.0.5@1700000000.000000000");
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);

const created = z.object({ id: hederaId, tx: txId, at: iso });
const evmAddr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const contractDep = z.object({ address: evmAddr, id: hederaId, tx: z.string(), at: iso });

export const deploymentSchema = z.object({
  network: z.enum(NETWORK_NAMES),
  treasury: created
    .extend({
      threshold: z.number().int().positive(),
      /** Board account IDs whose ECDSA keys form the threshold key, in creation order. */
      members: z.array(hederaId).min(1),
    })
    .optional(),
  usdcAssociation: z.object({ tokenId: hederaId, tx: txId, at: iso }).optional(),
  /**
   * Testnet only: "Runway Test USD", our 6-decimal HTS stand-in for USDC, created by pnpm dex:seed when the
   * operator holds no testnet USDC (Circle faucet down). Disclosed everywhere it is shown.
   */
  testUsd: z
    .object({ tokenId: hederaId, symbol: z.string(), name: z.string(), tx: txId, at: iso, treasuryAssociationTx: txId.nullable() })
    .optional(),
  /** Which stablecoin this deployment's pool, guards and agent use. Absent = the network's USDC. */
  stable: z.object({ kind: z.enum(["usdc", "runway-test-usd"]), tokenId: hederaId, reason: z.string(), at: iso }).optional(),
  pools: z
    .object({
      /** Our seeded SaucerSwap V1 WHBAR/USDC pair (testnet only; disclosed: no arbitrage on testnet). */
      whbarUsdcV1: z
        .object({
          pair: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
          tx: z.string().nullable(),
          at: iso,
          seededAtPriceE8: z.string().regex(/^\d+$/).nullable(),
          /** stablecoin side of the pair (absent in records made before the stable switch = network USDC) */
          tokenId: hederaId.optional(),
        })
        .optional(),
    })
    .optional(),
  guards: z
    .object({
      oracleGuard: z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), id: hederaId, tx: z.string(), at: iso }).optional(),
      swapGuard: z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), id: hederaId, tx: z.string(), at: iso }).optional(),
      /** Phase 14: scheduled (board-approved) swap path; callable only by the treasury. */
      boardSwap: z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), id: hederaId, tx: z.string(), at: iso }).optional(),
      /** Result of the on-chain allowance probe: "direct" = SwapGuard spends the treasury allowance itself. */
      allowance: z
        .object({ outcome: z.enum(["direct", "agent-pull-fallback"]), pullRc: z.number().int(), returnRc: z.number().int(), tx: z.string(), at: iso })
        .optional(),
    })
    .optional(),
  /** Phase 7+: PlanFactory (registry) and every RunwayPlan deployed for this treasury, newest last. */
  plans: z
    .object({
      factory: contractDep.optional(),
      items: z
        .array(
          contractDep.extend({
            planHash: z.string().regex(/^0x[0-9a-f]{64}$/),
            version: z.number().int().positive(),
            /** Repo path of the plan JSON whose hash this contract carries. */
            planFile: z.string(),
            fundingMode: z.enum(["allowance", "escrow"]),
            registerTx: z.string().nullable(),
          }),
        )
        .default([]),
    })
    .optional(),
  /** Phase 9: the treasury's ENSv2 name tree (Sepolia for testnet). Public addresses and tx hashes only. */
  ens: z
    .object({
      chain: z.enum(["sepolia", "mainnet"]),
      name: z.string(),
      safe: evmAddr,
      resolver: z.object({ address: evmAddr, tx: z.string().nullable(), at: iso }).optional(),
      subregistry: z.object({ address: evmAddr, tx: z.string().nullable(), at: iso }).optional(),
      /** Phase 18: CCIP-Read resolver for live.<name> (owner = Safe; the gateway signs answers). */
      offchainResolver: z.object({ address: evmAddr, tx: z.string(), at: iso, signer: evmAddr, urls: z.array(z.string()), name: z.string() }).optional(),
      transferTx: z.string().nullable().optional(),
      batches: z.array(z.object({ tx: z.string(), safeNonce: z.number().int(), calls: z.number().int(), at: iso })).default([]),
      agent: z.object({ address: evmAddr, keys: z.array(z.string()) }).optional(),
      roleTest: z
        .object({ writeTx: z.string(), key: z.string(), deniedKey: z.string(), deniedError: z.string(), at: iso })
        .optional(),
      /** Phase 10: ENSIP-28 board consents, ENSIP-31 payment preference, ENSIP-26 agent records. */
      identity: z
        .object({
          accountChainId: z.number().int(),
          consentsExpireAt: z.number().int(),
          batchTx: z.string().nullable(),
          bindingVerifiedAt: iso,
          mismatchHcs: z.object({ topic: z.string(), sequence: z.number().int(), tx: z.string() }).nullable(),
        })
        .optional(),
    })
    .optional(),
  /** Phase 20b "Runway for your wallet": the shared DCA vault (Hedera) and user names <label>.users.<root> (ENS). */
  wallet: z
    .object({
      dcaOracle: contractDep.optional(),
      dcaVault: contractDep.optional(),
      users: z
        .object({ contract: z.string(), registry: z.string(), name: z.string(), parentNode: z.string(), tx: z.string(), registryTx: z.string().nullable(), safeTx: z.string().nullable(), at: iso })
        .optional(),
    })
    .optional(),
  /** Phase 20a: the agent's portable identity: HCS-14 UAID, ERC-8004 registration (Sepolia), ENSIP-25 link. */
  agentIdentity: z
    .object({
      uaid: z.string(),
      erc8004: z.object({ chainId: z.number().int(), registry: z.string(), agentId: z.string(), owner: z.string(), agentURI: z.string(), tx: z.string(), at: iso }).optional(),
      ensip25: z.object({ name: z.string(), key: z.string(), tx: z.string(), at: iso }).optional(),
    })
    .optional(),
  topics: z
    .object({
      decisions: created.optional(),
      plans: created.optional(),
      governance: created.optional(),
    })
    .optional(),
});

export type Deployment = z.infer<typeof deploymentSchema>;

export function deploymentPath(network: NetworkName): URL {
  return new URL(`../deployments/${network}.json`, import.meta.url);
}

export function loadDeployment(network: NetworkName): Deployment {
  const raw = JSON.parse(readFileSync(deploymentPath(network), "utf8")) as unknown;
  const d = deploymentSchema.parse(raw);
  if (d.network !== network) throw new Error(`deployments/${network}.json says network ${d.network}`);
  return d;
}

export function saveDeployment(d: Deployment): void {
  const valid = deploymentSchema.parse(d);
  writeFileSync(deploymentPath(valid.network), JSON.stringify(valid, null, 2) + "\n");
}
