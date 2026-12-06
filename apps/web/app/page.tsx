import { Suspense } from "react";
import { ChecksLeftCard, ExecutionsCard, PriceCard } from "@/components/profile/cards";
import { CardSkeleton } from "@/components/status/card-shell";
import { AgentCard, BoardCard, PlanCard, PolicyCard, TreasuryCard } from "@/components/status/cards";
import { getPolicy } from "@/lib/server/data";
import { getUsers } from "@/lib/server/users-data";
import { fmtHbar } from "@/lib/format";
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
        <a href={`/n/${cfg.ensName}`} className="mt-6 inline-block rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
          Public profile: {cfg.ensName} →
        </a>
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
        <Suspense fallback={<CardSkeleton title="HBAR price (guarded)" />}>
          <PriceCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Plan checks funded" />}>
          <ChecksLeftCard />
        </Suspense>
      </section>
      <section className="mt-4" aria-label="Users">
        <Suspense fallback={<CardSkeleton title="Wallets protected" />}>
          <UsersStrip />
        </Suspense>
      </section>
      <section className="mt-4" aria-label="Recent swaps">
        <Suspense fallback={<CardSkeleton title="Recent swaps (HCS)" />}>
          <ExecutionsCard limit={8} swapsOnly />
        </Suspense>
      </section>
      {cfg.ensRpcIsPublicFallback ? <p className="mt-8 text-xs text-muted-foreground">ENS reads use a public Sepolia RPC.</p> : null}
    </main>
  );
}

async function UsersStrip() {
  const u = await getUsers().catch(() => null);
  if (!u) return null;
  const t = u.totals;
  return (
    <a href="/users" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm hover:bg-muted/40">
      <span>
        <span className="font-medium">{t.wallets} wallets</span> use Runway · {t.plans} crash plans ({t.activePlans} running) · {t.names} ENS names · {t.ownAgents} agents on Runway Protect ·{" "}
        {fmtHbar(BigInt(t.soldTinybar))} HBAR sold by plans on their own
      </span>
      <span className="text-primary">See all users →</span>
    </a>
  );
}
