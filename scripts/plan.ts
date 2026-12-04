// Phase 8: activate and run a RunwayPlan.
//   pnpm plan status                      state, pending schedule, gas, allowance, watchdog verdict
//   pnpm plan go                          approve allowance -> activate -> arm -> watch one self-fired check
//   pnpm plan approve [--allowance-hbar N] board-signed scheduled HBAR allowance treasury -> plan (default: budget)
//   pnpm plan activate                    board-signed scheduled activatePlan(hash), then arm
//   pnpm plan arm                         send the first check() (anyone may); it schedules the next one itself
//   pnpm plan watch [--fires N]           wait for N checks that fire on their own (bounded wait, never hangs)
//   pnpm plan watchdog [--grace 60] [--loop --every 60]   re-arm only if the chain is broken
//   pnpm plan pause | unpause             board-signed scheduled setPaused
//   pnpm plan fund --gas-hbar N           top up the plan's check gas from the operator
//   pnpm plan retire                      board-signed retire (permanent; deletes the pending schedule)
//   pnpm plan break-test                  pause -> chain breaks -> unpause -> watchdog re-arms -> fires again
//   pnpm plan verify                      Phase 17: ENS plan.approved-hash == RunwayPlan.planHash(), both read live
//   pnpm plan supersede                   Phase 17: board pauses every older plan once this one is active
// activate (and go) refuse unless the plan's hash equals the ENS plan.approved-hash, read live.
// Common: --plan-id 0.0.N (default: the newest plan in deployments/<network>.json)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AccountAllowanceApproveTransaction, AccountId, ContractExecuteTransaction, ContractId, Hbar, type Client } from "@hiero-ledger/sdk";
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment } from "@runway/config";
import { APPROVED_HASH_KEY, deployGate, liveEquality, longZeroToId, PLAN_REASON_CODES, planHash, planSchema, watchdogDecision, type PlanChainState } from "@runway/core";
import { ensReader } from "@runway/ens/client";
import { MirrorClient } from "@runway/hedera";
import { createClient, hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { decodeEventLog, encodeFunctionData, type Abi, type Address, type Hex } from "viem";
import { boardSchedule, boardSigners } from "./lib/board.js";
import { evmWalletFor, WEIBAR_PER_TINYBAR } from "./lib/evm.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";
import { agentLog } from "./lib/hcs.js";

const ORACLE_REASONS = ["OK", "FEED_ERROR", "NON_POSITIVE", "STALE", "FUTURE", "NO_DEX", "DEX_ERROR", "BAND", "JUMP_UNCONFIRMED"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const fmtT = (s: number) => new Date(s * 1000).toISOString().replace(".000Z", "Z");
const hbar = (t: bigint) => `${(Number(t) / 1e8).toFixed(4)} HBAR`;

function artifact(name: string): { abi: Abi } {
  return JSON.parse(readFileSync(join(repoRoot, "contracts", "out", `${name}.sol`, `${name}.json`), "utf8"));
}

interface MirrorSchedule {
  schedule_id: string;
  executed_timestamp: string | null;
  deleted: boolean;
  expiration_time: string | null;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv[0] && !argv[0].startsWith("--") ? argv[0] : "status";
  const args = parseArgs(argv.filter((a) => a !== cmd));
  loadRepoEnv();
  let cfg;
  try {
    cfg = loadConfig("scripts");
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const env = cfg.env as Record<string, string | undefined>;
  const net = cfg.constants;
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const hs = (k: "contract" | "transaction" | "schedule" | "account", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);
  const d = loadDeployment(cfg.network);
  const T = d.treasury;
  if (!T) throw new Error("no treasury: run pnpm hedera:setup first");
  const items = d.plans?.items ?? [];
  const item = typeof args["plan-id"] === "string" ? items.find((i) => i.id === args["plan-id"]) : items[items.length - 1];
  if (!item) throw new Error(items.length ? `plan ${String(args["plan-id"])} not in deployments` : "no plan deployed: run pnpm plan:deploy first");
  const planAddr = item.address as Address;
  const plan = planSchema.parse(JSON.parse(readFileSync(join(repoRoot, item.planFile), "utf8")));
  const h = planHash(plan);
  if (h !== item.planHash) throw new Error(`${item.planFile} hashes to ${h}, deployments say ${item.planHash}`);

  const art = artifact("RunwayPlan");
  const op = await evmWalletFor({ network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, mirror, accountId: env.OPERATOR_ID!, key: env.OPERATOR_PRIVATE_KEY!, label: "OPERATOR" });
  const read = <R>(fn: string) => op.pub.readContract({ address: planAddr, abi: art.abi, functionName: fn }) as Promise<R>;
  const ens = ensReader({ rpcUrl: cfg.ensRpcUrl ?? net.ens.publicRpcUrl, universalResolver: net.ens.universalResolverProxy as Address });
  const approvedHash = () => ens.text(env.ENS_NAME!, APPROVED_HASH_KEY).catch(() => "");
  const log = async (type: string, id: string, payload: Record<string, unknown>) => {
    const r = await agentLog({ network: cfg.network, d, mirror, agentId: env.AGENT_ID!, agentKey: env.AGENT_PRIVATE_KEY, topic: "plans", type, id, policyHash: plan.policyHash, planHash: h, payload });
    console.log(r === "exists" ? `  [skip] ${type} already on HCS` : r === "no-key" ? `  (no AGENT_PRIVATE_KEY: ${type} not logged)` : `  HCS ${type} #${r.sequence}  ${hs("transaction", r.tx)}`);
  };

  async function state() {
    const [activated, active, paused, checks, nextCheckAt, pendingAddr, gasBal, estCost, onHash, lastHb, budgetLeft] = await Promise.all([
      read<boolean>("activated"),
      read<boolean>("active"),
      read<boolean>("paused"),
      read<bigint>("checks"),
      read<bigint>("nextCheckAt"),
      read<string>("pendingSchedule"),
      read<bigint>("gasBalance"),
      read<bigint>("estCheckCostTinybar"),
      read<string>("planHash"),
      read<bigint>("lastHeartbeat"),
      read<bigint>("budgetRemainingTinybar"),
    ]);
    const pendingId = longZeroToId(pendingAddr);
    let pending: PlanChainState["pending"] = null;
    if (pendingId) {
      const m = await mirror.get<MirrorSchedule>(`/api/v1/schedules/${pendingId}`);
      pending = { id: pendingId, executed: m ? !!m.executed_timestamp : null, deleted: m ? m.deleted : null };
    }
    const chain: PlanChainState = { active, paused, nextCheckAt: Number(nextCheckAt), pending, gasBalanceTinybar: gasBal, estCheckCostTinybar: estCost };
    return { activated, checks: Number(checks), lastHeartbeat: Number(lastHb), onHash, budgetLeft, chain };
  }

  type St = Awaited<ReturnType<typeof state>>;
  /** The relay serves eth_call from the mirror node, a few seconds behind consensus: poll until the change shows (bounded). */
  async function waitUntil(pred: (s: St) => boolean, what: string, maxSec = 45): Promise<St> {
    const until = nowSec() + maxSec;
    for (;;) {
      const s = await state();
      if (pred(s)) return s;
      if (nowSec() > until) throw new Error(`${what}: not visible after ${maxSec}s (mirror lag?). Run  pnpm plan status  to re-check`);
      await sleep(3000);
    }
  }

  function describe(s: Awaited<ReturnType<typeof state>>) {
    const c = s.chain;
    const n = nowSec();
    console.log(`  activated ${s.activated}  active ${c.active}  paused ${c.paused}  checks ${s.checks}`);
    if (c.nextCheckAt > 0) console.log(`  next check ${fmtT(c.nextCheckAt)} (${c.nextCheckAt - n >= 0 ? `in ${c.nextCheckAt - n}s` : `${n - c.nextCheckAt}s ago`})`);
    if (c.pending) {
      const st = c.pending.executed === null ? "not on mirror yet" : c.pending.deleted ? "deleted" : c.pending.executed ? "executed" : "pending";
      console.log(`  schedule ${c.pending.id}: ${st}  ${hs("schedule", c.pending.id)}`);
    } else console.log("  schedule: none");
    console.log(`  gas ${hbar(c.gasBalanceTinybar)} (~${c.estCheckCostTinybar > 0n ? c.gasBalanceTinybar / c.estCheckCostTinybar : 0n} checks)  budget left ${hbar(s.budgetLeft)}`);
    if (s.lastHeartbeat > 0) console.log(`  last heartbeat ${fmtT(s.lastHeartbeat)} (${n - s.lastHeartbeat}s ago, timeout ${plan.heartbeatTimeoutSec}s)`);
    const w = watchdogDecision(c, n, Number(args.grace ?? 60));
    console.log(`  watchdog: ${w.action.toUpperCase()} - ${w.reason}`);
  }

  /** Board-signed scheduled action, executed as the treasury. */
  let client: Client | null = null;
  const sdk = () => (client ??= createClient(cfg.network, env.OPERATOR_ID!, parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!)));
  async function boardCall(fn: string, a: unknown[], label: string, targetId: string = item!.id) {
    const signers = boardSigners(env, T!.threshold);
    const data = encodeFunctionData({ abi: art.abi, functionName: fn, args: a });
    const inner = new ContractExecuteTransaction()
      .setContractId(ContractId.fromString(targetId))
      .setGas(300_000)
      .setFunctionParameters(Buffer.from(data.slice(2), "hex"));
    console.log(`  board: ${label} (scheduled ContractExecute, payer = treasury ${T!.id}, ${signers.length} of ${T!.members.length} signatures)`);
    const r = await boardSchedule(sdk(), inner, { treasuryId: T!.id, signers, memo: `runway ${label} plan v${item!.version} ${new Date().toISOString()}`, label });
    console.log(`    executed as the treasury: ${r.status}  ${hs("schedule", r.scheduleId)}`);
    if (r.status !== "SUCCESS") throw new Error(`${label}: scheduled call finished ${r.status} (open the schedule on HashScan for the record)`);
    return r;
  }

  async function treasuryBalanceOk() {
    const a = await mirror.getAccount(T!.id);
    const bal = BigInt(a?.balance?.balance ?? 0);
    if (bal < 100_000_000n) throw new Error(`treasury ${T!.id} has ${hbar(bal)}; scheduled board actions are paid by the treasury: send it at least 1 HBAR`);
  }

  async function allowanceGranted(): Promise<bigint> {
    const r = await mirror.get<{ allowances: { spender: string; amount: number; amount_granted: number }[] }>(
      `/api/v1/accounts/${T!.id}/allowances/crypto?spender.id=${item!.id}`,
    );
    return BigInt(r?.allowances?.[0]?.amount ?? 0);
  }

  async function approve() {
    const want = typeof args["allowance-hbar"] === "string" ? BigInt(Math.round(Number(args["allowance-hbar"]) * 1e8)) : BigInt(plan.budgetTinybar);
    const have = await allowanceGranted();
    if (have >= want) {
      console.log(`  [skip] allowance treasury -> plan is ${hbar(have)} (>= ${hbar(want)})`);
      return;
    }
    await treasuryBalanceOk();
    const signers = boardSigners(env, T!.threshold);
    const mk = () => new AccountAllowanceApproveTransaction().approveHbarAllowance(AccountId.fromString(T!.id), AccountId.fromString(item!.id), Hbar.fromTinybars(want.toString()));
    console.log(`  board: approve ${hbar(want)} HBAR allowance treasury ${T!.id} -> plan ${item!.id} (the plan's budget; spend is still capped on-chain)`);
    try {
      const r = await boardSchedule(sdk(), mk(), { treasuryId: T!.id, signers, memo: `runway allowance plan v${item!.version} ${new Date().toISOString()}`, label: "approve allowance" });
      console.log(`    executed as the treasury: ${r.status}  ${hs("schedule", r.scheduleId)}`);
      if (r.status !== "SUCCESS") throw new Error(`approve allowance: scheduled transaction finished ${r.status}`);
    } catch (e) {
      if (!/UNSCHEDULABLE_TRANSACTION/.test(e instanceof Error ? e.message : String(e))) throw e;
      console.log("    allowance approvals are not schedulable on this network: board signs the approval directly (same 2-of-3 keys)");
      const tx = mk().freezeWith(sdk());
      for (const k of signers) await tx.sign(k);
      const resp = await tx.execute(sdk());
      const rc = await resp.getReceipt(sdk());
      console.log(`    ${rc.status.toString()}  ${hs("transaction", resp.transactionId.toString())}`);
    }
  }

  async function activate() {
    const s = await state();
    if (s.activated) {
      console.log("  [skip] already activated");
      return;
    }
    if (s.onHash.toLowerCase() !== h) throw new Error(`contract carries ${s.onHash}, plan file hashes to ${h}`);
    const gate = deployGate(plan, await approvedHash());
    if (!gate.ok) throw new Error(`ACTIVATION BLOCKED: ${gate.reason} (the board approves with pnpm plan:approve)`);
    await treasuryBalanceOk();
    await boardCall("activatePlan", [h], "activatePlan");
    await waitUntil((x) => x.chain.active, "plan active after activatePlan");
    console.log(`  plan ${item!.id} is ACTIVE with hash ${h}`);
    await log("plan-activated", `plan-activated-v${item!.version}-${h.slice(2, 14)}`, { version: item!.version, planId: item!.id, by: "board schedule (treasury)" });
  }

  /** Sends check(); prints what the contract did from its events. Returns the new pending schedule id. */
  async function sendCheck(label: string): Promise<string | null> {
    const before = (await state()).checks;
    const hash = await op.wallet.writeContract({ address: planAddr, abi: art.abi, functionName: "check", args: [], gas: 4_000_000n });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`${label}: check() reverted: ${hash}`);
    console.log(`  ${label}: check() sent  tx ${hash}  gas ${r.gasUsed}`);
    for (const log of r.logs) {
      try {
        const ev = decodeEventLog({ abi: art.abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        const a = ev.args as Record<string, unknown>;
        if (ev.eventName === "CheckScheduled") console.log(`    CheckScheduled #${a.checkNo}: next at ${fmtT(Number(a.expirySecond))} (interval ${a.intervalSec}s), schedule ${longZeroToId(String(a.scheduleAddress))}`);
        else if (ev.eventName === "ScheduleFailed") console.log(`    ScheduleFailed #${a.checkNo}: rc ${a.responseCode} ${a.why}`);
        else if (ev.eventName === "LowBalance") console.log(`    LowBalance: gas ${hbar(BigInt(String(a.gasBalanceTinybar)))}, ${a.checksFunded} checks funded`);
        else if (ev.eventName === "CheckRan") {
          const codes = (a.ruleCodes as readonly number[]).map((c) => PLAN_REASON_CODES[Number(c)] ?? String(c));
          console.log(`    CheckRan #${a.checkNo}: price ${a.priceValid ? "valid" : `invalid (${ORACLE_REASONS[Number(a.oracleReason)]})`}, rules ${plan.rules.map((x, i) => `${x.id}=${codes[i]}`).join(" ")}`);
        } else if (ev.eventName === "Executed") console.log(`    Executed: rule tranche ${a.tranche}, ${hbar(BigInt(String(a.amountInTinybar)))} -> ${Number(a.amountOutUsd6) / 1e6} USDC`);
      } catch {
        /* not a RunwayPlan event */
      }
    }
    const after = await waitUntil((x) => x.checks > before, `check #${before + 1} recorded`);
    return after.chain.pending?.id ?? null;
  }

  async function arm() {
    const s = await state();
    if (!s.chain.active) throw new Error("plan is not active: run  pnpm plan activate");
    if (s.chain.paused) throw new Error("plan is paused: run  pnpm plan unpause");
    if (s.chain.pending && s.chain.pending.executed === false && s.chain.nextCheckAt >= nowSec()) {
      console.log(`  [skip] chain already armed: schedule ${s.chain.pending.id} at ${fmtT(s.chain.nextCheckAt)}`);
      return;
    }
    const id = await sendCheck("arm");
    if (!id) throw new Error("check() ran but left no pending schedule (see ScheduleFailed / LowBalance above)");
  }

  /** Waits for `fires` checks that run on their own. Bounded: each fire may take until nextCheckAt + 180 s. */
  async function watch(fires: number): Promise<boolean> {
    let s = await state();
    let seen = s.checks;
    for (let f = 1; f <= fires; f++) {
      const waitFor = s.chain.pending ? s.chain.pending.id : "?";
      const deadline = Math.max(s.chain.nextCheckAt, nowSec()) + 180;
      console.log(`  waiting for check #${seen + 1} to fire on its own (schedule ${waitFor} at ${fmtT(s.chain.nextCheckAt)}, give up at ${fmtT(deadline)})`);
      for (;;) {
        await sleep(10_000);
        s = await state();
        if (s.checks > seen) break;
        if (nowSec() > deadline) {
          console.error("  TIMEOUT: the scheduled check did not run.");
          describe(s);
          console.error("  Fix: pnpm plan watchdog   (re-arms only if the chain is broken), or check gas with pnpm plan status");
          return false;
        }
      }
      seen = s.checks;
      const sched = waitFor !== "?" ? await mirror.get<MirrorSchedule>(`/api/v1/schedules/${waitFor}`) : null;
      console.log(`  FIRED ON ITS OWN: check #${seen} via schedule ${waitFor}${sched?.executed_timestamp ? ` (executed ${sched.executed_timestamp})` : ""}`);
      console.log(`    next: schedule ${s.chain.pending?.id ?? "none"} at ${fmtT(s.chain.nextCheckAt)}`);
    }
    return true;
  }

  async function watchdog(once: boolean, grace: number) {
    for (;;) {
      const s = await state();
      const w = watchdogDecision(s.chain, nowSec(), grace);
      console.log(`  [${new Date().toISOString()}] watchdog: ${w.action.toUpperCase()} - ${w.reason}`);
      if (w.action === "rearm") await sendCheck("watchdog re-arm");
      if (w.action === "fund") console.log("    top up with: pnpm plan fund --gas-hbar 10");
      if (once) return w;
      await sleep(Number(args.every ?? 60) * 1000);
    }
  }

  async function setPaused(p: boolean) {
    const s = await state();
    if (s.chain.paused === p) {
      console.log(`  [skip] already ${p ? "paused" : "unpaused"}`);
      return;
    }
    await treasuryBalanceOk();
    await boardCall("setPaused", [p], p ? "pause" : "unpause");
    await waitUntil((x) => x.chain.paused === p, p ? "paused" : "unpaused");
  }

  async function retire() {
    const s = await state();
    if (s.activated && !s.chain.active) {
      console.log("  [skip] already retired");
      return;
    }
    await treasuryBalanceOk();
    await boardCall("retire", [], "retire");
    await waitUntil((x) => !x.chain.active, "retired");
    console.log("  plan retired: checks are no-ops from now on (gas money can be returned with a board withdraw later)");
  }

  /** Phase 17: ENS approved hash vs this contract's planHash, both live. */
  async function verify(): Promise<boolean> {
    const eq = liveEquality(await approvedHash(), await read<string>("planHash"));
    console.log(`  ENS ${APPROVED_HASH_KEY} (live)  ${eq.ens || "(empty)"}`);
    console.log(`  RunwayPlan ${item!.id}.planHash()  ${eq.contract}`);
    console.log(`  -> ${eq.equal ? "EQUAL: the deployed plan is the one the board approved" : "MISMATCH"}`);
    return eq.equal;
  }

  /** Phase 17: once this plan is active, the board pauses every older plan that is still running. */
  async function supersede() {
    if (!(await read<boolean>("active"))) throw new Error(`plan ${item!.id} is not active yet: activate it first (pnpm plan go --plan-id ${item!.id})`);
    const older = items.filter((o) => o.version < item!.version);
    if (!older.length) console.log("  no older plans");
    for (const o of older) {
      const r = <R>(fn: string) => op.pub.readContract({ address: o.address as Address, abi: art.abi, functionName: fn }) as Promise<R>;
      const [active, paused] = await Promise.all([r<boolean>("active"), r<boolean>("paused")]);
      if (!active || paused) {
        console.log(`  [skip] v${o.version} ${o.id}: ${!active ? "not active" : "already paused"}`);
        continue;
      }
      await treasuryBalanceOk();
      await boardCall("setPaused", [true], `pause old plan v${o.version}`, o.id);
      for (let i = 0; i < 20 && !(await r<boolean>("paused")); i++) await sleep(3000);
      if (!(await r<boolean>("paused"))) throw new Error(`v${o.version} ${o.id} not paused after the board call`);
      console.log(`  v${o.version} ${o.id} PAUSED (superseded by v${item!.version})`);
      await log("plan-superseded", `plan-superseded-v${o.version}-by-v${item!.version}`, { oldVersion: o.version, oldPlanId: o.id, newVersion: item!.version, newPlanId: item!.id });
    }
  }

  console.log(`\nRunwayPlan ${item.id} (v${item.version}, ${item.fundingMode}) — ${cfg.network}  ${hs("contract", item.id)}`);
  try {
    switch (cmd) {
      case "verify":
        return (await verify()) ? 0 : 1;
      case "supersede":
        await supersede();
        return 0;
      case "status":
        describe(await state());
        console.log(`  allowance treasury -> plan: ${hbar(await allowanceGranted())}`);
        return 0;
      case "approve":
        await approve();
        return 0;
      case "activate":
        await activate();
        await arm();
        describe(await state());
        return 0;
      case "arm":
        await arm();
        describe(await state());
        return 0;
      case "go":
        await approve();
        await activate();
        await arm();
        return (await watch(1)) ? (describe(await state()), 0) : 1;
      case "watch":
        return (await watch(Number(args.fires ?? 1))) ? 0 : 1;
      case "watchdog":
        await watchdog(!args.loop, Number(args.grace ?? 60));
        return 0;
      case "pause":
        await setPaused(true);
        describe(await state());
        return 0;
      case "unpause":
        await setPaused(false);
        describe(await state());
        return 0;
      case "retire":
        await retire();
        describe(await state());
        return 0;
      case "fund": {
        const amt = BigInt(Math.round(Number(args["gas-hbar"] ?? 10) * 1e8));
        const hash = await op.wallet.sendTransaction({ to: planAddr, value: amt * WEIBAR_PER_TINYBAR, gas: 100_000n });
        const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
        if (r.status !== "success") throw new Error(`top-up failed: ${hash}`);
        console.log(`  funded ${hbar(amt)}  tx ${hash}`);
        describe(await state());
        return 0;
      }
      case "break-test": {
        // 1. healthy armed chain, with enough time before the next fire to land the pause first
        let s = await state();
        if (!s.chain.active || s.chain.paused || !s.chain.pending || s.chain.pending.executed) {
          throw new Error("break-test needs an active, unpaused plan with a live schedule: run  pnpm plan go");
        }
        if (s.chain.nextCheckAt - nowSec() < 60) {
          console.log("  next check is under 60 s away: letting it fire first so the pause lands before the following one");
          if (!(await watch(1))) return 1;
          s = await state();
        }
        const broken = s.chain.pending?.id;
        if (!broken) throw new Error("no live schedule after the first fire: run pnpm plan watchdog");
        const checksBefore = s.checks;
        console.log(`  1) chain healthy: schedule ${broken} at ${fmtT(s.chain.nextCheckAt)}, checks ${checksBefore}`);
        // 2. break it: while paused, the pending check fires as a no-op and schedules no successor
        await setPaused(true);
        const deadline = s.chain.nextCheckAt + 240;
        console.log(`  2) paused; waiting for schedule ${broken} to fire as a no-op (until ${fmtT(deadline)})`);
        for (;;) {
          await sleep(10_000);
          const m = await mirror.get<MirrorSchedule>(`/api/v1/schedules/${broken}`);
          if (m?.executed_timestamp) break;
          if (nowSec() > deadline) throw new Error(`schedule ${broken} did not execute by ${fmtT(deadline)}; run pnpm plan status`);
        }
        s = await state();
        console.log(`     CHAIN BROKEN: schedule ${broken} executed while paused, checks still ${s.checks} (was ${checksBefore}), no successor (pending ${s.chain.pending?.id ?? "none"} is the executed one)`);
        if (s.checks !== checksBefore) throw new Error("a check ran while paused: unexpected");
        // 3. unpause: nothing is scheduled; the watchdog notices once the check is overdue
        await setPaused(false);
        const grace = Number(args.grace ?? 60);
        s = await state();
        const wait = Math.max(0, s.chain.nextCheckAt + 3 - nowSec());
        console.log(`  3) unpaused; no live schedule. Watchdog runs once the check is due (in ${wait}s)`);
        await sleep(wait * 1000);
        const w = await watchdog(true, grace);
        if (w.action !== "rearm") throw new Error(`watchdog decided ${w.action}: ${w.reason}`);
        s = await waitUntil((x) => !!x.chain.pending && x.chain.pending.id !== broken, "new schedule after re-arm");
        console.log(`  4) RE-ARMED: new schedule ${s.chain.pending!.id} at ${fmtT(s.chain.nextCheckAt)}`);
        // 5. the restored chain fires on its own
        const ok = await watch(1);
        if (ok) console.log("  BREAK TEST PASSED: broken chain detected, re-armed, and the next check fired on its own");
        describe(await state());
        return ok ? 0 : 1;
      }
      default:
        console.error(`unknown command ${cmd}`);
        return 2;
    }
  } finally {
    (client as Client | null)?.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
