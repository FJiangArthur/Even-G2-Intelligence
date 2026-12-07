#!/usr/bin/env node
// Builds the Swift capture helper into capture/.build/helix-tap-capture. macOS only; needs the Xcode
// command line tools (swiftc). Skips the build when the binary is newer than its source, unless --force.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "capture");
const source = join(root, "main.swift"), plist = join(root, "Info.plist"), binary = join(root, ".build", "helix-tap-capture");

export function captureBinaryPath() { return binary; }

export function buildCapture({ force = false, log = message => process.stderr.write(`${message}\n`) } = {}) {
  if (process.platform !== "darwin") throw new Error("The capture helper only builds on macOS. Use --tone or --source <file.wav> elsewhere.");
  if (!force && existsSync(binary) && statSync(binary).mtimeMs >= Math.max(statSync(source).mtimeMs, statSync(plist).mtimeMs)) return binary;
  mkdirSync(dirname(binary), { recursive: true });
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  log("Building the audio capture helper (swiftc, about half a minute the first time)…");
  const result = spawnSync("swiftc", [
    "-O", "-swift-version", "6", "-warnings-as-errors", "-target", `${arch}-apple-macos14.0`,
    "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", plist,
    source, "-o", binary,
  ], { stdio: ["ignore", "inherit", "inherit"] });
  if (result.error) throw new Error(`swiftc could not be run (${result.error.message}). Install the Xcode command line tools: xcode-select --install`);
  if (result.status !== 0) throw new Error(`swiftc failed with exit code ${result.status}.`);
  return binary;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.stdout.write(`${buildCapture({ force: process.argv.includes("--force") })}\n`); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exit(1); }
}
