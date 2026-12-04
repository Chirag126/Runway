import { Suspense } from "react";
import { CardSkeleton } from "@/components/status/card-shell";
import { AgentCard, BoardCard, PlanCard, PolicyCard, TreasuryCard } from "@/components/status/cards";
import { getPolicy } from "@/lib/server/data";
import { webConfig } from "@/lib/server/config";

// Live chain data on every request (with a 30 s server cache); never prerendered at build time.
export const dynamic = "force-dynamic";

export default async function Home() {
  const cfg = webConfig();
  const policy = await getPolicy();
  const heartbeat = policy.state === "ok" ? policy.data.policy.heartbeatTimeoutSec : null;
  return (
    <main className="mx-auto max-w-6xl px-6 pb-16">
      <section className="py-12">
        <p className="text-sm text-primary">AI treasury agent · Hedera + ENS</p>
        <h1 className="mt-2 max-w-3xl text-3xl font-semibold tracking-tight sm:text-4xl">A crisis plan the board approves in calm times, that runs on Hedera even if the agent is down.</h1>
        <p className="mt-4 max-w-2xl text-muted-foreground">
          Runway writes a stress-tested plan, the board approves its hash on {cfg.ensName}, and a Hedera contract checks and executes it on its own schedule. Everything below is read live from Hedera and ENS: no Runway server is in the path.
        </p>
      </section>
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Live status">
        <Suspense fallback={<CardSkeleton title="Board policy (ENS)" />}>
          <PolicyCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Treasury (Hedera)" />}>
          <TreasuryCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Crisis plan (on Hedera)" />}>
          <PlanCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Board signers (ENSIP-28)" />}>
          <BoardCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Runway agent" />}>
          <AgentCard heartbeatTimeoutSec={heartbeat} />
        </Suspense>
      </section>
      {cfg.ensRpcIsPublicFallback ? <p className="mt-8 text-xs text-muted-foreground">ENS reads use a public Sepolia RPC.</p> : null}
    </main>
  );
}
