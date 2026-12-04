// Starts `next start`, unless build.mjs recorded a failed build in diagnostics mode: then it logs the build
// output and serves it as text/plain on every path (no secrets: build output only).
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const port = Number(process.env.PORT ?? 3000);
if (existsSync(".build/FAILED")) {
  const log = existsSync(".build/build.log") ? readFileSync(".build/build.log", "utf8") : "(no build log)";
  console.error("=== RUNWAY BUILD FAILED (diagnostics mode) ===\n" + log);
  createServer((_, res) => {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("runway-web build failed (diagnostics mode)\n\n" + log);
  }).listen(port);
} else {
  const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
  const child = spawn(process.execPath, [nextBin, "start", "-p", String(port)], { stdio: "inherit", env: process.env });
  child.on("close", (code) => process.exit(code ?? 1));
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s));
}
