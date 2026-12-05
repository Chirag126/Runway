import assert from "node:assert/strict";
import { test } from "node:test";
import { digest, gdeltUrl } from "./news.js";

test("news digest: numbers only, lexicon sentiment, risk from the negative share", () => {
  const d = digest({
    articles: [
      { title: "Hedera exchange hacked, funds drained" },
      { title: "HBAR plunges after SEC charges" },
      { title: "Hedera launches new partnership with bank" },
      { title: "Weekly crypto roundup" },
    ],
  });
  assert.equal(d.articles, 4);
  assert.equal(d.negative, 2);
  assert.equal(d.positive, 1);
  assert.equal(d.sentimentBps, -2500);
  assert.equal(d.riskBps, 2000);
  assert.match(d.headlinesHash, /^0x[0-9a-f]{64}$/);
  assert.equal(Object.values(d).some((v) => typeof v === "string" && v.includes("hacked")), false, "no headline text leaves the seller");
  assert.equal(digest({ articles: [] }).riskBps, 0);
  assert.equal(digest({ articles: [{ title: "Hedera upgrade" }, { title: "HBAR rally" }, { title: "Hedera outage" }, { title: "x" }, { title: "y" }] }).riskBps, 1000);
  assert.throws(() => digest({ status: "error" }), /no articles/);
  // GDELT's answer when nothing matched: zero articles, no extra risk
  assert.deepEqual([digest({}).articles, digest({}).riskBps], [0, 0]);
});

test("GDELT request: ArtList JSON, 24 h, newest first, OR query", () => {
  const u = new URL(gdeltUrl());
  assert.equal(u.origin + u.pathname, "https://api.gdeltproject.org/api/v2/doc/doc");
  assert.equal(u.searchParams.get("mode"), "ArtList");
  assert.equal(u.searchParams.get("format"), "json");
  assert.equal(u.searchParams.get("timespan"), "24h");
  assert.equal(u.searchParams.get("sort"), "datedesc");
  assert.equal(u.searchParams.get("query"), "(hedera OR hbar OR hashgraph)");
});
