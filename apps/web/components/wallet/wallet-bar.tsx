"use client";
// Wallet UI is loaded only in the browser (AppKit needs `window`); the page renders fully without it.
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";

const WalletConnect = dynamic(() => import("./wallet-connect"), {
  ssr: false,
  loading: () => (
    <Button variant="outline" size="sm" disabled>
      Wallet…
    </Button>
  ),
});

export function WalletBar({ projectId, network }: { projectId: string | null; network: "testnet" | "mainnet" }) {
  if (!projectId) {
    return (
      <Button variant="outline" size="sm" disabled title="Set NEXT_PUBLIC_REOWN_PROJECT_ID on runway-web to enable wallet connect">
        Connect (not configured)
      </Button>
    );
  }
  return <WalletConnect projectId={projectId} network={network} />;
}
