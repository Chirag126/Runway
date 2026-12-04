import { loadEnv, type Role, type RoleEnv } from "./env.js";
import { NETWORKS, type NetworkConstants, type NetworkName } from "./networks.js";

export * from "./deployments.js";
export * from "./dotenv.js";
export * from "./env.js";
export * from "./networks.js";
export * from "./stable.js";

export interface RunwayConfig<R extends Role> {
  readonly network: NetworkName;
  /** Public constants for the selected network, with env overrides applied. */
  readonly constants: NetworkConstants;
  /** ENS RPC URL for the selected network (Sepolia on testnet, Ethereum on mainnet), if the role has one. */
  readonly ensRpcUrl: string | undefined;
  /** Only the env variables this role is allowed to see. */
  readonly env: RoleEnv<R>;
}

/** Load and validate config for one service role. Throws ConfigError naming every bad variable. */
export function loadConfig<R extends Role>(
  role: R,
  raw: Record<string, string | undefined> = process.env,
): RunwayConfig<R> {
  const env = loadEnv(role, raw);
  const network = env.NETWORK;
  const base = NETWORKS[network];
  const e = env as Record<string, string | undefined>;

  const constants: NetworkConstants = structuredClone(base);
  if (e.HBAR_USD_FEED_ADDRESS) constants.oracle.hbarUsdFeed = e.HBAR_USD_FEED_ADDRESS;
  if (e.USDC_TOKEN_ID) constants.tokens.usdc.id = e.USDC_TOKEN_ID;

  const ensRpcUrl = network === "testnet" ? e.SEPOLIA_RPC_URL : e.MAINNET_RPC_URL;

  return Object.freeze({ network, constants: deepFreeze(constants), ensRpcUrl, env });
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}
