import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NetworkBadge } from "@/components/wallet/network-badge";
import { WalletBar } from "@/components/wallet/wallet-bar";
import { webConfig } from "@/lib/server/config";
import "./globals.css";

// Every page shows live chain data and reads runtime config: render at request time, never at build time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Runway — AI treasury agent",
  description: "A board-approved crisis plan that runs on Hedera even when the agent is down. Policy and identity on ENS.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  const cfg = webConfig();
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen antialiased">
        <div className="border-b border-warning/30 bg-warning/10 px-6 py-1.5 text-center text-xs text-warning">
          UNAUDITED hackathon software. {cfg.network === "testnet" ? "Testnet only: Hedera testnet + Sepolia ENS." : "Mainnet with tiny caps; pause is armed."}
        </div>
        <header className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-6 py-4">
          <nav className="flex items-center gap-5">
            <a href="/" className="text-lg font-semibold tracking-tight">
              Runway
            </a>
            <a href={`/n/${cfg.ensName}`} className="text-sm text-muted-foreground hover:text-foreground">
              Treasury
            </a>
            <a href="/log" className="text-sm text-muted-foreground hover:text-foreground">
              Log
            </a>
            <a href="/users" className="text-sm text-muted-foreground hover:text-foreground">
              Users
            </a>
            <a href="/me" className="text-sm text-muted-foreground hover:text-foreground">
              For your wallet
            </a>
          </nav>
          <div className="flex items-center gap-3">
            <NetworkBadge network={cfg.network} ensChain={cfg.constants.ens.chainName} />
            <WalletBar projectId={cfg.reownProjectId} network={cfg.network} />
          </div>
        </header>
        {children}
        <footer className="mx-auto max-w-6xl px-6 py-8 text-xs text-muted-foreground">Runway · ETHGlobal Agentic Markets · Hedera + ENS</footer>
      </body>
    </html>
  );
}
