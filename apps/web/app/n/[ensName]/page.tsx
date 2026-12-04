// Public profile of a Runway treasury, addressed by its ENS name: runway (recomputed from the chains and checked
// against the signed live.<name> CCIP-Read value), board policy, the -30% case, the commit-to-execute hash check and
// every execution on HCS. All of it is read from Hedera and ENS; the page is correct while the agent is down.
import type { Metadata } from "next";
import { Suspense } from "react";
import { ExecutionsCard, HashCheckCard, MarketCard, RunwayCard, ShockCard } from "@/components/profile/cards";
import { CardSkeleton } from "@/components/status/card-shell";
import { BoardCard, PolicyCard } from "@/components/status/cards";
import { Ext } from "@/components/status/ext";
import { ensApp, etherscan, hashscan } from "@/lib/links";
import { webConfig } from "@/lib/server/config";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ ensName: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { ensName } = await params;
  return { title: `${decodeURIComponent(ensName)} · Runway` };
}

export default async function Profile({ params }: Params) {
  const name = decodeURIComponent((await params).ensName).toLowerCase();
  const c = webConfig();
  const chain = c.constants.ens.chainName;
  if (name !== c.ensName.toLowerCase()) {
    return (
      <main className="mx-auto max-w-3xl px-6 py-16">
        <h1 className="text-2xl font-semibold">{name}</h1>
        <p className="mt-3 text-muted-foreground">
          This Runway deployment serves <a className="text-primary underline-offset-4 hover:underline" href={`/n/${c.ensName}`}>{c.ensName}</a> on {c.network}. {name} is not a Runway treasury here.
        </p>
      </main>
    );
  }
  const d = c.deployment;
  return (
    <main className="mx-auto max-w-6xl px-6 pb-16">
      <section className="py-10">
        <p className="text-sm text-primary">Runway treasury · public profile</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">{name}</h1>
        <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
          <Ext href={ensApp(chain, name)} mono={false}>
            ENS ({chain})
          </Ext>
          {d?.treasury ? <Ext href={hashscan(c.constants.hedera.hashscanUrl, "account", d.treasury.id)}>treasury {d.treasury.id}</Ext> : null}
          {d?.ens?.safe ? <Ext href={etherscan(chain, "address", d.ens.safe)}>board Safe {d.ens.safe.slice(0, 8)}…</Ext> : null}
          {d?.ens?.resolver ? <Ext href={etherscan(chain, "address", d.ens.resolver.address)}>policy resolver</Ext> : null}
          {d?.topics?.decisions ? <Ext href={hashscan(c.constants.hedera.hashscanUrl, "topic", d.topics.decisions.id)}>decisions topic</Ext> : null}
          {d?.topics?.plans ? <Ext href={hashscan(c.constants.hedera.hashscanUrl, "topic", d.topics.plans.id)}>plans topic</Ext> : null}
        </p>
      </section>
      <section className="grid gap-4 lg:grid-cols-2" aria-label="Runway">
        <Suspense fallback={<CardSkeleton title="Runway (recomputed from the chains)" />}>
          <RunwayCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="What happens at −30%" />}>
          <ShockCard />
        </Suspense>
      </section>
      <section className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Policy and plan">
        <Suspense fallback={<CardSkeleton title="Board policy (ENS)" />}>
          <PolicyCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Hash check (commit-to-execute)" />}>
          <HashCheckCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Board signers (ENSIP-28)" />}>
          <BoardCard />
        </Suspense>
      </section>
      <section className="mt-4 grid gap-4 lg:grid-cols-2" aria-label="Executions and data market">
        <Suspense fallback={<CardSkeleton title="Executions (HCS)" />}>
          <ExecutionsCard limit={20} />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Data market and agent identity" />}>
          <MarketCard />
        </Suspense>
      </section>
      <p className="mt-6 text-xs text-muted-foreground">
        Every figure is read from Hedera and ENS on request. The runway is recomputed here with the agent&apos;s own function and compared with the signed CCIP-Read answer of live.{name}.
      </p>
    </main>
  );
}
