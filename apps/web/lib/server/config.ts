import "server-only";
// runway-web server config. Reads only public values; no private keys are needed to render.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deploymentSchema, loadConfig, NETWORKS, stableToken, type Deployment, type NetworkName, type StableToken } from "@runway/config";

export interface WebConfig {
  network: NetworkName;
  ensName: string;
  ensRpcUrl: string;
  ensRpcIsPublicFallback: boolean;
  reownProjectId: string | null;
  constants: (typeof NETWORKS)[NetworkName];
  deployment: Deployment | null;
  /** USDC, or on testnet the recorded stand-in (rtUSD) when no testnet USDC was available. */
  stable: StableToken;
  /** Why the deployments file could not be read (shown in empty states). */
  deploymentError: string | null;
  /** Repository root the deployments file was found under (plan files are recorded relative to it). */
  repoRoot: string | null;
}

/**
 * The committed public deployments file (packages/config/deployments/<network>.json). Read by explicit path:
 * bundlers rewrite import.meta.url, so the package's own relative loader cannot be used from Next.
 * DEPLOYMENTS_DIR overrides the location; otherwise it is found from the app's working directory.
 */
function readDeployment(network: NetworkName): { deployment: Deployment | null; error: string | null; repoRoot: string | null } {
  const dirs = [process.env.DEPLOYMENTS_DIR, resolve(process.cwd(), "../../packages/config/deployments"), resolve(process.cwd(), "packages/config/deployments")].filter(
    (d): d is string => !!d,
  );
  for (const dir of dirs) {
    const file = join(dir, `${network}.json`);
    if (!existsSync(file)) continue;
    try {
      return { deployment: deploymentSchema.parse(JSON.parse(readFileSync(file, "utf8"))), error: null, repoRoot: resolve(dir, "../../..") };
    } catch (e) {
      return { deployment: null, error: `${file}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`, repoRoot: null };
    }
  }
  return { deployment: null, error: `deployments/${network}.json not found (looked in ${dirs.join(", ")})`, repoRoot: null };
}

let memo: WebConfig | null = null;

export function webConfig(): WebConfig {
  if (memo) return memo;
  const cfg = loadConfig("web");
  const { deployment, error: deploymentError, repoRoot } = readDeployment(cfg.network);
  const e = cfg.env as Record<string, string | undefined>;
  memo = {
    network: cfg.network,
    ensName: e.ENS_NAME!,
    ensRpcUrl: cfg.ensRpcUrl ?? cfg.constants.ens.publicRpcUrl,
    ensRpcIsPublicFallback: !cfg.ensRpcUrl,
    reownProjectId: e.NEXT_PUBLIC_REOWN_PROJECT_ID ?? null,
    constants: cfg.constants,
    deployment,
    stable: stableToken(cfg, deployment),
    deploymentError,
    repoRoot,
  };
  return memo;
}
