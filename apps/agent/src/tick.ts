// One agent tick: sync own HCS log -> observe chains -> decide -> act (idempotently) -> report to ENS.
// All I/O goes through Ports so the whole loop is testable against a fake world (tick.test.ts).
import type { HcsEnvelope } from "@runway/hedera";
import { hbarValueUsd6, keccak256 } from "@runway/core";
import { remainingUsd6 } from "./data/budget.js";
import { combinedStress, extractNews, NEWS_PRODUCT, newsContext, newsFresh } from "./data/news.js";
import { pickSeller, scoresRecord, sellerScores, type Candidate } from "./data/sellers.js";
import { extractSignal, isFresh, PRODUCT, stressFromSignal } from "./data/signal.js";
import { voiGate } from "./data/voi.js";
import { decisionKey, decisionPayload, fitPayload, runCycle, type Proposer, type TreasuryObservation } from "./engine/cycle.js";
import { guardPrice } from "./engine/price.js";
import type { Decision } from "./engine/engine.js";
import { APPROVAL_WINDOW_SEC, decisionRef, routeSwap, swapIntentKey, swapKey, type ExecLimits, type Route } from "./exec.js";
import { decideHeartbeat, rearmDue, statusLine, type HeartbeatDecision, type Observation } from "./gating.js";
import { heartbeatKey, withheldKey } from "./keys.js";
import { dcaSize } from "./wallet/dca.js";
import { addReading, addReceipt, applyMessages, emptyState, type AgentState, type LoggedMessage } from "./state.js";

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
  /** RunwayPlan.check() (permissionless) to restart a stalled self-scheduling chain. Absent: never re-arms. */
  rearmPlan?(address: string): Promise<{ tx: string }>;
  hcsSubmit(msg: HcsEnvelope): Promise<{ topicId: string; sequence: number }>;
  readReport(): Promise<string>;
  writeReport(status: string, updatedIso: string): Promise<{ tx: string }>;
  log(line: string): void;
  decisions?: DecisionPorts;
  execution?: ExecutionPorts;
  data?: DataPorts;
  wallet?: WalletPorts;
}

/** What a seller advertises in its 402 response (x402 exact scheme on Hedera). */
export interface Offer {
  amountTinybar: bigint;
  payTo: string;
  network: string;
  asset: string;
}

/** Data purchases (Phase 15). Absent: no purchases, the default stress applies. */
export interface DataPorts {
  /** where the product is sold; only its host is logged */
  sellerUrl: string;
  network: string;
  /** probe the seller without paying: its advertised requirements, or null when unreachable */
  offer(): Promise<Offer | null>;
  /** pay with x402 (agent account signs; facilitator pays fees) and fetch. Must refuse a higher price or another payee. */
  buy(o: Offer): Promise<{ tx: string; amountTinybar: bigint; body: string }>;
  readDemand(): Promise<string>;
  writeDemand(value: string): Promise<{ tx: string }>;
  /** Competing sellers of the same volatility product (scored; the agent buys the better value). */
  competitors?: SellerPort[];
  /** Live-news seller (news category). */
  news?: SellerPort;
  /** Other ENS text records the agent may write (buy.sellers, buy.hbar-news); best effort. */
  readText?(key: string): Promise<string>;
  writeText?(key: string, value: string): Promise<{ tx: string }>;
}

export interface SellerPort {
  url: string;
  offer(): Promise<Offer | null>;
  buy(o: Offer): Promise<{ tx: string; amountTinybar: bigint; body: string }>;
}

/** A seller's public label: host, plus any path prefix before /v1/ (two sellers can share one host). */
export function sellerName(url: string): string {
  const u = new URL(url);
  const prefix = u.pathname.split("/v1/")[0]!.replace(/\/$/, "");
  return `${u.host}${prefix}`;
}

/** One "Runway for your wallet" user, as read from the chains (DcaVault on Hedera, PlanFactory logs). */
export interface WalletUser {
  /** EVM address (their wallet; the plan's treasury) */
  evm: string;
  accountId: string | null;
  dca: { direction: 0 | 1; weeklyBudget: bigint; maxPerBuy: bigint; remaining: bigint; active: boolean } | null;
  plan: { id: string; address: string; active: boolean; paused: boolean; lastHeartbeat: number; heartbeatTimeoutSec: number; checksFunded?: number; nextCheckAt?: number } | null;
  /** Runway Protect client: the plan's agent is the client's own agent; Runway only reads it and writes status */
  client?: boolean;
}

/** Phase 20b wiring. Absent: no personal plans or DCA are served. */
export interface WalletPorts {
  users(): Promise<WalletUser[]>;
  /** DcaVault.execute(user, amount) as the agent (operator) */
  executeDca(evm: string, amount: bigint): Promise<{ tx: string }>;
  /** RunwayPlan.heartbeat() on a user's plan (the agent is that plan's agent) */
  heartbeatPlan(address: string): Promise<{ tx: string }>;
  /** runway.status under <label>.users.<root>; null when the user has no name */
  writeStatus(evm: string, status: string, updatedIso: string): Promise<{ tx: string } | null>;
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
  lastPurchase: { key: string; result: string } | null = null;
  private demand: string | null = null;
  /** Decision computed but not yet on HCS (retry the log, never re-decide or re-ask the LLM). */
  private pending: HcsEnvelope | null = null;

  constructor(private readonly p: Ports) {}

  /** Rebuild from the HCS log (stateless start). */
  async start(): Promise<void> {
    this.state = emptyState();
    applyMessages(this.state, await this.p.readLog(this.state.cursor), this.p.agentId);
    this.p.log(`rebuilt from HCS: ${this.state.messages} own message(s), ${this.state.done.size} idempotency key(s)`);
  }

  private rearmAt = new Map<string, number>();

  /** Watchdog: re-arm a stalled plan chain (at most once per 30 min per plan), logged as plan-rearmed on HCS. */
  private async rearmStep(obs: Awaited<ReturnType<Ports["observe"]>>, actions: string[]) {
    const plan = obs.plan;
    if (!this.p.rearmPlan || !plan?.address || !obs.canWrite) return;
    const r = rearmDue(plan, obs.nowSec);
    if (!r.due) {
      if (r.reason.startsWith("gas balance")) actions.push(`plan ${plan.id}: ${r.reason}`);
      return;
    }
    if (obs.nowSec - (this.rearmAt.get(plan.id) ?? 0) < 1800) return;
    this.rearmAt.set(plan.id, obs.nowSec);
    try {
      const tx = await this.p.rearmPlan(plan.address);
      actions.push(`re-armed plan ${plan.id}: ${r.reason}, tx ${tx.tx}`);
      const bucket = Math.floor(obs.nowSec / 1800);
      await this.logOnce(
        { schema: "runway.hcs/1", network: this.p.network, topic: "plans", ts: iso(obs.nowSec), agent: this.p.agentId, policyHash: obs.policy.ok ? obs.policy.hash : null, planHash: obs.planHash, type: "plan-rearmed", id: `rearm:${plan.id}:${bucket}`, payload: { planId: plan.id, reason: r.reason, tx: tx.tx } },
        actions,
      );
    } catch (e) {
      actions.push(`re-arm plan ${plan.id} failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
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

      await this.rearmStep(obs, actions);
      await this.decisionStep(obs, actions);
      await this.execStep(obs, actions);
      await this.walletStep(obs, actions);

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
        await this.purchaseStep(obs, t, bucket, actions);
        const sig = this.state.latestSignal;
        const volStress = sig && isFresh(sig, obs.nowSec) ? stressFromSignal(sig) : undefined;
        const stress = combinedStress(volStress, this.state.latestNews, obs.nowSec);
        const d = await runCycle(obs.policy.policy, t, this.state.readings, obs.nowSec, dp.propose, stress, newsContext(this.state.latestNews, obs.nowSec));
        this.lastDecision = { key, at: obs.nowSec, decision: d, logged: false };
        this.pending = fitPayload<HcsEnvelope>({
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
        }, (e) => new TextEncoder().encode(JSON.stringify(e)).length);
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
   * One data-purchase decision per period, before the treasury decision it informs: value-of-information gate,
   * data budget from ENS, x402 payment, isolated extraction, HCS receipt (or skip), ENS demand board. A payment
   * intent goes to HCS first, so a purchase is attempted at most once per period even across restarts.
   */
  async purchaseStep(obs: Awaited<ReturnType<Ports["observe"]>>, t: TreasuryObservation, bucket: number, actions: string[]) {
    const dp = this.p.data;
    if (!dp || !obs.canWrite || !obs.policy.ok || !obs.policy.policy) return;
    const policy = obs.policy.policy;
    const tr = t.treasuryId.replace(/^0\.0\./, "t");
    const price = guardPrice(t.feed, t.pool, this.state.readings, t.guard, obs.nowSec);
    const cap = policy.dataBudgetUsd6 / 4n; // one purchase may use at most a quarter of the monthly data budget
    const env = (type: HcsEnvelope["type"], id: string, product: string, seller: string, payload: Record<string, unknown>): HcsEnvelope => ({
      schema: "runway.hcs/1",
      network: this.p.network,
      topic: "decisions",
      type,
      id,
      ts: iso(obs.nowSec),
      agent: this.p.agentId,
      policyHash: obs.policy.ok ? (obs.policy.hash as HcsEnvelope["policyHash"]) : null,
      planHash: null,
      payload: { product, seller, ...payload },
    });
    const usd = (o: Offer) => (price.ok ? hbarValueUsd6(o.amountTinybar, price.priceE8) : 0n);
    const acceptable = (o: Offer | null): o is Offer => !!o && o.network === dp.network && o.asset === "0.0.0";

    // ---- volatility: competing sellers, scored from receipts; the VOI gate prices the chosen offer
    try {
      const keys = { buy: `buy-${tr}-${bucket}`, intent: `buyi-${tr}-${bucket}`, skip: `skip-${tr}-${bucket}` };
      if (!(this.state.done.has(keys.buy) || this.state.done.has(keys.intent) || this.state.done.has(keys.skip))) {
        const ports: SellerPort[] = [{ url: dp.sellerUrl, offer: () => dp.offer(), buy: (o) => dp.buy(o) }, ...(dp.competitors ?? [])];
        const names = ports.map((x) => sellerName(x.url));
        const offers = await Promise.all(ports.map((x) => x.offer().catch(() => null)));
        const scores = sellerScores(this.state.sellerReceipts, PRODUCT);
        const cands: Candidate<{ port: SellerPort; offer: Offer }>[] = [];
        offers.forEach((o, i) => {
          if (acceptable(o)) cands.push({ seller: names[i]!, priceUsd6: usd(o), offer: { port: ports[i]!, offer: o } });
        });
        const picked = pickSeller(cands, scores);
        const remaining = remainingUsd6(policy.dataBudgetUsd6, this.state.receipts, obs.nowSec);
        const seller = picked?.pick.seller ?? names[0]!;
        const skip = async (code: string, reason: string, extra: Record<string, unknown> = {}) => {
          await this.logOnce(env("purchase-skipped", keys.skip, PRODUCT, seller, { code, reason: reason.slice(0, 160), budgetLeftUsd6: remaining.toString(), ...extra }), actions);
          this.lastPurchase = { key: keys.skip, result: `skipped ${code}: ${reason}` };
        };
        const offer = picked?.pick.offer.offer ?? null;
        const offerUsd6 = offer ? usd(offer) : 0n;
        const g = offer
          ? voiGate({ nowSec: obs.nowSec, hbarTinybar: t.holdings.tinybar, priceE8: price.ok ? price.priceE8 : null, latest: this.state.latestSignal, offerUsd6, remainingUsd6: remaining, maxPerPurchaseUsd6: cap })
          : null;

        // ENS demand board: what the agent wants right now (deterministic: no timestamps, written only on change)
        const demand = JSON.stringify({ want: !!g?.buy, product: PRODUCT, maxUsd: (Number(cap) / 1e6).toFixed(6), budgetLeftUsd: (Number(remaining) / 1e6).toFixed(6), why: g ? (g.buy ? "no fresh signal" : g.code) : "SELLER_DOWN" });
        await this.ensBestEffort(`buy.${PRODUCT}`, demand, () => dp.readDemand(), (v) => dp.writeDemand(v), actions, "demand");

        if (!offers.some(Boolean)) await skip("SELLER_DOWN", "seller unreachable or did not answer 402");
        else if (!offer || !g) {
          const o = offers.find(Boolean)!;
          await skip("UNSUPPORTED_OFFER", `offer ${o.network} asset ${o.asset}; only HBAR on ${dp.network} is accepted`);
        } else if (!g.buy) await skip(g.code, g.reason, { voiUsd6: g.voiUsd6.toString(), offerUsd6: offerUsd6.toString() });
        else {
          const port = picked!.pick.offer.port;
          await this.logOnce(env("purchase-intent", keys.intent, PRODUCT, seller, { amountTinybar: offer.amountTinybar.toString(), offerUsd6: offerUsd6.toString(), voiUsd6: g.voiUsd6.toString(), payTo: offer.payTo, why: picked!.why.slice(0, 80), offers: cands.length }), actions);
          const t0 = Date.now();
          let r: { tx: string; amountTinybar: bigint; body: string } | null = null;
          try {
            r = await port.buy(offer);
          } catch (e) {
            const msg = e instanceof Error ? e.message.split("\n")[0]! : String(e);
            await this.logOnce(env("purchase-skipped", keys.buy, PRODUCT, seller, { code: "PAYMENT_FAILED", reason: msg.slice(0, 160), budgetLeftUsd6: remaining.toString() }), actions);
            this.lastPurchase = { key: keys.buy, result: `payment failed: ${msg}` };
          }
          if (r) {
            const ex = extractSignal(r.body, obs.nowSec);
            const payload: Record<string, unknown> = {
              at: obs.nowSec,
              tx: r.tx,
              amountTinybar: r.amountTinybar.toString(),
              amountUsd6: (price.ok ? hbarValueUsd6(r.amountTinybar, price.priceE8) : offerUsd6).toString(),
              payTo: offer.payTo,
              voiUsd6: g.voiUsd6.toString(),
              latencyMs: Date.now() - t0,
              bodyHash: keccak256(r.body),
              extraction: ex.ok ? "ok" : `rejected: ${ex.error.slice(0, 60)}`,
              injectionStripped: ex.injectionStripped,
              ...(ex.ok ? { signal: ex.signal, droppedFields: ex.droppedFields, stressBps: stressFromSignal(ex.signal) } : {}),
            };
            const msg = env("purchase-receipt", keys.buy, PRODUCT, seller, payload);
            await this.logOnce(msg, actions);
            addReceipt(this.state, msg.payload);
            this.lastPurchase = { key: keys.buy, result: `bought from ${seller} for ${r.amountTinybar} tinybar, tx ${r.tx}; extraction ${payload.extraction}${ex.injectionStripped ? " (injection text stripped)" : ""}` };
          }
        }
        // seller scores (only the sellers configured now), on ENS when they change
        if (dp.writeText && names.length > 1) {
          const now = sellerScores(this.state.sellerReceipts, PRODUCT);
          const mine = new Map([...now].filter(([k]) => names.includes(k)));
          for (const n of names) if (!mine.has(n)) mine.set(n, { seller: n, buys: 0, ok: 0, injections: 0, score: 0, last: null });
          await this.ensBestEffort("buy.sellers", scoresRecord(mine, PRODUCT), () => dp.readText!("buy.sellers"), (v) => dp.writeText!("buy.sellers", v), actions, "sellers");
        }
      }
    } catch (e) {
      actions.push(`purchase error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }

    // ---- news (news category): bought when no fresh news; it can only raise the stress
    const np = dp.news;
    if (!np) return;
    try {
      const keys = { buy: `nbuy-${tr}-${bucket}`, intent: `nbuyi-${tr}-${bucket}`, skip: `nskip-${tr}-${bucket}` };
      if (this.state.done.has(keys.buy) || this.state.done.has(keys.intent) || this.state.done.has(keys.skip)) return;
      const seller = sellerName(np.url);
      const remaining = remainingUsd6(policy.dataBudgetUsd6, this.state.receipts, obs.nowSec);
      const skip = async (code: string, reason: string) => {
        await this.logOnce(env("purchase-skipped", keys.skip, NEWS_PRODUCT, seller, { code, reason: reason.slice(0, 160), budgetLeftUsd6: remaining.toString() }), actions);
      };
      const offer = await np.offer().catch(() => null);
      if (!offer) return await skip("SELLER_DOWN", "news seller unreachable or did not answer 402");
      if (offer.network !== dp.network || offer.asset !== "0.0.0") return await skip("UNSUPPORTED_OFFER", `offer ${offer.network} asset ${offer.asset}`);
      if (newsFresh(this.state.latestNews, obs.nowSec)) return await skip("FRESH", "last news digest still fresh");
      const offerUsd6 = usd(offer);
      // VOI of news: the exposure it can re-stress (an extra 10% shock), against the same budget and cap rules
      const exposure = price.ok ? hbarValueUsd6(t.holdings.tinybar, price.priceE8) : 0n;
      const voi = (exposure * 1000n) / 10_000n;
      if (!price.ok) return await skip("PRICE_INVALID", "no usable HBAR price to value the exposure");
      if (offerUsd6 > remaining) return await skip("BUDGET_EXHAUSTED", `price ${offerUsd6} usd6 > data budget left ${remaining} usd6`);
      if (offerUsd6 > cap) return await skip("OVER_CAP", `price ${offerUsd6} usd6 > per-purchase cap ${cap} usd6`);
      if (voi < 10n * offerUsd6) return await skip("LOW_VALUE", `VOI ${voi} usd6 < 10x price ${offerUsd6} usd6`);
      await this.logOnce(env("purchase-intent", keys.intent, NEWS_PRODUCT, seller, { amountTinybar: offer.amountTinybar.toString(), offerUsd6: offerUsd6.toString(), voiUsd6: voi.toString(), payTo: offer.payTo }), actions);
      const t0 = Date.now();
      let r: { tx: string; amountTinybar: bigint; body: string };
      try {
        r = await np.buy(offer);
      } catch (e) {
        const msg = e instanceof Error ? e.message.split("\n")[0]! : String(e);
        await this.logOnce(env("purchase-skipped", keys.buy, NEWS_PRODUCT, seller, { code: "PAYMENT_FAILED", reason: msg.slice(0, 160), budgetLeftUsd6: remaining.toString() }), actions);
        return;
      }
      const ex = extractNews(r.body, obs.nowSec);
      const payload: Record<string, unknown> = {
        at: obs.nowSec,
        tx: r.tx,
        amountTinybar: r.amountTinybar.toString(),
        amountUsd6: offerUsd6.toString(),
        payTo: offer.payTo,
        voiUsd6: voi.toString(),
        latencyMs: Date.now() - t0,
        bodyHash: keccak256(r.body),
        extraction: ex.ok ? "ok" : `rejected: ${ex.error.slice(0, 60)}`,
        injectionStripped: ex.injectionStripped,
        ...(ex.ok ? { news: ex.signal } : {}),
      };
      const msg = env("purchase-receipt", keys.buy, NEWS_PRODUCT, seller, payload);
      await this.logOnce(msg, actions);
      addReceipt(this.state, msg.payload);
      if (ex.ok && dp.writeText) {
        const rec = JSON.stringify({ articles: ex.signal.articles, sentimentBps: ex.signal.sentimentBps, riskBps: ex.signal.riskBps, asOf: ex.signal.asOf, seller });
        await this.ensBestEffort(`buy.${NEWS_PRODUCT}`, rec, () => dp.readText!(`buy.${NEWS_PRODUCT}`), (v) => dp.writeText!(`buy.${NEWS_PRODUCT}`, v), actions, "news");
      }
    } catch (e) {
      actions.push(`news purchase error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }

  /**
   * "Runway for your wallet": per user, at most once per day, a smart-DCA buy within their on-chain caps
   * (dca-intent on HCS before the transaction, so it is never sent twice), a heartbeat for their personal plan so
   * its fallback rule stays disarmed while the agent is alive, and their status on <label>.users.<root>.
   * One user's failure never blocks another.
   */
  private statusWritten = new Map<string, string>();
  async walletStep(obs: Awaited<ReturnType<Ports["observe"]>>, actions: string[]) {
    const wp = this.p.wallet;
    if (!wp || !obs.canWrite) return;
    let users: WalletUser[];
    try {
      users = await wp.users();
    } catch (e) {
      actions.push(`wallet users unreadable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      return;
    }
    const day = Math.floor(obs.nowSec / 86_400);
    const ok = this.state.readings.filter((r) => r.ok);
    const price = ok.at(-1)?.priceE8 ?? null;
    const avg = ok.length ? ok.reduce((a, r) => a + r.priceE8, 0n) / BigInt(ok.length) : null;
    const sig = this.state.latestSignal;
    const vol = sig && isFresh(sig, obs.nowSec) ? sig.dailyVolBps : null;
    for (const u of users) {
      const tag = u.evm.toLowerCase().slice(2, 12);
      const env = (topic: "decisions" | "plans", type: HcsEnvelope["type"], id: string, payload: Record<string, unknown>): HcsEnvelope => ({
        schema: "runway.hcs/1",
        network: this.p.network,
        topic,
        type,
        id,
        ts: iso(obs.nowSec),
        agent: this.p.agentId,
        policyHash: null,
        planHash: null,
        payload: { user: u.evm.toLowerCase(), account: u.accountId, ...payload },
      });
      const notes: string[] = [];
      // ---- personal plan heartbeat
      try {
        const pl = u.plan;
        if (pl && u.client) {
          // Runway Protect: never sign for a client; report what the chain says
          const age = pl.lastHeartbeat > 0 ? obs.nowSec - pl.lastHeartbeat : -1;
          const armed = pl.active && !pl.paused && (age < 0 || age > pl.heartbeatTimeoutSec);
          notes.push(
            !pl.active
              ? `client plan ${pl.id} not active`
              : pl.paused
                ? `client plan ${pl.id} paused`
                : `client plan ${pl.id} ${armed ? "agent silent: fallback armed" : "protected"}, heartbeat ${age < 0 ? "never" : `${Math.round(age / 60)}m ago`} (timeout ${Math.round(pl.heartbeatTimeoutSec / 60)}m)${pl.checksFunded !== undefined ? `, ${pl.checksFunded} checks funded` : ""}`,
          );
        } else if (pl && pl.active && !pl.paused) {
          const half = Math.max(300, Math.floor(pl.heartbeatTimeoutSec / 2));
          const bucket = Math.floor(obs.nowSec / half);
          const key = `uhb-${pl.id.replace(/^0\.0\./, "")}-${bucket}`;
          if (obs.nowSec - pl.lastHeartbeat >= half && !this.state.done.has(key)) {
            const r = await wp.heartbeatPlan(pl.address);
            await this.logOnce(env("plans", "heartbeat-sent", key, { planId: pl.id, bucket, periodSec: half, tx: r.tx, personal: true }), actions);
          }
          notes.push(`protected by plan ${pl.id}`);
        } else if (pl) notes.push(`plan ${pl.id} ${pl.active ? "paused" : "not active"}`);
      } catch (e) {
        actions.push(`user ${tag} heartbeat failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      }
      // ---- smart DCA
      try {
        const c = u.dca;
        if (c && c.active) {
          const keys = { intent: `dcai-${tag}-${day}`, done: `dca-${tag}-${day}`, skip: `dcas-${tag}-${day}` };
          const seen = this.state.done.has(keys.intent) || this.state.done.has(keys.done) || this.state.done.has(keys.skip);
          if (!seen) {
            if (price === null) {
              await this.logOnce(env("decisions", "dca-skipped", keys.skip, { code: "PRICE_INVALID", reason: "no accepted oracle reading yet" }), actions);
            } else {
              const z = dcaSize({ direction: c.direction, weeklyBudget: c.weeklyBudget, maxPerBuy: c.maxPerBuy, remainingThisWeek: c.remaining, priceE8: price, avgE8: avg, dailyVolBps: vol });
              if (z.amount === 0n) {
                await this.logOnce(env("decisions", "dca-skipped", keys.skip, { code: "skip" in z ? z.skip : "ZERO", reason: z.why.slice(0, 160) }), actions);
              } else {
                const dir = c.direction === 0 ? "sell-hbar" : "buy-hbar";
                await this.logOnce(env("decisions", "dca-intent", keys.intent, { direction: dir, amount: z.amount.toString(), priceE8: price.toString(), why: z.why.slice(0, 160) }), actions);
                try {
                  const r = await wp.executeDca(u.evm, z.amount);
                  await this.logOnce(env("decisions", "dca-executed", keys.done, { direction: dir, amount: z.amount.toString(), tx: r.tx }), actions);
                  notes.push(`DCA ${dir} ${z.amount} today`);
                } catch (e) {
                  const msg = e instanceof Error ? e.message.split("\n")[0]! : String(e);
                  await this.logOnce(env("decisions", "dca-skipped", keys.done, { code: "EXECUTION_FAILED", reason: msg.slice(0, 160) }), actions);
                }
              }
            }
          }
          if (!notes.some((n) => n.startsWith("DCA"))) notes.push(`DCA ${c.direction === 0 ? "to USDC" : "into HBAR"} on`);
        }
      } catch (e) {
        actions.push(`user ${tag} DCA failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      }
      // ---- status on ENS (once per day per change)
      try {
        const status = notes.length ? notes.join("; ") : "watching";
        const k = `${u.evm.toLowerCase()}:${day}:${status}`;
        if (this.statusWritten.get(u.evm.toLowerCase()) !== k) {
          const r = await wp.writeStatus(u.evm, status, iso(obs.nowSec));
          this.statusWritten.set(u.evm.toLowerCase(), k);
          if (r) actions.push(`user ${tag} ens runway.status "${status}" tx ${r.tx}`);
        }
      } catch (e) {
        actions.push(`user ${tag} status not written: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      }
    }
  }

  /** Write an ENS text record when it changed (the board grants buy.* roles; a missing role never blocks a purchase). */
  private written = new Map<string, string>();
  private async ensBestEffort(key: string, value: string, read: () => Promise<string>, write: (v: string) => Promise<{ tx: string }>, actions: string[], what: string) {
    if (this.written.get(key) === value) return;
    try {
      const cur = await read().catch(() => "");
      if (cur !== value) {
        const w = await write(value);
        actions.push(`ens ${key} ${value.slice(0, 120)} tx ${w.tx}`);
      }
      this.written.set(key, value);
      if (what === "demand") this.demand = value;
    } catch (e) {
      actions.push(`ens ${key} not written: ${e instanceof Error ? e.message.split("\n")[0]!.slice(0, 120) : String(e)}`);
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
      if (route.path === "schedule") {
        // One board approval at a time: while a schedule this agent created is inside its approval window, a new
        // decision does not stack another (the video showed a new one every hour while the first was unsigned).
        const open = this.state.openSchedules.find((o) => o.notAfter > obs.nowSec);
        if (open) {
          actions.push(`swap not scheduled: schedule ${open.scheduleId} still awaits the board (window ends ${iso(open.notAfter)})`);
          this.lastExec = { decisionKey: r.key, route, result: `waiting on schedule ${open.scheduleId}` };
          return;
        }
      }
      await this.logOnce(env("swap-intent", intent, { path: route.path, amountTinybar: amount, amountUsd6: r.decision.chosen.amountUsd6.toString(), ...(route.path === "schedule" ? { why: route.why } : {}) }), actions);
      try {
        if (route.path === "allowance") {
          const res = await ex.swapAllowance(route.amountTinybar);
          await this.logOnce(env("swap-executed", done, { path: "allowance", tx: res.tx, amountTinybar: amount, outUsd6: res.outUsd6?.toString() ?? null }), actions);
          this.lastExec = { decisionKey: r.key, route, result: `executed tx ${res.tx}` };
        } else {
          const notAfter = obs.nowSec + APPROVAL_WINDOW_SEC;
          const res = await ex.createSchedule({ amountTinybar: route.amountTinybar, ref: decisionRef(r.key), notAfter, memo: `runway swap ${r.key}` });
          this.state.openSchedules.push({ scheduleId: res.scheduleId, notAfter });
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
