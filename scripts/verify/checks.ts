// Live checks against public infrastructure. Read-only: nothing here signs or sends a transaction.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, type Address } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { hederaIdToEvmAddress, loadDeployment, stableToken, TOPIC_NAMES, type RunwayConfig } from "@runway/config";
import { checkTreasury, MirrorClient } from "@runway/hedera";
import {
  decodeLatestRoundData,
  decodeString,
  encodeAddress,
  encodeUint,
  formatFixed,
  freshnessStatus,
  humanAge,
  rangeMajor,
  supportsNetwork,
  wordToAddress,
  words,
  type CheckResult,
} from "./report.js";

type Cfg = RunwayConfig<"verify">;
const TIMEOUT_MS = 15_000;

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, body };
}

async function rpc(url: string, method: string, params: unknown[]): Promise<string> {
  const { status, body } = await getJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const b = body as { result?: string; error?: { message?: string } };
  if (status !== 200 || b.error || typeof b.result !== "string") {
    throw new Error(`${method}: HTTP ${status} ${b.error?.message ?? ""}`.trim());
  }
  return b.result;
}

const ethCall = (url: string, to: string, data: string) => rpc(url, "eth_call", [{ to, data }, "latest"]);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Run one check, turning thrown errors into a fail (or the given status). */
async function guard(
  out: CheckResult[],
  base: Omit<CheckResult, "status" | "detail">,
  fn: () => Promise<Omit<CheckResult, "group" | "name">>,
  onError: CheckResult["status"] = "fail",
) {
  try {
    out.push({ ...base, ...(await fn()) });
  } catch (e) {
    out.push({ ...base, status: onError, detail: `error: ${errMsg(e)}` });
  }
}

// ---------- Hedera ----------

export async function checkHedera(cfg: Cfg, out: CheckResult[]) {
  const h = cfg.constants.hedera;
  const G = "Hedera endpoints";

  await guard(out, { group: G, name: "Hashio JSON-RPC" }, async () => {
    const id = Number(BigInt(await rpc(h.jsonRpcUrl, "eth_chainId", [])));
    const block = Number(BigInt(await rpc(h.jsonRpcUrl, "eth_blockNumber", [])));
    return id === h.chainId
      ? { status: "pass", detail: `${h.jsonRpcUrl} chainId ${id}, block ${block}` }
      : { status: "fail", detail: `chainId ${id}, expected ${h.chainId}` };
  });

  await guard(out, { group: G, name: "Mirror node" }, async () => {
    const { status, body } = await getJson(`${h.mirrorUrl}/api/v1/blocks?limit=1&order=desc`);
    const ts = (body as { blocks?: { timestamp?: { to?: string } }[] }).blocks?.[0]?.timestamp?.to;
    if (status !== 200 || !ts) return { status: "fail", detail: `HTTP ${status}` };
    const age = Date.now() / 1000 - Number(ts.split(".")[0]);
    return { status: age < 120 ? "pass" : "warn", detail: `${h.mirrorUrl} latest block ${humanAge(age)} old` };
  });

  // HIP-551: look for any atomic batch the network has already processed.
  await guard(
    out,
    { group: G, name: "HIP-551 atomic batch", fallback: "agent pulls within the allowance cap, then swaps (disclosed)" },
    async () => {
      const { status, body } = await getJson(`${h.mirrorUrl}/api/v1/transactions?transactiontype=ATOMICBATCH&limit=1&order=desc`);
      const tx = (body as { transactions?: { transaction_id?: string; consensus_timestamp?: string }[] }).transactions?.[0];
      if (status === 200 && tx) return { status: "pass", detail: `network has processed batches (e.g. ${tx.transaction_id}); docs: services v0.66` };
      if (status === 200) return { status: "warn", detail: "mirror accepts the type but returned no batches yet" };
      return { status: "warn", detail: `mirror filter not accepted (HTTP ${status}); docs say HIP-551 shipped in services v0.66` };
    },
    "warn",
  );

  out.push({
    group: G,
    name: "HIP-1215 self-scheduling + swap",
    status: "pending",
    detail: `proven only by deployment (Phase 4 spike) against ${h.scheduleServiceAddress}`,
    fallback: "V1 router swap, then check/execute split into two scheduled calls",
  });
}

export async function checkOracle(cfg: Cfg, out: CheckResult[]) {
  const G = "Oracle";
  const o = cfg.constants.oracle;
  const rpcUrl = cfg.constants.hedera.jsonRpcUrl;
  if (!o.hbarUsdFeed) {
    out.push({
      group: G,
      name: "Chainlink HBAR/USD",
      status: cfg.network === "mainnet" ? "fail" : "warn",
      detail: "feed address not configured",
      fallback: "set HBAR_USD_FEED_ADDRESS from Chainlink's feed page (network = Hedera)",
    });
    return;
  }
  const feed = o.hbarUsdFeed;
  await guard(
    out,
    { group: G, name: "Chainlink HBAR/USD", fallback: "oracle guard returns no-action; looser testnet freshness via config (disclosed)" },
    async () => {
      const decimals = Number(words(await ethCall(rpcUrl, feed, "0x313ce567"))[0]); // decimals()
      const desc = decodeString(await ethCall(rpcUrl, feed, "0x7284e416")); // description()
      const r = decodeLatestRoundData(await ethCall(rpcUrl, feed, "0xfeaf968c")); // latestRoundData()
      const age = Date.now() / 1000 - Number(r.updatedAt);
      if (r.answer <= 0n) return { status: "fail", detail: `${desc}: non-positive answer` };
      if (!/HBAR/i.test(desc)) return { status: "fail", detail: `unexpected feed description "${desc}"` };
      const st = freshnessStatus(age, o.maxAgeSec);
      return {
        status: st,
        detail: `${desc} = ${formatFixed(r.answer, decimals)} (decimals ${decimals}), updated ${humanAge(age)} ago, round ${r.roundId}; maxAge ${humanAge(o.maxAgeSec)}`,
      };
    },
  );
}

async function mirrorEntity(mirror: string, kind: "contracts" | "tokens" | "accounts", id: string) {
  return getJson(`${mirror}/api/v1/${kind}/${id}`);
}

export async function checkSaucerSwap(cfg: Cfg, out: CheckResult[]) {
  const G = "SaucerSwap";
  const s = cfg.constants.saucerswap;
  const mirror = cfg.constants.hedera.mirrorUrl;
  const rpcUrl = cfg.constants.hedera.jsonRpcUrl;
  const evm: Record<string, string> = {};

  const contracts: [string, string][] = [
    ["WHBAR contract", s.whbarContract],
    ["WhbarHelper", s.whbarHelper],
    ["V1 factory", s.v1Factory],
    ["V1 router (RouterV3)", s.v1Router],
    ["V2 factory", s.v2Factory],
    ["V2 SwapRouter", s.v2SwapRouter],
    ["V2 QuoterV2", s.v2QuoterV2],
    ["V2 position manager", s.v2PositionManager],
  ];
  for (const [name, id] of contracts) {
    await guard(out, { group: G, name }, async () => {
      const { status, body } = await mirrorEntity(mirror, "contracts", id);
      const b = body as { evm_address?: string; deleted?: boolean };
      if (status !== 200) return { status: "fail", detail: `${id}: HTTP ${status}` };
      if (b.deleted) return { status: "fail", detail: `${id} is deleted` };
      if (b.evm_address) evm[id] = b.evm_address;
      return { status: "pass", detail: `${id} -> ${b.evm_address ?? hederaIdToEvmAddress(id)}` };
    });
  }

  await guard(out, { group: G, name: "WHBAR token" }, async () => {
    const { status, body } = await mirrorEntity(mirror, "tokens", s.whbarToken);
    const b = body as { symbol?: string; decimals?: string };
    return status === 200
      ? { status: "pass", detail: `${s.whbarToken} ${b.symbol} decimals ${b.decimals}` }
      : { status: "fail", detail: `${s.whbarToken}: HTTP ${status}` };
  });

  // Pools for WHBAR/USDC. Missing pools are expected on testnet: we seed our own (Phase 5).
  const whbar = hederaIdToEvmAddress(s.whbarToken);
  const stableId = (() => {
    try {
      return stableToken(cfg, loadDeployment(cfg.network)).id;
    } catch {
      return cfg.constants.tokens.usdc.id;
    }
  })();
  const usdc = hederaIdToEvmAddress(stableId);
  const seed = "seed our own HBAR/USDC pool at the oracle price (Phase 5, disclosed)";
  await guard(
    out,
    { group: G, name: "V1 pair WHBAR/USDC", fallback: seed },
    async () => {
      const factory = evm[s.v1Factory] ?? hederaIdToEvmAddress(s.v1Factory);
      const data = "0xe6a43905" + encodeAddress(whbar) + encodeAddress(usdc); // getPair(address,address)
      const pair = wordToAddress(words(await ethCall(rpcUrl, factory, data))[0]!);
      return /^0x0{40}$/.test(pair)
        ? { status: "warn", detail: `no V1 pair for ${stableId}` }
        : { status: "pass", detail: `pair ${pair}` };
    },
    "warn",
  );
  await guard(
    out,
    { group: G, name: "V2 pools WHBAR/USDC", fallback: seed },
    async () => {
      const factory = evm[s.v2Factory] ?? hederaIdToEvmAddress(s.v2Factory);
      const found: string[] = [];
      for (const fee of s.v2FeeTiers) {
        const data = "0x1698ee82" + encodeAddress(whbar) + encodeAddress(usdc) + encodeUint(fee); // getPool(address,address,uint24)
        const pool = wordToAddress(words(await ethCall(rpcUrl, factory, data))[0]!);
        if (!/^0x0{40}$/.test(pool)) found.push(`fee ${fee}: ${pool}`);
      }
      return found.length
        ? { status: "pass", detail: found.join("; ") + " (depth checked in Phase 5)" }
        : { status: "warn", detail: `no V2 pool for fee tiers ${s.v2FeeTiers.join(", ")}` };
    },
    "warn",
  );
}

export async function checkTokensAndAccounts(cfg: Cfg, out: CheckResult[]) {
  const mirror = cfg.constants.hedera.mirrorUrl;
  const usdc = cfg.constants.tokens.usdc;
  const e = cfg.env as Record<string, string | undefined>;

  await guard(out, { group: "Tokens", name: "USDC" }, async () => {
    const { status, body } = await mirrorEntity(mirror, "tokens", usdc.id);
    const b = body as { symbol?: string; name?: string; decimals?: string; deleted?: boolean };
    if (status !== 200) return { status: "fail", detail: `${usdc.id}: HTTP ${status}` };
    if (Number(b.decimals) !== usdc.decimals) return { status: "fail", detail: `${usdc.id} decimals ${b.decimals}, expected 6` };
    return { status: "pass", detail: `${usdc.id} ${b.symbol} (${b.name}), 6 decimals` };
  });

  const G = "Accounts (public IDs only)";
  const accounts: [string, string | undefined, string | undefined][] = [
    ["OPERATOR_ID", e.OPERATOR_ID, undefined],
    ["BOARD1_ID", e.BOARD1_ID, e.BOARD1_EVM],
    ["BOARD2_ID", e.BOARD2_ID, e.BOARD2_EVM],
    ["BOARD3_ID", e.BOARD3_ID, e.BOARD3_EVM],
    ["AGENT_ID", e.AGENT_ID, undefined],
    ["SELLER_ID", e.SELLER_ID, undefined],
    ["CLIENT_ID", e.CLIENT_ID, undefined],
  ];
  for (const [label, id, expectedEvm] of accounts) {
    if (!id) {
      out.push({ group: G, name: label, status: "pending", detail: "not set in .env (optional for verify)" });
      continue;
    }
    await guard(out, { group: G, name: `${label} ${id}` }, async () => {
      const { status, body } = await mirrorEntity(mirror, "accounts", id);
      const b = body as { key?: { _type?: string }; evm_address?: string; balance?: { balance?: number }; deleted?: boolean };
      if (status !== 200) return { status: "fail", detail: `HTTP ${status}` };
      if (b.deleted) return { status: "fail", detail: "account deleted" };
      const type = b.key?._type ?? "unknown";
      const hbar = formatFixed(BigInt(b.balance?.balance ?? 0), 8);
      if (type !== "ECDSA_SECP256K1") return { status: "fail", detail: `key type ${type}; Runway needs ECDSA secp256k1` };
      if (expectedEvm && b.evm_address?.toLowerCase() !== expectedEvm.toLowerCase()) {
        return { status: "fail", detail: `EVM alias ${b.evm_address} does not match ${label.replace("_ID", "_EVM")} (same key on Hedera and Ethereum required)` };
      }
      return { status: "pass", detail: `ECDSA, ${hbar} HBAR${expectedEvm ? ", EVM alias matches" : ""}` };
    });
  }

  if (e.BOARD1_ID) {
    await guard(out, { group: G, name: "BOARD1 holds USDC" }, async () => {
      const { status, body } = await getJson(`${mirror}/api/v1/accounts/${e.BOARD1_ID}/tokens?token.id=${usdc.id}`);
      const t = (body as { tokens?: { balance?: number }[] }).tokens?.[0];
      if (status !== 200) return { status: "fail", detail: `HTTP ${status}` };
      if (!t) return { status: "warn", detail: `not associated with ${usdc.id}; if you hold testnet USDC, check its token ID on HashScan (set USDC_TOKEN_ID if it differs)` };
      return { status: "pass", detail: `associated, balance ${formatFixed(BigInt(t.balance ?? 0), 6)} USDC` };
    });
  }
}

// ---------- x402 ----------

export async function checkX402(cfg: Cfg, out: CheckResult[]) {
  const G = "x402";
  const url = cfg.constants.x402.facilitatorUrl;
  const caip2 = cfg.constants.hedera.caip2;
  await guard(out, { group: G, name: "Blocky402 /supported", fallback: "x402.org facilitator (testnet only)" }, async () => {
    const { status, body } = await getJson(`${url}/supported`);
    if (status !== 200) return { status: "fail", detail: `HTTP ${status}` };
    const s = supportsNetwork(body, caip2);
    return s.ok
      ? { status: "pass", detail: `${url} supports exact on ${caip2}` }
      : { status: "fail", detail: `${caip2} not advertised (schemes: ${s.schemes.join(", ") || "none"})` };
  });
}

// ---------- ENS ----------

const erc165 = [
  { type: "function", name: "supportsInterface", stateMutability: "view", inputs: [{ name: "id", type: "bytes4" }], outputs: [{ type: "bool" }] },
] as const;
const safeAbi = [
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

export async function checkEns(cfg: Cfg, out: CheckResult[]) {
  const G = `ENS (${cfg.constants.ens.chainName})`;
  const ens = cfg.constants.ens;
  const rpcUrl = cfg.ensRpcUrl!;
  const e = cfg.env as Record<string, string | undefined>;
  const client = createPublicClient({ chain: ens.chainName === "sepolia" ? sepolia : mainnet, transport: http(rpcUrl, { timeout: TIMEOUT_MS }) });

  await guard(out, { group: G, name: "RPC" }, async () => {
    const id = await client.getChainId();
    return id === ens.chainId ? { status: "pass", detail: `chainId ${id}` } : { status: "fail", detail: `chainId ${id}, expected ${ens.chainId}` };
  });

  out.push({
    group: G,
    name: "ENSv2 live",
    status: ens.ensv2Live ? "pass" : "warn",
    detail: ens.ensv2Live ? "ENSv2 contracts live (ENS deployments page)" : "ENSv2 deployed but not live; resolution uses ENSv1",
    fallback: "use ENSv1 resolution on this chain until ENSv2 launches",
  });

  const deployed: [string, string][] = [
    ["UniversalResolver proxy", ens.universalResolverProxy],
    ["UniversalResolverV2", ens.universalResolverV2],
    ["RootRegistry", ens.rootRegistry],
    ["ETHRegistry", ens.ethRegistry],
    ["ETHRegistrar", ens.ethRegistrar],
    ["PermissionedResolverImpl", ens.permissionedResolverImpl],
    ["VerifiableFactory", ens.verifiableFactory],
  ];
  for (const [name, address] of deployed) {
    await guard(out, { group: G, name }, async () => {
      const code = await rpc(rpcUrl, "eth_getCode", [address, "latest"]);
      return code && code !== "0x" ? { status: "pass", detail: `${address} has code (${(code.length - 2) / 2} bytes)` } : { status: "fail", detail: `${address} has no code` };
    });
  }

  const name = e.ENS_NAME!;
  let resolver: Address | undefined;
  await guard(out, { group: G, name: `${name} resolver`, fallback: "set the resolver in the ENS app; Phase 9 configures it fully" }, async () => {
    resolver = await client.getEnsResolver({ name, universalResolverAddress: ens.universalResolverProxy as Address });
    if (!resolver || /^0x0{40}$/.test(resolver)) return { status: "warn", detail: "no resolver set" };
    return { status: "pass", detail: `resolver ${resolver}` };
  }, "warn");

  if (resolver) {
    const r = resolver;
    await guard(out, { group: G, name: "Resolver interfaces", fallback: "Phase 9 pulls the Permissioned Resolver ABI from the deployed contract and adapts" }, async () => {
      const ids: [string, `0x${string}`][] = [["text", "0x59d1d43c"], ["addr", "0x3b3b57de"], ["ENSIP-10 extended", "0x9061b923"]];
      const res: string[] = [];
      for (const [label, id] of ids) {
        const ok = await client.readContract({ address: r, abi: erc165, functionName: "supportsInterface", args: [id] });
        res.push(`${label}: ${ok ? "yes" : "no"}`);
      }
      return { status: res.some((x) => x.startsWith("text: yes")) ? "pass" : "warn", detail: res.join(", ") };
    }, "warn");
  }

  if (e.SEPOLIA_SAFE && ens.chainName === "sepolia") {
    const safe = e.SEPOLIA_SAFE as Address;
    await guard(out, { group: G, name: "Board Safe" }, async () => {
      const owners = (await client.readContract({ address: safe, abi: safeAbi, functionName: "getOwners" })).map((o: string) => o.toLowerCase());
      const threshold = await client.readContract({ address: safe, abi: safeAbi, functionName: "getThreshold" });
      const board = [e.BOARD1_EVM, e.BOARD2_EVM, e.BOARD3_EVM].filter(Boolean).map((a) => a!.toLowerCase());
      const missing = board.filter((b) => !owners.includes(b));
      if (board.length && missing.length) return { status: "fail", detail: `Safe owners missing board address(es): ${missing.join(", ")}` };
      return { status: threshold === 2n ? "pass" : "warn", detail: `${owners.length} owners, threshold ${threshold}${board.length ? ", board addresses match" : ""}` };
    });
  }
}

// ---------- npm ----------

/** Packages the plan depends on. Missing core packages fail the run. */
/** keepMajor: a newer major exists but we deliberately stay on this one (reported as PASS with the reason). */
const NPM_PACKAGES: { name: string; core: boolean; keepMajor?: number; why?: string }[] = [
  { name: "@hiero-ledger/sdk", core: true },
  { name: "@x402/core", core: true },
  { name: "@x402/hedera", core: true },
  { name: "viem", core: true },
  { name: "zod", core: true },
  { name: "typescript", core: true, keepMajor: 6, why: "TypeScript 7 (native compiler) not adopted mid-hackathon" },
  { name: "tsx", core: true },
  { name: "next", core: false },
  { name: "wagmi", core: false },
  { name: "@reown/appkit", core: false },
  { name: "recharts", core: false },
];

function pinnedRanges(repoRoot: string): Map<string, string> {
  const files = [join(repoRoot, "package.json"), join(repoRoot, "scripts", "package.json")];
  for (const dir of ["packages", "apps"]) {
    const p = join(repoRoot, dir);
    if (existsSync(p)) for (const d of readdirSync(p)) files.push(join(p, d, "package.json"));
  }
  const map = new Map<string, string>();
  for (const f of files) {
    if (!existsSync(f)) continue;
    const pkg = JSON.parse(readFileSync(f, "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const [k, v] of Object.entries(pkg[field] ?? {})) if (!map.has(k)) map.set(k, v);
    }
  }
  return map;
}

export async function checkNpm(repoRoot: string, out: CheckResult[]) {
  const G = "npm packages";
  const pinned = pinnedRanges(repoRoot);
  for (const { name, core, keepMajor, why } of NPM_PACKAGES) {
    await guard(out, { group: G, name }, async () => {
      const { status, body } = await getJson(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`);
      if (status !== 200) return { status: core ? "fail" : "warn", detail: `registry HTTP ${status}` };
      const latest = String((body as { version?: string }).version);
      const range = pinned.get(name);
      if (!range) return { status: "pass", detail: `latest ${latest} (not used yet)` };
      const major = rangeMajor(range);
      const latestMajor = Number(latest.split(".")[0]);
      if (keepMajor !== undefined && major === keepMajor && latestMajor > keepMajor) {
        return { status: "pass", detail: `pinned ${range}, latest ${latest}: kept on ${keepMajor}.x deliberately (${why})` };
      }
      const ok = major === null || major === latestMajor;
      return { status: ok ? "pass" : "warn", detail: `pinned ${range}, latest ${latest}` };
    }, core ? "fail" : "warn");
  }
}

// ---------- Treasury and HCS topics (from deployments/<network>.json) ----------

export async function checkDeployment(cfg: Cfg, out: CheckResult[]) {
  const G = "Treasury and HCS";
  const d = loadDeployment(cfg.network);
  const e = cfg.env as Record<string, string | undefined>;
  if (!d.treasury) {
    out.push({ group: G, name: "treasury", status: "pending", detail: "not created yet: run pnpm hedera:setup" });
    return;
  }
  const boardIds = [e.BOARD1_ID, e.BOARD2_ID, e.BOARD3_ID].filter((x): x is string => !!x);
  if (boardIds.length !== d.treasury.members.length || !e.AGENT_ID) {
    out.push({ group: G, name: "treasury", status: "pending", detail: "set BOARD1..3_ID and AGENT_ID in .env to check the treasury" });
    return;
  }
  await guard(out, { group: G, name: "treasury and topics" }, async () => {
    const checks = await checkTreasury(new MirrorClient(cfg.constants.hedera.mirrorUrl), {
      treasuryId: d.treasury!.id,
      threshold: d.treasury!.threshold,
      boardIds,
      usdcTokenId: stableToken(cfg, d).id,
      agentId: e.AGENT_ID!,
      topics: Object.fromEntries(TOPIC_NAMES.map((n) => [n, d.topics?.[n]?.id])),
    });
    // Expand into individual rows; this wrapper row reports the count.
    for (const c of checks) out.push({ group: G, name: c.name, status: c.status, detail: c.detail });
    const failed = checks.filter((c) => c.status === "fail").length;
    return { status: failed ? "fail" : "pass", detail: `${checks.length - failed}/${checks.length} checks pass` };
  });
}
