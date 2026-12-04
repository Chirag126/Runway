import "server-only";
// runway-web server config. Reads only public values; no private keys are needed to render.
import { loadConfig, loadDeployment, NETWORKS, type Deployment, type NetworkName } from "@runway/config";

export interface WebConfig {
  network: NetworkName;
  ensName: string;
  ensRpcUrl: string;
  ensRpcIsPublicFallback: boolean;
  reownProjectId: string | null;
  constants: (typeof NETWORKS)[NetworkName];
  deployment: Deployment | null;
}

let memo: WebConfig | null = null;

export function webConfig(): WebConfig {
  if (memo) return memo;
  const cfg = loadConfig("web");
  let deployment: Deployment | null = null;
  try {
    deployment = loadDeployment(cfg.network);
  } catch {
    deployment = null;
  }
  const e = cfg.env as Record<string, string | undefined>;
  memo = {
    network: cfg.network,
    ensName: e.ENS_NAME!,
    ensRpcUrl: cfg.ensRpcUrl ?? cfg.constants.ens.publicRpcUrl,
    ensRpcIsPublicFallback: !cfg.ensRpcUrl,
    reownProjectId: e.NEXT_PUBLIC_REOWN_PROJECT_ID ?? null,
    constants: cfg.constants,
    deployment,
  };
  return memo;
}
