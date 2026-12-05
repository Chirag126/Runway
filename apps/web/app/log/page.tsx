// Decision log and data marketplace: every message the agent and the board scripts wrote to HCS, newest first,
// paginated from the mirror node; malformed or foreign messages are skipped (and counted). Next to it, the
// marketplace: the agent's demand board, the competing sellers' scores and the latest news digest, read from ENS.
import type { Metadata } from "next";
import { Suspense } from "react";
import { MarketCard } from "@/components/profile/cards";
import { CardSkeleton } from "@/components/status/card-shell";
import { Ext } from "@/components/status/ext";
import { Badge } from "@/components/ui/badge";
import { hashscan, mirrorMessage } from "@/lib/links";
import { FILTERS, type Filter } from "@/lib/log";
import { webConfig } from "@/lib/server/config";
import { getLogPage, topicFor, TOPICS, type TopicName } from "@/lib/server/log-data";
import { getDemand } from "@/lib/server/profile-data";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Decision log · Runway" };

type Search = { searchParams: Promise<{ topic?: string; filter?: string; before?: string }> };

function href(topic: string, filter: string, before?: number | null) {
  const q = new URLSearchParams({ topic, filter, ...(before ? { before: String(before) } : {}) });
  return `/log?${q}`;
}

async function Demand() {
  const d = await getDemand();
  return (
    <div className="rounded-lg border p-4 text-sm">
      <p className="font-medium">Demand board (ENS buy.*)</p>
      {d.state === "ok" ? (
        Object.entries(d.data).map(([k, v]) => (
          <p key={k} className="mt-1 break-all text-xs text-muted-foreground">
            <span className="font-mono text-foreground">{k}</span> {v || "(empty)"}
          </p>
        ))
      ) : (
        <p className="text-xs text-muted-foreground">{d.state === "empty" ? d.reason : d.error}</p>
      )}
    </div>
  );
}

export default async function LogPage({ searchParams }: Search) {
  const sp = await searchParams;
  const filter: Filter = sp.filter && sp.filter in FILTERS ? (sp.filter as Filter) : "all";
  const asked: TopicName = (TOPICS as readonly string[]).includes(sp.topic ?? "") ? (sp.topic as TopicName) : "decisions";
  // a filter always opens the topic its messages live on (swaps on "governance" was always empty)
  const topic = topicFor(filter, asked);
  const before = sp.before && /^\d+$/.test(sp.before) ? Number(sp.before) : null;
  const c = webConfig();
  const hs = c.constants.hedera.hashscanUrl;
  const page = await getLogPage(topic, filter, before);
  return (
    <main className="mx-auto max-w-6xl px-6 pb-16">
      <section className="py-10">
        <p className="text-sm text-primary">Decision log and data marketplace</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Everything Runway decided, bought and executed</h1>
        <p className="mt-3 max-w-2xl text-muted-foreground">Read from Hedera Consensus Service through the mirror node. Each line links to its message and to any transaction it names.</p>
      </section>
      <section className="mb-4 grid gap-4 lg:grid-cols-2">
        <Suspense fallback={<CardSkeleton title="Data market and agent identity" />}>
          <MarketCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton title="Demand board" />}>
          <Demand />
        </Suspense>
      </section>
      <nav className="mb-3 flex flex-wrap gap-2 text-sm">
        {TOPICS.map((t) => (
          <a key={t} href={href(t, filter)} className={`rounded-md border px-3 py-1 ${t === topic ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
            {t}
          </a>
        ))}
        <span className="mx-2 text-muted-foreground">|</span>
        {(Object.keys(FILTERS) as Filter[]).map((f) => (
          <a key={f} href={href(topic, f)} className={`rounded-md border px-3 py-1 ${f === filter ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
            {f}
          </a>
        ))}
      </nav>
      {page.state !== "ok" ? (
        <p className="text-sm text-muted-foreground">{page.state === "empty" ? page.reason : `Mirror read failed: ${page.error}`}</p>
      ) : (
        <div className="rounded-lg border">
          <div className="flex items-center justify-between border-b px-4 py-2 text-xs text-muted-foreground">
            <span>
              topic <Ext href={hashscan(hs, "topic", page.data.topicId)}>{page.data.topicId}</Ext>
              {page.data.before ? ` · before #${page.data.before}` : " · newest"}
            </span>
            {page.data.skipped ? <Badge variant="warning">{page.data.skipped} malformed skipped</Badge> : <span>no malformed messages on this page</span>}
          </div>
          <ul className="divide-y text-sm">
            {page.data.entries.length === 0 ? <li className="px-4 py-3 text-muted-foreground">No {filter === "all" ? "" : `${filter} `}messages on this page.</li> : null}
            {page.data.entries.map((e) => (
              <li key={e.sequence} className="px-4 py-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    <span className="font-medium">{e.type}</span> <span className="font-mono text-xs text-muted-foreground">{e.id}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">{e.ts.replace("T", " ").replace("Z", " UTC")}</span>
                </div>
                {e.summary ? <p className="text-xs text-muted-foreground">{e.summary}</p> : null}
                <p className="flex flex-wrap gap-x-3 text-xs">
                  <Ext href={mirrorMessage(c.constants.hedera.mirrorUrl, page.data.topicId, e.sequence)}>{`#${e.sequence}`}</Ext>
                  {e.refs.map((r) => (
                    <Ext key={`${r.kind}${r.id}`} href={hashscan(hs, r.kind, r.id)}>{`${r.kind} ${r.id.length > 18 ? `${r.id.slice(0, 10)}…` : r.id}`}</Ext>
                  ))}
                </p>
              </li>
            ))}
          </ul>
          <div className="flex justify-between border-t px-4 py-2 text-sm">
            {page.data.before ? <a className="text-primary" href={href(topic, filter)}>← newest</a> : <span />}
            {page.data.nextBefore ? (
              <a className="text-primary" href={href(topic, filter, page.data.nextBefore)}>
                older →
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">start of topic</span>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
