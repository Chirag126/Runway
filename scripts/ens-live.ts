// Phase 18: live.<name> resolves the treasury's live runway through CCIP-Read.
//   pnpm ens:live [--web-url https://runway-web-mdff.onrender.com] [--check] [--dry-run]
//   1. deploy RunwayOffchainResolver on Sepolia: owner = the board Safe (only it can rotate signer/URLs), signer =
//      the address of GATEWAY_SIGNER_PRIVATE_KEY (local .env; the same key is set on runway-web in Render), gateway
//      URL = <web-url>/api/ccip/{sender}/{data}.json. Deployed by a board account (it pays Sepolia gas, owns nothing).
//   2. if the deployed resolver's signer or URLs differ from the config: Safe tx setSigner / setUrls (rotation).
//   3. register live.<name> in the subname registry with that resolver (or point it there): Safe tx.
//   4. resolve live.<name> through the Universal Resolver with CCIP-Read and print the records (the done-when).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig, loadDeployment, saveDeployment } from "@runway/config";
import { ENS_ALL_ROLES, labelhash } from "@runway/core";
import { parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEther, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";
import { REGISTRY_ABI } from "./lib/ens-abi.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";
import { safeExecBatch, type SafeCall } from "./lib/safe.js";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const LIVE_KEYS = ["runway", "runway.stressed", "runway.target", "runway.inputs", "runway.asof", "runway.status", "runway.updated", "url"];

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
  const ens = cfg.constants.ens;
  let d = loadDeployment(cfg.network);
  const root = env.ENS_NAME!;
  const liveName = `live.${root}`;
  const safe = env.SEPOLIA_SAFE as Address | undefined;
  if (!safe || !d.ens?.subregistry) throw new Error("run pnpm ens:setup first (Safe + subname registry)");
  const sub = d.ens.subregistry.address as Address;
  const rpc = cfg.ensRpcUrl ?? ens.publicRpcUrl;
  const chain = ens.chainName === "sepolia" ? sepolia : mainnet;
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const es = (k: "address" | "tx", v: string) => `https://${ens.chainName === "sepolia" ? "sepolia." : ""}etherscan.io/${k}/${v}`;

  console.log(`\nCCIP-Read: ${liveName} on ${ens.chainName} (ENSv2)  board Safe ${safe}`);
  if (!args.check) {
    const gwKey = env.GATEWAY_SIGNER_PRIVATE_KEY;
    if (!gwKey) throw new Error("GATEWAY_SIGNER_PRIVATE_KEY is not in .env (generate one; set the same value on runway-web in Render)");
    const signer = privateKeyToAccount(`0x${gwKey.replace(/^0x/, "")}` as Hex).address;
    const webUrl = String(args["web-url"] ?? "https://runway-web-mdff.onrender.com").replace(/\/+$/, "");
    const urls = [`${webUrl}/api/ccip/{sender}/{data}.json`];
    console.log(`  gateway ${urls[0]}\n  signer  ${signer} (GATEWAY_SIGNER_PRIVATE_KEY)`);

    const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
    const board = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
    let exec = null;
    for (const a of board) if ((await pub.getBalance({ address: a.address })) >= parseEther("0.003")) exec = createWalletClient({ account: a, chain, transport: http(rpc) });
    if (!exec) throw new Error("no board account has Sepolia ETH for gas");
    const art = artifact("RunwayOffchainResolver");

    // ---- 1. the resolver (owner = Safe) ----
    let res = d.ens.offchainResolver;
    if (!res) {
      if (dry) console.log("  [dry-run] would deploy RunwayOffchainResolver(owner Safe)");
      else {
        const tx = await exec.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [safe, signer, urls] });
        const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
        if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy failed: ${es("tx", tx)}`);
        res = { address: r.contractAddress, tx, at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), signer, urls, name: liveName };
        d = { ...d, ens: { ...d.ens!, offchainResolver: res } };
        saveDeployment(d);
        console.log(`  1) RunwayOffchainResolver ${r.contractAddress}  ${es("address", r.contractAddress)}`);
      }
    } else console.log(`  1) [skip] RunwayOffchainResolver ${res.address}`);

    // ---- 2. + 3. Safe batch: rotation if needed, then live.<name> -> resolver ----
    const calls: SafeCall[] = [];
    if (res) {
      const R = res.address as Address;
      const read = <T>(fn: string, a: unknown[] = []) => pub.readContract({ address: R, abi: art.abi, functionName: fn, args: a } as never) as Promise<T>;
      const [onSigner, onUrls, owner] = await Promise.all([read<Address>("signer"), read<string[]>("urls"), read<Address>("owner")]);
      if (!same(owner, safe)) throw new Error(`resolver owner ${owner} is not the Safe ${safe}`);
      if (!same(onSigner, signer)) calls.push({ to: R, data: encodeFunctionData({ abi: art.abi, functionName: "setSigner", args: [signer] }), label: `rotate signer ${onSigner} -> ${signer}` });
      if (JSON.stringify(onUrls) !== JSON.stringify(urls)) calls.push({ to: R, data: encodeFunctionData({ abi: art.abi, functionName: "setUrls", args: [urls] }), label: `gateway URLs -> ${urls[0]}` });

      const owned = (await pub.readContract({ address: sub, abi: REGISTRY_ABI, functionName: "findOwner", args: ["live"] } as never).catch(() => ZERO)) as Address;
      if (same(owned, ZERO)) {
        const parent = (await pub.readContract({ address: ens.ethRegistry as Address, abi: REGISTRY_ABI, functionName: "getState", args: [BigInt(labelhash(root.split(".")[0]!))] } as never)) as { expiry: bigint };
        calls.push({ to: sub, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "register", args: ["live", safe, ZERO, R, ENS_ALL_ROLES, parent.expiry] }), label: `register ${liveName} (owner Safe, resolver ${R})` });
      } else {
        const cur = (await pub.readContract({ address: sub, abi: REGISTRY_ABI, functionName: "getResolver", args: ["live"] } as never)) as Address;
        if (!same(cur, R)) {
          const st = (await pub.readContract({ address: sub, abi: REGISTRY_ABI, functionName: "getState", args: [BigInt(labelhash("live"))] } as never)) as { tokenId: bigint };
          calls.push({ to: sub, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "setResolver", args: [st.tokenId, R] }), label: `${liveName} resolver ${cur} -> ${R}` });
        } else console.log(`  3) [skip] ${liveName} already uses ${R}`);
      }
      if (calls.length) {
        if (dry) for (const c of calls) console.log(`  [dry-run] Safe call: ${c.label}`);
        else {
          const b = await safeExecBatch({ pub: pub as never, executor: exec as never, safe, signers: board, calls });
          d = { ...d, ens: { ...d.ens!, offchainResolver: { ...res, signer, urls }, batches: [...d.ens!.batches, { tx: b.tx, safeNonce: b.nonce, calls: b.calls, at: new Date().toISOString().replace(/\.\d+Z$/, "Z") }] } };
          saveDeployment(d);
        }
      }
    }
  }

  // ---- 4. resolve live.<name> through the Universal Resolver, following CCIP-Read ----
  console.log(`\n  resolving ${liveName} via the Universal Resolver (CCIP-Read)…`);
  let failures = 0;
  for (const key of LIVE_KEYS) {
    try {
      const v = await pub.getEnsText({ name: liveName, key, universalResolverAddress: ens.universalResolverProxy as Address });
      console.log(`    ${key.padEnd(16)} ${v ?? "(empty)"}`);
    } catch (e) {
      failures++;
      console.log(`    ${key.padEnd(16)} ERROR ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }
  if (failures) {
    console.error("\n  live resolution failed: is runway-web deployed with GATEWAY_SIGNER_PRIVATE_KEY and AGENT_HEALTH_URL, and the deployments file pushed?");
    return 1;
  }
  console.log(`\n  ${liveName} resolves live through ${d.ens?.offchainResolver?.urls[0] ?? "the gateway"} (signed, 5-minute expiry)`);
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
