// Phase 20b "Runway for your wallet": one-time setup, idempotent.
//   Hedera (operator pays):  OracleGuard #2 + DcaVault (operator = the Runway agent), wired to the WHBAR/stable pool,
//                            vault associated with the stable token
//   ENS chain (board Safe):  RunwayUsers (registrar + resolver for <label>.users.<root>), a users UserRegistry whose
//                            only registrar is RunwayUsers, and users.<root> registered under the root by the Safe
//   Web:                     ABIs + RunwayPlan bytecode exported to packages/config/artifacts (commit them): the
//                            browser deploys each user's own RunwayPlan from there
//   cd contracts; forge build; cd ..
//   pnpm wallet:setup [--dry-run]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, saveDeployment, stableToken, type Deployment } from "@runway/config";
import { ENS_ALL_ROLES, labelhash, namehash, REGISTRY_ROLES } from "@runway/core";
import { MirrorClient } from "@runway/hedera";
import { hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEther, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";
import { FACTORY_ABI, REGISTRY_ABI } from "./lib/ens-abi.js";
import { evmWalletFor } from "./lib/evm.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";
import { safeExecBatch, type SafeCall } from "./lib/safe.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function artifact(name: string): { abi: Abi; bytecode: { object: Hex } } {
  const p = join(repoRoot, "contracts", "out", `${name}.sol`, `${name}.json`);
  if (!existsSync(p)) throw new Error(`contract ${name} not built: run  cd contracts; forge build; cd ..`);
  return JSON.parse(readFileSync(p, "utf8"));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dry = args["dry-run"] === true;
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
  const ens = net.ens;
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const hs = (k: "contract" | "transaction", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);
  let d: Deployment = loadDeployment(cfg.network);
  const save = () => {
    if (!dry) saveDeployment(d);
  };
  const A = (id: string) => hederaIdToEvmAddress(id) as Address;
  const stable = stableToken(cfg, d);
  const pair = d.pools?.whbarUsdcV1?.pair as Address | undefined;
  if (!pair) throw new Error("no WHBAR/stable pool: run pnpm dex:seed first");
  if (!net.oracle.hbarUsdFeed) throw new Error("no HBAR/USD feed configured");

  // ---------------------------------------------------------------- 1. artifacts for the browser
  const outDir = join(repoRoot, "packages", "config", "artifacts");
  mkdirSync(outDir, { recursive: true });
  const plan = artifact("RunwayPlan");
  const exp = {
    RunwayPlan: { abi: plan.abi, bytecode: plan.bytecode.object },
    PlanFactory: { abi: artifact("PlanFactory").abi },
    DcaVault: { abi: artifact("DcaVault").abi },
    RunwayUsers: { abi: artifact("RunwayUsers").abi },
  };
  for (const [k, v] of Object.entries(exp)) writeFileSync(join(outDir, `${k}.json`), JSON.stringify(v) + "\n");
  console.log(`\nRunway for your wallet — ${cfg.network}\n  1) artifacts -> packages/config/artifacts (${Object.keys(exp).join(", ")})`);

  // ---------------------------------------------------------------- 2. Hedera: OracleGuard #2 + DcaVault
  const base = { network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, mirror };
  const op = await evmWalletFor({ ...base, accountId: env.OPERATOR_ID!, key: env.OPERATOR_PRIVATE_KEY!, label: "OPERATOR" });
  const agentAcct = await mirror.getAccount(env.AGENT_ID!);
  const agentEvm = agentAcct?.evm_address as Address | undefined;
  if (!agentEvm) throw new Error(`agent ${env.AGENT_ID} has no EVM alias`);
  async function deploy(art: { abi: Abi; bytecode: { object: Hex } }, a: unknown[], label: string) {
    const hash = await op.wallet.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: a, gas: 4_000_000n });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${label} deploy failed: ${hash}`);
    let info: { contract_id: string } | null = null;
    for (let i = 0; i < 20 && !info; i++) {
      info = await mirror.get<{ contract_id: string }>(`/api/v1/contracts/${r.contractAddress}`);
      if (!info) await sleep(3000);
    }
    if (!info) throw new Error(`${label} ${r.contractAddress} not on the mirror yet`);
    console.log(`     ${label}: ${info.contract_id}  ${hs("contract", info.contract_id)}`);
    return { address: r.contractAddress, id: info.contract_id, tx: hash, at: now() };
  }
  async function send(to: Address, abi: Abi, fn: string, a: unknown[], label: string) {
    const hash = await op.wallet.writeContract({ address: to, abi, functionName: fn, args: a, gas: 1_500_000n });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`${label} failed: ${hash}`);
    console.log(`     ${label}  ${hs("transaction", hash)}`);
  }
  const oracleArt = artifact("OracleGuard");
  const vaultArt = artifact("DcaVault");
  console.log(`  2) Hedera: DCA vault (operator = agent ${env.AGENT_ID}, stable ${stable.label} ${stable.id})`);
  if (dry) console.log("     [dry-run] would deploy OracleGuard + DcaVault and wire them");
  else {
    const o = net.oracle;
    if (!d.wallet?.dcaOracle) {
      d = { ...d, wallet: { ...d.wallet, dcaOracle: await deploy(oracleArt, [o.hbarUsdFeed, o.maxAgeSec, o.maxMoveBps, o.recoveryReads, o.dexBandBps, A(net.saucerswap.whbarToken)], "OracleGuard (DCA)") } };
      save();
    } else console.log(`     [skip] OracleGuard (DCA) ${d.wallet.dcaOracle.id}`);
    const oracle = d.wallet!.dcaOracle!.address as Address;
    if (!d.wallet?.dcaVault) {
      d = { ...d, wallet: { ...d.wallet, dcaVault: await deploy(vaultArt, [agentEvm, A(net.saucerswap.v1Router), A(net.saucerswap.whbarToken), A(stable.id), oracle], "DcaVault") } };
      save();
      await send(d.wallet!.dcaVault!.address as Address, vaultArt.abi, "associate", [], `DcaVault associate ${stable.id}`);
    } else console.log(`     [skip] DcaVault ${d.wallet.dcaVault.id}`);
    const vault = d.wallet!.dcaVault!.address as Address;
    const consumer = (await op.pub.readContract({ address: oracle, abi: oracleArt.abi, functionName: "consumer" })) as Address;
    if (same(consumer, ZERO)) await send(oracle, oracleArt.abi, "setConsumer", [vault], "OracleGuard consumer -> DcaVault");
    const cfgO = (await op.pub.readContract({ address: oracle, abi: oracleArt.abi, functionName: "config" })) as { pair: Address };
    if (same(cfgO.pair, ZERO)) await send(oracle, oracleArt.abi, "setPair", [pair], "OracleGuard pair -> WHBAR/stable");
  }

  // ---------------------------------------------------------------- 3. ENS chain: users.<root>
  const root = env.ENS_NAME!;
  const usersName = `users.${root}`;
  const safe = env.SEPOLIA_SAFE as Address | undefined;
  const sub = d.ens?.subregistry?.address as Address | undefined;
  if (!safe || !sub) throw new Error("run pnpm ens:setup first (Safe + subname registry)");
  const chain = ens.chainName === "sepolia" ? sepolia : mainnet;
  const rpc = cfg.ensRpcUrl ?? ens.publicRpcUrl;
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const es = (k: "address" | "tx", v: string) => `https://${ens.chainName === "sepolia" ? "sepolia." : ""}etherscan.io/${k}/${v}`;
  const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
  const board = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
  let exec = null;
  for (const a of board) if ((await pub.getBalance({ address: a.address })) >= parseEther("0.003")) exec = createWalletClient({ account: a, chain, transport: http(rpc) });
  if (!exec) throw new Error("no board account has Sepolia ETH for gas");
  console.log(`  3) ENS: ${usersName} (first-come user names, RunwayUsers as registrar + resolver)`);
  const parent = (await pub.readContract({ address: ens.ethRegistry as Address, abi: REGISTRY_ABI, functionName: "getState", args: [BigInt(labelhash(root.split(".")[0]!))] })) as { expiry: bigint };
  const parentNode = namehash(usersName);
  const usersArt = artifact("RunwayUsers");
  let u = d.wallet?.users;
  if (!u) {
    // the users registry's address is predicted first, so RunwayUsers can be built with it and then be granted
    // the registrar role in the same initialize() call that deploys the registry
    const salt = BigInt(namehash(`runway-users:${usersName}`));
    const predicted = (await pub.readContract({ address: ens.verifiableFactory as Address, abi: FACTORY_ABI, functionName: "predictProxyAddress", args: [exec.account.address, salt] })) as Address;
    if (dry) console.log(`     [dry-run] would deploy RunwayUsers(registry ${predicted}) and the users UserRegistry`);
    else {
      const tx = await exec.deployContract({ abi: usersArt.abi, bytecode: usersArt.bytecode.object, args: [safe, predicted, parentNode, parent.expiry, agentEvm] });
      const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
      if (r.status !== "success" || !r.contractAddress) throw new Error(`RunwayUsers deploy failed: ${es("tx", tx)}`);
      console.log(`     RunwayUsers ${r.contractAddress}  ${es("address", r.contractAddress)}`);
      const init = encodeFunctionData({ abi: REGISTRY_ABI, functionName: "initialize", args: [[{ account: safe, roleBitmap: ENS_ALL_ROLES }, { account: r.contractAddress, roleBitmap: REGISTRY_ROLES.REGISTRAR }]] });
      const code = await pub.getCode({ address: predicted });
      let registryTx: string | null = null;
      if (!code || code === "0x") {
        registryTx = await exec.writeContract({ address: ens.verifiableFactory as Address, abi: FACTORY_ABI, functionName: "deployProxy", args: [ens.userRegistryImpl as Address, salt, init] });
        const rr = await pub.waitForTransactionReceipt({ hash: registryTx as Hex, timeout: 180_000 });
        if (rr.status !== "success") throw new Error(`users UserRegistry deploy failed: ${es("tx", registryTx)}`);
        console.log(`     users UserRegistry ${predicted} (Safe: all roles; RunwayUsers: registrar only)  ${es("tx", registryTx)}`);
      }
      u = { contract: r.contractAddress, registry: predicted, name: usersName, parentNode, tx, registryTx, safeTx: null, at: now() };
      d = { ...d, wallet: { ...d.wallet, users: u } };
      save();
    }
  } else console.log(`     [skip] RunwayUsers ${u.contract}, registry ${u.registry}`);

  if (u) {
    const calls: SafeCall[] = [];
    const owned = (await pub.readContract({ address: sub, abi: REGISTRY_ABI, functionName: "findOwner", args: ["users"] }).catch(() => ZERO)) as Address;
    if (same(owned, ZERO)) calls.push({ to: sub, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "register", args: ["users", safe, u.registry as Address, u.contract as Address, ENS_ALL_ROLES, parent.expiry] }), label: `register ${usersName} (subregistry users, resolver RunwayUsers)` });
    let parentOk = false;
    try {
      const [p, l] = (await pub.readContract({ address: u.registry as Address, abi: REGISTRY_ABI, functionName: "getParent" })) as [Address, string];
      parentOk = same(p, sub) && l === "users";
    } catch {
      /* not yet */
    }
    if (!parentOk) calls.push({ to: u.registry as Address, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "setParent", args: [sub, "users"] }), label: `users UserRegistry.setParent(${sub}, "users")` });
    if (!calls.length) console.log(`     [skip] ${usersName} already registered`);
    else if (dry) for (const c of calls) console.log(`     [dry-run] Safe call: ${c.label}`);
    else {
      const b = await safeExecBatch({ pub: pub as never, executor: exec as never, safe, signers: board, calls });
      d = { ...d, wallet: { ...d.wallet, users: { ...u, safeTx: b.tx } }, ens: { ...d.ens!, batches: [...d.ens!.batches, { tx: b.tx, safeNonce: b.nonce, calls: b.calls, at: now() }] } };
      save();
      console.log(`     Safe registered ${usersName}  ${es("tx", b.tx)}`);
    }
  }
  console.log("\nCommit packages/config/deployments/*.json and packages/config/artifacts/*.json, then push (runway-web serves /me from them).");
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
