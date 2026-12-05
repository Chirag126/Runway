// Runway Protect example client: an external agent heartbeats its OWN RunwayPlan with @runway/protect.
// The plan was deployed from runway-web /me with "Plan agent" = this agent's address. While this runs, the plan's
// fallback stays disarmed; stop it (Ctrl+C) and after the plan's heartbeat timeout the fallback arms on its own.
// Runway never signs for this plan: its agent only reads it and writes the status to <you>.users.<root>.
//   CLIENT_AGENT_PRIVATE_KEY in .env (the client's own key; local only, never on Render)
//   pnpm protect:example --plan 0x…            heartbeat loop
//   pnpm protect:example --plan 0x… --status   one status line
import { protect, statusLine } from "@runway/protect";
import { loadConfig } from "@runway/config";
import { loadRepoEnv, parseArgs } from "./lib/env.js";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  loadRepoEnv();
  const cfg = loadConfig("scripts");
  const plan = String(args.plan ?? "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(plan)) {
    console.error("usage: pnpm protect:example --plan 0x<plan address> [--status]");
    return 2;
  }
  const key = (cfg.env as Record<string, string | undefined>).CLIENT_AGENT_PRIVATE_KEY;
  const p = protect({ rpcUrl: cfg.constants.hedera.jsonRpcUrl, plan: plan as `0x${string}`, agentKey: key, chainId: cfg.constants.hedera.chainId });
  if (args.status) {
    console.log(statusLine(await p.status(), Math.floor(Date.now() / 1000)));
    return 0;
  }
  if (!key) {
    console.error("CLIENT_AGENT_PRIVATE_KEY is not in .env (the client's own agent key)");
    return 2;
  }
  console.log(`Runway Protect example client: agent ${p.address} heartbeating plan ${plan} (Ctrl+C to stop and let the fallback arm)`);
  const stop = p.run({ log: (l) => console.log(`${new Date().toISOString()}  ${l}`) });
  process.on("SIGINT", () => {
    stop();
    console.log("stopped: the plan's fallback arms after its heartbeat timeout");
    process.exit(0);
  });
  return await new Promise<number>(() => {});
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
