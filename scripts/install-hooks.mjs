// Points git at the repo's .githooks folder. Runs on `pnpm install` via the root "prepare" script.
// Does nothing outside a git checkout (e.g. Render builds from a tarball).
import { execFileSync } from "node:child_process";

try {
  execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], { stdio: "ignore" });
  console.log("git hooks: core.hooksPath -> .githooks (secret scan on commit)");
} catch {
  console.log("git hooks: not a git checkout, skipped");
}
