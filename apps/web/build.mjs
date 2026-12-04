// Runs `next build`, mirroring its output to stderr and saving it to .build/build.log.
// With RUNWAY_BUILD_DIAGNOSTICS=1 a failed build exits 0 so start.mjs can serve the log (for remote debugging on
// hosts that drop build output); otherwise the exit code is passed through and a failing build fails the deploy.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const diag = process.env.RUNWAY_BUILD_DIAGNOSTICS === "1";
rmSync(".build", { recursive: true, force: true });
mkdirSync(".build", { recursive: true });
const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const chunks = [];
const child = spawn(process.execPath, [nextBin, "build", ...process.argv.slice(2)], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
const tee = (d) => {
  chunks.push(d);
  process.stderr.write(d);
};
child.stdout.on("data", tee);
child.stderr.on("data", tee);
child.on("close", (code) => {
  writeFileSync(".build/build.log", Buffer.concat(chunks));
  if (code !== 0 && diag) {
    writeFileSync(".build/FAILED", String(code));
    console.error(`next build failed (exit ${code}); RUNWAY_BUILD_DIAGNOSTICS=1 -> serving the log instead`);
    process.exit(0);
  }
  process.exit(code ?? 1);
});
