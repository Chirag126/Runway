// runway-example-seller: x402-paid data on Hedera (exact scheme, HBAR), settled by the network's facilitator
// (Blocky402 on testnet, from packages/config). Hosts two independent seller agents that compete for Runway's
// volatility purchases, each with its own payee, price and method:
//   seller A  GET /v1/hbar-volatility    7 daily samples          SELLER_ID,   SELLER_PRICE_TINYBAR (default 0.1 HBAR)
//             GET /v1/hbar-news          live news (GDELT), numbers only    SELLER_NEWS_PRICE_TINYBAR (default 0.05 HBAR)
//   seller B  GET /b/v1/hbar-volatility  14 daily samples, cheaper SELLER_B_ID, SELLER_B_PRICE_TINYBAR (default 0.06 HBAR)
// Each route answers 402 until paid. No key is needed for the exact scheme (the facilitator settles).
//   PORT                   default 4021
// Verified against the x402 monorepo READMEs: paymentMiddleware(routes, server) from @x402/express settles after
// a successful handler; HTTPFacilitatorClient({ url }) from @x402/core/server; ExactHederaScheme from
// @x402/hedera/exact/server; HBAR is asset "0.0.0" priced in tinybars.
import { HTTPFacilitatorClient } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import express from "express";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, loadDotEnv } from "@runway/config";
import { digest, gdeltUrl } from "./news.js";
import { dailyVolBps, fetchDailyRates } from "./vol.js";

const log = (s: string) => console.log(`[${new Date().toISOString()}] ${s}`);
loadDotEnv(fileURLToPath(new URL("../../../.env", import.meta.url))); // repo root .env locally; absent on Render

let cfg;
try {
  cfg = loadConfig("seller");
} catch (e) {
  console.error(e instanceof ConfigError ? e.message : e);
  process.exit(2);
}
const env = cfg.env as Record<string, string | undefined>;
const net = cfg.constants;
const price = env.SELLER_PRICE_TINYBAR ?? "10000000";
const sellerB = env.SELLER_B_ID ?? null;
const priceB = env.SELLER_B_PRICE_TINYBAR ?? "6000000";
const priceNews = env.SELLER_NEWS_PRICE_TINYBAR ?? "5000000";
const port = Number(process.env.PORT ?? 4021);
const VALID_FOR_SEC = 6 * 3600;

const facilitator = new HTTPFacilitatorClient({ url: net.x402.facilitatorUrl });
const server = new x402ResourceServer(facilitator).register("hedera:*", new ExactHederaScheme());

const app = express();
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "runway-example-seller",
    network: net.hedera.caip2,
    facilitator: net.x402.facilitatorUrl,
    sellers: {
      a: { payTo: env.SELLER_ID, products: { "/v1/hbar-volatility": price, "/v1/hbar-news": priceNews } },
      ...(sellerB ? { b: { payTo: sellerB, products: { "/b/v1/hbar-volatility": priceB } } } : {}),
    },
  });
});
app.use(
  paymentMiddleware(
    {
      "GET /v1/hbar-volatility": {
        accepts: [{ scheme: "exact", network: net.hedera.caip2, payTo: env.SELLER_ID!, price: { amount: price, asset: "0.0.0" } }],
        description: "Seller A: HBAR/USD realized daily volatility (Hedera network exchange rate, 7 daily returns)",
        mimeType: "application/json",
      },
      "GET /v1/hbar-news": {
        accepts: [{ scheme: "exact", network: net.hedera.caip2, payTo: env.SELLER_ID!, price: { amount: priceNews, asset: "0.0.0" } }],
        description: "Seller A: live HBAR/Hedera news (GDELT, last 24 h) reduced to numbers: articles, sentiment, risk",
        mimeType: "application/json",
      },
      ...(sellerB
        ? {
            "GET /b/v1/hbar-volatility": {
              accepts: [{ scheme: "exact", network: net.hedera.caip2, payTo: sellerB, price: { amount: priceB, asset: "0.0.0" } }],
              description: "Seller B: HBAR/USD realized daily volatility (Hedera network exchange rate, 14 daily returns)",
              mimeType: "application/json",
            },
          }
        : {}),
    } as never,
    server,
  ),
);

const caches = new Map<string, { at: number; body: Record<string, unknown> }>();
async function cachedBody(key: string, ttlSec: number, make: (now: number) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const hit = caches.get(key);
  if (hit && now - hit.at <= ttlSec) return hit.body;
  let body: Record<string, unknown>;
  try {
    body = await make(now);
  } catch (e) {
    // upstream failed: serve the last good body (it carries its own asOf) rather than a 503 after payment
    if (hit) return hit.body;
    throw e;
  }
  caches.set(key, { at: now, body });
  return body;
}

const volatility = (seller: string, days: number) => async (now: number) => {
  const points = await fetchDailyRates(net.hedera.mirrorUrl, now, days + 1);
  return {
    product: "hbar-volatility",
    dailyVolBps: dailyVolBps(points),
    samples: points.length,
    asOf: now,
    validForSec: VALID_FOR_SEC,
    seller,
    source: `Hedera mirror node network exchange rate, one sample per day, ${days} daily returns`,
    disclaimer: "reference seller for Runway; not investment-grade data",
  };
};

const serve = (key: string, ttlSec: number, make: (now: number) => Promise<Record<string, unknown>>) => async (_req: express.Request, res: express.Response) => {
  try {
    res.json(await cachedBody(key, ttlSec, make));
  } catch (e) {
    res.status(503).json({ error: e instanceof Error ? e.message : String(e) });
  }
};

app.get("/v1/hbar-volatility", serve("vol-a", 600, volatility("a", 7)));
if (sellerB) app.get("/b/v1/hbar-volatility", serve("vol-b", 600, volatility("b", 14)));
// GDELT asks for gentle use: one upstream call per 15 minutes at most. The digest is fetched at startup and
// refreshed every 14 min, so a paid request is answered from cache instead of failing after payment (HTTP 503)
// when GDELT is slow on a cold start. Window: 3 days (Hedera headlines are sparse; 24h often matched nothing).
const NEWS_WINDOW = "3d";
const makeNews = async (now: number) => {
  const r = await fetch(gdeltUrl(NEWS_WINDOW, 75), { signal: AbortSignal.timeout(15_000), headers: { "user-agent": "runway-example-seller" } });
  if (!r.ok) throw new Error(`GDELT HTTP ${r.status}`);
  const text = await r.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`GDELT answered non-JSON: ${text.slice(0, 80)}`);
  }
  return { ...digest(json), asOf: now, validForSec: 6 * 3600, window: NEWS_WINDOW, source: "GDELT DOC 2.0 ArtList (hedera OR hbar OR hashgraph)", disclaimer: "headline lexicon sentiment; not investment advice" };
};
const warmNews = () => void cachedBody("news", 900, makeNews).catch((e) => console.error(`[news] warm-up failed: ${e instanceof Error ? e.message : String(e)}`));
warmNews();
setInterval(warmNews, 14 * 60_000).unref();
app.get("/v1/hbar-news", serve("news", 900, makeNews));


app.listen(port, () =>
  log(
    `runway-example-seller on :${port}  A: /v1/hbar-volatility ${price}, /v1/hbar-news ${priceNews} tinybar -> ${env.SELLER_ID}` +
      (sellerB ? `  B: /b/v1/hbar-volatility ${priceB} tinybar -> ${sellerB}` : "  (seller B off: SELLER_B_ID unset)") +
      `  via ${net.x402.facilitatorUrl}`,
  ),
);
