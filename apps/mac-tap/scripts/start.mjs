#!/usr/bin/env node
// `npm run start -w @helix/mac-tap -- [options]`: makes sure the SDK is built, then runs the server
// from source with tsx. The server builds the Swift capture helper itself when live capture is used.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), repo = join(here, "..", "..", "..");
if (!existsSync(join(repo, "packages", "conversation-sdk", "dist", "audio-tap.js"))) {
  process.stderr.write("Building @helix/conversation-sdk (first run)…\n");
  const built = spawnSync("npm", ["run", "build", "-w", "@helix/conversation-sdk"], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
  if (built.status !== 0) { process.stderr.write("The SDK did not build; run `npm install` and `npm run build -w @helix/conversation-sdk` in the repository root.\n"); process.exit(1); }
}
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const child = spawn(process.execPath, [tsx, join(here, "..", "src", "bin.ts"), ...process.argv.slice(2)], { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
