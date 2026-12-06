#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AUDIO_TAP_DEFAULT_PORT, AUDIO_TAP_HOSTNAME, AUDIO_TAP_PROTOCOL } from "@helix/conversation-sdk";
import { MdnsAdvertiser, isHotspotAddress, localIPv4Addresses } from "./mdns.js";
import { loadOrCreateSecret } from "./secret-store.js";
import { startTapServer } from "./server.js";
import { HelperSource, ToneSource, WavSource, type TapSource, type TapSourceSink } from "./sources.js";

const USAGE = `Helix Tap: streams this Mac's call audio to the Helix plugin on your phone.

  npm run start -w @helix/mac-tap -- [options]

  --new-code            replace the stored pairing code with a fresh one
  --tone                stream a test tone pattern instead of capturing (no permissions needed)
  --source <file.wav>   stream a 16-bit WAV file instead of capturing (stereo: left = other party, right = you)
  --app <bundle id>     capture only this application's audio (for example us.zoom.xos) instead of all system audio
  --no-microphone       capture system audio only
  --no-system           capture the microphone only
  --port <n>            listen on another port (the plugin only connects to ${AUDIO_TAP_DEFAULT_PORT})
  --host <address>      bind address (default 0.0.0.0)
  --allow-origin <o>    only accept browser connections with this Origin header (repeatable)
  --no-mdns             do not advertise ${AUDIO_TAP_HOSTNAME}
  --state-dir <path>    where the pairing code is stored
  --help
`;

interface Arguments {
  newCode: boolean; tone: boolean; source?: string; app?: string; microphone: boolean; system: boolean;
  port: number; host?: string; origins: string[]; mdns: boolean; stateDir?: string;
}

function parseArguments(argv: readonly string[]): Arguments {
  const args: Arguments = { newCode: false, tone: false, microphone: true, system: true, port: AUDIO_TAP_DEFAULT_PORT, origins: [], mdns: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => { const next = argv[++i]; if (next === undefined) throw new Error(`${flag} needs a value`); return next; };
    switch (flag) {
      case "--new-code": args.newCode = true; break;
      case "--tone": args.tone = true; break;
      case "--source": args.source = value(); break;
      case "--app": args.app = value(); break;
      case "--no-microphone": args.microphone = false; break;
      case "--no-system": args.system = false; break;
      case "--port": { args.port = Number(value()); if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) throw new Error("--port needs a port number"); break; }
      case "--host": args.host = value(); break;
      case "--allow-origin": args.origins.push(value()); break;
      case "--no-mdns": args.mdns = false; break;
      case "--state-dir": args.stateDir = value(); break;
      case "--help": case "-h": process.stdout.write(USAGE); process.exit(0);
      default: throw new Error(`unknown option ${flag}`);
    }
  }
  if (args.tone && args.source) throw new Error("use either --tone or --source, not both");
  return args;
}

const say = (line: string) => process.stdout.write(`${line}\n`);
const log = (line: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)}  ${line}\n`);

function buildCaptureHelper(): string {
  if (process.platform !== "darwin") throw new Error("Live capture needs macOS. On other systems use --tone or --source <file.wav>.");
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "build-capture.mjs");
  const built = spawnSync(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  if (built.status !== 0) throw new Error("The audio capture helper could not be built (see above).");
  return built.stdout.trim().split("\n").pop()!;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  let makeSource: (sink: TapSourceSink) => TapSource;
  if (args.tone) makeSource = sink => new ToneSource(sink);
  else if (args.source) { const path = args.source; makeSource = sink => WavSource.fromFile(sink, path); }
  else {
    const binary = buildCaptureHelper();
    const helperArgs = [...(args.app ? ["--app", args.app] : []), ...(args.microphone ? [] : ["--no-microphone"]), ...(args.system ? [] : ["--no-system"])];
    makeSource = sink => new HelperSource(sink, binary, helperArgs);
  }

  const stored = loadOrCreateSecret({ directory: args.stateDir, rotate: args.newCode });
  let description = "";
  const server = await startTapServer({
    secret: stored.secret, port: args.port, host: args.host, allowedOrigins: args.origins, log,
    source: sink => { const source = makeSource(sink); description = source.description; return source; },
  });

  // The only place the code is ever shown. It is not repeated in the log below.
  say("");
  say(`Helix Tap  (${AUDIO_TAP_PROTOCOL})`);
  say("");
  say(`  Pairing code   ${stored.code}`);
  say(`                 ${stored.created ? "New code." : "Same code as before."} Type it into the Helix plugin on your phone. Stored in ${stored.path}`);
  say(`  Audio          ${description}`);
  say("  Reachable at");
  if (args.mdns && process.platform === "darwin") say(`    ws://${AUDIO_TAP_HOSTNAME}:${server.port}    when the phone is on the same network`);
  for (const entry of localIPv4Addresses()) {
    say(`    ws://${entry.address}:${server.port}    ${entry.interface}${isHotspotAddress(entry.address) ? ": iPhone Personal Hotspot, the plugin connects here directly" : ""}`);
  }
  say(`  The plugin can only dial ${AUDIO_TAP_HOSTNAME} and Personal Hotspot addresses (172.20.10.2-14); other addresses are listed for troubleshooting.`);
  if (server.port !== AUDIO_TAP_DEFAULT_PORT) say(`  Note: the plugin only connects to port ${AUDIO_TAP_DEFAULT_PORT}; port ${server.port} is for testing.`);
  say("  Nothing is captured until the phone connects with the code. Ctrl-C to quit.");
  say("");

  const mdns = args.mdns ? new MdnsAdvertiser({ port: server.port, log }) : undefined;
  mdns?.start();

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    mdns?.stop();
    void server.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, shutdown);
  process.on("exit", () => mdns?.stop());
}

main().catch((error: unknown) => {
  process.stderr.write(`helix-tap: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
