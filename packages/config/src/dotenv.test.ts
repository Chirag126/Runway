import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEnvFile, loadDotEnv, parseEnvText } from "./dotenv.js";

const SAMPLE = "# comment\r\nNETWORK=testnet\r\nENS_NAME=runwayagent.eth\r\nEMPTY=\r\n";

function utf16be(s: string): Buffer {
  const b = Buffer.from(s, "utf16le");
  b.swap16();
  return Buffer.concat([Buffer.from([0xfe, 0xff]), b]);
}

const cases: [string, Buffer, string][] = [
  ["utf-8", Buffer.from(SAMPLE, "utf8"), "utf-8"],
  ["utf-8 BOM (Notepad, Set-Content -Encoding UTF8)", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SAMPLE)]), "utf-8 with BOM"],
  ["utf-16le (PowerShell 5 `>` / Out-File)", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SAMPLE, "utf16le")]), "utf-16le"],
  ["utf-16be", utf16be(SAMPLE), "utf-16be"],
];

for (const [label, buf, encoding] of cases) {
  test(`reads NETWORK from a ${label} file with CRLF`, () => {
    const d = decodeEnvFile(buf);
    assert.equal(d.encoding, encoding);
    const vars = parseEnvText(d.text);
    assert.equal(vars.NETWORK, "testnet");
    assert.equal(vars.ENS_NAME, "runwayagent.eth");
    assert.equal(vars.EMPTY, "");
  });
}

test("BOM directly before the first key does not hide it", () => {
  const vars = parseEnvText("﻿NETWORK=testnet\n");
  assert.deepEqual(Object.keys(vars), ["NETWORK"]);
});

test("loadDotEnv fills empty or missing vars only and reports names, not values", () => {
  const dir = mkdtempSync(join(tmpdir(), "runway-env-"));
  try {
    const p = join(dir, ".env");
    writeFileSync(p, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("NETWORK=testnet\nENS_NAME=a.eth\nAGENT_ID=0.0.9\n")]));
    const target: Record<string, string | undefined> = { ENS_NAME: "already.eth", AGENT_ID: "" };
    const r = loadDotEnv(p, target);
    assert.equal(r.found, true);
    assert.equal(r.encoding, "utf-8 with BOM");
    assert.equal(target.NETWORK, "testnet");
    assert.equal(target.ENS_NAME, "already.eth", "existing non-empty values win");
    assert.equal(target.AGENT_ID, "0.0.9", "empty existing values are filled");
    assert.deepEqual(r.skipped, ["ENS_NAME"]);
    assert.ok(!JSON.stringify(r).includes("0.0.9"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing file is reported, not thrown", () => {
  const r = loadDotEnv(join(tmpdir(), "definitely-not-here", ".env"), {});
  assert.equal(r.found, false);
});
