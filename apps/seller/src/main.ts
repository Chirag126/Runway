// runway-example-seller: one x402-paid product on Hedera (exact scheme, HBAR), settled by the network's facilitator
// (Blocky402 on testnet, from packages/config). GET /v1/hbar-volatility -> 402 until paid, then the signal.
//   SELLER_ID              account that receives the payments (only this; no key needed for the exact scheme)
//   SELLER_PRICE_TINYBAR   price per request (default 10000000 = 0.1 HBAR)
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
const port = Number(process.env.PORT ?? 4021);
const VALID_FOR_SEC = 6 * 3600;

const facilitator = new HTTPFacilitatorClient({ url: net.x402.facilitatorUrl });
const server = new x402ResourceServer(facilitator).register("hedera:*", new ExactHederaScheme());

const app = express();
app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "runway-example-seller", network: net.hedera.caip2, payTo: env.SELLER_ID, priceTinybar: price, facilitator: net.x402.facilitatorUrl });
});
app.use(
  paymentMiddleware(
    {
      "GET /v1/hbar-volatility": {
        accepts: [{ scheme: "exact", network: net.hedera.caip2, payTo: env.SELLER_ID!, price: { amount: price, asset: "0.0.0" } }],
        description: "HBAR/USD realized daily volatility (Hedera network exchange rate, 7 daily returns)",
        mimeType: "application/json",
      },
    } as never,
    server,
  ),
);

let cache: { at: number; body: Record<string, unknown> } | null = null;
app.get("/v1/hbar-volatility", async (_req, res) => {
  try {
    const now = Math.floor(Date.now() / 1000);
    if (!cache || now - cache.at > 600) {
      const points = await fetchDailyRates(net.hedera.mirrorUrl, now);
      cache = {
        at: now,
        body: {
          product: "hbar-volatility",
          dailyVolBps: dailyVolBps(points),
          samples: points.length,
          asOf: now,
          validForSec: VALID_FOR_SEC,
          source: "Hedera mirror node network exchange rate, one sample per day",
          disclaimer: "reference seller for Runway; not investment-grade data",
        },
      };
    }
    res.json(cache.body);
  } catch (e) {
    res.status(503).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

app.listen(port, () => log(`runway-example-seller on :${port}  GET /v1/hbar-volatility  ${price} tinybar -> ${env.SELLER_ID} via ${net.x402.facilitatorUrl}`));
