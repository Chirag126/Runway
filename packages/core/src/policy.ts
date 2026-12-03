// Board policy, stored as text records on the treasury's ENS name. The board writes the records
// and `policy-hash`; the agent re-computes the hash before every decision and refuses to act if
// it differs or any required record is missing.
//
// Hash rule: policy-hash = hashCanonical({ <record key>: <raw record string>, ... }) over every
// policy record EXCEPT policy-hash itself, using the exact strings stored in ENS.
import { hashCanonical, isHex32, type Hex32 } from "./hash.js";
import { parseDecimal } from "./units.js";

export const POLICY_KEYS = [
  "runway-target",
  "max-trade",
  "auto-approve-limit",
  "min-cash-reserve",
  "allowed-protocols",
  "max-slippage",
  "heartbeat-timeout",
  "data-budget",
  "policy-version",
  "monthly-burn",
  "upcoming-payments",
] as const;
export type PolicyKey = (typeof POLICY_KEYS)[number];
export const POLICY_HASH_KEY = "policy-hash";

export interface UpcomingPayment {
  /** UTC unix seconds */
  due: number;
  amountUsd6: bigint;
  memo: string;
}

export interface Policy {
  /** Months of runway the treasury aims to keep, in milli-months (12 months = 12000). */
  runwayTargetMilliMonths: bigint;
  maxTradeUsd6: bigint;
  autoApproveLimitUsd6: bigint;
  minCashReserveUsd6: bigint;
  allowedProtocols: string[];
  maxSlippageBps: number;
  heartbeatTimeoutSec: number;
  dataBudgetUsd6: bigint;
  version: number;
  monthlyBurnUsd6: bigint;
  upcomingPayments: UpcomingPayment[];
}

export type PolicyResult =
  | { ok: true; policy: Policy; hash: Hex32; records: Record<PolicyKey, string> }
  | { ok: false; errors: string[] };

export function policyHashFromRecords(records: Record<PolicyKey, string>): Hex32 {
  const obj: Record<string, string> = {};
  for (const k of POLICY_KEYS) obj[k] = records[k];
  return hashCanonical(obj);
}

const intRe = /^(0|[1-9]\d*)$/;

/**
 * Parse ENS text records into a Policy. `records` may contain other keys; only policy keys are read.
 * Amounts are human USDC decimals ("5000", "2500.50"); durations are seconds; slippage is bps.
 */
export function parsePolicy(records: Record<string, string | undefined>): PolicyResult {
  const errors: string[] = [];
  const raw = {} as Record<PolicyKey, string>;
  for (const k of POLICY_KEYS) {
    const v = records[k];
    if (v === undefined || v.trim() === "") errors.push(`missing record "${k}"`);
    else raw[k] = v.trim();
  }
  if (errors.length) return { ok: false, errors };

  const usdc = (k: PolicyKey): bigint => {
    try {
      return parseDecimal(raw[k], 6);
    } catch (e) {
      errors.push(`"${k}": ${(e as Error).message}`);
      return 0n;
    }
  };
  const int = (k: PolicyKey, max: number): number => {
    if (!intRe.test(raw[k]) || Number(raw[k]) > max) {
      errors.push(`"${k}": expected an integer between 0 and ${max}`);
      return 0;
    }
    return Number(raw[k]);
  };

  let runwayTargetMilliMonths = 0n;
  try {
    runwayTargetMilliMonths = parseDecimal(raw["runway-target"], 3);
  } catch (e) {
    errors.push(`"runway-target": ${(e as Error).message} (months, up to 3 decimals)`);
  }

  const allowedProtocols = raw["allowed-protocols"].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowedProtocols.length) errors.push(`"allowed-protocols": empty`);

  let upcomingPayments: UpcomingPayment[] = [];
  try {
    const arr = JSON.parse(raw["upcoming-payments"]) as unknown;
    if (!Array.isArray(arr)) throw new Error("expected a JSON array");
    upcomingPayments = arr.map((p, i) => {
      const o = p as { due?: unknown; amount?: unknown; memo?: unknown };
      if (typeof o.due !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(o.due)) {
        throw new Error(`[${i}].due must be a UTC timestamp like 2026-12-31T00:00:00Z`);
      }
      if (typeof o.amount !== "string") throw new Error(`[${i}].amount must be a decimal string in USDC`);
      return { due: Date.parse(o.due) / 1000, amountUsd6: parseDecimal(o.amount, 6), memo: typeof o.memo === "string" ? o.memo : "" };
    });
  } catch (e) {
    errors.push(`"upcoming-payments": ${(e as Error).message}`);
  }

  const policy: Policy = {
    runwayTargetMilliMonths,
    maxTradeUsd6: usdc("max-trade"),
    autoApproveLimitUsd6: usdc("auto-approve-limit"),
    minCashReserveUsd6: usdc("min-cash-reserve"),
    allowedProtocols,
    maxSlippageBps: int("max-slippage", 10_000),
    heartbeatTimeoutSec: int("heartbeat-timeout", 31_536_000),
    dataBudgetUsd6: usdc("data-budget"),
    version: int("policy-version", 1_000_000),
    monthlyBurnUsd6: usdc("monthly-burn"),
    upcomingPayments,
  };
  if (policy.autoApproveLimitUsd6 > policy.maxTradeUsd6) errors.push(`"auto-approve-limit" exceeds "max-trade"`);
  if (policy.monthlyBurnUsd6 === 0n) errors.push(`"monthly-burn" must be greater than 0`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, policy, hash: policyHashFromRecords(raw), records: raw };
}

/** Parse and check the board-written policy-hash record. The agent refuses to act on any failure. */
export function verifyPolicy(records: Record<string, string | undefined>): PolicyResult {
  const r = parsePolicy(records);
  if (!r.ok) return r;
  const stored = records[POLICY_HASH_KEY]?.trim().toLowerCase();
  if (!stored) return { ok: false, errors: [`missing record "${POLICY_HASH_KEY}"`] };
  if (!isHex32(stored)) return { ok: false, errors: [`"${POLICY_HASH_KEY}" is not a 0x-prefixed 32-byte hex`] };
  if (stored !== r.hash) return { ok: false, errors: [`"${POLICY_HASH_KEY}" ${stored} does not match records (${r.hash})`] };
  return r;
}
