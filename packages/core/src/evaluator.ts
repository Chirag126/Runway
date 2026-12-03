// Crisis-plan rule evaluator. RunwayPlan.sol implements the SAME algorithm; both must pass
// test-vectors/evaluator.json. The stress tester (Phase 16) replays history through this function,
// so a plan behaves in simulation exactly as it will on-chain.
//
// One check = at most ONE swap (the first eligible rule, in plan order). Per rule, in order:
//   1. DONE                   executed == tranches
//   2. HEARTBEAT_FRESH        FALLBACK rule and (now - lastHeartbeat) <= heartbeatTimeout
//   3. latch                  inactive: price <= triggerBelow -> active, else NOT_TRIGGERED
//                             active:   price >= stopAbove   -> inactive, STOPPED_ABOVE
//   4. INTERVAL               executed > 0 and (now - lastExecAt) < intervalSec
//   5. amount = min(perTranche, maxPerExecution, dailyCap - spentToday, budget)
//      BUDGET_EMPTY if budget == 0, else CAP_REACHED if nothing left today
//   6. SKIPPED_ONE_PER_CHECK  an earlier rule already executes in this check
//   7. EXECUTE
// Before rules: ORACLE_INVALID (price failed the guard) and PAUSED leave the state untouched.
// The daily window is the UTC day index floor(now / 86400).
//
// minOutUsd6 = amount * priceE8 * (10000 - maxSlippageBps) / (10^10 * 10000), floored once.
// (tinybar -> HBAR: /10^8; e8 price -> USD: /10^8; USD -> usd6: *10^6  => /10^10)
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
  | "SKIPPED_ONE_PER_CHECK"
  | "EXECUTE";

export interface RuleState {
  executed: number;
  /** unix seconds, decimal string */
  lastExecAt: string;
  active: boolean;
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
  const timeout = BigInt(plan.heartbeatTimeoutSec);
  const stale = now - BigInt(input.lastHeartbeat) > timeout;
  const day = now / DAY;
  let spent = BigInt(state.spentDay) === day ? BigInt(state.dailySpentTinybar) : 0n;
  let budget = BigInt(state.budgetRemainingTinybar);
  const dailyCap = BigInt(plan.limits.dailyCapTinybar);
  const maxPer = BigInt(plan.limits.maxPerExecutionTinybar);

  const next = cloneState(state);
  const reasons: CheckResult["reasons"] = [];
  let action: SwapAction | null = null;

  plan.rules.forEach((rule, i) => {
    const rs = next.rules[i]!;
    const say = (code: ReasonCode) => reasons.push({ rule: rule.id, code });

    if (rs.executed >= rule.tranches) return say("DONE");
    if (rule.mode === "FALLBACK" && !stale) return say("HEARTBEAT_FRESH");

    if (rs.active) {
      if (price >= BigInt(rule.stopAboveE8)) {
        rs.active = false;
        return say("STOPPED_ABOVE");
      }
    } else if (price <= BigInt(rule.triggerBelowE8)) {
      rs.active = true;
    } else {
      return say("NOT_TRIGGERED");
    }

    if (rs.executed > 0 && now - BigInt(rs.lastExecAt) < BigInt(rule.intervalSec)) return say("INTERVAL");

    const leftToday = dailyCap > spent ? dailyCap - spent : 0n;
    if (budget === 0n) return say("BUDGET_EMPTY");
    if (leftToday === 0n) return say("CAP_REACHED");
    if (action) return say("SKIPPED_ONE_PER_CHECK");

    const amount = minBig(BigInt(rule.amountPerTrancheTinybar), maxPer, leftToday, budget);
    rs.executed += 1;
    rs.lastExecAt = now.toString();
    spent += amount;
    budget -= amount;
    action = {
      rule: rule.id,
      tranche: rs.executed,
      amountTinybar: amount.toString(),
      minOutUsd6: minOutUsd6(amount, price, plan.limits.maxSlippageBps).toString(),
    };
    say("EXECUTE");
  });

  next.spentDay = day.toString();
  next.dailySpentTinybar = spent.toString();
  next.budgetRemainingTinybar = budget.toString();
  return { action, reasons, state: next };
}
