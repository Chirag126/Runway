// One agent tick: sync own HCS log -> observe chains -> decide -> act (idempotently) -> report to ENS.
// All I/O goes through Ports so the whole loop is testable against a fake world (tick.test.ts).
import type { HcsEnvelope } from "@runway/hedera";
import { decideHeartbeat, statusLine, type HeartbeatDecision, type Observation } from "./gating.js";
import { heartbeatKey, withheldKey } from "./keys.js";
import { applyMessages, emptyState, type AgentState, type LoggedMessage } from "./state.js";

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

  private async logOnce(msg: HcsEnvelope, actions: string[]) {
    if (this.state.done.has(msg.id)) return;
    const r = await this.p.hcsSubmit(msg);
    this.state.done.add(msg.id); // remember immediately: the mirror may lag behind our own write
    actions.push(`hcs ${msg.type} ${msg.id} #${r.sequence}`);
  }
}
