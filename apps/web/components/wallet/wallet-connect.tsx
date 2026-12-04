"use client";
// Reown AppKit with two adapters (as recommended by @hashgraph/hedera-wallet-connect):
//   - WagmiAdapter for EVM chains: Sepolia (board Safe, ENS) and Hedera EVM (chain 296/295)
//   - HederaAdapter (native `hedera` namespace) so HashPack connects with its Hedera account
// If the native Hedera provider cannot start, we fall back to EVM-only and say so.
import { HederaAdapter, HederaChainDefinition, HederaProvider, hederaNamespace } from "@hashgraph/hedera-wallet-connect";
import { WagmiAdapter } from "@reown/appkit-adapter-wagmi";
import { mainnet, sepolia } from "@reown/appkit/networks";
import { createAppKit, useAppKit, useAppKitAccount, useAppKitNetwork } from "@reown/appkit/react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

type Net = "testnet" | "mainnet";
let started: Promise<{ hederaNative: boolean }> | null = null;
/** The wagmi config behind AppKit's EVM adapter (MetaMask, or HashPack over WalletConnect EVM): /me signs with it. */
let wagmiConfigRef: WagmiAdapter["wagmiConfig"] | null = null;
export function walletWagmiConfig(): WagmiAdapter["wagmiConfig"] | null {
  return wagmiConfigRef;
}
/** Starts AppKit (idempotent) and resolves once the wagmi config exists. */
export async function ensureWallet(projectId: string, network: Net) {
  await start(projectId, network);
  return wagmiConfigRef;
}

function start(projectId: string, network: Net) {
  if (started) return started;
  started = (async () => {
    const metadata = {
      name: "Runway",
      description: "AI treasury agent: board-approved crisis plan on Hedera, policy on ENS",
      url: window.location.origin,
      icons: [`${window.location.origin}/icon.svg`],
    };
    const evmNetworks = network === "testnet" ? [sepolia, HederaChainDefinition.EVM.Testnet] : [mainnet, HederaChainDefinition.EVM.Mainnet];
    const nativeNetworks = network === "testnet" ? [HederaChainDefinition.Native.Testnet] : [HederaChainDefinition.Native.Mainnet];
    const wagmiAdapter = new WagmiAdapter({ projectId, networks: evmNetworks as never, ssr: false });
    wagmiConfigRef = wagmiAdapter.wagmiConfig;
    try {
      const universalProvider = await HederaProvider.init({ projectId, metadata });
      const hederaAdapter = new HederaAdapter({ projectId, networks: nativeNetworks as never, namespace: hederaNamespace });
      createAppKit({
        adapters: [wagmiAdapter, hederaAdapter] as never,
        // @hashgraph/hedera-wallet-connect documents this cast: HederaProvider extends the universal provider.
        universalProvider: universalProvider as never,
        projectId,
        metadata,
        networks: [...evmNetworks, ...nativeNetworks] as never,
        features: { analytics: false, email: false, socials: false },
      });
      return { hederaNative: true };
    } catch (e) {
      console.warn("Hedera native wallet provider unavailable; EVM wallets only", e);
      createAppKit({ adapters: [wagmiAdapter], projectId, metadata, networks: evmNetworks as never, features: { analytics: false, email: false, socials: false } });
      return { hederaNative: false };
    }
  })();
  return started;
}

export default function WalletConnect({ projectId, network }: { projectId: string; network: Net }) {
  const [ready, setReady] = useState<{ hederaNative: boolean } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    start(projectId, network).then(setReady, (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  }, [projectId, network]);
  if (failed) {
    return (
      <Button variant="outline" size="sm" disabled title={failed}>
        Wallet unavailable
      </Button>
    );
  }
  if (!ready) {
    return (
      <Button variant="outline" size="sm" disabled>
        Wallet…
      </Button>
    );
  }
  return <Connected hederaNative={ready.hederaNative} />;
}

function Connected({ hederaNative }: { hederaNative: boolean }) {
  const { open } = useAppKit();
  const { address, isConnected } = useAppKitAccount();
  const { caipNetwork } = useAppKitNetwork();
  if (isConnected && address) {
    return (
      <button type="button" onClick={() => open({ view: "Account" })} className="flex items-center gap-2" title="Open wallet">
        <Badge variant="outline">{caipNetwork?.name ?? "connected"}</Badge>
        <span className="font-mono text-xs">{address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address}</span>
      </button>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Button size="sm" variant="outline" onClick={() => open({ view: "Connect", namespace: "eip155" })}>
        Connect wallet
      </Button>
      {hederaNative ? (
        <Button size="sm" onClick={() => open({ view: "Connect", namespace: hederaNamespace as never })}>
          HashPack
        </Button>
      ) : null}
    </div>
  );
}
