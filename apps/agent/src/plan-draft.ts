// pnpm plan:draft — the planner (Phase 16). Reads live state, proposes candidate crisis plans (LLM + a
// deterministic grid), compiles each into runway.plan/1, stress-tests every one through the contract's evaluator
// (synthetic shocks + one historical CoinGecko window, pool slippage model), filters, ranks, diffs against the
// deployed plan, and publishes the winner's hash, plan, stress report and diff to ENS (plan.*, agent key, per-key
// roles granted by the board). Nothing is deployed or approved here: the board does that (Phase 17).
//   pnpm plan:draft [--dry-run] [--no-llm] [--no-history]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnv } from "@runway/config";
import { hbarValueUsd6, planSchema, type Hex32, type Plan } from "@runway/core";
import { guardPrice } from "./engine/price.js";
import { GAS_RESERVE_TINYBAR } from "./engine/cycle.js";
import { createRuntime } from "./io.js";
import { CANDIDATES_JSON_SCHEMA, compile, gridCandidates, parseCandidates, PLANNER_SYSTEM, type Candidate, type CompileContext } from "./planner/candidates.js";
import { fetchHistorical, syntheticScenarios, type Scenario } from "./planner/scenarios.js";
import { diffPlans, rank, stressPlan, type StressEnv, type StressReport } from "./planner/stress.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
loadDotEnv(join(repoRoot, ".env"));
const flag = (f: string) => process.argv.includes(f);
const usd = (u6: bigint) => `$${(Number(u6) / 1e6).toFixed(4)}`;
const hbar = (t: bigint) => `${(Number(t) / 1e8).toFixed(2)} HBAR`;

const rt = createRuntime((s) => console.log(s));
try {
  const d = rt.deployment;
  if (!rt.ports.decisions || !d.treasury) throw new Error("no treasury in deployments");
  const net = rt.network;

  // ---- 1. live inputs: verified policy, guarded price, holdings, pool ----
  const pol = await rt.readPolicy();
  if (!pol.ok) throw new Error(`ENS policy does not verify: ${pol.errors.join("; ")}`);
  const t = await rt.ports.decisions.observeTreasury();
  const nowSec = Math.floor(Date.now() / 1000);
  const price = guardPrice(t.feed, t.pool, [], t.guard, nowSec);
  if (!price.ok) throw new Error(`no usable price: ${price.code} ${price.detail}`);
  if (!t.pool) throw new Error("no pool: the slippage model needs the WHBAR/stablecoin pool (pnpm dex:seed)");
  const p0 = price.priceE8;
  const spendable = t.holdings.tinybar > GAS_RESERVE_TINYBAR ? t.holdings.tinybar - GAS_RESERVE_TINYBAR : 0n;
  const poolK = t.pool.reserveTinybar * t.pool.reserveUsd6;
  console.log(`\nPlanner — ${net}  policy ${pol.hash}`);
  console.log(`  price $${(Number(p0) / 1e8).toFixed(5)} (guarded)  treasury ${hbar(t.holdings.tinybar)} + ${usd(t.holdings.usd6)}  plan-spendable ${hbar(spendable)}  pool ${hbar(t.pool.reserveTinybar)} / ${usd(t.pool.reserveUsd6)}`);

  // ---- 2. scenarios ----
  const scenarios: Scenario[] = syntheticScenarios(p0);
  const cg = process.env.COINGECKO_API_KEY;
  if (!flag("--no-history")) {
    if (!cg) console.log("  historical: skipped (no COINGECKO_API_KEY)");
    else {
      try {
        const h = await fetchHistorical(p0, cg, nowSec, async (u, headers) => {
          const r = await fetch(u, { headers, signal: AbortSignal.timeout(30_000) });
          if (!r.ok) throw new Error(`CoinGecko HTTP ${r.status}`);
          return r.json();
        });
        scenarios.push(h);
        console.log(`  historical: ${h.title}`);
      } catch (e) {
        console.log(`  historical: unavailable (${e instanceof Error ? e.message : String(e)}); synthetic scenarios only`);
      }
    }
  }

  // ---- 3. candidates: LLM + grid ----
  const items = d.plans?.items ?? [];
  const version = Math.max(0, ...items.map((i) => i.version)) + 1;
  const ctx: CompileContext = {
    network: net,
    version,
    treasury: d.treasury.id,
    policy: pol.policy,
    policyHash: pol.hash as `0x${string}`,
    oracle: { maxAgeSec: t.guard.maxAgeSec, maxMoveBps: t.guard.maxMoveBps, recoveryReads: t.guard.recoveryReads, dexBandBps: t.guard.dexBandBps },
    p0,
    spendableTinybar: spendable,
    poolK,
    nowIso: new Date(nowSec * 1000).toISOString().replace(/\.\d+Z$/, "Z"),
  };
  const candidates: Candidate[] = [...gridCandidates()];
  if (rt.llmJson && !flag("--no-llm")) {
    const r = await rt.llmJson({
      system: PLANNER_SYSTEM,
      user: `Treasury (JSON): ${JSON.stringify({ priceUsd: Number(p0) / 1e8, hbarValueUsd: Number(hbarValueUsd6(t.holdings.tinybar, p0)) / 1e6, stableUsd: Number(t.holdings.usd6) / 1e6, monthlyBurnUsd: Number(pol.policy.monthlyBurnUsd6) / 1e6, heartbeatTimeoutSec: pol.policy.heartbeatTimeoutSec, maxSlippageBps: pol.policy.maxSlippageBps })}\nPropose 3 candidates.`,
      schema: CANDIDATES_JSON_SCHEMA as unknown as Record<string, unknown>,
      maxTokens: 4096,
    });
    if (r.kind === "ok") {
      const p = parseCandidates(r.text);
      candidates.unshift(...p.ok);
      console.log(`  LLM (${rt.llm}): ${p.ok.length} candidate(s)${p.rejected.length ? `, rejected ${p.rejected.join("; ")}` : ""}`);
    } else console.log(`  LLM (${rt.llm}): ${r.kind} ${r.error}; grid only`);
  } else console.log("  LLM: off; grid only");

  // ---- 4. compile, stress, filter, rank ----
  const env: StressEnv = { policy: pol.policy, policyHash: pol.hash as Hex32, p0, spendableTinybar: spendable, hbarTinybar: t.holdings.tinybar, usd6: t.holdings.usd6, poolK, checkEverySec: 600, t0: nowSec };
  const evaluated: { cand: Candidate; plan: Plan; report: StressReport }[] = [];
  for (const cand of candidates) {
    try {
      const plan = compile(cand, ctx);
      evaluated.push({ cand, plan, report: stressPlan(plan, scenarios, env) });
    } catch (e) {
      console.log(`  candidate ${cand.source} ${cand.floorDropPct}%/${cand.floorTranchePct}%: does not compile (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const ranked = rank(evaluated);
  const passing = ranked.filter((x) => x.report.pass);
  console.log(`  ${evaluated.length} candidate(s) stress-tested over ${scenarios.length} scenario(s): ${passing.length} pass, ${evaluated.length - passing.length} rejected`);
  for (const x of ranked.filter((y) => !y.report.pass).slice(0, 3)) console.log(`    rejected ${x.cand.source} -${x.cand.floorDropPct}% x${x.cand.floorTranches}: ${x.report.failures.slice(0, 2).join("; ")}`);
  const best = passing[0];
  if (!best) throw new Error("no candidate passed the stress test; nothing is published");

  // ---- 5. diff vs the deployed plan, files, ENS ----
  const deployed = items.at(-1);
  const old = deployed ? planSchema.parse(JSON.parse(readFileSync(join(repoRoot, deployed.planFile), "utf8"))) : null;
  const diff = diffPlans(old, best.plan);
  const r = best.report;
  console.log(`\n  WINNER (${best.cand.source}) v${version} ${r.planHash}  score ${usd(r.scoreUsd6)}`);
  console.log(`  ${best.plan.summary}`);
  for (const s of r.results) console.log(`    ${s.pass ? "PASS" : "FAIL"} ${s.id.padEnd(15)} sold ${hbar(s.sim.soldTinybar).padStart(12)}  vs holding ${usd(s.deltaUsd6).padStart(10)}  max impact ${s.sim.maxImpactBps} bps  ${s.title}`);
  console.log(`  diff vs deployed v${deployed?.version ?? "-"}: ${diff.join(" | ")}`);

  const report = {
    schema: "runway.stress/1",
    planHash: r.planHash,
    pass: r.pass,
    scoreUsd6: r.scoreUsd6.toString(),
    candidates: { total: evaluated.length, passed: passing.length, llm: evaluated.filter((x) => x.cand.source === "llm").length },
    model: { checkEverySec: env.checkEverySec, pool: "SaucerSwap V1 constant product, k fixed, arbitraged to the path price before each check", evaluator: "packages/core evaluateCheck (parity vectors with RunwayPlan.sol)" },
    scenarios: r.results.map((s) => ({ id: s.id, kind: s.kind, source: s.source, title: s.title, pass: s.pass, soldTinybar: s.sim.soldTinybar.toString(), securedUsd6: s.sim.securedUsd6.toString(), deltaUsd6: s.deltaUsd6.toString(), swaps: s.sim.swaps.length, failed: s.sim.failedSwaps, maxImpactBps: s.sim.maxImpactBps })),
    diff,
    at: ctx.nowIso,
  };
  const draftFile = `packages/config/deployments/plans/drafts/${net}-v${version}.json`;
  const stressFile = `packages/config/deployments/plans/drafts/${net}-v${version}.stress.json`;
  if (!flag("--dry-run")) {
    mkdirSync(dirname(join(repoRoot, draftFile)), { recursive: true });
    writeFileSync(join(repoRoot, draftFile), JSON.stringify(best.plan, null, 2) + "\n");
    writeFileSync(join(repoRoot, stressFile), JSON.stringify(report, null, 2) + "\n");
    console.log(`\n  wrote ${draftFile} and ${stressFile} (commit them)`);
  }

  // ENS: compact, readable by anyone; the full files are in the repo
  const compactStress = JSON.stringify({ pass: r.pass, score: usd(r.scoreUsd6), n: `${passing.length}/${evaluated.length}`, s: r.results.map((s) => [s.id, s.pass ? 1 : 0, (Number(s.sim.soldTinybar) / 1e8).toFixed(2), (Number(s.deltaUsd6) / 1e6).toFixed(4)]), hist: scenarios.find((s) => s.source === "coingecko")?.title ?? "none", at: ctx.nowIso });
  const records = [
    { key: "plan.draft-hash", value: r.planHash },
    { key: "plan.draft", value: JSON.stringify(best.plan) },
    { key: "plan.stress", value: compactStress },
    { key: "plan.diff", value: diff.join("; ").slice(0, 600) },
  ];
  if (flag("--dry-run")) console.log(`\n  [dry-run] would write ${records.map((x) => `${x.key} (${x.value.length} chars)`).join(", ")} to ${rt.ensName}`);
  else {
    if (rt.mode !== "active") throw new Error("AGENT_PRIVATE_KEY is needed to publish plan.* to ENS");
    const current = await rt.readText("plan.draft-hash").catch(() => "");
    if (current === r.planHash) console.log(`\n  [skip] ENS already holds draft ${r.planHash}`);
    else {
      const w = await rt.writeTexts(records);
      console.log(`\n  published plan.* on ${rt.ensName}: https://sepolia.etherscan.io/tx/${w.tx}`);
      console.log(`  https://sepolia.app.ens.domains/${rt.ensName}?tab=records`);
    }
  }
} finally {
  rt.close();
}
