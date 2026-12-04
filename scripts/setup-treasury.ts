// Phase 2 setup: creates (or resumes) the board treasury and the three HCS audit topics.
//   pnpm hedera:setup              do it
//   pnpm hedera:setup --dry-run    show what would happen, send nothing
// Steps are idempotent: IDs are saved to packages/config/deployments/<network>.json after each
// step, and a re-run skips anything already created (after checking it on the mirror node).
import {
  AccountCreateTransaction,
  AccountId,
  Hbar,
  TokenAssociateTransaction,
  TokenId,
  TopicCreateTransaction,
  type PrivateKey,
  type PublicKey,
} from "@hiero-ledger/sdk";
import { ConfigError, loadConfig, loadDeployment, saveDeployment, stableToken, TOPIC_NAMES, type Deployment } from "@runway/config";
import { checkTreasury, isThresholdOf, MirrorClient, type TreasuryExpectation } from "@runway/hedera";
import { createClient, ecdsaPublicKeyFromNode, executeOk, hashscanUrl, parseEcdsaPrivateKey, thresholdKey } from "@runway/hedera/sdk";
import { loadRepoEnv, parseArgs } from "./lib/env.js";

const now = () => new Date().toISOString();

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dryRun = args["dry-run"] === true;
  const threshold = Number(args.threshold ?? 2);
  const initialHbar = Number(args["initial-hbar"] ?? 20);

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
  const hs = (kind: Parameters<typeof hashscanUrl>[1], id: string) => hashscanUrl(net.hedera.hashscanUrl, kind, id);

  console.log(`\nRunway treasury setup — ${cfg.network}${dryRun ? " (dry run)" : ""}`);

  // ---- 1. Board public keys, straight from the mirror node ----
  const boardIds = [env.BOARD1_ID!, env.BOARD2_ID!, env.BOARD3_ID!];
  const boardEvm = [env.BOARD1_EVM!, env.BOARD2_EVM!, env.BOARD3_EVM!];
  const boardPubs: PublicKey[] = [];
  const boardHex: string[] = [];
  for (const [i, id] of boardIds.entries()) {
    const acct = await mirror.getAccount(id);
    if (!acct) throw new Error(`BOARD${i + 1}_ID ${id} not found on the mirror node`);
    const node = (await mirror.getAccountKey(id))!;
    boardPubs.push(ecdsaPublicKeyFromNode(node, `BOARD${i + 1}_ID ${id}`));
    if (node.type === "ecdsa_secp256k1") boardHex.push(node.hex);
    if (acct.evm_address?.toLowerCase() !== boardEvm[i]!.toLowerCase()) {
      throw new Error(`BOARD${i + 1}_EVM does not match the EVM alias of ${id} (${acct.evm_address}); board members must use the same key on Hedera and Ethereum`);
    }
    console.log(`  board ${i + 1}: ${id}  ECDSA key OK, EVM alias matches`);
  }
  const treasuryKey = thresholdKey(boardPubs, threshold);
  console.log(`  treasury key: ${threshold}-of-${boardPubs.length} threshold over the board keys`);

  // ---- 2. Agent public key (submit key for the topics) ----
  const agentNode = await mirror.getAccountKey(env.AGENT_ID!);
  const agentPub = ecdsaPublicKeyFromNode(agentNode, `AGENT_ID ${env.AGENT_ID}`);
  console.log(`  agent: ${env.AGENT_ID}  ECDSA key OK (topic submit key)`);

  // ---- 3. Board signers available locally (need `threshold` of them) ----
  const signers: PrivateKey[] = [];
  for (const [i, name] of (["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"] as const).entries()) {
    const raw = env[name];
    if (!raw) continue;
    const pk = parseEcdsaPrivateKey(raw);
    if (pk.publicKey.toStringRaw().toLowerCase() !== boardHex[i]) {
      throw new Error(`${name} does not belong to BOARD${i + 1}_ID ${boardIds[i]}`);
    }
    if (signers.length < threshold) signers.push(pk);
  }

  console.log(`  board signers in .env: ${signers.length} of ${threshold} needed`);

  const needSigners = (step: string) => {
    if (signers.length >= threshold) return;
    const expected = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"];
    const found = expected.filter((n) => env[n]);
    const lookalikes = Object.keys(process.env).filter(
      (k) => /board/i.test(k) && /(key|priv|secret)/i.test(k) && !expected.includes(k) && (process.env[k] ?? "").trim() !== "",
    );
    const lines = [
      `${step} needs ${threshold} board signatures; found ${found.length}.`,
      `  expected names (exactly): ${expected.join(", ")}`,
      `  set and non-empty: ${found.length ? found.join(", ") : "none"}`,
    ];
    if (lookalikes.length) lines.push(`  similar names in your .env (rename them): ${lookalikes.join(", ")}`);
    lines.push("  Re-run afterwards: completed steps are skipped.");
    throw new Error(lines.join("\n"));
  };

  let d: Deployment = loadDeployment(cfg.network);
  // Fail before spending anything if later steps will need board signatures we don't have.
  const needsBoard = !d.usdcAssociation || TOPIC_NAMES.some((n) => !d.topics?.[n]);
  if (!dryRun && needsBoard) needSigners("Treasury setup");
  const save = (next: Deployment) => {
    d = next;
    if (!dryRun) saveDeployment(d);
  };

  const operatorKey = parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!);
  const client = createClient(cfg.network, env.OPERATOR_ID!, operatorKey);
  try {
    // ---- 4. Treasury account ----
    if (d.treasury) {
      const k = await mirror.getAccountKey(d.treasury.id);
      const m = isThresholdOf(k, threshold, boardHex);
      if (!m.ok) throw new Error(`existing treasury ${d.treasury.id} key does not match the board (${m.reason}). Not creating another; fix deployments/${cfg.network}.json first.`);
      console.log(`\n[skip] treasury exists: ${d.treasury.id}  ${hs("account", d.treasury.id)}`);
    } else if (dryRun) {
      console.log(`\n[dry-run] would create treasury: ${threshold}-of-3 key, ${initialHbar} HBAR from operator ${env.OPERATOR_ID}`);
    } else {
      const tx = new AccountCreateTransaction()
        .setKeyWithoutAlias(treasuryKey)
        .setInitialBalance(new Hbar(initialHbar))
        .setAccountMemo(`runway treasury (${cfg.network})`)
        .setMaxAutomaticTokenAssociations(0);
      const r = await executeOk(tx, client, "create treasury");
      const id = r.receipt.accountId!.toString();
      save({ ...d, treasury: { id, tx: r.txId, at: now(), threshold, members: boardIds } });
      console.log(`\n[done] treasury created: ${id}  ${hs("account", id)}`);
    }


    // ---- 5. USDC association (treasury key signs: 2 board keys) ----
    const usdc = net.tokens.usdc.id;
    if (d.usdcAssociation || (d.treasury && (await mirror.isTokenAssociated(d.treasury.id, usdc)).associated)) {
      console.log(`[skip] treasury already associated with USDC ${usdc}`);
    } else if (dryRun || !d.treasury) {
      console.log(`[dry-run] would associate USDC ${usdc} (signed by ${threshold} board keys; have ${signers.length})`);
    } else {
      needSigners("USDC association");
      const tx = new TokenAssociateTransaction().setAccountId(AccountId.fromString(d.treasury.id)).setTokenIds([TokenId.fromString(usdc)]).freezeWith(client);
      for (const s of signers) await tx.sign(s);
      const r = await executeOk(tx, client, "associate USDC");
      save({ ...d, usdcAssociation: { tokenId: usdc, tx: r.txId, at: now() } });
      console.log(`[done] USDC ${usdc} associated  ${hs("transaction", r.txId)}`);
    }

    // ---- 6. HCS topics: agent submit key, board 2-of-3 admin key ----
    for (const name of TOPIC_NAMES) {
      const existing = d.topics?.[name];
      if (existing) {
        console.log(`[skip] topic runway.${name} exists: ${existing.id}`);
        continue;
      }
      if (dryRun) {
        console.log(`[dry-run] would create topic runway.${name}: submit key = agent, admin key = board ${threshold}-of-3`);
        continue;
      }
      needSigners(`topic runway.${name}`);
      const tx = new TopicCreateTransaction()
        .setTopicMemo(`runway.${name} (${cfg.network})`)
        .setSubmitKey(agentPub)
        .setAdminKey(treasuryKey)
        .freezeWith(client);
      for (const s of signers) await tx.sign(s);
      const r = await executeOk(tx, client, `create topic ${name}`);
      const id = r.receipt.topicId!.toString();
      save({ ...d, topics: { ...d.topics, [name]: { id, tx: r.txId, at: now() } } });
      console.log(`[done] topic runway.${name}: ${id}  ${hs("topic", id)}`);
    }
  } finally {
    client.close();
  }

  if (dryRun || !d.treasury) return 0;

  // ---- 7. Check everything on the mirror node (waits for it to catch up) ----
  const exp: TreasuryExpectation = {
    treasuryId: d.treasury.id,
    threshold,
    boardIds,
    usdcTokenId: stableToken(cfg, d).id,
    agentId: env.AGENT_ID!,
    topics: Object.fromEntries(TOPIC_NAMES.map((n) => [n, d.topics?.[n]?.id])),
  };
  console.log("\nChecking on the mirror node…");
  let checks = await checkTreasury(mirror, exp);
  for (let i = 0; i < 10 && checks.some((c) => c.status === "fail"); i++) {
    await new Promise((r) => setTimeout(r, 3000));
    checks = await checkTreasury(mirror, exp);
  }
  for (const c of checks) console.log(`  [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`);
  console.log(`\nSaved: packages/config/deployments/${cfg.network}.json  (commit it)`);
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
