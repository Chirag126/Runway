// Crisis-plan rule evaluator. RunwayPlan.sol implements the SAME algorithm; both must pass
// test-vectors/evaluator.json. The stress tester replays history through this function, so a
// plan behaves in simulation exactly as it will on-chain.
//
// Inputs per check: now, the oracle-guarded price, the agent's last heartbeat, and the plan's
// spendable HBAR balance (treasury allowance or crisis escrow).
//
// Pass 1, every rule in plan order (latch state is updated for all rules):
//   1. DONE                   executed == tranches
//   2. HEARTBEAT_FRESH        FALLBACK rule and (now - lastHeartbeat) <= heartbeatTimeoutSec
//                             (the timeout comes from the ENS policy record heartbeat-timeout)
//   3. latch                  inactive: price <= triggerBelow -> arm; else NOT_TRIGGERED
//                             active:   price >= stopAbove   -> disarm, clear snapshot; STOPPED_ABOVE
//   4. snapshot               if armed and trancheTinybar == 0: trancheTinybar = balance * trancheBps / 10000
//                             (taken when the rule arms; fixed for the armed cycle; retried while 0)
//   5. INTERVAL               executed > 0 and (now - lastExecAt) < intervalSec
//   6. BUDGET_EMPTY           plan budget == 0
//   7. CAP_REACHED            nothing left under today's cap (UTC day = floor(now / 86400))
//   8. amount = min(trancheTinybar, maxPerExecution, leftToday, budget, balance)
//      NO_BALANCE             amount == 0
//   otherwise the rule is a candidate.
// Pass 2: of the candidates, the rule with the DEEPEST trigger (lowest triggerBelowE8) executes;
//   ties go to plan order. Other candidates get SKIPPED_ONE_PER_CHECK. One swap per check.
// ORACLE_INVALID (price failed the guard) and PAUSED return before any rule; state untouched.
//
// minOutUsd6 = amount * priceE8 * (10000 - maxSlippageBps) / (10^10 * 10000), floored once.
import type { EvalPlan } from "./plan.js";
import { BPS, minBig } from "./units.js";

export type ReasonCode =
  | "ORACLE_INVALID"
  | "PAUSED"
  | "DONE"
  | "HEARTBEAT_FRESH"
  | "NOT_TRIGGERED"
  | "STOPPED_ABOVE"
  | "INTERVAL"
  | "BUDGET_EMPTY"
  | "CAP_REACHED"
  | "NO_BALANCE"
  | "SKIPPED_ONE_PER_CHECK"
  | "EXECUTE";

export interface RuleState {
  executed: number;
  /** unix seconds, decimal string */
  lastExecAt: string;
  active: boolean;
  /** Tranche size snapshotted when the rule armed, tinybar; "0" when disarmed. */
  trancheTinybar: string;
}

export interface PlanState {
  paused: boolean;
  budgetRemainingTinybar: string;
  dailySpentTinybar: string;
  /** UTC day index of dailySpentTinybar */
  spentDay: string;
  rules: RuleState[];
}

export interface CheckInput {
  /** unix seconds */
  now: string;
  /** Output of the oracle guard: valid=false means "do nothing". */
  price: { valid: boolean; e8: string };
  /** unix seconds of the agent's last heartbeat */
  lastHeartbeat: string;
  /** HBAR the plan can spend right now (allowance remaining or escrow balance), tinybar */
  balanceTinybar: string;
}

export interface SwapAction {
  rule: string;
  /** 1-based tranche number being executed */
  tranche: number;
  amountTinybar: string;
  minOutUsd6: string;
}

export interface CheckResult {
  action: SwapAction | null;
  reasons: { rule: string; code: ReasonCode }[];
  state: PlanState;
}

const DAY = 86_400n;
const SWAP_DIVISOR = 10_000_000_000n * BPS;

export function minOutUsd6(amountTinybar: bigint, priceE8: bigint, maxSlippageBps: number): bigint {
  return (amountTinybar * priceE8 * (BPS - BigInt(maxSlippageBps))) / SWAP_DIVISOR;
}

function cloneState(s: PlanState): PlanState {
  return { ...s, rules: s.rules.map((r) => ({ ...r })) };
}

export function evaluateCheck(plan: EvalPlan, state: PlanState, input: CheckInput): CheckResult {
  if (state.rules.length !== plan.rules.length) throw new Error("state.rules does not match plan.rules");
  const now = BigInt(input.now);

  if (!input.price.valid) {
    return { action: null, reasons: plan.rules.map((r) => ({ rule: r.id, code: "ORACLE_INVALID" })), state: cloneState(state) };
  }
  if (state.paused) {
    return { action: null, reasons: plan.rules.map((r) => ({ rule: r.id, code: "PAUSED" })), state: cloneState(state) };
  }

  const price = BigInt(input.price.e8);
  const balance = BigInt(input.balanceTinybar);
  const stale = now - BigInt(input.lastHeartbeat) > BigInt(plan.heartbeatTimeoutSec);
  const day = now / DAY;
  let spent = BigInt(state.spentDay) === day ? BigInt(state.dailySpentTinybar) : 0n;
  let budget = BigInt(state.budgetRemainingTinybar);
  const dailyCap = BigInt(plan.limits.dailyCapTinybar);
  const maxPer = BigInt(plan.limits.maxPerExecutionTinybar);
  const leftToday = dailyCap > spent ? dailyCap - spent : 0n;

  const next = cloneState(state);
  const codes: ReasonCode[] = [];
  const candidates: { i: number; amount: bigint; trigger: bigint }[] = [];

  plan.rules.forEach((rule, i) => {
    const rs = next.rules[i]!;
    const say = (code: ReasonCode) => {
      codes[i] = code;
    };

    if (rs.executed >= rule.tranches) return say("DONE");
    if (rule.mode === "FALLBACK" && !stale) return say("HEARTBEAT_FRESH");

    if (rs.active) {
      if (price >= BigInt(rule.stopAboveE8)) {
        rs.active = false;
        rs.trancheTinybar = "0";
        return say("STOPPED_ABOVE");
      }
    } else if (price <= BigInt(rule.triggerBelowE8)) {
      rs.active = true;
    } else {
      return say("NOT_TRIGGERED");
    }

    if (rs.trancheTinybar === "0") rs.trancheTinybar = ((balance * BigInt(rule.trancheBps)) / BPS).toString();

    if (rs.executed > 0 && now - BigInt(rs.lastExecAt) < BigInt(rule.intervalSec)) return say("INTERVAL");
    if (budget === 0n) return say("BUDGET_EMPTY");
    if (leftToday === 0n) return say("CAP_REACHED");

    const amount = minBig(BigInt(rs.trancheTinybar), maxPer, leftToday, budget, balance);
    if (amount === 0n) return say("NO_BALANCE");
    candidates.push({ i, amount, trigger: BigInt(rule.triggerBelowE8) });
  });

  let action: SwapAction | null = null;
  if (candidates.length) {
    // Deepest trigger wins; stable on plan order for ties.
    const chosen = candidates.reduce((best, c) => (c.trigger < best.trigger ? c : best));
    for (const c of candidates) codes[c.i] = c === chosen ? "EXECUTE" : "SKIPPED_ONE_PER_CHECK";
    const rule = plan.rules[chosen.i]!;
    const rs = next.rules[chosen.i]!;
    rs.executed += 1;
    rs.lastExecAt = now.toString();
    spent += chosen.amount;
    budget -= chosen.amount;
    action = {
      rule: rule.id,
      tranche: rs.executed,
      amountTinybar: chosen.amount.toString(),
      minOutUsd6: minOutUsd6(chosen.amount, price, plan.limits.maxSlippageBps).toString(),
    };
  }

  next.spentDay = day.toString();
  next.dailySpentTinybar = spent.toString();
  next.budgetRemainingTinybar = budget.toString();
  return { action, reasons: plan.rules.map((r, i) => ({ rule: r.id, code: codes[i]! })), state: next };
}
