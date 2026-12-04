import { Badge } from "@/components/ui/badge";

export function NetworkBadge({ network, ensChain }: { network: "testnet" | "mainnet"; ensChain: string }) {
  return (
    <Badge variant={network === "testnet" ? "warning" : "default"} title={`Hedera ${network} · ENS on ${ensChain}`}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      Hedera {network} · ENS {ensChain}
    </Badge>
  );
}
