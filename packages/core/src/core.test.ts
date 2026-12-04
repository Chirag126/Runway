import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sponge256 } from "./keccak.js";
import {
  canonicalize,
  CanonicalError,
  checkPlanAgainstPolicy,
  evaluateCheck,
  evalPlanSchema,
  formatUnits,
  hashCanonical,
  hbarValueUsd6,
  keccak256,
  parseDecimal,
  parsePolicy,
  planHash,
  planSchema,
  policyHashFromRecords,
  protectedUsd6,
  runwayMilliMonths,
  scenarios,
  shockPrice,
  stableShortfallUsd6,
  effectiveBurnUsd6,
  verifyPolicy,
  type CheckInput,
  type PlanState,
} from "./index.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = (name: string) => JSON.parse(readFileSync(join(here, "..", "test-vectors", name), "utf8"));

// ---------------- keccak ----------------

test("keccak256 known answers (Ethereum)", () => {
  assert.equal(keccak256(""), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(keccak256("abc"), "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  // Solidity function selector: keccak256("transfer(address,uint256)")[0..4] = a9059cbb
  assert.equal(keccak256("transfer(address,uint256)").slice(0, 10), "0xa9059cbb");
});

test("sponge matches OpenSSL SHA3-256 bit for bit across block boundaries", () => {
  const lengths = [0, 1, 55, 56, 135, 136, 137, 200, 271, 272, 273, 1000, 4096];
  for (const len of lengths) {
    for (let i = 0; i < 25; i++) {
      const d = randomBytes(len);
      const ours = Buffer.from(sponge256(d, 0x06)).toString("hex");
      assert.equal(ours, createHash("sha3-256").update(d).digest("hex"), `length ${len}`);
    }
  }
});

// ---------------- RFC 8785 ----------------

test("RFC 8785 example documents canonicalize exactly", () => {
  for (const d of vectors("rfc8785.json").documents as { name: string; input: string; expected: string }[]) {
    assert.equal(canonicalize(JSON.parse(d.input), { allowFloats: true }), d.expected, d.name);
  }
});

test("RFC 8785 Appendix B number serialization", () => {
  const v = vectors("rfc8785.json");
  const toDouble = (hex: string) => {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setBigUint64(0, BigInt("0x" + hex));
    return dv.getFloat64(0);
  };
  for (const [hex, expected] of v.numbers as [string, string][]) {
    assert.equal(canonicalize(toDouble(hex), { allowFloats: true }), expected, hex);
  }
  for (const hex of v.invalidNumbers as string[]) {
    assert.throws(() => canonicalize(toDouble(hex), { allowFloats: true }), CanonicalError);
  }
});

test("strict mode: no floats, no bigint, no undefined, no lone surrogates", () => {
  assert.throws(() => canonicalize({ amount: 1.5 }), /not a safe integer/);
  assert.throws(() => canonicalize({ amount: 2 ** 53 }), /not a safe integer/);
  assert.throws(() => canonicalize({ amount: 10n }), /bigint/);
  assert.throws(() => canonicalize({ a: undefined }), /undefined/);
  assert.throws(() => canonicalize("\ud800"), /lone surrogate/);
  assert.throws(() => canonicalize(new Date(0)), /unsupported object/);
  assert.equal(canonicalize({ b: [1, { d: true, c: null }], a: "x", n: -0 }), '{"a":"x","b":[1,{"c":null,"d":true}],"n":0}');
});

test("hashCanonical ignores key order and whitespace, nothing else", () => {
  const a = hashCanonical({ x: "1", y: [1, 2] });
  assert.equal(hashCanonical(JSON.parse('{ "y" : [1,2], "x":"1" }')), a);
  assert.notEqual(hashCanonical({ x: "1", y: [2, 1] }), a);
  assert.match(a, /^0x[0-9a-f]{64}$/);
});

// ---------------- units ----------------

test("decimal parsing is exact and rejects floats-in-disguise", () => {
  assert.equal(parseDecimal("5000", 6), 5_000_000_000n);
  assert.equal(parseDecimal("2500.5", 6), 2_500_500_000n);
  assert.equal(parseDecimal("0.000001", 6), 1n);
  for (const bad of ["1e6", "-1", "+1", "1,000", "0.0000001", "1.", ".5", "NaN", ""]) {
    assert.throws(() => parseDecimal(bad, 6), bad);
  }
  assert.equal(formatUnits(2_500_500_000n, 6), "2500.5");
  assert.equal(formatUnits(5_000_000_000n, 6), "5000");
});

// ---------------- policy ----------------

function policyRecords(): Record<string, string> {
  return {
    "runway-target": "12",
    "max-trade": "5000",
    "auto-approve-limit": "500",
    "min-cash-reserve": "2000",
    "allowed-protocols": "saucerswap",
    "max-slippage": "100",
    "heartbeat-timeout": "21600",
    "data-budget": "25",
    "policy-version": "1",
    "monthly-burn": "6000",
    "upcoming-payments": '[{"due":"2026-12-31T00:00:00Z","amount":"3000","memo":"payroll"}]',
  };
}

test("policy parses from ENS records and verifies against policy-hash", () => {
  const recs = policyRecords();
  const r = parsePolicy(recs);
  assert.ok(r.ok, r.ok ? "" : r.errors.join("; "));
  if (!r.ok) return;
  assert.equal(r.policy.maxTradeUsd6, 5_000_000_000n);
  assert.equal(r.policy.runwayTargetMilliMonths, 12_000n);
  assert.equal(r.policy.upcomingPayments[0]!.amountUsd6, 3_000_000_000n);
  assert.equal(r.hash, policyHashFromRecords(r.records));

  assert.ok(verifyPolicy({ ...recs, "policy-hash": r.hash }).ok);
  const tampered = verifyPolicy({ ...recs, "max-trade": "50000", "policy-hash": r.hash });
  assert.equal(tampered.ok, false);
  assert.equal(verifyPolicy(recs).ok, false, "missing policy-hash refuses");
});

test("policy refuses missing records and invalid values", () => {
  const recs = policyRecords();
  delete recs["max-slippage"];
  const r = parsePolicy(recs);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.errors.join(), /max-slippage/);
  const bad = parsePolicy({ ...policyRecords(), "max-trade": "5000.1234567", "auto-approve-limit": "9000" });
  assert.equal(bad.ok, false);
  const badPay = parsePolicy({ ...policyRecords(), "upcoming-payments": '[{"due":"tomorrow","amount":"1"}]' });
  assert.equal(badPay.ok, false);
});

// ---------------- plan ----------------

function samplePlan() {
  const ev = vectors("evaluator.json").plans.base;
  return {
    schema: "runway.plan/1",
    network: "testnet",
    version: 1,
    treasury: "0.0.11718021",
    policyHash: "0x" + "11".repeat(32),
    budgetTinybar: "100000000000",
    heartbeatTimeoutSec: ev.heartbeatTimeoutSec,
    oracle: { maxAgeSec: 3600, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300 },
    limits: ev.limits,
    rules: ev.rules,
    summary: "Below $0.040 sell 10% of the crisis budget per hour (max 3). If Runway is silent longer than heartbeat-timeout and HBAR < $0.045, sell 5% (max 2).",
    createdAt: "2026-12-04T00:00:00Z",
  };
}

test("plan hash is stable, order-insensitive, and rejects unknown or float fields", () => {
  const p = samplePlan();
  const h = planHash(p);
  assert.equal(planHash(JSON.parse(JSON.stringify(p))), h);
  const reordered = Object.fromEntries(Object.entries(p).reverse());
  assert.equal(planHash(reordered), h);
  assert.notEqual(planHash({ ...p, version: 2 }), h);
  assert.throws(() => planHash({ ...p, sneaky: "x" }));
  assert.throws(() => planHash({ ...p, budgetTinybar: "1.5" }));
  assert.throws(() => planHash({ ...p, budgetTinybar: 100 }));
  const badRule = { ...p.rules[0], stopAboveE8: "3000000" };
  assert.throws(() => planHash({ ...p, rules: [badRule] }), /stopAboveE8/);
  assert.throws(() => planHash({ ...p, rules: [p.rules[0], p.rules[0]] }), /duplicate/);
  assert.ok(planSchema.safeParse(p).success);
});

test("plan must match the policy it was compiled against (heartbeat from ENS, slippage, policy hash)", () => {
  const p = planSchema.parse(samplePlan());
  const policy = { heartbeatTimeoutSec: 3600, maxSlippageBps: 100 };
  assert.deepEqual(checkPlanAgainstPolicy(p, policy, p.policyHash as `0x${string}`), []);
  const errs = checkPlanAgainstPolicy(p, { heartbeatTimeoutSec: 21600, maxSlippageBps: 50 }, ("0x" + "22".repeat(32)) as `0x${string}`);
  assert.equal(errs.length, 3);
  assert.match(errs.join(), /heartbeat-timeout/);
});

// ---------------- evaluator vectors ----------------

test("evaluator matches every shared vector", () => {
  const v = vectors("evaluator.json");
  const plans = Object.fromEntries(Object.entries(v.plans).map(([k, p]) => [k, evalPlanSchema.parse(p)]));
  assert.ok(v.cases.length >= 20);
  for (const c of v.cases as { name: string; plan: string; state: PlanState; input: CheckInput; expect: unknown }[]) {
    const before = JSON.stringify(c.state);
    const got = evaluateCheck(plans[c.plan]!, c.state, c.input);
    assert.deepEqual(got, c.expect, c.name);
    assert.equal(JSON.stringify(c.state), before, `${c.name}: input state must not be mutated`);
  }
});

test("replaying the evaluator never sells more than the budget or the daily cap", () => {
  const plan = evalPlanSchema.parse(vectors("evaluator.json").plans.base);
  let state: PlanState = {
    paused: false,
    budgetRemainingTinybar: "100000000000",
    dailySpentTinybar: "0",
    spentDay: "0",
    rules: [
      { executed: 0, lastExecAt: "0", active: false, trancheTinybar: "0" },
      { executed: 0, lastExecAt: "0", active: false, trancheTinybar: "0" },
    ],
  };
  let sold = 0n;
  let balance = 400_000_000_000n;
  const perDay = new Map<bigint, bigint>();
  for (let t = 1_000_000; t < 1_000_000 + 5 * 86_400; t += 900) {
    const price = 3_000_000 + (Math.floor(t / 900) % 40) * 50_000; // oscillates 0.030 .. 0.0495
    const r = evaluateCheck(plan, state, { now: String(t), price: { valid: true, e8: String(price) }, lastHeartbeat: "0", balanceTinybar: balance.toString() });
    if (r.action) {
      const amt = BigInt(r.action.amountTinybar);
      assert.ok(amt <= balance, "never sells more than the spendable balance");
      balance -= amt;
      sold += amt;
      const day = BigInt(t) / 86_400n;
      perDay.set(day, (perDay.get(day) ?? 0n) + amt);
    }
    state = r.state;
  }
  assert.ok(sold <= 100_000_000_000n);
  for (const v of perDay.values()) assert.ok(v <= 100_000_000_000n);
  assert.equal(BigInt(state.budgetRemainingTinybar), 100_000_000_000n - sold);
});

// ---------------- runway vectors ----------------

test("runway maths matches vectors (integers only)", () => {
  const v = vectors("runway.json");
  for (const c of v.value) assert.equal(hbarValueUsd6(BigInt(c.tinybar), BigInt(c.priceE8)).toString(), c.hbarValueUsd6);
  for (const c of v.shock) assert.equal(shockPrice(BigInt(c.priceE8), c.dropBps).toString(), c.expected);

  const s = v.scenarios;
  const burn = effectiveBurnUsd6(BigInt(s.policyBurnUsd6), BigInt(s.observedBurnUsd6));
  assert.equal(burn.toString(), s.effectiveBurnUsd6);
  const got = scenarios({ usd6: BigInt(s.holdings.usd6), tinybar: BigInt(s.holdings.tinybar) }, BigInt(s.priceE8), burn).map((x) => ({
    dropBps: x.dropBps,
    priceE8: x.priceE8.toString(),
    valueUsd6: x.valueUsd6.toString(),
    runwayMilliMonths: x.runwayMilliMonths.toString(),
  }));
  assert.deepEqual(got, s.expected);

  const p = v.protected;
  const policy = {
    minCashReserveUsd6: BigInt(p.minCashReserveUsd6),
    upcomingPayments: p.payments.map((x: { dueOffsetSec: number; amountUsd6: string }) => ({ due: p.nowSec + x.dueOffsetSec, amountUsd6: BigInt(x.amountUsd6), memo: "" })),
  };
  const prot = protectedUsd6(policy, p.nowSec);
  assert.equal(prot.toString(), p.expectedProtectedUsd6);
  for (const c of p.shortfall) assert.equal(stableShortfallUsd6({ usd6: BigInt(c.usd6), tinybar: 0n }, prot).toString(), c.expected);
  assert.throws(() => runwayMilliMonths(1n, 0n));
});

// ---------------- repo rule: one hash function ----------------

test("no source file outside packages/core/src/hash.ts computes hashes on its own", () => {
  const root = resolve(here, "..", "..", "..");
  const allowed = new Set(["packages/core/src/hash.ts", "packages/core/src/keccak.ts", "packages/core/src/core.test.ts"]);
  const skipDirs = new Set(["node_modules", "dist", ".git", ".next", "out", "cache", "lib", "docs", "test-vectors", ".verify", "contracts"]);
  const pattern = /\b(createHash|keccak_?256|sha3_?256|sha256|crypto\.subtle\.digest)\s*\(|from\s+["']@noble\/hashes|from\s+["']js-sha3/;
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        if (!skipDirs.has(name)) walk(full);
        continue;
      }
      if (!/\.(ts|tsx|js|mjs|cjs)$/.test(name)) continue;
      const rel = relative(root, full).replaceAll("\\", "/");
      if (allowed.has(rel)) continue;
      const src = readFileSync(full, "utf8");
      // keccak256(...) calls are allowed when they come from @runway/core.
      const usesCore = /from\s+["']@runway\/core["']/.test(src);
      for (const line of src.split("\n")) {
        if (pattern.test(line) && !(usesCore && /\bkeccak256\s*\(/.test(line) && !/createHash|sha3|sha256|noble/.test(line))) {
          offenders.push(`${rel}: ${line.trim().slice(0, 100)}`);
        }
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], "hash only through @runway/core (hashCanonical / keccak256)");
});

test("commit-to-execute: approval needs equal hashes everywhere; a mismatched hash blocks deployment", async () => {
  const { approvalProblems, deployGate, liveEquality } = await import("./commit.js");
  const plan = samplePlan();
  const h = planHash(plan);
  const policy = { heartbeatTimeoutSec: plan.heartbeatTimeoutSec, maxSlippageBps: plan.limits.maxSlippageBps };
  const ok = { plan, ensDraftHash: h, ensDraftJson: JSON.stringify(plan), stress: { planHash: h, pass: true }, policy, policyHash: plan.policyHash as `0x${string}` };
  assert.deepEqual(approvalProblems(ok), []);
  assert.ok(approvalProblems({ ...ok, ensDraftHash: "0x" + "00".repeat(32) }).some((p) => /plan.draft-hash/.test(p)));
  assert.ok(approvalProblems({ ...ok, ensDraftJson: JSON.stringify({ ...plan, budgetTinybar: "1" }) }).some((p) => /differs from the file/.test(p)));
  assert.ok(approvalProblems({ ...ok, stress: { planHash: h, pass: false } }).some((p) => /did not pass/.test(p)));
  assert.ok(approvalProblems({ ...ok, stress: null }).some((p) => /no stress report/.test(p)));
  assert.ok(approvalProblems({ ...ok, policy: { ...policy, heartbeatTimeoutSec: 60 } }).some((p) => /heartbeatTimeoutSec/.test(p)));

  assert.deepEqual(deployGate(plan, h.toUpperCase().replace("0X", "0x")), { ok: true, hash: h });
  const other = planHash({ ...plan, budgetTinybar: "1" });
  const blocked = deployGate(plan, other);
  assert.ok(!blocked.ok && /hash mismatch/.test(blocked.reason), "a mismatched hash blocks deployment");
  assert.ok(!deployGate(plan, "").ok && !deployGate(plan, "approved").ok);
  assert.deepEqual(liveEquality(h, h), { equal: true, ens: h, contract: h });
  assert.equal(liveEquality(h, other).equal, false);
  assert.equal(liveEquality("", "").equal, false, "two empty values are not an approval");
});

test("HCS-14 UAID (AID target): base58 of SHA-384 over sorted canonical JSON, params in spec order", async () => {
  const { base58, aidCanonical, uaidAid, runwayAgentUaid } = await import("./identity.js");
  assert.equal(base58(new Uint8Array([0, 0, 1])), "112");
  assert.equal(base58(new TextEncoder().encode("hello world")), "StV1DL6CwTryKyV");
  const input = { registry: " ACME ", name: " Support ", version: "1.0.0", protocol: "A2A", nativeId: "acme.example", skills: [17, 0] };
  assert.equal(aidCanonical(input), '{"name":"Support","nativeId":"acme.example","protocol":"a2a","registry":"acme","skills":[0,17],"version":"1.0.0"}');
  const u = uaidAid(input, { uid: "support" });
  assert.match(u, /^uaid:aid:[1-9A-HJ-NP-Za-km-z]{60,66};uid=support;registry=acme;proto=a2a;nativeId=acme\.example$/);
  assert.equal(uaidAid({ ...input, skills: [0, 17] }, { uid: "support" }), u, "skills order does not matter");
  const r = runwayAgentUaid({ network: "testnet", agentId: "0.0.11713608", ensName: "runwayagent.eth" });
  assert.match(r.uaid, /;uid=0\.0\.11713608;registry=runway;proto=erc-8004;nativeId=hedera:testnet:0\.0\.11713608;domain=runwayagent\.eth$/);
});
