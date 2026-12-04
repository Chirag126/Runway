import { z } from "zod";

/**
 * Public, per-network constants. Every on-chain ID the code uses comes from here
 * (or an env override in env.ts) — never from application code.
 * Sources and verification dates are in docs/EVIDENCE.md.
 */

export const NETWORK_NAMES = ["testnet", "mainnet"] as const;
export type NetworkName = (typeof NETWORK_NAMES)[number];

const hederaId = z.string().regex(/^\d+\.\d+\.\d+$/, "expected a Hedera ID like 0.0.12345");
const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x-prefixed 20-byte address");
const httpsUrl = z.string().url().startsWith("https://");

export const networkConstantsSchema = z.object({
  name: z.enum(NETWORK_NAMES),
  hedera: z.object({
    chainId: z.number().int(),
    caip2: z.string(), // x402 network id, e.g. "hedera:testnet"
    jsonRpcUrl: httpsUrl,
    mirrorUrl: httpsUrl,
    hashscanUrl: httpsUrl,
    scheduleServiceAddress: evmAddress, // HIP-755 / HIP-1215 system contract (0x16b)
  }),
  ens: z.object({
    chainId: z.number().int(),
    chainName: z.enum(["sepolia", "mainnet"]),
    /** Keyless public RPC, used by runway-web only when no SEPOLIA_RPC_URL / MAINNET_RPC_URL is configured. */
    publicRpcUrl: httpsUrl,
    /** true once ENSv2 resolution is live on this chain (ENS deployments page). */
    ensv2Live: z.boolean(),
    /** Canonical upgradable Universal Resolver proxy: follows whichever version is live. */
    universalResolverProxy: evmAddress,
    universalResolverV2: evmAddress,
    rootRegistry: evmAddress,
    ethRegistry: evmAddress,
    ethRegistrar: evmAddress,
    permissionedResolverImpl: evmAddress,
    verifiableFactory: evmAddress,
    /** UserRegistry implementation for subname registries (VerifiableFactory proxy). Sepolia only for now. */
    userRegistryImpl: evmAddress.optional(),
  }),
  oracle: z.object({
    /** Chainlink HBAR/USD push feed on Hedera. Mainnet must be supplied via HBAR_USD_FEED_ADDRESS. */
    hbarUsdFeed: evmAddress.nullable(),
    /** Max acceptable age of the feed's updatedAt, seconds. Looser on testnet (disclosed). */
    maxAgeSec: z.number().int().positive(),
    /** Max move from the last accepted price before confirmation is needed, bps. */
    maxMoveBps: z.number().int().positive().max(9_999),
    /** Consecutive fresh, agreeing readings (distinct rounds) that confirm a large move. */
    recoveryReads: z.number().int().min(1).max(10),
    /** Max distance between oracle and SaucerSwap pool price, bps. */
    dexBandBps: z.number().int().positive().max(9_999),
  }),
  saucerswap: z.object({
    whbarContract: hederaId,
    whbarToken: hederaId,
    whbarHelper: hederaId,
    v1Factory: hederaId,
    v1Router: hederaId,
    v2Factory: hederaId,
    v2SwapRouter: hederaId,
    v2QuoterV2: hederaId,
    v2PositionManager: hederaId,
    /** Candidate V2 fee tiers to probe for pools (hundredths of a bip). */
    v2FeeTiers: z.array(z.number().int().positive()),
    restApiUrl: httpsUrl,
  }),
  tokens: z.object({
    usdc: z.object({ id: hederaId, decimals: z.literal(6) }),
  }),
  x402: z.object({
    facilitatorUrl: httpsUrl,
  }),
});

export type NetworkConstants = z.infer<typeof networkConstantsSchema>;

const SCHEDULE_SERVICE = "0x000000000000000000000000000000000000016b";

const RAW_NETWORKS: Record<NetworkName, NetworkConstants> = {
  testnet: {
    name: "testnet",
    hedera: {
      chainId: 296,
      caip2: "hedera:testnet",
      jsonRpcUrl: "https://testnet.hashio.io/api",
      mirrorUrl: "https://testnet.mirrornode.hedera.com",
      hashscanUrl: "https://hashscan.io/testnet",
      scheduleServiceAddress: SCHEDULE_SERVICE,
    },
    ens: {
      chainId: 11155111,
      chainName: "sepolia",
      publicRpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
      ensv2Live: true,
      universalResolverProxy: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
      universalResolverV2: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
      rootRegistry: "0xb458d6a3a77919449d03e7a6903c26827c1ec43f",
      ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
      ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
      permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
      verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
      userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
    },
    oracle: {
      hbarUsdFeed: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a",
      maxAgeSec: 172_800, // 48 h: testnet feeds update rarely; tuned from verify output
      maxMoveBps: 2_000,
      recoveryReads: 3,
      dexBandBps: 300,
    },
    saucerswap: {
      whbarContract: "0.0.15057",
      whbarToken: "0.0.15058",
      whbarHelper: "0.0.5286055",
      v1Factory: "0.0.9959",
      v1Router: "0.0.19264",
      v2Factory: "0.0.1197038",
      v2SwapRouter: "0.0.1414040",
      v2QuoterV2: "0.0.1390002",
      v2PositionManager: "0.0.1308184",
      v2FeeTiers: [500, 1500, 3000, 10000],
      restApiUrl: "https://test-api.saucerswap.finance",
    },
    tokens: { usdc: { id: "0.0.429274", decimals: 6 } },
    x402: { facilitatorUrl: "https://api.testnet.blocky402.com" },
  },
  mainnet: {
    name: "mainnet",
    hedera: {
      chainId: 295,
      caip2: "hedera:mainnet",
      jsonRpcUrl: "https://mainnet.hashio.io/api",
      mirrorUrl: "https://mainnet.mirrornode.hedera.com",
      hashscanUrl: "https://hashscan.io/mainnet",
      scheduleServiceAddress: SCHEDULE_SERVICE,
    },
    ens: {
      chainId: 1,
      chainName: "mainnet",
      publicRpcUrl: "https://ethereum-rpc.publicnode.com",
      ensv2Live: false, // deployed but not live as of 2026-12-03; mainnet resolves via ENSv1
      universalResolverProxy: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
      universalResolverV2: "0x06fdd07f007adac667177b46ab2eb9a75132cfd5",
      rootRegistry: "0x2553c09be6447beffdb86fa622ad41fb8f77a91e",
      ethRegistry: "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2",
      ethRegistrar: "0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81",
      permissionedResolverImpl: "0x565b0f456a04ac9b48758190e90030623cff57c5",
      verifiableFactory: "0x77510ba162dfea3d8989e3f0928a691b345730d2",
    },
    oracle: {
      hbarUsdFeed: null, // set HBAR_USD_FEED_ADDRESS from Chainlink's feed page (network = Hedera)
      maxAgeSec: 90_000, // 25 h: above a 24 h heartbeat; tuned from verify output
      maxMoveBps: 2_000,
      recoveryReads: 3,
      dexBandBps: 200,
    },
    saucerswap: {
      whbarContract: "0.0.1456985",
      whbarToken: "0.0.1456986",
      whbarHelper: "0.0.5808826",
      v1Factory: "0.0.1062784",
      v1Router: "0.0.3045981",
      v2Factory: "0.0.3946833",
      v2SwapRouter: "0.0.3949434",
      v2QuoterV2: "0.0.3949424",
      v2PositionManager: "0.0.4053945",
      v2FeeTiers: [500, 1500, 3000, 10000],
      restApiUrl: "https://api.saucerswap.finance",
    },
    tokens: { usdc: { id: "0.0.456858", decimals: 6 } },
    x402: { facilitatorUrl: "https://api.blocky402.com" },
  },
};

/** Validated network constants. Throws at import time if the table above is malformed. */
export const NETWORKS: Readonly<Record<NetworkName, NetworkConstants>> = Object.freeze({
  testnet: networkConstantsSchema.parse(RAW_NETWORKS.testnet),
  mainnet: networkConstantsSchema.parse(RAW_NETWORKS.mainnet),
});

/** Long-zero EVM address for a Hedera entity ID (shard and realm 0 only). */
export function hederaIdToEvmAddress(id: string): `0x${string}` {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(id);
  if (!m) throw new Error(`not a Hedera ID: ${id}`);
  const [, shard, realm, num] = m;
  if (shard !== "0" || realm !== "0") throw new Error(`only shard 0 / realm 0 supported: ${id}`);
  return `0x${BigInt(num!).toString(16).padStart(40, "0")}`;
}
