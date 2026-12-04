// One agent tick: sync own HCS log -> observe chains -> decide -> act (idempotently) -> report to ENS.
// All I/O goes through Ports so the whole loop is testable against a fake world (tick.test.ts).
import type { HcsEnvelope } from "@runway/hedera";
import { decisionKey, decisionPayload, runCycle, type Proposer, type TreasuryObservation } from "./engine/cycle.js";
import type { Decision } from "./engine/engine.js";
import { APPROVAL_WINDOW_SEC, decisionRef, routeSwap, swapIntentKey, swapKey, type ExecLimits, type Route } from "./exec.js";
import { decideHeartbeat, statusLine, type HeartbeatDecision, type Observation } from "./gating.js";
import { heartbeatKey, withheldKey } from "./keys.js";
import { addReading, applyMessages, emptyState, type AgentState, type LoggedMessage } from "./state.js";

/** Decision engine wiring. Absent (e.g. heartbeat-only tests): no decisions. */
export interface DecisionPorts {
  treasuryId: string;
  /** one decision per period (default 3600 s) */
  periodSec: number;
  observeTreasury(): Promise<TreasuryObservation>;
  /** null: LLM off (no LLM_API_KEY), the deterministic baseline decides */
  propose: Proposer | null;
}

export interface Ports {
  agentId: string;
  network: "testnet" | "mainnet";
  now(): number;
  observe(): Promise<Observation & { planHash: string | null }>;
  /** New messages on the agent's topics after the given cursors. */
  readLog(cursor: Map<string, number>): Promise<LoggedMessage[]>;
  sendHeartbeat(planId: string): Promise<{ tx: string }>;
  hcsSubmit(msg: HcsEnvelope): Promise<{ topicId: string; sequence: number }>;
  readReport(): Promise<string>;
  writeReport(status: string, updatedIso: string): Promise<{ tx: string }>;
  log(line: string): void;
  decisions?: DecisionPorts;
  execution?: ExecutionPorts;
}

/** Execution wiring (Phase 14). Absent: decisions are logged but never executed. */
export interface ExecutionPorts {
  limits(): Promise<ExecLimits>;
  /** SwapGuard.swapFromAllowance(amount, router, usdc, treasury) as the agent; resolves after the receipt. */
  swapAllowance(amountTinybar: bigint): Promise<{ tx: string; outUsd6: bigint | null }>;
  /** ScheduleCreate of BoardSwap.swapHbarForUsdc(ref, 0, notAfter) with payer = treasury and the HBAR attached. */
  createSchedule(a: { amountTinybar: bigint; ref: string; notAfter: number; memo: string }): Promise<{ scheduleId: string; tx: string }>;
}

export interface ExecRecord {
  decisionKey: string;
  route: Route;
  result: string;
}

export interface DecisionRecord {
  key: string;
  at: number;
  decision: Decision;
  logged: boolean;
}

export interface TickResult {
  at: number;
  decision: HeartbeatDecision;
  status: string;
  actions: string[];
  error?: string;
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

export class Agent {
  state: AgentState = emptyState();
  last: TickResult | null = null;
  private busy = false;
  /** Last status this process wrote: ENS reads can lag our own write by a block. */
  private reported: string | null = null;
  lastDecision: DecisionRecord | null = null;
  lastExec: ExecRecord | null = null;
  /** Decision computed but not yet on HCS (retry the log, never re-decide or re-ask the LLM). */
  private pending: HcsEnvelope | null = null;

  constructor(private readonly p: Ports) {}

  /** Rebuild from the HCS log (stateless start). */
  async start(): Promise<void> {
    this.state = emptyState();
    applyMessages(this.state, await this.p.readLog(this.state.cursor), this.p.agentId);
    this.p.log(`rebuilt from HCS: ${this.state.messages} own message(s), ${this.state.done.size} idempotency key(s)`);
  }

  async tick(): Promise<TickResult | null> {
    if (this.busy) return null; // never overlap ticks
    this.busy = true;
    const actions: string[] = [];
    try {
      applyMessages(this.state, await this.p.readLog(this.state.cursor), this.p.agentId);
      const obs = await this.p.observe();
      const d = decideHeartbeat(obs);
      const plan = obs.plan;
      const policyHash = obs.policy.ok ? obs.policy.hash : null;
      const base = { schema: "runway.hcs/1" as const, network: this.p.network, topic: "plans" as const, ts: iso(obs.nowSec), agent: this.p.agentId, policyHash, planHash: obs.planHash };

      if (d.send && plan) {
        const key = heartbeatKey(plan.id, d.bucket);
        const r = await this.p.sendHeartbeat(plan.id);
        actions.push(`heartbeat ${key} tx ${r.tx}`);
        await this.logOnce({ ...base, type: "heartbeat-sent", id: key, payload: { planId: plan.id, bucket: d.bucket, periodSec: d.periodSec, tx: r.tx } }, actions);
      } else if (!d.send && d.alreadySent && plan && d.bucket !== null) {
        // A previous instance sent this bucket's heartbeat; make sure it is logged exactly once.
        const key = heartbeatKey(plan.id, d.bucket);
        if (!this.state.done.has(key) && obs.canWrite) {
          await this.logOnce({ ...base, type: "heartbeat-sent", id: key, payload: { planId: plan.id, bucket: d.bucket, periodSec: d.periodSec, reconciled: true, lastHeartbeat: plan.lastHeartbeat } }, actions);
        }
      } else if (!d.send && !d.alreadySent && obs.canWrite) {
        const bucket = d.bucket ?? Math.floor(obs.nowSec / 3600);
        const key = withheldKey(plan?.id ?? "none", bucket);
        await this.logOnce({ ...base, type: "heartbeat-withheld", id: key, payload: { planId: plan?.id ?? null, bucket, reasons: d.reasons.slice(0, 6) } }, actions);
      }

      await this.decisionStep(obs, actions);
      await this.execStep(obs, actions);

      const status = statusLine(d, plan);
      if (obs.canWrite) {
        const current = await this.p.readReport().catch(() => "");
        if (current !== status && this.reported !== status) {
          const r = await this.p.writeReport(status, iso(obs.nowSec));
          this.reported = status;
          actions.push(`ens report "${status}" tx ${r.tx}`);
        }
      }
      this.last = { at: obs.nowSec, decision: d, status, actions };
    } catch (e) {
      this.last = { at: this.p.now(), decision: this.last?.decision ?? { send: false, reasons: ["error"], bucket: null, periodSec: null }, status: this.last?.status ?? "error", actions, error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
    } finally {
      this.busy = false;
    }
    for (const a of actions) this.p.log(a);
    if (this.last?.error) this.p.log(`tick error: ${this.last.error}`);
    return this.last;
  }

  /** One validated decision per period, logged to runway.decisions exactly once (key dec-<treasury>-<bucket>). */
  private async decisionStep(obs: Awaited<ReturnType<Ports["observe"]>>, actions: string[]) {
    const dp = this.p.decisions;
    if (!dp || !obs.policy.ok || !obs.policy.policy) return;
    const bucket = Math.floor(obs.nowSec / dp.periodSec);
    const key = decisionKey(dp.treasuryId, bucket);
    if (this.state.done.has(key)) return; // already logged (by us or a previous instance)
    try {
      if (this.lastDecision?.key !== key) {
        const t = await dp.observeTreasury();
        const d = await runCycle(obs.policy.policy, t, this.state.readings, obs.nowSec, dp.propose);
        this.lastDecision = { key, at: obs.nowSec, decision: d, logged: false };
        this.pending = {
          schema: "runway.hcs/1",
          network: this.p.network,
          topic: "decisions",
          type: "decision",
          id: key,
          ts: iso(obs.nowSec),
          agent: this.p.agentId,
          policyHash: obs.policy.hash as HcsEnvelope["policyHash"],
          planHash: (obs.planHash ?? null) as HcsEnvelope["planHash"],
          payload: decisionPayload(d, bucket, dp.periodSec),
        };
        const rej = d.considered.filter((c) => c.codes.length).map((c) => `${c.source}:${c.codes.join("+")}`);
        actions.push(`decision ${key}: ${d.status} ${d.chosen.action} ${d.chosen.amountUsd6} usd6 (${d.chosen.source}, llm ${d.llm})${rej.length ? `; rejected ${rej.join(", ")}` : ""}`);
      }
      if (this.pending && obs.canWrite) {
        await this.logOnce(this.pending, actions);
        addReading(this.state, this.pending.payload);
        this.pending = null;
        if (this.lastDecision) this.lastDecision.logged = true;
      }
    } catch (e) {
      actions.push(`decision error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }

  /**
   * Execute the decision this process just logged, at most once: a swap-intent is written to HCS BEFORE any
   * transaction, and a decision with an intent is never retried (a crash leaves the intent as the record).
   */
  private async execStep(obs: Awaited<ReturnType<Ports["observe"]>>, actions: string[]) {
    const ex = this.p.execution;
    const r = this.lastDecision;
    if (!ex || !r || !r.logged || !obs.canWrite) return;
    const done = swapKey(r.key);
    const intent = swapIntentKey(r.key);
    if (this.state.done.has(done) || this.state.done.has(intent)) return;
    const env = (type: HcsEnvelope["type"], id: string, payload: Record<string, unknown>): HcsEnvelope => ({
      schema: "runway.hcs/1",
      network: this.p.network,
      topic: "decisions",
      type,
      id,
      ts: iso(obs.nowSec),
      agent: this.p.agentId,
      policyHash: (obs.policy.ok ? obs.policy.hash : null) as HcsEnvelope["policyHash"],
      planHash: (obs.planHash ?? null) as HcsEnvelope["planHash"],
      payload: { decision: r.key, ...payload },
    });
    try {
      const route = routeSwap(r.decision, obs.board, await ex.limits());
      if (!route) return;
      if (route.path === "refused") {
        await this.logOnce(env("swap-refused", done, { reason: route.reason.slice(0, 160) }), actions);
        this.lastExec = { decisionKey: r.key, route, result: "refused" };
        return;
      }
      const amount = route.amountTinybar.toString();
      await this.logOnce(env("swap-intent", intent, { path: route.path, amountTinybar: amount, amountUsd6: r.decision.chosen.amountUsd6.toString(), ...(route.path === "schedule" ? { why: route.why } : {}) }), actions);
      try {
        if (route.path === "allowance") {
          const res = await ex.swapAllowance(route.amountTinybar);
          await this.logOnce(env("swap-executed", done, { path: "allowance", tx: res.tx, amountTinybar: amount, outUsd6: res.outUsd6?.toString() ?? null }), actions);
          this.lastExec = { decisionKey: r.key, route, result: `executed tx ${res.tx}` };
        } else {
          const notAfter = obs.nowSec + APPROVAL_WINDOW_SEC;
          const res = await ex.createSchedule({ amountTinybar: route.amountTinybar, ref: decisionRef(r.key), notAfter, memo: `runway swap ${r.key}` });
          await this.logOnce(env("swap-scheduled", done, { path: "schedule", scheduleId: res.scheduleId, tx: res.tx, amountTinybar: amount, notAfter, ref: decisionRef(r.key) }), actions);
          this.lastExec = { decisionKey: r.key, route, result: `scheduled ${res.scheduleId}; awaiting board signatures` };
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message.split("\n")[0]! : String(e);
        await this.logOnce(env("swap-refused", done, { path: route.path, reason: `failed: ${msg.slice(0, 150)}` }), actions);
        this.lastExec = { decisionKey: r.key, route, result: `failed: ${msg}` };
      }
    } catch (e) {
      actions.push(`execution error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }

  private async logOnce(msg: HcsEnvelope, actions: string[]) {
    if (this.state.done.has(msg.id)) return;
    const r = await this.p.hcsSubmit(msg);
    this.state.done.add(msg.id); // remember immediately: the mirror may lag behind our own write
    actions.push(`hcs ${msg.type} ${msg.id} #${r.sequence}`);
  }
}
