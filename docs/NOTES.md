# Implementation notes

Short, dated notes on decisions made while building. Newest first.

## Phase 18 — CCIP-Read: live.runwayagent.eth (2026-12-04)

`live.runwayagent.eth` resolves the treasury's live runway, signed off-chain.

- **RunwayOffchainResolver** (Sepolia, `contracts/src/ens/RunwayOffchainResolver.sol`):
  - ENSIP-10 `resolve(name, data)` always reverts `OffchainLookup` to the gateway.
  - `resolveWithProof` accepts only an answer signed by the current signer and not expired. Hash as in ENS's
    reference offchain resolver: `keccak256(0x1900‖resolver‖uint64 expires‖keccak(request)‖keccak(result))`.
    The signature must be 65 bytes with low s.
  - `owner` is immutable and set to the board Safe; only it can `setSigner` / `setUrls`, so rotation is a Safe
    transaction.
- **Gateway** (`apps/web/app/api/ccip/[sender]/[data]/route.ts`, inside runway-web):
  - GET `{sender}/{data}.json` and POST.
  - Serves only `live.<ENS_NAME>` and only for the recorded resolver address.
  - Text records `runway`, `runway.stressed`, `runway.target`, `runway.status`, `runway.updated`, `url` and
    `description`, read from the agent's `/health` (`AGENT_HEALTH_URL`, cached 20 s).
  - Signed with `GATEWAY_SIGNER_PRIVATE_KEY` (viem `sign({hash})`), 5-minute expiry. The answer logic is pure:
    `packages/ens/src/ccip-gateway.ts`.
- **`pnpm ens:live`** (board): deploys the resolver (owner Safe, signer = address of the local
  `GATEWAY_SIGNER_PRIVATE_KEY`, gateway = runway-web). A Safe transaction rotates the signer or URLs if they differ
  and registers `live.<name>` with that resolver (or repoints it). It then resolves every live key through the
  Universal Resolver with CCIP-Read. `--check` only resolves.
- **Verification without dependencies:** `packages/ens/src/ccip.ts` has ABI encoding, request decoding and a pure
  secp256k1 `recoverAddress` with the contract's rules. Its `verifyResponse` mirrors `resolveWithProof`.
- **Tests:**
  - TS (`ccip.test.ts`, 6):
    - key 1 → the well-known address; public keys equal Node's own secp256k1 ECDH;
    - the committed vector equals what the code builds; signature verify;
    - refused: expired / wrong signer / tampered result / other resolver / other question / 64-byte / high-s;
    - request decoding; gateway answers verify and expire, and other resolvers, names and garbage are refused.
  - Forge (`RunwayOffchainResolver.t.sol`, 6):
    - the TypeScript-signed vector verifies on-chain (same hash);
    - refused: wrong signer, expired; a forge-signed answer is accepted;
    - refused: tampered, 64-byte, a rotated-away signer;
    - only the Safe rotates; `resolve` reverts with `OffchainLookup`.
- **render.yaml fix:** the Phase 13 `LLM_API_KEY` / `LLM_PROVIDER` entries had landed under runway-web. They are now
  under runway-agent, so runway-web's only secret is the gateway key. runway-web also gets `AGENT_HEALTH_URL`.

## Phase 17 — commit-to-execute (2026-12-04)

A plan reaches Hedera only through a chain of equal hashes (`packages/core/src/commit.ts`):

1. **Approve (board, `pnpm plan:approve`).** Before the Safe transaction it re-checks, live: draft file hash ==
   ENS `plan.draft-hash` == hash of ENS `plan.draft` == the passing stress report's hash, and the plan matches the
   verified ENS policy. Two board keys then sign one Safe transaction setting `plan.approved-hash` and
   `plan.approved-version`. These are board-only keys: the agent has roles only for report.*, buy.* and
   plan.draft*. The agent logs `plan-approved` to HCS.
2. **Deploy (`pnpm plan:deploy --plan <draft>`).** It reads `plan.approved-hash` live from ENS and deploys only if it
   equals the plan's hash. A missing or mismatched approval prints `DEPLOYMENT BLOCKED` before any transaction.
   The operator pays the deploy gas; the gate is the agent's rule. After deploying, it verifies the contract
   against the JSON (as before), re-reads both chains (`ENS plan.approved-hash == RunwayPlan.planHash()` → EQUAL)
   and logs `plan-deployed`.
3. **Activate (board, `pnpm plan go --plan-id <new>`).** Board-scheduled allowance + `activatePlan(hash)`, refused
   unless the hash still equals the ENS approval. The contract also checks the hash against its own. Logs
   `plan-activated`.
4. **Supersede (board, `pnpm plan supersede`).** Once the new plan is active, the board pauses every older plan
   still running (scheduled `setPaused(true)`). Logs `plan-superseded`.
5. **Verify (`pnpm plan verify`).** The done-when, read live on both chains, with a non-zero exit on mismatch.

HCS plans topic types added: `plan-activated`, `plan-superseded`. Tests (core): approval problems (draft-hash,
ENS JSON, stress pass, policy) and the deploy gate (equal passes; mismatched / empty / non-hex block); empty ==
empty is not an approval.

## Phase 16 — planner and stress test (2026-12-04)

`pnpm plan:draft` proposes, stress-tests and publishes a crisis-plan draft. Code: `apps/agent/src/planner/`,
`apps/agent/src/plan-draft.ts`.

- **Parity with the contract:** the simulator replays every price path through `evaluateCheck`, the evaluator that
  `RunwayPlan.sol` matches on the shared `test-vectors/evaluator.json`. The planner test replays all 23 vectors and a
  one-point simulation mirrors a vector's swap exactly. A tranche that misses the oracle minOut is rolled back the
  way `RunwayPlan._act` does it (executed, lastExecAt, daily spend and budget restored; latch and snapshot kept).
- **Slippage model (disclosed):** SaucerSwap V1 constant product with the live pool's k. Arbitrage puts the pool
  back at the path price before each check (reserves √(k/p), √(k·p)). Output is the V1 formula with the 0.30% fee;
  one check every 10 min.
- **Scenarios:**
  - synthetic, relative to today's guarded price: gap −30% and hold; bleed to −50% over 14 days; −40% in 6 h then
    recovery to −5%; ±10% chop for 7 days; −35% with the agent silent (fallback); −35% with a 6 h oracle outage;
  - **one historical window (disclosed):** the worst 14-day HBAR drawdown in the past 365 days from the CoinGecko
    Demo API (daily scan, hourly window, rescaled to today's price). Demo keys only reach 365 days, and it is
    CoinGecko's aggregate price, not the oracle.
- **Candidates:** the LLM (`geminiJson` / `anthropicJson`, structured output, strict zod parse; invalid candidates
  dropped with reasons) plus a deterministic 24-plan grid, so it works with the LLM off. Limits never come from the
  LLM: each sale is at most min(ENS max-trade, what the pool absorbs within max-slippage) and the daily cap follows.
- **Filter** (every reason is reported):
  - policy: heartbeat and slippage copied from ENS, current policy hash, sale ≤ max-trade, budget ≤ spendable;
  - a FALLBACK rule must exist;
  - no failed tranche in any scenario;
  - crash: it must sell, and any shortfall vs holding must stay within the slippage allowed on what it sold;
  - silent agent: the fallback must sell;
  - recovery: regret ≤ 5% of the treasury;
  - chop: sells ≤ 25% of the budget.
  Rank = USD protected in crashes − regret − value sold in chop.
- **Publish:** `plan.draft-hash`, `plan.draft` (compact plan JSON, ~1.1 KB), `plan.stress` (per-scenario pass,
  sold, Δ vs holding) and `plan.diff` (vs the deployed plan), written with the agent key. The board grants these
  keys with `pnpm ens:setup` (`AGENT_KEYS` += `plan.*`). The full plan and stress report are written to
  `packages/config/deployments/plans/drafts/`. Nothing is approved or deployed here (Phase 17).
- **Live preview** on the current treasury (214 HBAR, 413-HBAR pool) with the testnet policy: all 24 grid plans
  pass. The winner sells about 2.5 HBAR a tranche (about 80 bps impact). It protects $0.21 in the slow bleed, costs
  only fees after a gap, has 1.2% regret in the V-recovery, and does not trade in chop; the fallback sells when the
  agent is silent.
- **Tests** (`apps/agent/src/planner.test.ts`, 7):
  - parity with all vectors; contract-identical rollback;
  - a passing plan sized to pool and policy;
  - bad plans rejected: never sells / overtrades in chop / slippage / off-policy / no fallback;
  - diff; historical window maths; LLM candidate parsing.

## Phase 15 — x402 data purchase (2026-12-04)

Runway buys one data product, an HBAR volatility signal, with x402 on Hedera, and only when it is worth it.
Code: `apps/agent/src/data/`, `apps/agent/src/x402.ts`, `apps/seller/`.

- **Buyer:** `@x402/core` `x402Client` + `@x402/hedera` `ExactHederaScheme` + `@x402/fetch` `wrapFetchWithPayment`,
  via Blocky402 (testnet facilitator from `packages/config`, no API key).
  - The agent's own account signs a TransferTransaction for the exact price; the facilitator pays the network fee.
  - The signer's `PrivateKey` comes from `@x402/hedera`'s re-exports, because it pins its own SDK and warns about
    mixed instances.
  - `onBeforePaymentCreation` aborts unless the requirements equal the offer the gate approved (payee, network,
    HBAR, amount no higher).
- **Data budget:** the ENS `data-budget` (USD per 30 days) minus what the agent's own HCS purchase-receipts spent.
  A restart cannot reset it. One purchase may use at most a quarter of the budget.
- **Value-of-information gate:** VOI = HBAR exposure × 30% stress × uncertainty resolved (1 with no fresh signal, 0
  while the last one is fresh). Buy only if VOI ≥ 10× the price and the price fits the budget and the cap.
  Otherwise the skip is logged to HCS (`purchase-skipped`, with `FRESH`, `BUDGET_EXHAUSTED`, `OVER_CAP`,
  `LOW_VALUE`, `PRICE_INVALID`, `SELLER_DOWN` or `UNSUPPORTED_OFFER`).
- **Isolated extraction:** the paid body is untrusted. Only a zod-validated, numbers-only signal leaves
  `signal.ts`; every other field is dropped and only its name is logged. Instruction-like text is detected and
  recorded as `injectionStripped: true`, never copied. The raw body never reaches the LLM, HCS or ENS; only its
  keccak hash does.
- **Use:** a fresh signal sets the decision's stress scenario to a 2-sigma 30-day move, clamped to 30–90% (never
  milder than the default). The decision payload records `stressBps`.
- **At most once:** `purchase-intent` goes to HCS before paying; then `purchase-receipt` (tx id, amount in tinybar
  and USD, the signal, extraction result) or `purchase-skipped`.
- **Demand board:** the agent writes `buy.hbar-volatility` on its ENS name (want, max price, budget left, why), only
  on change and best effort. The board grants that key's role with `pnpm ens:setup` (`AGENT_KEYS` =
  report.* + buy.*).
- **Example seller** (`apps/seller`, `pnpm seller`):
  - Express + `@x402/express` `paymentMiddleware`; HBAR (asset `0.0.0`), 0.1 HBAR default, payTo `SELLER_ID`.
  - It computes realized daily volatility from the mirror node's public network exchange rate (one sample a day,
    7 returns) and discloses that it is a reference seller.
  - Its config needs only `SELLER_ID`; the seller key is optional.
- **Evidence:** `pnpm data:buy` runs the agent's purchase step once, locally, with one-minute keys. Run it twice:
  the first buys, the second skips because the signal is fresh. The Render agent buys only when `DATA_SELLER_URL`
  is set there.
- **Tests** (`apps/agent/src/data.test.ts` 10, `apps/seller/src/vol.test.ts` 2):
  - extraction with injection stripped; malformed or out-of-range data refused;
  - VOI buy and skip; budget exhausted; per-purchase cap;
  - a full paid cycle (the receipt holds no injected text and the decision uses the signal's stress);
  - fresh-signal skip across restarts; payment failure not retried; bad offer; seller down.

## Phase 14 — stable switch: Runway Test USD on testnet (2026-12-04)

- **Why:** the Circle faucet was down and the operator held no testnet USDC, so no WHBAR/USDC pool could be seeded
  and the Phase 14 swaps could not run.
- **Auto switch (testnet only):** `pnpm dex:seed` switches when there is no real WHBAR/USDC pool and the operator
  holds less testnet USDC than the seed amount. It then:
  - creates **Runway Test USD (rtUSD)** once: HTS, 6 decimals, 1,000,000 held by the operator, which keeps the
    supply key; the memo says it is a testnet stand-in and not money;
  - has the board associate the treasury with it (the treasury has no automatic association slots);
  - records `deployments.stable = runway-test-usd`, and seeds WHBAR/rtUSD.
  `--stable usdc|test` forces either way.
- **One resolver:** `stableToken(cfg, deployment)` in `@runway/config`: `USDC_TOKEN_ID` override > recorded testnet
  stand-in > network USDC. Mainnet throws if the stand-in is recorded. Every component reads it: agent holdings and
  burn, guards, BoardSwap, plan deploys, quote/swap scripts, verify, and the web card (labelled "rtUSD (testnet
  stand-in for USDC)").
- **Guards follow the token:** `pnpm guards:deploy` reads `usdc()` from the deployed SwapGuard and BoardSwap. If it
  is not the stablecoin, it redeploys OracleGuard + SwapGuard (and BoardSwap) and re-grants the allowance. The old
  allowance on the old SwapGuard stays until the board revokes it.
- **Unchanged:** the ENS `payment-preference` record (x402, Phase 15) still names real USDC. RunwayPlan v2 was
  deployed with real USDC; plans deployed from now on use the resolved stablecoin.

## Phase 14 — execution paths (2026-12-04)

Each validated decision is routed by size and executed at most once. Code: `apps/agent/src/exec.ts`,
`contracts/src/guards/BoardSwap.sol`, `scripts/swap.ts`.

- **Routing** (`routeSwap`):
  - `execute` (≤ `auto-approve-limit`) within SwapGuard's per-swap cap and the remaining HBAR allowance →
    **allowance path**: the agent calls `SwapGuard.swapFromAllowance` (Phase 6: oracle minOut, allowlisted
    router/token, output to the treasury).
  - `needs-approval`, or over SwapGuard's cap / allowance → **scheduled path**: the agent creates a native schedule
    (HIP-423) of `BoardSwap.swapHbarForUsdc(ref, 0, notAfter)` with payer = treasury, the HBAR attached and a 24 h
    expiry. The agent key is not in the treasury key, so only the board's threshold makes it run.
  - Otherwise, or for a rebuy (no USDC→HBAR path yet), the swap is **refused** and logged.
- **Signer match before every schedule and swap:** the ENS board binding is re-read every tick. A mismatch or an
  unreadable binding refuses the swap (`swap-refused`, `signer-mismatch: …`). `pnpm swap approve` checks it again
  before any board signature.
- **BoardSwap:**
  - callable only by the treasury (msg.sender of the scheduled ContractExecute);
  - embeds OracleGuardLib and takes **minOut from the oracle at execution time**, i.e. when the last board signature
    lands, not when the agent proposed;
  - optional `minOutFloor`, `notAfter` window, per-swap cap; the pool is set once.
- **At most once:** `swap-intent` (`swpi-…`) goes to HCS before any transaction; the result is `swap-executed`,
  `swap-scheduled` or `swap-refused` (`swp-…`). A decision with an intent is never retried.
- **Liquidity-aware sizing:** the baseline clamps derisks to what the V1 pool absorbs within max slippage (impact
  budget = max-slippage − 30 bps fee − 10 bps margin), so a thin testnet pool yields a small trade, not a refusal.
- **Board side:** `pnpm swap list` shows pending schedules with their HCS decision. `pnpm swap approve <id>`
  decodes the scheduled transaction from the network (never the memo) and checks target = BoardSwap, payer =
  treasury, creator = agent, amount = the HCS record and an open window. It then re-checks the signer match and
  adds the board signatures.
- **Gemini 400 fix:** Google's error message is kept in `llmError`. On HTTP 400 the client retries once with the
  legacy `responseMimeType` + `responseSchema` form.
- **Tests:** 9 new agent tests (35 total in apps/agent) and 6 forge tests (`contracts/test/BoardSwap.t.sol`):
  - routing: small → allowance, large → schedule, caps/allowance fallback, mismatch → refused;
  - full cycles: allowance swap logged, board schedule created, mismatch refused, failed swap never retried;
  - BoardSwap: treasury-only, execution-time minOut, floor, expiry, cap, stale oracle, thin pool, NO_DEX, pair set once.

## Phase 13 — decision engine (2026-12-04)

One validated decision per period (`AGENT_DECISION_SEC`, default 3600 s), logged once to `runway.decisions` as
`dec-t<treasury>-<bucket>`. Nothing is executed yet; Phase 14 adds the execution paths. Code: `apps/agent/src/engine/`.

- **Guarded price snapshot** (`price.ts`, the TS twin of OracleGuardLib). Chainlink HBAR/USD must be positive, not
  from the future and within `maxAgeSec`. The V1 pool mid price must be within `dexBandBps` when a pool exists. A move
  over `maxMoveBps` needs 3 agreeing readings from distinct rounds; any other failed read resets the streak. The
  agent is stateless, so the reference and streak are rebuilt from the price each logged decision carries. With no
  pool (testnet today), the price is used for valuation only and every swap is refused (`NO_LIQUIDITY`).
- **Runway engine** (`burn.ts`, `engine.ts`):
  - **Burn** = max(ENS `monthly-burn`, observed 30-day outflow).
  - **Observed outflow:** each mirror transaction's net HBAR+USDC change for the treasury, valued at the guarded
    price, counted when negative. A swap counts only what it loses; payments and the treasury-paid gas of scheduled
    plan checks count in full.
  - **Protected USDC** = `min-cash-reserve` + payments due within 30 days.
  - **Scenarios** at −0/−10/−30/−50%; the −30% one drives de-risking.
- **Proposals:**
  - LLM via `LLM_API_KEY`. The provider is picked from the key: a Google AI Studio key (`AIza…`) uses Gemini
    (`generateContent`, `generationConfig.responseFormat.text` with an `application/json` schema; default
    `gemini-3.5-flash`), any other key uses Anthropic (`output_config.format` json_schema; default
    `claude-haiku-5-5`). `LLM_PROVIDER` (gemini | anthropic) sets the provider explicitly; Render sets `gemini`.
    `LLM_MODEL` overrides the model. The LLM sees numbers only: no keys, no addresses.
    A blocked prompt or a finish/stop reason other than a normal end counts as malformed.
  - **Deterministic baseline:** cover the reserve shortfall, else lift the −30% runway to target (each USD moved
    to USDC adds 0.30 USD of stressed value). Clamped to `max-trade` and to the HBAR above a 20 HBAR gas reserve.
- **Validator** returns every violation:
  - `OVER_CAP`, `PROTOCOL`, `SLIPPAGE_PARAM` (above policy), `INSUFFICIENT`, `GAS_RESERVE`;
  - `RESERVE_BREACH` (a rebuy taking USDC below protected), `RUNWAY_RISK` (a rebuy pushing the −30% runway below
    target);
  - `NO_LIQUIDITY`, `SLIPPAGE` (V1 output below oracle price minus slippage), `PRICE_INVALID`;
  - `MALFORMED` (strict zod parse: extra keys, bad decimals, a refusal or `max_tokens` stop).
- **Downgrade ladder:** LLM proposal → baseline → hold. The chosen trade is `execute` up to `auto-approve-limit`,
  `needs-approval` up to `max-trade`. LLM off (no `LLM_API_KEY`), errors and timeouts go straight to the baseline.
- **Idempotency:** the LLM is asked once per period. A decision that couldn't be logged is retried as the same
  envelope and never re-decided. Read-only mode computes the decision (shown on `/health`) but never logs it.
- **Tests** (`apps/agent/src/engine.test.ts`, 18):
  - price guard (incl. recovery);
  - burn;
  - runway view;
  - over-cap / reserve breach / slippage rejections;
  - LLM off, LLM error, malformed output, and the Anthropic client (refusal, max_tokens, HTTP 529, timeout);
  - full cycles through the agent: once per period across restarts, ≤ 1 KB on HCS, testnet `NO_LIQUIDITY` hold.

## Phase 4 result — HIP-1215 spike PASSED (2026-12-04)

Two chained scheduled executions on testnet, the second scheduled from inside the first, and a SaucerSwap V1 swap
inside the scheduled call (contract 0.0.11719390). The scheduled call's `msg.sender` is the contract itself. Cost is
~2.5 HBAR per self-rescheduling check (1.41M gas per `scheduleCall` at ~0.00000169 HBAR/gas), so RunwayPlan derives
"days of checks left" from that. Details and links: `docs/SPIKE-HIP1215.md`.

## Phase 12 — agent skeleton deployed (2026-12-04)

- **runway-agent** (Render free web service, Singapore): https://runway-agent-h20s.onrender.com/health. It is kept
  awake by `.github/workflows/pinger.yml` (GitHub Actions, every 10 min, both services' health endpoints). Free
  instances sleep after 15 min idle; GitHub can delay scheduled runs. That is harmless: the agent is stateless.
- **Stateless.** On every start (after a 15 s grace, so the mirror catches up with a previous instance's last
  writes) it rebuilds from its own HCS log (`listTopicMessages`), and each tick reads the plan contract, ENS and the
  mirror again. Nothing is stored on disk.
- **Deterministic idempotency keys:** `hb-<plan>-<bucket>` and `hbw-<plan>-<bucket>`, with bucket =
  floor(now / (heartbeat-timeout ÷ 3)). The same key is the HCS envelope id.
  - The plan contract's `lastHeartbeat` is the source of truth: a heartbeat already in the bucket is never resent.
  - If an instance died between the heartbeat tx and its HCS log, the next instance logs it once (`reconciled`).
  - ENS reports carry no timestamp in the status line and are written only when the status changes. The agent
    also remembers its own last write, because ENS reads can lag it by a block.
- **Heartbeat gate** ("healthy and within policy"). All of these must hold; otherwise `heartbeat-withheld` is logged
  once per bucket and `report.status` says why:
  - the ENS policy verifies (every key + `policy-hash`);
  - the board binding matches the treasury key;
  - the plan exists, is active and not paused, and its heartbeat-timeout equals the policy's;
  - the treasury is readable and the agent has ≥ 0.5 HBAR;
  - the agent key is present.
- **Read-only mode:** without `AGENT_PRIVATE_KEY` the agent observes and reports on `/health` but never writes. The
  only private key it ever gets is the agent key, set in Render's dashboard.
- **Tests** (`apps/agent/src/agent.test.ts`):
  - every gate reason;
  - one heartbeat per bucket;
  - rebuild/replay (a duplicated log or other agents' messages change nothing);
  - two restarts → no duplicate heartbeat, HCS log or ENS write;
  - a crash between the heartbeat tx and its log;
  - deleting a policy record stops heartbeats and they resume once restored;
  - read-only mode;
  - ENS read lag.
- **Live evidence tools:** `pnpm agent:audit` (no duplicate idempotency keys on HCS) and
  `pnpm ens:policy-record --clear <key>` (a board Safe tx that breaks the policy; `pnpm ens:setup` restores it).
- Mirror fix: the topic list uses `sequencenumber=gte:N+1`; `gt:0` is rejected with HTTP 400.

## Phase 11 — web foundation and live deploy (2026-12-04)

- **runway-web is live on Render (free):** https://runway-web-mdff.onrender.com (`/api/health` for Render and the
  pinger). It was created with the Render API on the phase branch so that build errors could be fixed before the
  merge; after the merge it is pointed at `main`.
- **Stack:**
  - Next.js 16.5 (App Router, Turbopack), React 19, Tailwind v4, shadcn-style primitives (`components.json`,
    new-york).
  - Reown AppKit 1.8.24 with two adapters, as recommended by `@hashgraph/hedera-wallet-connect` 2.1.3:
    `WagmiAdapter` (Sepolia + Hedera EVM) and the native `HederaAdapter` (HashPack). The 1.8 line is used because
    hedera-wallet-connect peers on `@reown/appkit ^1.8.10`.
  - wagmi 2.19.5. `@wagmi/connectors` is pinned to 6.2.0 by a workspace override: otherwise the adapter resolves
    connectors 8.x (wagmi 3), which imports `@wagmi/core/tempo` and breaks the build.
- **Renders with the agent stopped.**
  - Every card reads the chains directly: ENS policy + hash verify; treasury balance and key from the mirror;
    ENSIP-28 board consents + signer match; plan contract state via the Hedera relay; the agent's ENS report.
  - Each card is its own `<Suspense>` with skeleton (loading), empty and error states, a 12 s timeout and a 30 s
    server cache, so one slow source never blanks the page.
  - The agent card turns to "agent offline: fallback rules armed" when the plan's heartbeat is older than the
    policy's `heartbeat-timeout`.
- **No secrets needed to render.**
  - The web role now requires only `ENS_NAME`; the gateway key becomes required in Phase 18.
  - With no `SEPOLIA_RPC_URL`, ENS reads use the public RPC in `packages/config` (disclosed on the page).
  - The Reown project id is read at request time, so setting it on Render needs no rebuild.
- **Deployments file:** read by explicit path, because bundling rewrites `import.meta.url`. When it can't be read,
  the cards show why.
- **Build diagnostics:** `build.mjs` / `start.mjs` wrap `next build` / `next start`. With
  `RUNWAY_BUILD_DIAGNOSTICS=1` a failed build is served as text and logged at runtime: Render's log API dropped
  pnpm's child output. Off (`0`) in normal operation, so a failing build fails the deploy.

## Phase 10 — ENS package, signers, identity (2026-12-04)

Specs read on 2026-12-04: docs.ens.domains/ensip/24, /26, /28, /31 and eips.ethereum.org/EIPS/eip-7930. The tests use
their published constants: the ENSIP-28 Consent type hash, the domain type hash, the mainnet + Sepolia domain
separators, ERC-7930 examples 1/3/4, and the ENSIP-31 62-byte example record.

- **`@runway/ens`** (pure, no network): ERC-7930 v1 encode/decode (eip155 chain reference = minimal big-endian
  chain id; Hedera testnet 296 = `0x0128`); ENSIP-31 `payment-preference` (concatenated entries; a malformed record
  is ignored entirely); ENSIP-28 keys, codecs (`accounts[296]` address words, proof = `abi.encode(expiresAt, sig)`,
  `accounts-chains`), the EIP-712 Consent digest, and `verifyConsents`. `verifyConsents` follows the spec's order
  (missing / zero / expired-at-or-after / over two years / empty signature → code → ERC-1271, else ecrecover),
  with each account verified independently. Also `signerMatch` and ENSIP-26 `agent-context` / `agent-endpoint[...]`.
- **`@runway/ens/client`** (viem): `readPolicy` (all 11 keys + `policy-hash` via the Universal Resolver →
  `verifyPolicy`), ENSIP-24 `data()` through the name's resolver, viem consent checks on the Hedera relay, and
  `readBoardBinding`: the agent's pre-flight.
- **Board binding:** the board accounts sign their own Consents (node = `runwayagent.eth`, accountChainId 296,
  domain chainId 11155111). The verified signers must equal the members of the Hedera treasury's threshold key,
  read from the mirror; compressed keys are decompressed and hashed to EVM addresses. The key's threshold must
  also equal the board Safe's threshold. Any missing or extra signer, or a different threshold, gives
  `signer-mismatch`: the agent refuses, and the event goes to the HCS governance topic (`signer-mismatch` type).
  The script demonstrates this with a clearly labelled simulated key rotation (`payload.simulated = true`).
- **Records written by the Safe** (one `resolver.multicall`):
  - ENSIP-24 data on `runwayagent.eth`: `accounts[296]`, three proofs, `accounts-chains`, `payment-preference`
    (USDC 0.0.429274 then native HBAR, chain 296).
  - ENSIP-26 `agent-context` on `agent.runwayagent.eth`; `agent-endpoint[web]` once the web app exists (Phase 11).
  - Consents are re-signed only within 30 days of expiry; the default lifetime is 180 days.
- Tests: ERC-7930/ENSIP-31 vectors, ENSIP-28 constants, expiry rules, copied/missing/malformed proofs, contract
  account without ERC-1271, signer match (ok / missing / extra / wrong threshold), well-known key → address.
  `roundtrip.test.ts` does a real-crypto round trip with viem (pure digest == `hashTypedData`, swapped and copied
  proofs fail). It runs with the real viem package (`pnpm test`).

## Phase 9 — ENS name tree (2026-12-04)

Sources: `ensdomains/contracts-v2` at commit `07e55a05` (the commit docs.ens.domains/learn/deployments points to
for the Sepolia deployment), `ensdomains/verifiable-factory`, `safe-global/safe-deployments`. Every signature and
role value in `scripts/lib/ens-abi.ts` and `packages/core/src/ens.ts` comes from those files.

- **Ownership:** `runwayagent.eth` moves to the board Safe (2-of-3, owners = the board keys). ETHRegistrar gives the
  registrant `SET_RESOLVER`, `SET_SUBREGISTRY` (+ admin) and `CAN_TRANSFER_ADMIN`; the ERC-1155 transfer moves every
  role with the token.
- **PermissionedResolver:** a fresh VerifiableFactory proxy (salt = ENS's `OwnedResolver` salt for the Safe),
  initialized with `[[Safe, ALL_ROLES]]`, so the Safe is the only root admin and the deployer gets nothing.
- **Subnames:** a Safe-owned `UserRegistry` proxy is the subregistry of `runwayagent.eth` (`setParent` set for
  canonical names), with `agent.runwayagent.eth` (agent identity: ETH addr = agent key, Hedera account) and
  `treasuries.runwayagent.eth` (parent of team names, Phase 22b), both owned by the Safe.
- **Policy records** on `runwayagent.eth` from `packages/config/ens/policy.testnet.json`. All 11 keys are there,
  including `monthly-burn` and `upcoming-payments`. Next to them: `policy-hash` (computed by `parsePolicy`, the same
  code the agent verifies with), `description` and `hedera.treasury`.
- **Per-key agent role:** `grantSetterRoles(setText(root, key, ""), agent)` grants `ROLE_SET_TEXT` at resource
  `keccak256(key)` for `report.status`, `report.runway`, `report.last-check`, `report.last-action` and
  `report.updated`, and nothing else. In ENSv2 that resource is per key across every name this resolver serves,
  not per name. That is fine here: the agent can only ever write `report.*` keys. Policy keys, `policy-hash` and
  role grants need the Safe.
- **Batched Safe transaction:** setResolver, setSubregistry, setParent, the subname registrations, and one
  `resolver.multicall` (all record writes and agent grants) go out as one `execTransaction` through
  MultiSendCallOnly (chosen by the Safe's `VERSION()`). Two board keys sign the Safe tx hash locally. The batch is
  simulated first, and it is atomic: any failing call reverts all of it. The script is diff-based: it reads the
  current records via `resolve(name, data)` and writes only what changed.
- **Role test** (`pnpm ens:check`):
  - The agent's `setText("max-trade")` and `setText("policy-hash")` revert `EACUnauthorizedAccountRoles`.
  - Its `grantSetterRoles` reverts `EACCannotGrantRoles`.
  - Its `setText("report.status")` succeeds on-chain.
  - Then everything is read back publicly through the Universal Resolver: `verifyPolicy` over the ENS records,
    `report.status`, and `agent.runwayagent.eth` → agent address.
- **Mainnet:** ENSv2 is deployed but not live on mainnet. The mainnet name (once registered) will use the same
  records via ENSv1 or ENSv2 when it launches. The script refuses to run on mainnet.

## Phase 8 — activate and run a plan (2026-12-04)

- **Board actions are native Hedera scheduled transactions** (HIP-423), with no keys on any server. Each wraps the
  real transaction and sets the **treasury as the scheduled payer**: a `ContractExecuteTransaction` for
  `activatePlan` and `setPaused`, or an `AccountAllowanceApproveTransaction`. Board member 1 creates and signs the
  schedule, member 2 adds a `ScheduleSign`, and the network executes it as soon as 2-of-3 is met. A contract call
  then runs with `msg.sender` = the treasury, so the contract's `onlyTreasury` check is the real board check.
  Each schedule memo has a timestamp, so repeated actions (pause/unpause) never collide with
  `IDENTICAL_SCHEDULE_ALREADY_CREATED`. If a network refuses to schedule allowance approvals
  (`UNSCHEDULABLE_TRANSACTION`), the same 2 board keys sign the approval directly, and the script says so.
- **`pnpm plan <cmd>`**: `status`, `go` (approve → activate → arm → watch one self-fired check), `approve`,
  `activate`, `arm`, `watch`, `watchdog [--loop]`, `pause`, `unpause`, `fund`, `break-test`. Steps are idempotent
  (they skip what's done), and every wait is bounded: a timeout prints the state and the watchdog's verdict
  instead of hanging.
- **Allowance** = the plan's budget, approved by the board to the RunwayPlan contract. Spending stays capped
  on-chain by maxPerExecution, the daily cap and the budget.
- **Watchdog** (`packages/core/src/watchdog.ts`, pure and tested; the agent reuses it in Phase 12) re-arms only when
  the plan is active, not paused, funded, and the check is overdue by more than the grace period. The cause comes
  from the mirror (schedule executed without a successor, deleted, or missing). Re-arming calls the public
  `check()`, which is a no-op if early or double, so a wrong re-arm can't run a check twice.
- **Break test** (`pnpm plan break-test`):
  1. the board pauses;
  2. the pending scheduled check fires as a no-op and schedules nothing, so the chain is broken
     (`checks` unchanged, schedule executed);
  3. the board unpauses;
  4. after the grace period the watchdog decides REARM and sends `check()`;
  5. a new schedule exists and the next check fires on its own.
- **Cadence is now part of the approved plan**: optional `checkIntervalsSec` [calm, near, close, armed] is hashed
  with everything else and verified on-chain by `plan:deploy`. Plan v1 has none (defaults: 21600/3600/900/900 s).
  Testnet demo plans use a faster, disclosed cadence. Until the pool is seeded, every check is `NO_DEX` and runs at
  the "close" interval.

## Phase 7 — RunwayPlan and PlanFactory (2026-12-04)

- **`PlanEvaluator.sol`** is the Solidity twin of `packages/core/src/evaluator.ts`. It passes the same
  `test-vectors/evaluator.json` (23 cases: action, every rule's reason code, resulting state) in
  `test/PlanEvaluatorVectors.t.sol`, so the TS stress tester/agent and the on-chain plan cannot drift. The per-rule
  order is: DONE → HEARTBEAT_FRESH (FALLBACK only) → stop/re-arm latch → tranche snapshot → INTERVAL → BUDGET_EMPTY →
  CAP_REACHED → amount (NO_BALANCE); one swap per check, the deepest trigger wins, ties keep plan order.
- **`RunwayPlan.sol`**, one contract per approved plan version:
  - constructor stores the plan hash, version, treasury, agent, budget, heartbeat timeout (from the plan, which
    copies the ENS `heartbeat-timeout` record), limits, oracle-guard settings, rules, check cadence and gas
    settings. It validates everything and emits **`Deployed`**;
  - **`activatePlan(hash)`**: treasury only (2-of-3 board), exact hash, once. A non-treasury caller reverts
    `NotTreasury`, a wrong hash reverts `WrongPlanHash`;
  - **`check()`** in the agreed order: no-op if not active, paused, or earlier than `nextCheckAt − 5 s` (so early or
    double calls do nothing) → **schedule the next check first** (HIP-1215 `scheduleCall` on itself, capacity
    probing, rc 22 required) → guarded price (`OracleGuardLib`) → evaluate → swap via SaucerSwap V1 with the oracle
    `minOut`, output to the treasury → events. A failed swap rolls back the tranche/budget accounting and returns the
    pulled HBAR, so the next check retries;
  - **adaptive interval** from the last accepted price: calm → near (≤10% above a trigger) → close (≤2%) → armed
    (a rule is active or the price is at/below a trigger). The helper sets armed to half the fastest rule interval,
    because scheduled calls can land 1–2 s early;
  - **funding**: `allowance` (default; Phase 6 proved a contract can spend the treasury's HBAR allowance directly) or
    `escrow`. The contract's own HBAR pays for its checks. **`LowBalance`** fires below `lowBalanceChecks` checks of
    gas. Below one check it emits `ScheduleFailed`, and anyone can restart the chain with `check()`;
  - **`heartbeat()`**: agent only. **`setPaused`, `retire`** (also deletes the pending schedule), **`withdraw`**:
    treasury only.
- **`PlanFactory`** is a **registry**, not a `new`-deployer. A factory that runs `new RunwayPlan` would embed
  RunwayPlan's whole creation code and risk the 24 KB contract limit. RunwayPlan is deployed directly, then
  `register(plan)` reads every field from the plan; only the plan's deployer can register it, once. The trust anchor
  stays the ENS-approved hash plus treasury-only activation.
- **`pnpm plan:deploy`**: builds a sample plan relative to the **live** oracle price (no hard-coded prices;
  `--heartbeat-timeout` is required until Phase 10 reads it from ENS), or takes `--plan file.json`. It deploys the
  factory (once) and the plan, registers it, funds check gas, then **reads the contract back and diffs every field
  against the plan JSON**. It also simulates a non-treasury `activatePlan` (must revert) and an inactive `check()` (must
  be a no-op). Activation is Phase 8.
- No compiler in the authoring sandbox: the Solidity evaluator algorithm was also verified line-for-line by a port run
  against the 23 vectors. `forge test` on the dev machine is the authority.
- Until the pool is seeded (testnet USDC), a deployed plan's checks return `NO_DEX`: nothing executes, by design.

## Phase 6 — OracleGuard and SwapGuard (2026-12-04)

- **`OracleGuardLib`** (Solidity library; `RunwayPlan` embeds it in Phase 7), deployed standalone as `OracleGuard`.
  A price is usable only if:
  - the Chainlink feed answers;
  - the answer is > 0, not from the future, and at most `maxAgeSec` old (config; 48 h on testnet, disclosed);
  - the SaucerSwap pool price is within `dexBandBps` (config: 3% testnet, 2% mainnet);
  - and either it moved at most `maxMoveBps` (20%) from the last accepted price, or the move is confirmed by
    **3 consecutive fresh, in-band readings from distinct feed rounds that agree with each other**.

  The reference updates on every accepted read; any failed read resets the streak; re-reading the same round adds no
  evidence. With no pool configured, every check returns `NO_DEX` (nothing is usable). The pair is set once, after
  seeding.
- **`SwapGuard`** spends the treasury's HBAR allowance **directly** (HTS `cryptoTransfer` with `isApproval`, selector
  0x0e71804f), swaps only via the allowlisted V1 router and tokens, pays only to the treasury, and takes `minOut` from
  the guarded oracle price minus slippage. It refuses if the pool quote is below that. The caller must be the agent;
  per-swap cap. The fallback `swapAttached` (agent pulls, then attaches HBAR) is disclosed. `probeAllowance` proves
  the mechanism without a pool: pull 1 HBAR via the allowance, send it straight back.
- **`pnpm guards:deploy`:** deploys both via the relay, sets the consumer, sets the pair if a pool exists, has the
  board (2 keys) approve a treasury HBAR allowance to SwapGuard, has the agent run the probe, and records the outcome
  (`direct` or `agent-pull-fallback`) in the deployments file.
- **Spike root cause found:** `TooEarly(1796331310, 1796331312)`. Inside a scheduled execution `block.timestamp` can be
  2 s before the scheduled second (Hedera block timestamp). The spike now allows 5 s; RunwayPlan does the same.
- **Blocked on testnet USDC:** the pool can't be seeded yet (Circle faucet down), so OracleGuard has no pair and the
  real swap path can't run. The allowance probe and all guard logic don't need the pool.

## Phase 5 — pool and DEX adapter (2026-12-04)

- **`@runway/dex` has no dependencies.** Hand-rolled ABI encoding with every selector checked against
  `keccak256(signature)` from `@runway/core`; `eth_call` is injected, so the whole package is unit-tested.
- **V1 maths** equal SaucerSwap's router: `out = in·997·rOut / (rIn·1000 + in·997)` (0.30% fee). The adapter refuses
  to quote if the router's `getAmountsOut` and the reserve maths differ by even 1 unit. V2 quotes go through
  `QuoterV2.quoteExactInput` (path = token|fee(3 bytes)|token); tiers without a pool are skipped.
- **Guarded swap** (the TS twin of SwapGuard.sol, Phase 6): allowlisted router and tokens; recipient must be the
  treasury; `minOut` from the **oracle** minus max slippage; refuses if the pool quote is already below that minOut.
- **Splitting:** each child is limited to half the max slippage in price impact (`in ≤ rIn·s/(1−s)`), spaced in time,
  with the remainder distributed and caps flagged. Honest limit: without arbitrage between children (testnet),
  splitting does not reduce total impact.
- **Pool seeding** (`pnpm dex:seed`): `addLiquidityETHNewPool` with value = HBAR + `pairCreateFee()` converted from
  tinycents via the mirror exchange rate (excess refunded), after an ERC-20-facade `approve` of USDC to the router.
  Seeded at the Chainlink price; refuses on a stale oracle; idempotent.
- **Depth matters:** a 10 USDC / ~200 HBAR pool takes ~4.8% impact for 10 HBAR (simulation). Seed with as much testnet
  USDC as available, and size demo tranches to stay within the policy slippage.
- Transactions are sent through the JSON-RPC relay with the operator's ECDSA key (`scripts/lib/evm.ts`), like the
  spike.
- **Spike status:** the HashScan screenshot shows the scheduled call executed `tick()` on 0.0.11718884 (scheduled:
  true, fee 0.0435 HBAR) and returned `CONTRACT_REVERT_EXECUTED`. Scheduling and execution work; the revert inside
  `tick()` is to be read from HashScan's Result tab and fixed before RunwayPlan (Phase 7).

## Phase 4 — HIP-1215 spike (2026-12-04)

- `HssSwapSpike.sol` proves self-scheduling plus a SaucerSwap swap in the scheduled call, in RunwayPlan's order:
  schedule next first (capacity probe, rc == 22), then swap in try/catch. Decision tree and result:
  `docs/SPIKE-HIP1215.md`.
- **Starting with the V1 router (deviates from the plan's V2-first order, on purpose):** V1 has a single payable
  HBAR-in function (`swapExactETHForTokens`). V2 needs a multicall with WHBAR wrapping and `refundETH`, and Phase 5
  seeds our own pool, which is simpler on V1. V2 stays the fallback if V1 fails inside a scheduled call.
- **Contracts have no dependencies:** no forge-std, no git submodules. `test/utils/Vm.sol` declares the four
  cheatcodes used. Tests etch a mock Schedule Service at `0x16b` and assert the HIP-1215 selectors against Hedera's
  docs table.
- **Cost facts (from transaction records and docs):** unused gas is refunded 100% (HIP-1249); the per-transaction
  gas limit is 15M (HIP-185). The spike's first deploys failed in the **File Service upload** (`FILECREATE` /
  `FILEAPPEND` returned `INSUFFICIENT_TX_FEE` at 5 HBAR caps), not in `ContractCreate`: file storage fees for the
  default ~90-day lifetime are high in HBAR at today's price. Contracts are now deployed through the JSON-RPC relay
  (`EthereumTransaction`, viem, operator ECDSA key), where fees are gas only. Never diagnose a fee error without
  reading the failed transaction's record.


- **Tranche size = `trancheBps` of the plan's spendable HBAR** (treasury allowance or crisis escrow), snapshotted when a
  rule arms and fixed for that armed cycle. It is cleared on disarm (stop level reached) and re-snapshotted on re-arm.
  While the snapshot is 0 (nothing spendable), it is retried each check. Still capped by max-per-execution, the daily
  cap, the remaining budget and the live balance. Works for any treasury size.
- **Deepest trigger wins:** when several rules are eligible in one check, the one with the lowest `triggerBelowE8`
  executes (ties: plan order). Others get `SKIPPED_ONE_PER_CHECK`. Still one swap per check.
- **Heartbeat timeout comes from the ENS policy record `heartbeat-timeout`**, never hard-coded:
  `checkPlanAgainstPolicy` rejects a plan whose `heartbeatTimeoutSec` differs from the policy, whose slippage exceeds
  `max-slippage`, or whose `policyHash` is stale. The vectors use 1 h, the demo treasury uses minutes, and production
  uses hours (the agent runs on Render free).
- Vectors: 23 hand-computed cases.

## Phase 3 — core package (2026-12-04)

- **One hash function.** `hashCanonical(value)` = keccak256 over RFC 8785 canonical JSON. Policy hashes, plan hashes
  and the hash `RunwayPlan` is activated with all come from it. A repo test scans every source file and fails if
  anything else computes a hash (Solidity's native `keccak256` excepted; it must match by vectors).
- **Keccak is in-repo** (`keccak.ts`, about 100 lines), with no dependency. It is checked against Ethereum known answers
  (`""`, `"abc"`, the `transfer(address,uint256)` selector) and, run as SHA3-256, matched bit for bit against Node's
  OpenSSL on random inputs across block boundaries. The two differ only in the domain byte.
- **Canonical JSON is strict by default:** only safe integers may be JSON numbers. Amounts are decimal strings
  (tinybar, 6-dec USDC, e8 prices), so a float in a committed document is an error. The general RFC mode passes the RFC's
  examples and Appendix B number vectors.
- **Units:** tinybar, usd6, e8 price, bps, unix seconds, milli-months. Human amounts in ENS (`"5000"`, `"2500.5"`) are
  parsed with exact string maths.
- **Policy** = the 11 ENS text records. `policy-hash` = `hashCanonical` of the raw record strings (excluding
  `policy-hash`). `verifyPolicy` refuses on a missing record, a bad value or a hash mismatch.
- **Plan schema** is strict: unknown keys are rejected, so everything hashed is validated. Rules: `triggerBelowE8` arms,
  `stopAboveE8` disarms (hysteresis), fixed HBAR per tranche, max tranches, minimum interval, mode ALWAYS or FALLBACK.
- **Evaluator** (`evaluator.ts`): at most one swap per check (first eligible rule in plan order). Fixed order of checks
  with a reason code per rule; daily cap on the UTC day index; `minOut` from the oracle price minus max slippage,
  floored once. `test-vectors/evaluator.json` has 19 hand-computed cases that `RunwayPlan.sol` must also pass (Phase 7;
  Foundry already has read access to the vectors).

## Phase 2 — treasury and HCS (2026-12-04)

- **`@runway/hedera`:** the root export is SDK-free (mirror client, protobuf `Key` decoder, HCS envelope, treasury
  checks), so the web app can import it later without bundling the SDK. SDK wrappers live at `@runway/hedera/sdk`
  (`@hiero-ledger/sdk`).
- **Treasury key from the mirror node:** the setup script reads each board account's ECDSA public key from the mirror
  node and builds a 2-of-3 `KeyList`. No board key is needed to create the account. It refuses to run if a board
  account's EVM alias doesn't match `BOARDn_EVM`.
- **Two board signatures** are needed for the USDC association and for the topics' admin key. The script uses any two
  of `BOARD1..3_PRIVATE_KEY` from the local `.env` (scripts role only, never on Render) and checks each against the
  mirror key before signing.
- **Topics:** submit key = agent (only Runway can write the audit trail); admin key = board 2-of-3 (only the board can
  rotate the agent's key or delete a topic). Memos `runway.<name> (<network>)`.
- **HCS format:** `runway.hcs/1` envelope (network, topic, type, idempotency id, UTC ts, agent, policyHash, planHash,
  payload). Each type is only allowed on its topic. Messages are capped at 1024 bytes (one chunk), so readers never
  reassemble. Large content goes to ENS and HCS carries its hash. `selftest` is a labelled connectivity type.
- **Deployments file:** public IDs go to `packages/config/deployments/<network>.json` after every step. Re-runs skip
  existing items after checking them on the mirror node, and never create a second treasury silently.
- **Key comparison without the SDK:** the mirror returns complex keys as protobuf hex. `keys.ts` decodes them
  (tested byte for byte), and `checkTreasury` compares threshold and members order-insensitively.

## Phase 1 — monorepo, config, verify (2026-12-03)

- **Monorepo:** pnpm workspaces (`apps/*`, `packages/*`, `scripts`), TypeScript strict on a shared
  `tsconfig.base.json`. Tests use Node's built-in `node:test` runner through `tsx`, so there's no test framework
  dependency.
- **Config:** `@runway/config` holds per-network public constants (`networks.ts`, zod-validated at import) and a
  role-based env loader (`env.ts`). Each service calls `loadConfig(role)` and receives only its own variables. For
  example, the agent role never sees the operator or gateway key. Errors name variables and never print values.
  Mainnet needs `NETWORK=mainnet` plus `RUNWAY_ALLOW_MAINNET=yes`.
- **IDs:** every on-chain ID lives in `networks.ts` or an env override (`HBAR_USD_FEED_ADDRESS`, `USDC_TOKEN_ID`),
  never in application code.
- **Secret scan:** `scripts/secret-scan.mjs` is dependency-free and runs as the git pre-commit hook
  (`core.hooksPath=.githooks`, set by `pnpm install`). It blocks `.env*` (except `.env.example`), key files, DER and
  hex private keys next to key-like names, and API keys. Matched values are never printed.
- **Verify:** `pnpm verify:network` makes read-only checks against Hashio, the mirror node, Chainlink, SaucerSwap,
  USDC, the board accounts (ECDSA type and EVM alias match), Blocky402, ENSv2 on Sepolia, the board Safe and npm.
  Contract calls use hand-encoded, unit-tested selectors. ENS reads use viem.
- **Finding:** ENSv2 is live on Sepolia but **not yet live on mainnet** (ENS deployments page). This affects the
  mainnet bonus. Decide before any mainnet ENS work.
- **Useful for Phase 4:** Hedera's HSS tutorial "part2-rebalancing" (capacity-aware self-scheduling rebalancer)
  is the closest official reference for HIP-1215 recursion.
