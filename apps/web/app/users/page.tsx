// Who uses Runway: every wallet that deployed a crash plan (PlanFactory, Hedera), claimed a free name
// (RunwayUsers, Sepolia) or set up DCA (DcaVault, Hedera), rebuilt from public chain events. Agents protected with
// Runway Protect (their own heartbeat agent) are marked.
import type { Metadata } from "next";
import { Ext } from "@/components/status/ext";
import { Badge } from "@/components/ui/badge";
import { ago, fmtHbar, short } from "@/lib/format";
import { hashscan } from "@/lib/links";
import { webConfig } from "@/lib/server/config";
import { getUsers, type PlanState, type UserRow } from "@/lib/server/users-data";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Users · Runway" };

const stateBadge: Record<PlanState, "default" | "warning" | "outline" | "destructive"> = {
  "self-scheduling": "default",
  stalled: "warning",
  paused: "warning",
  "not active": "outline",
  unreadable: "outline",
};

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {hint ? <p className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Row({ r, hs, now }: { r: UserRow; hs: string; now: number }) {
  const p = r.plan;
  return (
    <tr className="border-t align-top">
      <td className="py-3 pr-4">
        <p className="font-medium">{r.name ?? <span className="text-muted-foreground">no name</span>}</p>
        <p className="font-mono text-xs text-muted-foreground">
          {r.accountId ? <Ext href={hashscan(hs, "account", r.accountId)}>{r.accountId}</Ext> : short(r.evm)}
        </p>
      </td>
      <td className="py-3 pr-4">
        {p ? (
          <>
            <Badge variant={stateBadge[p.state]}>{p.state}</Badge>
            <p className="mt-1 font-mono text-xs">
              <Ext href={hashscan(hs, "contract", p.contractId ?? p.address)}>{p.contractId ?? short(p.address)}</Ext>
            </p>
            {r.plans.length > 1 ? <p className="text-xs text-muted-foreground">latest of {r.plans.length} plans</p> : null}
          </>
        ) : (
          <span className="text-xs text-muted-foreground">no plan</span>
        )}
      </td>
      <td className="py-3 pr-4 text-xs">
        {p ? (
          <>
            <p>{p.ownAgent ? "own agent (Runway Protect)" : "Runway agent"}</p>
            <p className="text-muted-foreground">
              {p.lastHeartbeat ? `${p.heartbeatFresh ? "fresh" : "stale"}, ${ago(p.lastHeartbeat, now)}` : "no heartbeat yet"}
            </p>
          </>
        ) : (
          "—"
        )}
      </td>
      <td className="py-3 pr-4 text-xs tabular-nums">{p ? p.checks : "—"}</td>
      <td className="py-3 pr-4 text-xs tabular-nums">{r.soldTinybar !== "0" ? `${fmtHbar(BigInt(r.soldTinybar))} HBAR` : "—"}</td>
      <td className="py-3 text-xs">{r.dca ? `${r.dca.active ? "active" : "stopped"} · ${r.dca.buys} buys` : "—"}</td>
    </tr>
  );
}

export default async function UsersPage() {
  const cfg = webConfig();
  const u = await getUsers();
  const hs = cfg.constants.hedera.hashscanUrl;
  const t = u.totals;
  return (
    <main className="mx-auto max-w-6xl px-6 pb-16">
      <section className="py-12">
        <p className="text-sm text-primary">Who Runway protects</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Wallets and agents using Runway</h1>
        <p className="mt-4 max-w-2xl text-muted-foreground">
          Every row is rebuilt from public chain events: plans registered in PlanFactory and DCA set up in DcaVault on Hedera, and free names claimed under {`users.${cfg.ensName}`} on
          Sepolia. No sign-up database: if it is not on-chain, it is not here.
        </p>
        <a href="/me" className="mt-6 inline-block rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
          Protect your wallet →
        </a>
      </section>

      <section className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6" aria-label="Totals">
        <Stat label="Wallets" value={String(t.wallets)} />
        <Stat label="Crash plans" value={String(t.plans)} hint={`${t.activePlans} running now`} />
        <Stat label="ENS names" value={String(t.names)} />
        <Stat label="Own agents (Protect)" value={String(t.ownAgents)} />
        <Stat label="Active DCA" value={String(t.dca)} />
        <Stat label="HBAR sold by plans" value={fmtHbar(BigInt(t.soldTinybar))} hint="crash sales, no agent needed" />
      </section>

      <section className="mt-8 overflow-x-auto rounded-lg border p-4" aria-label="Users">
        {u.rows.length ? (
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="pb-2 pr-4 font-normal">Wallet</th>
                <th className="pb-2 pr-4 font-normal">Crash plan</th>
                <th className="pb-2 pr-4 font-normal">Heartbeat by</th>
                <th className="pb-2 pr-4 font-normal">Checks</th>
                <th className="pb-2 pr-4 font-normal">Sold</th>
                <th className="pb-2 font-normal">DCA</th>
              </tr>
            </thead>
            <tbody>
              {u.rows.map((r) => (
                <Row key={r.evm} r={r} hs={hs} now={u.asOf} />
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-sm text-muted-foreground">No wallets yet. Be the first: deploy a plan from /me.</p>
        )}
        {u.errors.length ? <p className="mt-3 text-xs text-muted-foreground">Partial data: {u.errors.join("; ")}</p> : null}
      </section>
      <p className="mt-3 text-xs text-muted-foreground">Updated every minute from the Hedera mirror node and Sepolia. The treasury&apos;s own plan is on the home page.</p>
    </main>
  );
}
