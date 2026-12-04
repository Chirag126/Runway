// Phase 10: identity on the treasury's ENS name (Sepolia ENSv2), written by the board Safe.
//   pnpm ens:identity                     sign consents if needed, write records (one Safe tx), verify everything
//   pnpm ens:identity --dry-run           show what would change; sends nothing
//   pnpm ens:identity --verify-only       read + verify only (what the agent does before acting)
//   --consent-days 180                    consent lifetime (ENSIP-28 allows at most two years; shorter is better)
//   --web-url https://...                 also publish agent-endpoint[web] (Phase 11 deploys the web app)
//   --no-hcs                              skip logging the simulated signer-mismatch to the HCS governance topic
// Records (ENSIP-24 data on runwayagent.eth): accounts[296] (the 3 board accounts on Hedera testnet), one proof
// per account (EIP-712 Consent signed by that board key, locally), accounts-chains, payment-preference (ENSIP-31:
// USDC and HBAR on chain 296, ERC-7930). Text on agent.<name> (ENSIP-26): agent-context, agent-endpoint[web].
import { TopicId, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, saveDeployment, type Deployment } from "@runway/config";
import { dnsEncode, namehash, REPORT_KEYS } from "@runway/core";
import {
  ACCOUNTS_CHAINS_KEY,
  accountsKey,
  agentContextMarkdown,
  AGENT_CONTEXT_KEY,
  agentEndpointKey,
  consentTypedData,
  decodeListing,
  encodeChains,
  encodeListing,
  encodePaymentPreference,
  encodeProof,
  evmAddressOfPublicKey,
  HEDERA_CHAIN_ID,
  parsePaymentPreference,
  PAYMENT_PREFERENCE_KEY,
  proofKey,
  signerMatch,
  toPaymentEntries,
  verifyConsents,
  type Hex,
} from "@runway/ens";
import { ensReader, readBoardBinding, viemConsentChecks } from "@runway/ens/client";
import { encodeEnvelope, MirrorClient, type KeyNode } from "@runway/hedera";
import { createClient, executeOk, hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { RESOLVER_ABI } from "./lib/ens-abi.js";
import { loadRepoEnv, parseArgs } from "./lib/env.js";
import { SAFE_ABI, safeExecBatch } from "./lib/safe.js";

const now = () => new Date().toISOString();
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dry = !!args["dry-run"];
  const verifyOnly = !!args["verify-only"];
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
  if (ens.chainName !== "sepolia") throw new Error("Phase 10 identity runs on Sepolia ENSv2");
  if (!env.SEPOLIA_SAFE || !env.AGENT_PRIVATE_KEY) throw new Error("SEPOLIA_SAFE and AGENT_PRIVATE_KEY are required");
  let d: Deployment = loadDeployment(cfg.network);
  if (!d.treasury || !d.ens?.resolver) throw new Error("run pnpm ens:setup (Phase 9) first");
  const treasury = d.treasury;
  const root = env.ENS_NAME!;
  const agentName = `agent.${root}`;
  const safe = env.SEPOLIA_SAFE as Address;
  const resolver = d.ens.resolver.address as Address;
  const nameChainId = BigInt(ens.chainId);
  const accountChainId = HEDERA_CHAIN_ID[cfg.network];
  const mirror = new MirrorClient(cfg.constants.hedera.mirrorUrl);
  const reader = ensReader({ rpcUrl: cfg.ensRpcUrl!, universalResolver: ens.universalResolverProxy as Address });
  const pub = createPublicClient({ chain: sepolia, transport: http(cfg.ensRpcUrl!, { timeout: 60_000 }) });
  const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const hs = (k: "transaction", id: string) => hashscanUrl(cfg.constants.hedera.hashscanUrl, k, id);

  console.log(`\nENS identity — ${root} (Sepolia ENSv2)  account chain ${accountChainId} (Hedera ${cfg.network})${dry ? "  [DRY RUN]" : verifyOnly ? "  [VERIFY ONLY]" : ""}`);

  // ---------------------------------------------------------------- 1. policy (read + hash verify)
  const pol = await reader.readPolicy(root);
  if (!pol.ok) throw new Error(`policy on ${root} does not verify: ${pol.errors.join("; ")}`);
  console.log(`  1) policy VERIFIED: version ${pol.policy.version}, hash ${pol.hash}`);

  // ---------------------------------------------------------------- 2. who the board is (treasury threshold key)
  const treasuryKey = await mirror.getAccountKey(d.treasury.id);
  if (treasuryKey?.type !== "threshold") throw new Error(`treasury ${d.treasury.id} has no threshold key`);
  const members = treasuryKey.keys.map((k) => (k.type === "ecdsa_secp256k1" ? evmAddressOfPublicKey(k.hex) : null));
  if (members.some((m) => !m)) throw new Error("treasury key has a non-ECDSA member");
  const safeThreshold = Number(await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold" }));
  console.log(`  2) treasury ${d.treasury.id} key: ${treasuryKey.threshold}-of-${members.length} [${members.join(", ")}]; board Safe threshold ${safeThreshold}`);

  if (!verifyOnly) {
    // ---------------------------------------------------------------- 3. desired records
    const boardKeys = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
    const signers = members.map((m) => boardKeys.find((b) => same(b.address, m)));
    if (signers.some((s) => !s)) throw new Error(`every treasury key member must have its BOARDn_PRIVATE_KEY in .env to sign its own consent (members ${members.join(", ")})`);
    const listing = members.map((m) => m!.toLowerCase() as Hex);
    const days = BigInt(Number(args["consent-days"] ?? 180));
    if (days < 1n || days > 730n) throw new Error("--consent-days must be 1..730 (ENSIP-28: at most two years)");

    const curListing = await reader.data(root, accountsKey(accountChainId));
    const curProofs: Record<string, string> = {};
    for (const a of listing) curProofs[a] = await reader.data(root, proofKey(accountChainId, a));
    const checks = viemConsentChecks(cfg.constants.hedera.jsonRpcUrl);
    const curOk = same(curListing, encodeListing(listing))
      ? await verifyConsents({ nameChainId, node: namehash(root) as Hex, accountChainId, listing: curListing, proofs: curProofs, nowSec, checks })
      : [];
    const keep = (a: string) => {
      const r = curOk.find((x) => same(x.account, a));
      return !!r?.ok && (r.expiresAt ?? 0n) - nowSec > 30n * 86_400n; // re-sign within 30 days of expiry
    };

    const writes: { data: Hex; label: string }[] = [];
    const setData = (name: string, key: string, value: Hex, label: string) =>
      writes.push({ data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dnsEncode(name), key, value] }), label });
    const setText = (name: string, key: string, value: string, label: string) =>
      writes.push({ data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(name), key, value] }), label });

    if (!same(curListing, encodeListing(listing))) setData(root, accountsKey(accountChainId), encodeListing(listing), `${accountsKey(accountChainId)} = ${listing.length} board accounts`);
    let consentsExpireAt = 0n;
    for (let i = 0; i < listing.length; i++) {
      const a = listing[i]!;
      if (keep(a)) {
        consentsExpireAt = consentsExpireAt === 0n ? curOk.find((x) => same(x.account, a))!.expiresAt! : consentsExpireAt;
        continue;
      }
      const expiresAt = nowSec + days * 86_400n;
      consentsExpireAt = expiresAt;
      const sig = await signers[i]!.signTypedData(consentTypedData(nameChainId, { node: namehash(root) as Hex, accountChainId, account: a, expiresAt }));
      setData(root, proofKey(accountChainId, a), encodeProof(expiresAt, sig), `consent by board member ${i + 1} (${a.slice(0, 10)}...) expires ${new Date(Number(expiresAt) * 1000).toISOString().slice(0, 10)}`);
    }
    const chains = encodeChains([accountChainId]);
    if (!same(await reader.data(root, ACCOUNTS_CHAINS_KEY), chains)) setData(root, ACCOUNTS_CHAINS_KEY, chains, `${ACCOUNTS_CHAINS_KEY} = [${accountChainId}]`);
    const usdcEvm = hederaIdToEvmAddress(cfg.constants.tokens.usdc.id);
    const pref = encodePaymentPreference([
      { chainId: accountChainId, token: usdcEvm.toLowerCase() as Hex },
      { chainId: accountChainId, token: null },
    ]);
    if (!same(await reader.data(root, PAYMENT_PREFERENCE_KEY), pref)) setData(root, PAYMENT_PREFERENCE_KEY, pref, `${PAYMENT_PREFERENCE_KEY} = USDC ${cfg.constants.tokens.usdc.id} then native HBAR on chain ${accountChainId}`);
    const ctx = agentContextMarkdown({
      name: root,
      agentName,
      hederaNetwork: cfg.network,
      hederaChainId: accountChainId,
      treasuryId: d.treasury.id,
      agentId: env.AGENT_ID!,
      reportKeys: REPORT_KEYS,
      planContract: d.plans?.items?.at(-1)?.id ?? null,
    });
    if ((await reader.text(agentName, AGENT_CONTEXT_KEY)) !== ctx) setText(agentName, AGENT_CONTEXT_KEY, ctx, `${agentName} ${AGENT_CONTEXT_KEY} (${ctx.length} chars)`);
    const webUrl = typeof args["web-url"] === "string" ? args["web-url"] : undefined;
    if (webUrl) {
      if (!/^https:\/\/[^\s]+$/.test(webUrl)) throw new Error("--web-url must be an https URL");
      if ((await reader.text(agentName, agentEndpointKey("web"))) !== webUrl) setText(agentName, agentEndpointKey("web"), webUrl, `${agentName} ${agentEndpointKey("web")} = ${webUrl}`);
    }

    console.log(`  3) ${writes.length} record write(s) needed`);
    for (const w of writes) console.log(`       - ${w.label}`);
    let batchTx: string | null = d.ens.identity?.batchTx ?? null;
    if (writes.length && !dry) {
      const board = boardKeys;
      const executor = await (async () => {
        for (const a of [...board, acct(env.OPERATOR_PRIVATE_KEY!)]) {
          if ((await pub.getBalance({ address: a.address })) >= parseEther("0.005")) {
            return createWalletClient({ account: a, chain: sepolia, transport: http(cfg.ensRpcUrl!, { timeout: 60_000 }) });
          }
        }
        throw new Error("no local account has 0.005 Sepolia ETH for gas");
      })();
      console.log("  4) board Safe transaction (records only; consents were signed above by each member's own key)");
      const b = await safeExecBatch({
        pub: pub as never,
        executor: executor as never,
        safe,
        signers: board,
        calls: [{ to: resolver, data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "multicall", args: [writes.map((w) => w.data)] }), label: `resolver.multicall: ${writes.length} writes` }],
      });
      batchTx = b.tx;
      d = { ...d, ens: { ...d.ens!, batches: [...(d.ens!.batches ?? []), { tx: b.tx, safeNonce: b.nonce, calls: b.calls, at: now() }] } };
      saveDeployment(d);
    } else if (!writes.length) console.log("  4) [skip] identity records already current");
    if (dry) return 0;
    d = { ...d, ens: { ...d.ens!, identity: { ...(d.ens!.identity ?? { mismatchHcs: null }), accountChainId: Number(accountChainId), consentsExpireAt: Number(consentsExpireAt), batchTx, bindingVerifiedAt: d.ens!.identity?.bindingVerifiedAt ?? now() } } };
  }

  // ---------------------------------------------------------------- 5. the agent's pre-flight: consents + signer match
  const checks = viemConsentChecks(cfg.constants.hedera.jsonRpcUrl);
  const binding = await readBoardBinding({ reader, name: root, nameChainId, accountChainId, checks, mirror, treasuryId: treasury.id, expectedThreshold: safeThreshold });
  console.log(`  5) ENSIP-28 consents on ${root} (${accountsKey(accountChainId)}): ${binding.listing.length} listed`);
  for (const r of binding.results) console.log(`       ${r.ok ? "VERIFIED" : "FAILED  "} ${r.account} ${r.ok ? `(${r.method}, expires ${new Date(Number(r.expiresAt) * 1000).toISOString().slice(0, 10)})` : r.failure}`);
  if (binding.results.some((r) => r.failure === "ERC1271_REJECTED")) console.log("       note: the Hedera relay reported code at a board account; ENSIP-28 then requires ERC-1271, which EOAs cannot answer");
  console.log(`     signer match vs treasury key: ${binding.match.code.toUpperCase()} - ${binding.match.reason}`);
  if (!binding.match.ok || binding.verified.length !== 3) {
    console.error("  BOARD BINDING FAILED: the agent refuses to act (signer-mismatch)");
    return 1;
  }

  // ---------------------------------------------------------------- 6. mismatch: refuse + log (labelled simulation)
  // Simulated rotation: the treasury key now contains a key that never consented. The real check must refuse.
  const op = acct(env.OPERATOR_PRIVATE_KEY!);
  const opPub = parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!).publicKey.toStringRaw();
  const rotated: KeyNode = { type: "threshold", threshold: treasuryKey.threshold, keys: [...treasuryKey.keys.slice(0, -1), { type: "ecdsa_secp256k1", hex: opPub }] };
  const sim = signerMatch({ consented: binding.verified, treasuryKey: rotated, expectedThreshold: safeThreshold });
  console.log(`  6) SIMULATED key rotation (last member -> operator ${op.address.slice(0, 10)}...): ${sim.code.toUpperCase()} - ${sim.reason}`);
  if (sim.ok) throw new Error("signer match did not refuse a rotated key");
  console.log("     agent decision: REFUSE (no plan proposals, no execution) until the board re-signs consents");
  let mismatchHcs = d.ens!.identity?.mismatchHcs ?? null;
  const topic = d.topics?.governance?.id;
  if (!args["no-hcs"] && topic && !mismatchHcs && !verifyOnly) {
    const ts = now();
    const msg = encodeEnvelope({
      schema: "runway.hcs/1",
      network: cfg.network,
      topic: "governance",
      type: "signer-mismatch",
      id: `signer-mismatch-sim-${ts.replace(/[^0-9]/g, "").slice(0, 14)}`,
      ts,
      agent: env.AGENT_ID!,
      policyHash: pol.hash,
      planHash: null,
      payload: { simulated: true, ensName: root, reason: sim.reason, missing: sim.missing, extra: sim.extra, decision: "refuse" },
    });
    const client = createClient(cfg.network, env.AGENT_ID!, parseEcdsaPrivateKey(env.AGENT_PRIVATE_KEY));
    try {
      const r = await executeOk(new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topic)).setMessage(msg), client, "HCS signer-mismatch");
      const seq = Number(r.receipt.topicSequenceNumber?.toString() ?? 0);
      mismatchHcs = { topic, sequence: seq, tx: r.txId };
      console.log(`     logged to HCS governance ${topic} #${seq} (payload.simulated = true)  ${hs("transaction", r.txId)}`);
    } finally {
      client.close();
    }
  } else if (mismatchHcs) console.log(`     [skip] already logged: HCS ${mismatchHcs.topic} #${mismatchHcs.sequence}`);

  // ---------------------------------------------------------------- 7. identity records resolve publicly
  const ctxRead = await reader.text(agentName, AGENT_CONTEXT_KEY);
  const web = await reader.text(agentName, agentEndpointKey("web"));
  const prefRaw = await reader.data(root, PAYMENT_PREFERENCE_KEY);
  const pref = parsePaymentPreference(prefRaw);
  const agentAddr = await reader.client.getEnsAddress({ name: agentName, universalResolverAddress: ens.universalResolverProxy as Address });
  console.log(`  7) ${agentName}: addr ${agentAddr}; ${AGENT_CONTEXT_KEY} ${ctxRead ? `${ctxRead.length} chars ("${ctxRead.split("\n")[0]}")` : "MISSING"}; ${agentEndpointKey("web")} ${web || "(not set yet: Phase 11)"}`);
  console.log(`     ${root} ${PAYMENT_PREFERENCE_KEY}: ${pref === null ? "MALFORMED" : toPaymentEntries(pref).map((e) => `chain ${e.chainId} ${e.token ? `token ${e.token}` : "native"}`).join(", ") || "none"}`);
  const listingOk = decodeListing(await reader.data(root, accountsKey(accountChainId))).length === 3;
  if (!ctxRead || pref === null || !pref.length || !listingOk) {
    console.error("  identity records incomplete (resolution may lag a block): run  pnpm ens:identity --verify-only  again");
    return 1;
  }
  if (!verifyOnly) {
    d = { ...d, ens: { ...d.ens!, identity: { ...d.ens!.identity!, bindingVerifiedAt: now(), mismatchHcs } } };
    saveDeployment(d);
  }
  console.log(`\n  PASSED: 3 consents verify and match the ${treasuryKey.threshold}-of-${members.length} treasury key; a mismatch refuses${mismatchHcs ? " and is logged" : ""}; identity records resolve.`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
