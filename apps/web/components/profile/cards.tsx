// Cards for the public profile (/n/[ensName]) and the dashboard. Every on-chain item links to its explorer.
import { formatMonths } from "@runway/core";
import { Badge } from "@/components/ui/badge";
import { Ext } from "@/components/status/ext";
import { NotOk, Row, StatusCard } from "@/components/status/card-shell";
import { ago, fmtHbar, fmtUsd6, short } from "@/lib/format";
import { etherscan, ensApp, hashscan, mirrorMessage } from "@/lib/links";
import { checksLeftDays, runwayMatch, shockResponse, SWAP_TYPES } from "@/lib/profile";
import { webConfig } from "@/lib/server/config";
import { getCcip, getComputedRunway, getExecutions, getMarket, getPlanDetail } from "@/lib/server/profile-data";

const now = () => Math.floor(Date.now() / 1000);
const links = () => {
  const c = webConfig();
  return { hs: c.constants.hedera.hashscanUrl, chain: c.constants.ens.chainName, mirror: c.constants.hedera.mirrorUrl };
};
const usdE8 = (e8: bigint) => `$${(Number(e8) / 1e8).toFixed(5)}`;

/** Runway recomputed here from the chains, checked against the signed CCIP-Read answer of live.<name>. */
export async function RunwayCard() {
  const [local, ccip] = await Promise.all([getComputedRunway(true), getCcip()]);
  const L = links();
  const title = "Runway (recomputed from the chains)";
  if (local.state !== "ok") return <NotOk title={title} value={local} />;
  const r = local.data;
  const v = r.live.view;
  const rec = ccip.state === "ok" ? ccip.data.records : null;
  const m = runwayMatch(rec ? { runway: rec.runway, inputs: rec["runway.inputs"] } : null, { runway: r.runway, inputs: r.inputs }, ccip.state === "error" ? ccip.error : ccip.state === "empty" ? ccip.reason : undefined);
  const badge =
    m.kind === "match" ? (
      <Badge>matches live CCIP value</Badge>
    ) : m.kind === "moved" ? (
      <Badge variant="warning">chain moved between reads</Badge>
    ) : m.kind === "mismatch" ? (
      <Badge variant="destructive">differs from CCIP value</Badge>
    ) : (
      <Badge variant="outline">CCIP value unavailable</Badge>
    );
  const below = v.runwayMilliMonths !== null && v.runwayMilliMonths < v.targetMilliMonths;
  return (
    <StatusCard title={title} badge={badge}>
      <p className={`text-3xl font-semibold ${below ? "text-warning" : ""}`}>{r.runway}</p>
      <Row label="At HBAR −30%">{formatMonths(v.stressedRunwayMilliMonths)}</Row>
      <Row label="Board target">{formatMonths(v.targetMilliMonths)}</Row>
      <Row label="Treasury value">{v.valueUsd6 !== null ? fmtUsd6(v.valueUsd6) : "no usable price"}</Row>
      <Row label={`Burn (${v.burnSource})`}>{fmtUsd6(v.burnUsd6)}/mo</Row>
      <Row label="Payroll reserve (30 d)">{fmtUsd6(v.protectedUsd6)}</Row>
      {ccip.state === "ok" ? (
        <div className="mt-3 space-y-1 border-t pt-3 text-xs text-muted-foreground">
          <p>
            <Ext href={ensApp(L.chain, ccip.data.name)}>{ccip.data.name}</Ext> resolves <span className="font-mono text-foreground">{rec!.runway || "—"}</span> via CCIP-Read
            (resolver <Ext href={etherscan(L.chain, "address", ccip.data.resolver)}>{short(ccip.data.resolver)}</Ext>, signer{" "}
            <Ext href={etherscan(L.chain, "address", ccip.data.signer)}>{short(ccip.data.signer)}</Ext>, 5-minute signed answers).
          </p>
          {m.kind === "moved" ? <p>Inputs changed between the two reads; reload to compare the same snapshot.</p> : null}
          {m.kind === "mismatch" ? <p className="text-destructive">Same inputs, different figure: the gateway and this page disagree.</p> : null}
          <p>Agent: {rec!["runway.status"] || "—"}</p>
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">{ccip.state === "empty" ? ccip.reason : `CCIP-Read failed: ${ccip.error}`}</p>
      )}
      <p className="mt-2 break-all font-mono text-[11px] text-muted-foreground">inputs: {r.inputs}</p>
    </StatusCard>
  );
}

/** "What happens at −30%": runway with and without the board-approved plan's sales. */
export async function ShockCard() {
  const [run, plan] = await Promise.all([getComputedRunway(false), getPlanDetail()]);
  const title = "What happens at −30%";
  if (run.state !== "ok") return <NotOk title={title} value={run} />;
  const v = run.data.live.view;
  if (v.priceE8 === null) {
    return (
      <StatusCard title={title} badge={<Badge variant="outline">no usable price</Badge>}>
        <p className="text-sm text-muted-foreground">The guarded price is unavailable ({run.data.live.price.ok ? "" : run.data.live.price.code}); runway counts stablecoins only.</p>
      </StatusCard>
    );
  }
  const p = plan.state === "ok" ? plan.data.file : null;
  const s = p ? shockResponse(p, run.data.observation.holdings, v.priceE8, v.burnUsd6) : null;
  return (
    <StatusCard title={title} badge={<Badge variant="outline">HBAR {usdE8(v.priceE8)} → {usdE8((v.priceE8 * 7000n) / 10_000n)}</Badge>}>
      <Row label="Runway without the plan">{formatMonths(s?.without.runwayMilliMonths ?? v.stressedRunwayMilliMonths)}</Row>
      {s ? (
        <>
          <Row label="With the plan (max sale)">{formatMonths(s.withPlan.runwayMilliMonths)}</Row>
          <Row label="Plan sells up to">{fmtHbar(s.maxSellTinybar)}</Row>
          <div className="mt-3 space-y-1 text-xs text-muted-foreground">
            {s.fires.length ? (
              s.fires.map((f) => (
                <p key={f.id}>
                  <span className="font-mono text-foreground">{f.id}</span> fires (trigger {usdE8(f.triggerBelowE8)}): sells {f.trancheBps / 100}% per tranche, up to {f.tranches}, every {f.intervalSec / 60} min.
                </p>
              ))
            ) : (
              <p>No always-on rule triggers at −30%.</p>
            )}
            {s.fallback.map((f) => (
              <p key={f.id}>
                <span className="font-mono text-foreground">{f.id}</span> also fires if the agent stops heartbeating.
              </p>
            ))}
            <p>Upper bound: per-execution cap × tranches, within the plan budget, at the shocked price minus max slippage.</p>
            {p?.summary ? <p className="italic">Plan v{p.version}: {p.summary}</p> : null}
          </div>
        </>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">{plan.state === "ok" ? `Plan file unreadable: ${plan.data.fileError}` : "No plan deployed: nothing sells automatically."}</p>
      )}
    </StatusCard>
  );
}

/** ENS plan.approved-hash = RunwayPlan.planHash() (live) = planHash(committed plan file). */
export async function HashCheckCard() {
  const v = await getPlanDetail();
  const L = links();
  const c = webConfig();
  const title = "Hash check (commit-to-execute)";
  if (v.state !== "ok") return <NotOk title={title} value={v} />;
  const p = v.data;
  return (
    <StatusCard title={title} badge={p.equal ? <Badge>EQUAL</Badge> : <Badge variant="destructive">MISMATCH</Badge>}>
      <Row label="ENS plan.approved-hash">
        <Ext href={ensApp(L.chain, c.ensName)}>{short(p.approvedHash || "(unset)", 10, 6)}</Ext>
      </Row>
      <Row label={`RunwayPlan v${p.version}.planHash()`}>
        <Ext href={hashscan(L.hs, "contract", p.id)}>{short(p.contractHash, 10, 6)}</Ext>
      </Row>
      <Row label="planHash(plan file)">{p.fileHash ? short(p.fileHash, 10, 6) : `unreadable: ${p.fileError}`}</Row>
      <p className="mt-2 text-xs text-muted-foreground">
        Read live: ENS on {L.chain}, the contract on Hedera. Deployed in <Ext href={hashscan(L.hs, "transaction", p.deployTx)}>{short(p.deployTx)}</Ext>
        {p.registerTx ? (
          <>
            , registered in <Ext href={hashscan(L.hs, "transaction", p.registerTx)}>{short(p.registerTx)}</Ext>
          </>
        ) : null}
        .
      </p>
    </StatusCard>
  );
}

/** Executions from HCS (swaps, plan lifecycle, data purchases); `swapsOnly` for the dashboard's recent swaps. */
export async function ExecutionsCard({ limit = 12, swapsOnly = false }: { limit?: number; swapsOnly?: boolean }) {
  const v = await getExecutions();
  const L = links();
  const title = swapsOnly ? "Recent swaps (HCS)" : "Executions (HCS)";
  if (v.state !== "ok") return <NotOk title={title} value={v} />;
  const items = v.data.filter((x) => !swapsOnly || (SWAP_TYPES as readonly string[]).includes(x.type)).slice(0, limit);
  return (
    <StatusCard title={title} badge={<Badge variant="outline">{items.length} shown</Badge>}>
      {items.length === 0 ? <p className="text-sm text-muted-foreground">None logged yet.</p> : null}
      <ul className="divide-y text-sm">
        {items.map((x) => (
          <li key={`${x.topicId}-${x.sequence}`} className="py-2">
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-medium">{x.type}</span>
              <span className="text-xs text-muted-foreground">{ago(Math.floor(Date.parse(x.at) / 1000), now())}</span>
            </div>
            {x.summary ? <p className="text-xs text-muted-foreground">{x.summary}</p> : null}
            <p className="flex flex-wrap gap-x-3 text-xs">
              <Ext href={mirrorMessage(L.mirror, x.topicId, x.sequence)}>{`${x.topic} #${x.sequence}`}</Ext>
              {x.refs.map((r) => (
                <Ext key={`${r.kind}-${r.id}`} href={hashscan(L.hs, r.kind, r.id)}>
                  {`${r.kind} ${short(r.id)}`}
                </Ext>
              ))}
            </p>
          </li>
        ))}
      </ul>
    </StatusCard>
  );
}

/** Dashboard: guarded HBAR price (feed + pool band), from the same reads as the runway. */
export async function PriceCard() {
  const v = await getComputedRunway(false);
  const c = webConfig();
  const title = "HBAR price (guarded)";
  if (v.state !== "ok") return <NotOk title={title} value={v} />;
  const p = v.data.live.price;
  const feed = v.data.observation.feed;
  const feedAddr = c.constants.oracle.hbarUsdFeed;
  return (
    <StatusCard title={title} badge={p.ok ? <Badge>usable</Badge> : <Badge variant="warning">{p.code}</Badge>}>
      <p className="text-lg font-semibold">{p.ok ? usdE8(p.priceE8) : p.priceE8 !== null ? `${usdE8(p.priceE8)} (rejected)` : "—"}</p>
      {feed ? <Row label="Feed round">{feed.roundId.toString()}</Row> : null}
      {feed ? <Row label="Feed updated">{ago(feed.updatedAt, now())}</Row> : null}
      {p.ok && p.poolPriceE8 !== null ? <Row label="SaucerSwap pool">{usdE8(p.poolPriceE8)}</Row> : null}
      {!p.ok ? <p className="mt-2 text-xs text-muted-foreground">{p.detail}</p> : null}
      {feedAddr ? (
        <p className="mt-2 text-xs">
          <Ext href={hashscan(c.constants.hedera.hashscanUrl, "contract", feedAddr)}>Chainlink feed {short(feedAddr)}</Ext>
        </p>
      ) : null}
    </StatusCard>
  );
}

/** Dashboard: how long the plan's funded checks last. */
export async function ChecksLeftCard() {
  const v = await getPlanDetail();
  const L = links();
  const title = "Plan checks funded";
  if (v.state !== "ok") return <NotOk title={title} value={v} />;
  const p = v.data;
  const days = checksLeftDays(p.checksFunded, p.intervalSec);
  const low = days !== null && days < 1;
  return (
    <StatusCard title={title} badge={low ? <Badge variant="warning">top up soon</Badge> : <Badge variant="outline">v{p.version}</Badge>}>
      <p className="text-lg font-semibold">{days === null ? "—" : `≈ ${days} days`}</p>
      <Row label="Checks funded">{p.checksFunded.toString()}</Row>
      <Row label="Current cadence">{Number(p.intervalSec) >= 3600 ? `${Number(p.intervalSec) / 3600} h` : `${Number(p.intervalSec) / 60} min`}</Row>
      <Row label="Gas balance">{fmtHbar(p.gasTinybar)}</Row>
      <Row label="Cost per check">{fmtHbar(p.estCheckCostTinybar, 3)}</Row>
      <Row label="Sell budget left">{fmtHbar(p.budgetRemainingTinybar)}</Row>
      <p className="mt-2 text-xs">
        <Ext href={hashscan(L.hs, "contract", p.id)}>RunwayPlan {p.id}</Ext>
      </p>
    </StatusCard>
  );
}

/** Data market (competing x402 sellers, live news) and the agent's identity (HCS-14 UAID, ERC-8004, ENSIP-25). */
export async function MarketCard() {
  const v = await getMarket();
  const L = links();
  const c = webConfig();
  const title = "Data market and agent identity";
  if (v.state !== "ok") return <NotOk title={title} value={v} />;
  const m = v.data;
  const linked = !!m.ensip25?.value;
  return (
    <StatusCard title={title} badge={linked ? <Badge>ENSIP-25 linked</Badge> : <Badge variant="outline">identity not linked yet</Badge>}>
      <p className="text-xs text-muted-foreground">Competing x402 sellers, scored by the agent (ENS buy.sellers)</p>
      {m.sellers ? (
        Object.entries(m.sellers).map(([name, s]) => (
          <Row key={name} label={name}>{`score ${s.score} · ${s.buys} buys${s.injections ? ` · ${s.injections} injection` : ""}${s.last !== null ? ` · vol ${s.last} bps` : ""}`}</Row>
        ))
      ) : (
        <p className="text-sm text-muted-foreground">No seller scores yet.</p>
      )}
      <p className="mt-3 text-xs text-muted-foreground">Live news (ENS buy.hbar-news)</p>
      {m.news ? (
        <>
          <Row label="Articles (24 h)">{m.news.articles}</Row>
          <Row label="Sentiment">{`${(m.news.sentimentBps / 100).toFixed(1)}%`}</Row>
          <Row label="Extra stress">{`${m.news.riskBps / 100}%`}</Row>
          <Row label="As of">{ago(m.news.asOf, now())}</Row>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No news digest bought yet.</p>
      )}
      <div className="mt-3 space-y-1 border-t pt-3 text-xs text-muted-foreground">
        <p className="break-all">HCS-14 UAID: <span className="font-mono text-foreground">{m.uaid || "(not published)"}</span></p>
        {m.erc8004 ? (
          <p>
            ERC-8004 agent <Ext href={etherscan(L.chain, "tx", m.erc8004.tx)}>#{m.erc8004.agentId}</Ext> in{" "}
            <Ext href={etherscan(L.chain, "address", m.erc8004.registry)}>{short(m.erc8004.registry)}</Ext>, owned by the agent{" "}
            <Ext href={etherscan(L.chain, "address", m.erc8004.owner)}>{short(m.erc8004.owner)}</Ext>
          </p>
        ) : (
          <p>ERC-8004 registration: not yet (pnpm agent:id)</p>
        )}
        {m.ensip25 ? <p className="break-all">{`${c.ensName} ${m.ensip25.key} = ${m.ensip25.value || "(unset)"}`}</p> : null}
        <p>
          <Ext href="/api/agent/registration.json">registration file</Ext>
        </p>
      </div>
    </StatusCard>
  );
}
