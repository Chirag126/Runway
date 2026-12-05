// runway-agent: stateless loop + /health. Render free web service; an external pinger keeps it awake.
//   AGENT_TICK_SEC (default 60)            seconds between ticks
//   AGENT_DECISION_SEC (default 3600)      one validated decision per period (read in io.ts)
//   AGENT_STARTUP_GRACE_SEC (default 15)   wait before the first rebuild so the mirror has caught up with
//                                          messages a previous instance wrote just before it stopped
import { createServer } from "node:http";
import { guardPrice } from "./engine/price.js";
import { createRuntime } from "./io.js";
import { personalJson, personalPlan } from "./wallet/personal.js";
import { Agent } from "./tick.js";

const log = (s: string) => console.log(`[${new Date().toISOString()}] ${s}`);
const startedAt = new Date().toISOString();
const tickSec = Math.max(15, Number(process.env.AGENT_TICK_SEC ?? 60));
const graceSec = Math.max(0, Number(process.env.AGENT_STARTUP_GRACE_SEC ?? 15));

let agent: Agent | null = null;
let mode = "starting";
let bootError: string | null = null;
let llm = "unknown";

function decisionView() {
  const r = agent?.lastDecision;
  if (!r) return null;
  const d = r.decision;
  const v = d.view;
  const str = (x: bigint | null) => (x === null ? null : x.toString());
  return {
    key: r.key,
    at: new Date(r.at * 1000).toISOString(),
    logged: r.logged,
    status: d.status,
    action: d.chosen.action,
    amountUsd6: d.chosen.amountUsd6.toString(),
    source: d.chosen.source,
    note: d.chosen.note,
    llm: d.llm,
    llmError: d.llmError ?? null,
    considered: d.considered.map((c) => ({ source: c.source, action: c.action, amountUsd6: c.amountUsd6.toString(), rejected: c.codes })),
    price: d.price.ok ? { ok: true, priceE8: d.price.priceE8.toString(), ageSec: d.price.ageSec, pool: str(d.price.poolPriceE8) } : { ok: false, code: d.price.code, detail: d.price.detail },
    runway: {
      milliMonths: str(v.runwayMilliMonths),
      stressedMilliMonths: str(v.stressedRunwayMilliMonths),
      targetMilliMonths: v.targetMilliMonths.toString(),
      burnUsd6: v.burnUsd6.toString(),
      burnSource: v.burnSource,
      observedBurnUsd6: str(v.observedBurnUsd6),
      protectedUsd6: v.protectedUsd6.toString(),
      shortfallUsd6: v.shortfallUsd6.toString(),
      valueUsd6: str(v.valueUsd6),
    },
  };
}

function health() {
  const last = agent?.last ?? null;
  const d = last?.decision;
  return {
    status: "ok",
    service: "runway-agent",
    mode,
    bootError,
    startedAt,
    commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    tickSec,
    llm,
    lastTick: last
      ? {
          at: new Date(last.at * 1000).toISOString(),
          ok: !last.error,
          error: last.error ?? null,
          heartbeat: d?.send ? "sent" : d && "alreadySent" in d && d.alreadySent ? "already-sent-this-bucket" : "withheld",
          reasons: d && !d.send ? d.reasons : [],
          status: last.status,
          actions: last.actions,
        }
      : null,
    decision: decisionView(),
    execution: agent?.lastExec
      ? {
          decision: agent.lastExec.decisionKey,
          path: agent.lastExec.route.path,
          ...(agent.lastExec.route.path === "refused" ? { reason: agent.lastExec.route.reason } : { amountTinybar: agent.lastExec.route.amountTinybar.toString() }),
          ...(agent.lastExec.route.path === "schedule" ? { why: agent.lastExec.route.why } : {}),
          result: agent.lastExec.result,
        }
      : null,
    logKeys: agent?.state.done.size ?? 0,
  };
}

/**
 * POST /plan {account: "0.0.x", protectTinybar: "<n>", custom?: {...}, demo?: true} -> a personal crash-protection plan for that
 * wallet: AI + grid candidates (or the user's own), compiled against the board's ENS policy template and
 * stress-tested on the user's amount. Read-only: nothing is signed or sent here; the user deploys it from the web app.
 */
async function personalPlanRoute(body: string): Promise<{ status: number; json: unknown }> {
  if (!rt || !rt.ports.decisions) return { status: 503, json: { error: "agent not ready" } };
  let req: { account?: unknown; protectTinybar?: unknown; custom?: unknown; demo?: unknown };
  try {
    req = JSON.parse(body);
  } catch {
    return { status: 400, json: { error: "expected JSON" } };
  }
  if (typeof req.account !== "string" || !/^0\.0\.\d+$/.test(req.account)) return { status: 400, json: { error: "account must be a Hedera account id like 0.0.1234" } };
  if (typeof req.protectTinybar !== "string" || !/^[1-9]\d{0,15}$/.test(req.protectTinybar)) return { status: 400, json: { error: "protectTinybar must be a positive integer string" } };
  const pol = await rt.readPolicy();
  if (!pol.ok) return { status: 503, json: { error: `ENS policy does not verify: ${pol.errors[0]}` } };
  const t = await rt.ports.decisions.observeTreasury();
  const nowSec = Math.floor(Date.now() / 1000);
  const price = guardPrice(t.feed, t.pool, [], t.guard, nowSec);
  if (!price.ok) return { status: 503, json: { error: `no usable price: ${price.code}` } };
  if (!t.pool) return { status: 503, json: { error: "no pool: the slippage model needs the WHBAR/stable pool" } };
  const r = await personalPlan({
    network: rt.network,
    account: req.account,
    protectTinybar: BigInt(req.protectTinybar),
    policy: pol.policy,
    policyHash: pol.hash as `0x${string}`,
    p0: price.priceE8,
    poolK: t.pool.reserveTinybar * t.pool.reserveUsd6,
    oracle: { maxAgeSec: t.guard.maxAgeSec, maxMoveBps: t.guard.maxMoveBps, recoveryReads: t.guard.recoveryReads, dexBandBps: t.guard.dexBandBps },
    version: 1,
    nowSec,
    ...(req.custom !== undefined ? { custom: req.custom } : {}),
    ...(req.demo === true ? { demo: true } : {}),
    llm: req.custom !== undefined || req.demo === true ? null : rt.llmJson,
  });
  return { status: r.plan ? 200 : 422, json: { priceE8: price.priceE8.toString(), ...personalJson(r) } };
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" };
const server = createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  if (req.url === "/plan" && req.method === "POST") {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString("utf8");
      if (body.length > 16_384) req.destroy();
    });
    req.on("end", () => {
      personalPlanRoute(body).then(
        (r) => {
          res.writeHead(r.status, { "content-type": "application/json", ...CORS });
          res.end(JSON.stringify(r.json));
        },
        (e: unknown) => {
          res.writeHead(500, { "content-type": "application/json", ...CORS });
          res.end(JSON.stringify({ error: e instanceof Error ? e.message.split("\n")[0] : String(e) }));
        },
      );
    });
    return;
  }
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(health()));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});
server.listen(Number(process.env.PORT ?? 8080), () => log(`health on :${process.env.PORT ?? 8080}/health`));

let timer: NodeJS.Timeout | null = null;
let rt: ReturnType<typeof createRuntime> | null = null;

async function boot() {
  try {
    rt = createRuntime(log);
  } catch (e) {
    bootError = e instanceof Error ? e.message.split("\n")[0]! : String(e);
    mode = "config-error";
    log(`config error: ${bootError}`);
    return; // stay up so /health explains the problem
  }
  mode = rt.mode;
  llm = rt.llm;
  log(`runway-agent ${rt.mode} for ${rt.ensName} on Hedera ${rt.network}; llm ${rt.llm}; first rebuild in ${graceSec}s`);
  await new Promise((r) => setTimeout(r, graceSec * 1000));
  agent = new Agent(rt.ports);
  try {
    await agent.start();
  } catch (e) {
    log(`rebuild failed (will retry each tick): ${e instanceof Error ? e.message : String(e)}`);
  }
  const loop = async () => {
    const r = await agent!.tick();
    if (r) log(`tick: ${r.error ? `ERROR ${r.error}` : r.status}`);
  };
  await loop();
  timer = setInterval(loop, tickSec * 1000);
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    log(`${sig}: stopping`);
    if (timer) clearInterval(timer);
    rt?.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

void boot();
