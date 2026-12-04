import assert from "node:assert/strict";
import { test } from "node:test";
import { ago, fmtHbar, fmtMonths, fmtUsd6, freshness, short } from "./format";
import { cached, empty, failed, ok, withTimeout } from "./result";

test("formatting", () => {
  assert.equal(fmtHbar(123_456_789n), "1.23 HBAR");
  assert.equal(fmtUsd6(1_500_000_000n), "$1,500.00");
  assert.equal(fmtMonths(12_000n), "12 months");
  assert.equal(short("0x320bbb4211157281fd934884eefd97cc0c277c60"), "0x320b…7c60");
  assert.equal(ago(100, 160), "1m ago");
  assert.equal(ago(1000, 400), "in 10m");
});

test("agent freshness follows heartbeat-timeout; a stopped agent shows stale, not an error", () => {
  assert.equal(freshness(null, 3600, 10_000), "never");
  assert.equal(freshness(9_000, 3600, 10_000), "fresh");
  assert.equal(freshness(1_000, 3600, 10_000), "stale");
});

test("result states and timeouts", async () => {
  assert.equal(ok(1).state, "ok");
  assert.equal(empty("none").state, "empty");
  const f = failed(new Error("boom\nstack"));
  assert.equal(f.state, "error");
  assert.equal(f.state === "error" ? f.error : "", "boom", "only the first line of an error is shown");
  await assert.rejects(withTimeout(new Promise(() => {}), 20, "slow source"), /slow source timed out/);
  let calls = 0;
  const load = async () => ++calls;
  await cached("k", 1000, load);
  await cached("k", 1000, load);
  assert.equal(calls, 1, "second read served from cache");
  await assert.rejects(cached("bad", 1000, async () => { throw new Error("x"); }));
  let n = 0;
  assert.equal(await cached("bad", 1000, async () => ++n), 1, "failures are not cached");
});
