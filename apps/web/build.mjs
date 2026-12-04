// Runs `next build` and mirrors all of its output to stderr. Render's log stream for this service only keeps
// stderr from the build, so without this a failing build shows no reason. Exit code is passed through.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const child = spawn(process.execPath, [nextBin, "build", ...process.argv.slice(2)], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
child.stdout.on("data", (d) => process.stderr.write(d));
child.stderr.on("data", (d) => process.stderr.write(d));
child.on("close", (code) => process.exit(code ?? 1));
