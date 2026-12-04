"use client";
// The /me app needs `window` (AppKit, wallets): load it in the browser only.
import dynamic from "next/dynamic";

const MeApp = dynamic(() => import("./me-app"), { ssr: false, loading: () => <p className="text-sm text-muted-foreground">Loading…</p> });

export function MeLoader({ projectId, network }: { projectId: string | null; network: "testnet" | "mainnet" }) {
  return <MeApp projectId={projectId} network={network} />;
}
