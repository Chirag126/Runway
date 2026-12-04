// pnpm data:buy — run the agent's data-purchase step once, locally, against the example seller (Phase 15 evidence).
// Same code path as the agent loop (VOI gate, ENS data budget, x402 payment via Blocky402, isolated extraction,
// HCS purchase-receipt or purchase-skipped, ENS buy.* demand board), with the agent key from the local .env.
// Keys use a one-minute bucket, so running it twice a minute apart shows one purchase and then one skip (the
// signal is still fresh). The Render agent buys only when DATA_SELLER_URL is set there, so the two never collide.
//   pnpm seller              (in another terminal)
//   pnpm data:buy [--url http://localhost:4021/v1/hbar-volatility]
import { fileURLToPath } from "node:url";
import { loadDotEnv } from "@runway/config";
import { createRuntime } from "./io.js";
import { Agent } from "./tick.js";

loadDotEnv(fileURLToPath(new URL("../../../.env", import.meta.url)));
const i = process.argv.indexOf("--url");
process.env.DATA_SELLER_URL = i > 0 ? process.argv[i + 1] : (process.env.DATA_SELLER_URL ?? "http://localhost:4021/v1/hbar-volatility");

const rt = createRuntime((s) => console.log(s));
try {
  if (rt.mode !== "active") throw new Error("AGENT_PRIVATE_KEY is needed locally to pay");
  if (!rt.ports.data || !rt.ports.decisions) throw new Error("no data seller or treasury configured");
  const agent = new Agent(rt.ports);
  await agent.start();
  const obs = await rt.ports.observe();
  if (!obs.policy.ok) throw new Error(`ENS policy does not verify: ${obs.policy.reason}`);
  const t = await rt.ports.decisions.observeTreasury();
  const actions: string[] = [];
  await agent.purchaseStep(obs, t, Math.floor(obs.nowSec / 60), actions);
  for (const a of actions) console.log(`  ${a}`);
  console.log(`\nresult: ${agent.lastPurchase?.result ?? "nothing to do this minute (already handled)"}`);
  const tx = /tx (\d+\.\d+\.\d+@\d+\.\d+)/.exec(agent.lastPurchase?.result ?? "")?.[1];
  if (tx) console.log(`HashScan: https://hashscan.io/${rt.network}/transaction/${tx}`);
} finally {
  rt.close();
}
