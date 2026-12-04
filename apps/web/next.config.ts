import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeEnvFile, parseEnvText } from "@runway/config";
import type { NextConfig } from "next";

// Local builds/dev: Next only reads .env files inside apps/web, but Runway keeps one .env at the repo root.
// Copy ONLY runway-web's public settings from it (never a private key); real env vars (Render) always win.
const WEB_PUBLIC_KEYS = ["NETWORK", "ENS_NAME", "SEPOLIA_RPC_URL", "MAINNET_RPC_URL", "NEXT_PUBLIC_REOWN_PROJECT_ID", "HBAR_USD_FEED_ADDRESS", "USDC_TOKEN_ID", "DEPLOYMENTS_DIR"];
const rootEnv = resolve(process.cwd(), "../../.env");
if (existsSync(rootEnv)) {
  const vars = parseEnvText(decodeEnvFile(readFileSync(rootEnv)).text);
  for (const k of WEB_PUBLIC_KEYS) if (process.env[k] === undefined && vars[k] !== undefined) process.env[k] = vars[k];
}

const nextConfig: NextConfig = {
  // Runway's workspace packages read committed files (deployments JSON) relative to their own location and
  // use Node APIs; load them from node_modules at runtime instead of bundling them.
  serverExternalPackages: ["@runway/config", "@runway/core", "@runway/dex", "@runway/hedera", "@runway/ens"],
  turbopack: {
    // WalletConnect's logger optionally requires these; they are not used in the browser build.
    resolveAlias: {
      "pino-pretty": "./lib/empty-module.js",
      lokijs: "./lib/empty-module.js",
      encoding: "./lib/empty-module.js",
    },
  },
  poweredByHeader: false,
  reactStrictMode: true,
};

export default nextConfig;
