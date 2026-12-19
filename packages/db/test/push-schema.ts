import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Vitest global setup: creates the test database if needed and brings its schema up to date. */
export default function setup() {
  execFileSync("node_modules/.bin/prisma", ["db", "push", "--skip-generate", "--force-reset"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: "pipe",
  });
}
