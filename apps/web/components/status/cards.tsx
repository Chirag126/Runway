import { Badge } from "@/components/ui/badge";
import { ago, fmtHbar, fmtMonths, fmtUsd6, freshness, short } from "@/lib/format";
import { getAgentReport, getBoard, getPlan, getPolicy, getTreasury } from "@/lib/server/data";
import { etherscan, hashscan } from "@/lib/links";
import { webConfig } from "@/lib/server/config";
import { NotOk, Row, StatusCard } from "./card-shell";
import { Ext } from "./ext";

const hs = () => webConfig().constants.hedera.hashscanUrl;

const now = () => Math.floor(Date.now() / 1000);

export async function PolicyCard() {
  const v = await getPolicy();
  if (v.state !== "ok") return <NotOk title="Board policy (ENS)" value={v} />;
  const p = v.data.policy;
  return (
    <StatusCard title="Board policy (ENS)" badge={<Badge>hash verified</Badge>}>
      <p className="text-lg font-semibold">{v.data.name}</p>
      <Row label="Runway target">{fmtMonths(p.runwayTargetMilliMonths)}</Row>
      <Row label="Monthly burn">{fmtUsd6(p.monthlyBurnUsd6)}</Row>
      <Row label="Upcoming payments">{p.upcomingPayments.length}</Row>
      <Row label="Heartbeat timeout">{p.heartbeatTimeoutSec}s</Row>
      <Row label="policy-hash">{short(v.data.hash, 10, 6)}</Row>
    </StatusCard>
  );
}

export async function TreasuryCard() {
  const v = await getTreasury();
  if (v.state !== "ok") return <NotOk title="Treasury (Hedera)" value={v} />;
  const t = v.data;
  return (
    <StatusCard title="Treasury (Hedera)" badge={<Badge variant="outline">{t.keyDescription}</Badge>}>
      <p className="text-lg font-semibold">{fmtHbar(t.hbarTinybar)}</p>
      <Row label={t.stableLabel}>{t.usdcAssociated ? fmtUsd6(t.usdc6) : "not associated"}</Row>
      <Row label="Account">
        <Ext href={hashscan(hs(), "account", t.id)}>{t.id}</Ext>
      </Row>
    </StatusCard>
  );
}

export async function BoardCard() {
  const v = await getBoard();
  if (v.state !== "ok") return <NotOk title="Board signers (ENSIP-28)" value={v} />;
  const b = v.data;
  return (
    <StatusCard title="Board signers (ENSIP-28)" badge={b.matchOk ? <Badge>signers match</Badge> : <Badge variant="destructive">signer-mismatch</Badge>}>
      <p className="text-lg font-semibold">
        {b.verified} of {b.listed} consents verified
      </p>
      <Row label="Threshold">{b.threshold}</Row>
      <p className="mt-2 text-xs text-muted-foreground">{b.reason}</p>
    </StatusCard>
  );
}

export async function PlanCard() {
  const v = await getPlan();
  if (v.state !== "ok") return <NotOk title="Crisis plan (on Hedera)" value={v} />;
  const p = v.data;
  const t = now();
  // Overdue by > 10 min with no check run: the HSS chain stopped (e.g. gas ran low); anyone can re-arm with check().
  const stalled = p.active && !p.paused && !!p.nextCheckAt && t - p.nextCheckAt > 600;
  const status = !p.active ? (
    <Badge variant="outline">not active</Badge>
  ) : p.paused ? (
    <Badge variant="warning">paused</Badge>
  ) : stalled ? (
    <Badge variant="warning">stalled: re-arm pending</Badge>
  ) : (
    <Badge>self-scheduling</Badge>
  );
  return (
    <StatusCard title="Crisis plan (on Hedera)" badge={status}>
      <p className="text-lg font-semibold">
        v{p.version} · {p.checks} checks run
      </p>
      <Row label="Contract">
        <Ext href={hashscan(hs(), "contract", p.id)}>{p.id}</Ext>
      </Row>
      <Row label="Next check">{p.active && !p.paused && p.nextCheckAt ? `${stalled ? "overdue, was due " : ""}${ago(p.nextCheckAt, t)}` : "—"}</Row>
      <Row label="Gas left">{fmtHbar(p.gasTinybar)}</Row>
      <Row label="Plan hash">{short(p.hash, 10, 6)}</Row>
      <p className="mt-2 text-xs text-muted-foreground">
        {stalled
          ? "No scheduled check fired on time. check() is permissionless: the agent's watchdog (or anyone, via pnpm plan arm) restarts the chain."
          : "Runs on Hedera's schedule service whether or not the Runway agent is online."}
      </p>
    </StatusCard>
  );
}

export async function AgentCard({ heartbeatTimeoutSec }: { heartbeatTimeoutSec: number | null }) {
  const [v, plan] = await Promise.all([getAgentReport(), getPlan()]);
  const last = plan.state === "ok" ? plan.data.lastHeartbeat : null;
  const f = heartbeatTimeoutSec ? freshness(last, heartbeatTimeoutSec, now()) : "never";
  const badge = f === "fresh" ? <Badge>heartbeat fresh</Badge> : f === "stale" ? <Badge variant="warning">agent offline: fallback rules armed</Badge> : <Badge variant="outline">no heartbeat yet</Badge>;
  if (v.state !== "ok") {
    return v.state === "empty" ? (
      <StatusCard title="Runway agent" badge={badge}>
        <p className="text-sm text-muted-foreground">{v.reason}. The page and the plan do not depend on it.</p>
      </StatusCard>
    ) : (
      <NotOk title="Runway agent" value={v} />
    );
  }
  return (
    <StatusCard title="Runway agent" badge={badge}>
      <p className="break-words text-sm">{v.data.status}</p>
      {last ? <Row label="Last heartbeat">{ago(last, now())}</Row> : null}
      <Row label="ENS">{v.data.agentName}</Row>
      {v.data.agentAddress ? (
        <Row label="Address">
          <Ext href={etherscan(webConfig().constants.ens.chainName, "address", v.data.agentAddress)}>{short(v.data.agentAddress)}</Ext>
        </Row>
      ) : null}
    </StatusCard>
  );
}
