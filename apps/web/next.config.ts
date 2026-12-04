import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Runway's workspace packages read committed files (deployments JSON) relative to their own location and
  // use Node APIs; load them from node_modules at runtime instead of bundling them.
  serverExternalPackages: ["@runway/config", "@runway/core", "@runway/hedera", "@runway/ens"],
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
