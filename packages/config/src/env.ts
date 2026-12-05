import { z } from "zod";
import { NETWORK_NAMES, type NetworkName } from "./networks.js";

/**
 * Environment variables. Each service loads only the variables for its role, so a
 * leaked agent config never contains the gateway or operator key. Error messages
 * name variables but never print their values.
 */

const hederaId = z.string().regex(/^\d+\.\d+\.\d+$/, "expected a Hedera account ID like 0.0.12345");
const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x-prefixed 20-byte EVM address");
const url = z
  .string()
  .url("expected a URL")
  .refine((u) => u.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u + "/"), {
    message: "expected an https:// URL (http only for localhost)",
  });
const nonEmpty = z.string().min(1, "must not be empty");

const DER_ECDSA_PREFIX = "3030020100300706052b8104000a04220420";
const DER_ED25519_PREFIX = "302e020100300506032b657004220420";

/** ECDSA secp256k1 private key: raw 32-byte hex (optional 0x) or Hedera DER hex. ED25519 is rejected. */
export const ecdsaPrivateKey = z.string().superRefine((raw, ctx) => {
  const v = raw.trim().toLowerCase().replace(/^0x/, "");
  if (v.startsWith(DER_ED25519_PREFIX)) {
    ctx.addIssue({ code: "custom", message: "is an ED25519 key; Runway requires ECDSA secp256k1 keys" });
    return;
  }
  const ok = /^[0-9a-f]{64}$/.test(v) || new RegExp(`^${DER_ECDSA_PREFIX}[0-9a-f]{64}$`).test(v);
  if (!ok) ctx.addIssue({ code: "custom", message: "expected an ECDSA private key (32-byte hex or DER hex)" });
});

const ensName = z
  .string()
  .regex(/^([a-z0-9-]+\.)+eth$/, "expected a lowercase .eth name like runwayagent.eth");

export const ENV_SCHEMAS = {
  NETWORK: z.enum(NETWORK_NAMES),
  RUNWAY_ALLOW_MAINNET: z.literal("yes"),
  OPERATOR_ID: hederaId,
  OPERATOR_PRIVATE_KEY: ecdsaPrivateKey,
  HEDERA_PORTAL_PAT: nonEmpty,
  BOARD1_ID: hederaId,
  BOARD1_EVM: evmAddress,
  BOARD2_ID: hederaId,
  BOARD2_EVM: evmAddress,
  BOARD3_ID: hederaId,
  BOARD3_EVM: evmAddress,
  // Local scripts only (never on Render): two board signatures for setup steps.
  BOARD1_PRIVATE_KEY: ecdsaPrivateKey,
  BOARD2_PRIVATE_KEY: ecdsaPrivateKey,
  BOARD3_PRIVATE_KEY: ecdsaPrivateKey,
  AGENT_ID: hederaId,
  AGENT_PRIVATE_KEY: ecdsaPrivateKey,
  SELLER_ID: hederaId,
  SELLER_PRIVATE_KEY: ecdsaPrivateKey,
  CLIENT_ID: hederaId,
  CLIENT_PRIVATE_KEY: ecdsaPrivateKey,
  GATEWAY_SIGNER_PRIVATE_KEY: ecdsaPrivateKey,
  SEPOLIA_SAFE: evmAddress,
  ENS_NAME: ensName,
  SEPOLIA_RPC_URL: url,
  MAINNET_RPC_URL: url,
  NEXT_PUBLIC_SEPOLIA_RPC_URL: url,
  NEXT_PUBLIC_MAINNET_RPC_URL: url,
  NEXT_PUBLIC_REOWN_PROJECT_ID: nonEmpty,
  LLM_API_KEY: nonEmpty,
  /** The agent's /health URL; the CCIP-Read gateway in runway-web serves live runway from it (Phase 18). */
  AGENT_HEALTH_URL: url,
  /** x402 data seller the agent may buy from (Phase 15); unset = no purchases. */
  DATA_SELLER_URL: url,
  /** A second, competing seller of the same volatility product; the agent scores both and buys the better value. */
  DATA_SELLER_B_URL: url,
  /** x402 live-news product (news category); its risk level raises the decision's stress, never lowers it. */
  DATA_NEWS_URL: url,
  /** Second seller agent hosted by the example seller service (its own payee and price). Unset: seller B off. */
  SELLER_B_ID: hederaId,
  /** Runway Protect example client: the CLIENT's own agent key (local scripts only; never on Render). */
  CLIENT_AGENT_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/, "expected a 32-byte hex private key"),
  SELLER_B_PRICE_TINYBAR: z.string().regex(/^[1-9]\d{0,12}$/, "expected tinybar as a positive integer"),
  SELLER_NEWS_PRICE_TINYBAR: z.string().regex(/^[1-9]\d{0,12}$/, "expected tinybar as a positive integer"),
  /** Price the example seller charges per request, tinybar (default 10000000 = 0.1 HBAR). */
  SELLER_PRICE_TINYBAR: z.string().regex(/^[1-9]\d{0,12}$/, "expected tinybar as a positive integer"),
  /** Which LLM API LLM_API_KEY belongs to. Unset: detected from the key (AIza... = gemini, else anthropic). */
  LLM_PROVIDER: z.enum(["gemini", "anthropic", "nvidia"]),
  /** Model id for decision proposals (defaults: gemini-3.5-flash for AI Studio keys, else claude-haiku-5-5). */
  LLM_MODEL: z.string().regex(/^[a-z0-9.-]+$/, "expected a model id like gemini-3.5-flash"),
  COINGECKO_API_KEY: nonEmpty,
  // Optional overrides of public constants (see networks.ts).
  HBAR_USD_FEED_ADDRESS: evmAddress,
  USDC_TOKEN_ID: hederaId,
} as const;

export type EnvVarName = keyof typeof ENV_SCHEMAS;

/** Virtual names resolved per network: ENS_RPC -> SEPOLIA_RPC_URL on testnet, MAINNET_RPC_URL on mainnet. */
type VirtualVar = "ENS_RPC" | "NEXT_PUBLIC_ENS_RPC";
type VarRef = EnvVarName | VirtualVar;

const BOARD_PUBLIC = ["BOARD1_ID", "BOARD1_EVM", "BOARD2_ID", "BOARD2_EVM", "BOARD3_ID", "BOARD3_EVM"] as const;
const OVERRIDES = ["HBAR_USD_FEED_ADDRESS", "USDC_TOKEN_ID"] as const;

export const ROLES = {
  /** Local setup/deploy scripts on the developer machine. */
  scripts: {
    required: ["OPERATOR_ID", "OPERATOR_PRIVATE_KEY", ...BOARD_PUBLIC, "AGENT_ID", "ENS_NAME", "ENS_RPC"],
    optional: [
      "CLIENT_AGENT_PRIVATE_KEY",
      "HEDERA_PORTAL_PAT",
      "SEPOLIA_SAFE",
      "BOARD1_PRIVATE_KEY",
      "BOARD2_PRIVATE_KEY",
      "BOARD3_PRIVATE_KEY",
      "AGENT_PRIVATE_KEY",
      // pnpm ens:live derives the CCIP-Read signer address from it (the same key is set on runway-web)
      "GATEWAY_SIGNER_PRIVATE_KEY",
      ...OVERRIDES,
    ],
  },
  /** Read-only checks of public infrastructure (scripts/verify-network). */
  verify: {
    required: ["ENS_NAME", "ENS_RPC"],
    optional: ["OPERATOR_ID", ...BOARD_PUBLIC, "AGENT_ID", "SELLER_ID", "CLIENT_ID", "SEPOLIA_SAFE", ...OVERRIDES],
  },
  /** runway-agent on Render: only the agent key. */
  /**
   * runway-agent on Render. Without AGENT_PRIVATE_KEY it runs read-only (observes, never writes). ENS_RPC falls
   * back to the public RPC in networks.ts. LLM / CoinGecko keys are needed from Phases 13 / 15.
   */
  agent: {
    required: ["AGENT_ID", "ENS_NAME"],
    optional: ["AGENT_PRIVATE_KEY", "ENS_RPC", "LLM_API_KEY", "LLM_PROVIDER", "LLM_MODEL", "DATA_SELLER_URL", "DATA_SELLER_B_URL", "DATA_NEWS_URL", "COINGECKO_API_KEY", ...OVERRIDES],
  },
  /** runway-web on Render (includes the CCIP-Read gateway route): only the gateway signer key (required from Phase 18). */
  web: {
    required: ["ENS_NAME"],
    optional: ["ENS_RPC", "NEXT_PUBLIC_ENS_RPC", "NEXT_PUBLIC_REOWN_PROJECT_ID", "GATEWAY_SIGNER_PRIVATE_KEY", "AGENT_HEALTH_URL", ...OVERRIDES],
  },
  /** runway-example-seller: only the seller key. */
  /**
   * runway-example-seller. x402 exact scheme: the facilitator settles and pays fees, the seller only receives, so its
   * account id is enough; the seller key stays optional (and is the only key this service may ever get).
   */
  seller: {
    required: ["SELLER_ID"],
    optional: ["SELLER_PRIVATE_KEY", "SELLER_PRICE_TINYBAR", "SELLER_B_ID", "SELLER_B_PRICE_TINYBAR", "SELLER_NEWS_PRICE_TINYBAR", ...OVERRIDES],
  },
  /** Runway Protect example client. */
  client: {
    required: ["CLIENT_ID", "CLIENT_PRIVATE_KEY", "ENS_NAME", "ENS_RPC"],
    optional: [...OVERRIDES],
  },
} as const satisfies Record<string, { required: readonly VarRef[]; optional: readonly VarRef[] }>;

export type Role = keyof typeof ROLES;

type Concrete<V> = V extends "ENS_RPC" ? "SEPOLIA_RPC_URL" | "MAINNET_RPC_URL"
  : V extends "NEXT_PUBLIC_ENS_RPC" ? "NEXT_PUBLIC_SEPOLIA_RPC_URL" | "NEXT_PUBLIC_MAINNET_RPC_URL"
  : V;

/** Env object handed to a role: required values are strings, optional ones may be undefined. */
export type RoleEnv<R extends Role> = {
  readonly NETWORK: NetworkName;
} & {
  readonly [K in Exclude<(typeof ROLES)[R]["required"][number], VirtualVar>]: string;
} & {
  readonly [K in Concrete<(typeof ROLES)[R]["optional"][number]>]?: string;
};

export class ConfigError extends Error {
  constructor(
    readonly missing: string[],
    readonly invalid: { name: string; reason: string }[],
  ) {
    const parts: string[] = [];
    if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
    if (invalid.length) parts.push(`invalid: ${invalid.map((i) => `${i.name} (${i.reason})`).join("; ")}`);
    super(`Runway config error — ${parts.join(" | ")}. See .env.example.`);
    this.name = "ConfigError";
  }
}

function resolveRef(ref: VarRef, network: NetworkName): EnvVarName {
  if (ref === "ENS_RPC") return network === "testnet" ? "SEPOLIA_RPC_URL" : "MAINNET_RPC_URL";
  if (ref === "NEXT_PUBLIC_ENS_RPC") return network === "testnet" ? "NEXT_PUBLIC_SEPOLIA_RPC_URL" : "NEXT_PUBLIC_MAINNET_RPC_URL";
  return ref;
}

type RawEnv = Record<string, string | undefined>;

/**
 * Validate the environment for one role. Only the role's variables are returned.
 * Mainnet requires RUNWAY_ALLOW_MAINNET=yes as an explicit second switch.
 */
export function loadEnv<R extends Role>(role: R, raw: RawEnv = process.env): RoleEnv<R> {
  const missing: string[] = [];
  const invalid: { name: string; reason: string }[] = [];
  const read = (name: string) => {
    const v = raw[name];
    return v === undefined || v.trim() === "" ? undefined : v.trim();
  };

  const networkRaw = read("NETWORK");
  if (!networkRaw) throw new ConfigError(["NETWORK"], []);
  const net = ENV_SCHEMAS.NETWORK.safeParse(networkRaw);
  if (!net.success) throw new ConfigError([], [{ name: "NETWORK", reason: `expected one of ${NETWORK_NAMES.join(", ")}` }]);
  const network = net.data;
  if (network === "mainnet" && read("RUNWAY_ALLOW_MAINNET") !== "yes") {
    throw new ConfigError([], [{ name: "NETWORK", reason: "mainnet requires RUNWAY_ALLOW_MAINNET=yes" }]);
  }

  const out: Record<string, string> = { NETWORK: network };
  const spec = ROLES[role];
  const check = (ref: VarRef, required: boolean) => {
    const name = resolveRef(ref, network);
    const value = read(name);
    if (value === undefined) {
      if (required) missing.push(name);
      return;
    }
    const res = ENV_SCHEMAS[name].safeParse(value);
    if (!res.success) {
      invalid.push({ name, reason: res.error.issues[0]?.message ?? "invalid" });
      return;
    }
    out[name] = value;
  };
  for (const ref of spec.required) check(ref, true);
  for (const ref of spec.optional) check(ref, false);

  if (missing.length || invalid.length) throw new ConfigError(missing, invalid);
  return Object.freeze(out) as unknown as RoleEnv<R>;
}
