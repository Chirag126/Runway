// Phase 9: the treasury's ENSv2 name tree on Sepolia, owned by the board Safe.
//   pnpm ens:setup                       full run (idempotent: each step skips what is already true)
//   pnpm ens:setup --dry-run             show what would change; sends nothing
//   pnpm ens:setup --fund-agent 0.005    also send the agent this much Sepolia ETH if it has < 0.001 (for its test write)
//   pnpm ens:check                       role test only: agent writes report.status; agent writing policy reverts
//   --onchain-negative                   also send the denied write as a real tx (expected to revert on-chain)
// Steps: name -> Safe; Safe-owned PermissionedResolver; Safe-owned UserRegistry with subnames agent/treasuries;
// policy + identity records; per-key ROLE_SET_TEXT for the agent's report.* keys. All Safe work is ONE batched
// Safe transaction (MultiSendCallOnly), signed by 2 board keys locally. Board keys never leave this machine.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig, loadDeployment, saveDeployment, type Deployment } from "@runway/config";
import {
  desiredTree,
  dnsEncode,
  ENS_ALL_ROLES,
  ethLabel,
  keccak256,
  labelhash,
  namehash,
  parsePolicy,
  REGISTRY_ROLES,
  RESOLVER_ROLES,
  verifyPolicy,
  POLICY_HASH_KEY,
  POLICY_KEYS,
  REPORT_KEYS,
  AGENT_KEYS,
  type PolicyKey,
} from "@runway/core";
import { MirrorClient } from "@runway/hedera";
import { parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  http,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { FACTORY_ABI, PROFILE_ABI, REGISTRY_ABI, RESOLVER_ABI } from "./lib/ens-abi.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";
import { safeExecBatch, type SafeCall } from "./lib/safe.js";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const now = () => new Date().toISOString();
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const hexBytes = (h: Hex) => Buffer.from(h.slice(2), "hex");

function revertName(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.signature ?? "reverted (unknown error)";
  }
  return `failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const checkOnly = argv[0] === "check";
  const args = parseArgs(argv.filter((a) => a !== "check"));
  const dry = !!args["dry-run"];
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
  const ens = cfg.constants.ens;
  if (ens.chainName !== "sepolia" || !ens.ensv2Live) throw new Error(`ENSv2 tree setup runs on Sepolia (ENSv2 live). This config uses ${ens.chainName}; mainnet ENSv2 is not live yet.`);
  if (!ens.userRegistryImpl) throw new Error("no UserRegistry implementation configured for this chain");
  if (!env.SEPOLIA_SAFE) throw new Error("SEPOLIA_SAFE is required (the board's 2-of-3 Safe on Sepolia)");
  if (!env.AGENT_PRIVATE_KEY) throw new Error("AGENT_PRIVATE_KEY is required locally for the agent role test");
  const root = env.ENS_NAME!;
  const label = ethLabel(root);
  const safe = env.SEPOLIA_SAFE as Address;
  const d0: Deployment = loadDeployment(cfg.network);
  if (!d0.treasury) throw new Error("no Hedera treasury in deployments: run pnpm hedera:setup first");
  let d = d0;

  const pub = createPublicClient({ chain: sepolia, transport: http(cfg.ensRpcUrl!, { timeout: 60_000 }) });
  const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
  const board = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
  const agent = acct(env.AGENT_PRIVATE_KEY);
  const local = [...board, acct(env.OPERATOR_PRIVATE_KEY!)];
  const wallet = (a: ReturnType<typeof acct>) => createWalletClient({ account: a, chain: sepolia, transport: http(cfg.ensRpcUrl!, { timeout: 60_000 }) });
  const es = (k: "address" | "tx", v: string) => `https://sepolia.etherscan.io/${k}/${v}`;
  const minGas = parseEther("0.003");

  async function executorFor(needed = minGas) {
    for (const a of local) if ((await pub.getBalance({ address: a.address })) >= needed) return wallet(a);
    throw new Error(`no local account has ${formatEther(needed)} Sepolia ETH to pay gas. Fund one of: ${local.map((a) => a.address).join(", ")}`);
  }
  async function send(w: ReturnType<typeof wallet>, address: Address, abi: readonly unknown[], functionName: string, a: unknown[], what: string) {
    await pub.simulateContract({ address, abi, functionName, args: a, account: w.account });
    const tx = await w.writeContract({ address, abi, functionName, args: a } as never);
    const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
    if (r.status !== "success") throw new Error(`${what} reverted: ${es("tx", tx)}`);
    console.log(`    ${what}  ${es("tx", tx)}`);
    return tx;
  }

  const reg = (fn: string, a: unknown[] = [], address: Address = ens.ethRegistry as Address) => pub.readContract({ address, abi: REGISTRY_ABI, functionName: fn, args: a } as never);
  const resolverRead = (address: Address, fn: string, a: unknown[]) => pub.readContract({ address, abi: RESOLVER_ABI, functionName: fn, args: a } as never);
  async function readText(resolver: Address, name: string, key: string): Promise<string> {
    const data = encodeFunctionData({ abi: PROFILE_ABI, functionName: "text", args: [namehash(name), key] });
    const raw = (await resolverRead(resolver, "resolve", [dnsEncode(name), data])) as Hex;
    return decodeAbiParameters([{ type: "string" }], raw)[0] as string;
  }
  async function readAddr(resolver: Address, name: string, coin: bigint): Promise<Hex> {
    const data = encodeFunctionData({ abi: PROFILE_ABI, functionName: "addr", args: [namehash(name), coin] });
    const raw = (await resolverRead(resolver, "resolve", [dnsEncode(name), data])) as Hex;
    return decodeAbiParameters([{ type: "bytes" }], raw)[0] as Hex;
  }
  const isSafeAdmin = async (addr: Address, abi: "resolver" | "registry") => {
    try {
      return (await pub.readContract({ address: addr, abi: abi === "resolver" ? RESOLVER_ABI : REGISTRY_ABI, functionName: "hasRootRoles", args: [ENS_ALL_ROLES, safe] } as never)) as boolean;
    } catch {
      return false;
    }
  };

  console.log(`\nENS name tree — ${root} on Sepolia (ENSv2)  board Safe ${safe}${dry ? "  [DRY RUN]" : ""}`);

  // ---------------------------------------------------------------- 1. the name and its owner
  const labelId = BigInt(labelhash(label));
  const st = (await reg("getState", [labelId])) as { status: number; expiry: bigint; latestOwner: Address; tokenId: bigint };
  if (st.status !== 2) throw new Error(`${root} is not registered on Sepolia ENSv2 (status ${st.status}). Register it at https://sepolia.app.ens.domains first.`);
  if (Number(st.expiry) * 1000 < Date.now()) throw new Error(`${root} expired at ${new Date(Number(st.expiry) * 1000).toISOString()}`);
  console.log(`  1) ${root}: registered, expires ${new Date(Number(st.expiry) * 1000).toISOString().slice(0, 10)}, owner ${st.latestOwner}`);

  const resolverImpl = ens.permissionedResolverImpl as Address;
  const factory = ens.verifiableFactory as Address;

  if (!checkOnly) {
    if (same(st.latestOwner, safe)) console.log("     [skip] already owned by the board Safe");
    else {
      const holder = local.find((a) => same(a.address, st.latestOwner));
      if (!holder) {
        console.error(`     ${root} is owned by ${st.latestOwner}, which is not a key in .env.`);
        console.error(`     Transfer it to the Safe ${safe} in https://sepolia.app.ens.domains/${root} (Ownership -> Send), then re-run.`);
        return 1;
      }
      if (dry) console.log(`     would transfer ${root} from ${holder.address} to the Safe`);
      else {
        const w = wallet(holder);
        if ((await pub.getBalance({ address: holder.address })) < minGas) throw new Error(`${holder.address} owns ${root} but has no Sepolia ETH for the transfer`);
        const tx = await send(w, ens.ethRegistry as Address, REGISTRY_ABI, "safeTransferFrom", [holder.address, safe, st.tokenId, 1n, "0x"], `transfer ${root} -> Safe (roles move with the token)`);
        d = { ...d, ens: { ...(d.ens ?? { chain: "sepolia", name: root, safe, batches: [] }), transferTx: tx } };
        saveDeployment(d);
      }
    }
  }

  // ---------------------------------------------------------------- 2. resolver + subregistry (Safe = root admin)
  const saltOf = (id: string, a: Address | Hex, t: "address" | "bytes32") =>
    BigInt(keccak256(hexBytes(encodeAbiParameters([{ type: "bytes32" }, { type: t }, { type: "uint256" }], [keccak256(id), a, 0n]))));
  async function ensureProxy(kind: "resolver" | "registry", current: Address, saved?: Address) {
    for (const c of [saved, current]) {
      if (c && !same(c, ZERO) && (await isSafeAdmin(c, kind))) return { address: c, tx: null as string | null };
    }
    if (checkOnly) throw new Error(`no Safe-owned ${kind} yet: run pnpm ens:setup first`);
    const impl = kind === "resolver" ? resolverImpl : (ens.userRegistryImpl as Address);
    const salt = kind === "resolver" ? saltOf("OwnedResolver", safe, "address") : saltOf("UserRegistry", namehash(root), "bytes32");
    const init =
      kind === "resolver"
        ? encodeFunctionData({ abi: RESOLVER_ABI, functionName: "initialize", args: [[{ account: safe, roleBitmap: ENS_ALL_ROLES }], []] })
        : encodeFunctionData({ abi: REGISTRY_ABI, functionName: "initialize", args: [[{ account: safe, roleBitmap: ENS_ALL_ROLES }]] });
    const w = await executorFor();
    const predicted = (await pub.readContract({ address: factory, abi: FACTORY_ABI, functionName: "predictProxyAddress", args: [w.account.address, salt] })) as Address;
    const code = await pub.getCode({ address: predicted });
    if (code && code !== "0x") {
      if (await isSafeAdmin(predicted, kind)) return { address: predicted, tx: null };
      throw new Error(`${kind} proxy ${predicted} exists but the Safe is not its admin`);
    }
    if (dry) {
      console.log(`     would deploy a Safe-owned ${kind} at ${predicted}`);
      return { address: predicted, tx: null };
    }
    const tx = await send(w, factory, FACTORY_ABI, "deployProxy", [impl, salt, init], `deploy ${kind === "resolver" ? "PermissionedResolver" : "UserRegistry"} proxy ${predicted} (Safe holds every role)`);
    return { address: predicted, tx };
  }
  const curResolver = (await reg("getResolver", [label])) as Address;
  const curSubreg = (await reg("getSubregistry", [label])) as Address;
  const res = await ensureProxy("resolver", curResolver, d.ens?.resolver?.address as Address | undefined);
  const sub = await ensureProxy("registry", curSubreg, d.ens?.subregistry?.address as Address | undefined);
  console.log(`  2) resolver ${res.address}${res.tx ? "" : " (Safe is admin)"}\n     subname registry ${sub.address}${sub.tx ? "" : " (Safe is admin)"}`);
  if (!dry) {
    d = {
      ...d,
      ens: {
        ...(d.ens ?? { chain: "sepolia", name: root, safe, batches: [] }),
        resolver: { address: res.address, tx: res.tx ?? d.ens?.resolver?.tx ?? null, at: d.ens?.resolver?.at ?? now() },
        subregistry: { address: sub.address, tx: sub.tx ?? d.ens?.subregistry?.tx ?? null, at: d.ens?.subregistry?.at ?? now() },
      },
    };
    saveDeployment(d);
  }

  // ---------------------------------------------------------------- 3. desired records (policy file + identities)
  const policyFile = typeof args.policy === "string" ? args.policy : `packages/config/ens/policy.${cfg.network}.json`;
  const policyRaw = JSON.parse(readFileSync(join(repoRoot, policyFile), "utf8")) as Record<string, string>;
  const pr = parsePolicy(policyRaw);
  if (!pr.ok) throw new Error(`${policyFile}: ${pr.errors.join("; ")}`);
  const mirror = new MirrorClient(cfg.constants.hedera.mirrorUrl);
  const agentHedera = await mirror.getAccount(env.AGENT_ID!);
  if (!same(agentHedera?.evm_address, agent.address)) throw new Error(`AGENT_PRIVATE_KEY (${agent.address}) is not the EVM alias of AGENT_ID ${env.AGENT_ID}`);
  const tree = desiredTree({
    root,
    policyRecords: pr.records as Record<PolicyKey, string>,
    policyHash: pr.hash,
    agentEvm: agent.address,
    agentHederaId: env.AGENT_ID!,
    treasuryHederaId: d.treasury!.id,
    hederaNetwork: cfg.network,
  });

  if (!checkOnly) {
    // ---------------------------------------------------------------- 4. one batched Safe transaction
    const calls: SafeCall[] = [];
    const R = ens.ethRegistry as Address;
    const tokenId = ((await reg("getState", [labelId])) as { tokenId: bigint }).tokenId;
    if (!same(curResolver, res.address)) calls.push({ to: R, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "setResolver", args: [tokenId, res.address] }), label: `ETHRegistry.setResolver(${label}) -> ${res.address}` });
    if (!same(curSubreg, sub.address)) calls.push({ to: R, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "setSubregistry", args: [tokenId, sub.address] }), label: `ETHRegistry.setSubregistry(${label}) -> ${sub.address}` });
    let parentOk = false;
    try {
      const [p, l] = (await reg("getParent", [], sub.address)) as [Address, string];
      parentOk = same(p, R) && l === label;
    } catch {
      /* fresh registry in a dry run */
    }
    if (!parentOk) calls.push({ to: sub.address, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "setParent", args: [R, label] }), label: `UserRegistry.setParent(ETHRegistry, "${label}")` });
    for (const full of tree.subnames) {
      const l = full.split(".")[0]!;
      let owner: Address = ZERO;
      try {
        owner = (await reg("findOwner", [l], sub.address)) as Address;
      } catch {
        /* fresh registry */
      }
      if (same(owner, ZERO)) {
        calls.push({ to: sub.address, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "register", args: [l, safe, ZERO, res.address, ENS_ALL_ROLES, st.expiry] }), label: `register ${full} (owner Safe, resolver ${res.address.slice(0, 10)}...)` });
      }
    }
    const resolverCalls: Hex[] = [];
    const resolverLabels: string[] = [];
    const fresh = !!res.tx || dry;
    for (const t of tree.texts) {
      const cur = fresh ? "" : await readText(res.address, t.name, t.key).catch(() => "");
      if (cur !== t.value) {
        resolverCalls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(t.name), t.key, t.value] }));
        resolverLabels.push(`${t.name} ${t.key}`);
      }
    }
    for (const a of tree.addrs) {
      const cur = fresh ? "0x" : await readAddr(res.address, a.name, a.coinType).catch(() => "0x" as Hex);
      if (!same(cur, a.address)) {
        resolverCalls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddress", args: [dnsEncode(a.name), a.coinType, a.address] }));
        resolverLabels.push(`${a.name} addr(60) = ${a.address}`);
      }
    }
    for (const k of tree.agentKeys) {
      const resource = BigInt(keccak256(k));
      const has = fresh ? false : ((await resolverRead(res.address, "hasRoles", [resource, RESOLVER_ROLES.SET_TEXT, agent.address])) as boolean);
      if (!has) {
        const setter = encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(root), k, ""] });
        resolverCalls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "grantSetterRoles", args: [setter, agent.address] }));
        resolverLabels.push(`grant agent ROLE_SET_TEXT for "${k}" only`);
      }
    }
    if (resolverCalls.length) {
      calls.push({ to: res.address, data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "multicall", args: [resolverCalls] }), label: `resolver.multicall: ${resolverCalls.length} writes (${resolverLabels.length > 6 ? `${resolverLabels.slice(0, 6).join("; ")}; ...` : resolverLabels.join("; ")})` });
    }
    console.log(`  3) policy ${policyFile}: version ${pr.policy.version}, hash ${pr.hash}`);
    console.log(`     ${resolverLabels.length} record/role writes needed`);
    for (const l of resolverLabels) console.log(`       - ${l}`);
    if (!calls.length) console.log("  4) [skip] the Safe has nothing to do: tree, records and roles already match");
    else if (dry) {
      console.log(`  4) would send ONE Safe transaction with ${calls.length} call(s):`);
      for (const c of calls) console.log(`       - ${c.label}`);
    } else {
      const exec = await executorFor(parseEther("0.01"));
      console.log("  4) board Safe transaction (2 board keys sign locally; executor pays gas)");
      const b = await safeExecBatch({ pub: pub as never, executor: exec as never, safe, signers: board, calls });
      d = { ...d, ens: { ...d.ens!, batches: [...(d.ens?.batches ?? []), { tx: b.tx, safeNonce: b.nonce, calls: b.calls, at: now() }], agent: { address: agent.address, keys: [...AGENT_KEYS] } } };
      saveDeployment(d);
    }
    if (dry) return 0;
  }

  // ---------------------------------------------------------------- 5. role test: the agent can write reports, not policy
  console.log("  5) role test (agent key; the agent holds no root roles)");
  const rootDns = dnsEncode(root);
  const allowedKey = "report.status";
  const deniedKey = "max-trade";
  const sim = async (fn: string, a: unknown[]) => {
    try {
      await pub.simulateContract({ address: res.address, abi: RESOLVER_ABI, functionName: fn, args: a, account: agent } as never);
      return "OK";
    } catch (e) {
      return revertName(e);
    }
  };
  const deniedPolicy = await sim("setText", [rootDns, deniedKey, "999999"]);
  const deniedHash = await sim("setText", [rootDns, POLICY_HASH_KEY, `0x${"00".repeat(32)}`]);
  const deniedGrant = await sim("grantSetterRoles", [encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [rootDns, deniedKey, ""] }), agent.address]);
  const allowedSim = await sim("setText", [rootDns, allowedKey, "probe"]);
  console.log(`     agent setText("${deniedKey}")        -> ${deniedPolicy}`);
  console.log(`     agent setText("${POLICY_HASH_KEY}")      -> ${deniedHash}`);
  console.log(`     agent grantSetterRoles("${deniedKey}") -> ${deniedGrant}`);
  console.log(`     agent setText("${allowedKey}")    -> ${allowedSim}`);
  const negOk = deniedPolicy === "EACUnauthorizedAccountRoles" && deniedHash === "EACUnauthorizedAccountRoles" && deniedGrant === "EACCannotGrantRoles";
  if (!negOk) throw new Error("NEGATIVE ROLE TEST FAILED: the agent must not be able to change policy or grant itself roles");
  if (allowedSim !== "OK") throw new Error(`the agent cannot write ${allowedKey} (${allowedSim}); re-run pnpm ens:setup`);

  const agentBal = await pub.getBalance({ address: agent.address });
  if (agentBal < parseEther("0.001")) {
    if (typeof args["fund-agent"] !== "string") {
      console.error(`     the agent ${agent.address} has ${formatEther(agentBal)} Sepolia ETH; its test write needs gas.`);
      console.error("     Re-run with  --fund-agent 0.005  to send it Sepolia ETH from a local board/operator account.");
      return 1;
    }
    const amt = parseEther(args["fund-agent"]);
    const w = await executorFor(amt + minGas);
    const tx = await w.sendTransaction({ to: agent.address, value: amt } as never);
    await pub.waitForTransactionReceipt({ hash: tx });
    console.log(`     funded agent with ${args["fund-agent"]} Sepolia ETH from ${w.account.address}  ${es("tx", tx)}`);
  }
  const value = `ok ${now()} plan ${(d.plans?.items ?? []).at(-1)?.id ?? "none"}`;
  const aw = wallet(agent);
  const writeTx = await send(aw, res.address, RESOLVER_ABI, "setText", [rootDns, allowedKey, value], `agent wrote ${allowedKey} = "${value}"`);
  if (args["onchain-negative"]) {
    const tx = await aw.writeContract({ address: res.address, abi: RESOLVER_ABI, functionName: "setText", args: [rootDns, deniedKey, "999999"], gas: 120_000n } as never);
    const r = await pub.waitForTransactionReceipt({ hash: tx });
    console.log(`     on-chain denied write (${deniedKey}) status: ${r.status}  ${es("tx", tx)}`);
    if (r.status === "success") throw new Error("NEGATIVE ROLE TEST FAILED on-chain");
  }

  // ---------------------------------------------------------------- 6. public read-back through the Universal Resolver
  const ur = ens.universalResolverProxy as Address;
  const viaUr = async (key: string) => (await pub.getEnsText({ name: root, key, universalResolverAddress: ur })) ?? "";
  const records: Record<string, string> = {};
  for (const k of [...POLICY_KEYS, POLICY_HASH_KEY]) records[k] = await viaUr(k);
  const vp = verifyPolicy(records);
  const status = await viaUr(allowedKey);
  const agentAddr = await pub.getEnsAddress({ name: `agent.${root}`, universalResolverAddress: ur });
  console.log(`  6) via the Universal Resolver: policy ${vp.ok ? `VERIFIED (hash ${vp.hash})` : `NOT verified: ${vp.errors.join("; ")}`}`);
  console.log(`     ${allowedKey} = "${status}"   agent.${root} -> ${agentAddr}`);
  if (!vp.ok || status !== value || !same(agentAddr, agent.address)) {
    console.error("     read-back mismatch (resolution can lag a block): run  pnpm ens:check  again in a minute");
    return 1;
  }
  d = { ...d, ens: { ...d.ens!, roleTest: { writeTx, key: allowedKey, deniedKey, deniedError: deniedPolicy, at: now() } } };
  saveDeployment(d);
  console.log(`\n  ROLE TEST PASSED: agent writes ${allowedKey}; agent writing ${deniedKey}/${POLICY_HASH_KEY} reverts; agent cannot grant itself roles.`);
  console.log(`  Saved packages/config/deployments/${cfg.network}.json (commit it).  https://sepolia.app.ens.domains/${root}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
