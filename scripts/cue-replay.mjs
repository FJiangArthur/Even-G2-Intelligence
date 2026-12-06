#!/usr/bin/env node
// Helix live-cue replay evaluator. Replays a gold record (timestamped utterances plus the cues a
// reference product showed) through the real ConversationCopilot cue lane and scores WHEN Helix
// cued and WHAT it showed against the reference.
//
//   npm run build -w @helix/conversation-sdk
//   node scripts/cue-replay.mjs scripts/fixtures/gold-mini-en.json --dry-run     # no key, fake provider
//   export OPENAI_API_KEY=...            # env only; never pass keys as arguments
//   node scripts/cue-replay.mjs /path/to/gold.json --from 0 --to 180             # cheap 3 minute slice
//   node scripts/cue-replay.mjs /path/to/gold.json --judge --max-cost 10         # full run with judge
//
// See docs/CUES.md. The key is read from the environment only, never printed, never written to
// disk. The report quotes the conversation, so it is written only to a gitignored directory.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { aggregateJudgements, computeMetrics, DEFAULTS, distribution, GoldError, sliceGold, summarizeUsage, validateGold } from "./lib/cue-eval.mjs";
import { createDryRunFetch, JUDGE_PROMPT_VERSION, runJudge, runReplay, trackFetch } from "./lib/cue-replay-core.mjs";
import { buildTimeline, clock, PRIVACY_NOTICE, renderConsole, renderMarkdown } from "./lib/cue-report.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SDK_DIST = join(ROOT, "packages/conversation-sdk/dist/index.js");
const OUT_ROOT = join(ROOT, "artifacts/cue-replay");
const EXIT = { ok: 0, notFinished: 1, setup: 3 };

/**
 * Real-time timers of the cue lane (ConversationCopilot constructor options) that the replay scales
 * by 1/speed. Fallbacks mirror the SDK's CUE_TIMING and are read from the build when it exports them.
 * Not scaled, because the SDK does not expose them or they measure provider time: `timeoutMs`, and
 * CUE_LIMITS.startWithinMs / deliverWithinMs (how stale a web candidate may get). See docs/CUES.md.
 */
const LANE_TIMERS = [
  { flag: "settle-ms", option: "settleMs", timing: "settleMs", fallback: 1200, help: "Pass starts this long after the latest line" },
  { flag: "max-settle-ms", option: "maxSettleMs", timing: "maxSettleMs", fallback: 4000, help: "Longest wait for speech to settle" },
  { flag: "cue-cooldown-ms", option: "cueCooldownMs", timing: "cooldownMs", fallback: 3000, help: "Minimum gap between passes" },
  { flag: "gate-flush-ms", option: "gateFlushMs", timing: "gateFlushMs", fallback: 30000, help: "Backchannel-only speech is held this long" },
  { flag: "cooldown-ms", option: "cooldownMs", fallback: 8000, help: "Retry gap after a failed pass" },
];

/* ------------------------------------------------------------------ args */
let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true, strict: true,
    options: {
      speed: { type: "string", default: "4" },
      from: { type: "string" }, to: { type: "string" },
      mode: { type: "string", default: "general" },
      model: { type: "string" }, "cue-model": { type: "string" },
      provider: { type: "string" },
      out: { type: "string" },
      "max-cost": { type: "string", default: "5" },
      "dry-run": { type: "boolean", default: false },
      judge: { type: "boolean", default: false }, "judge-model": { type: "string" }, "judge-sample": { type: "string", default: "20" },
      "match-window": { type: "string", default: String(DEFAULTS.matchWindow) },
      "silence-window": { type: "string", default: String(DEFAULTS.silenceWindow) },
      speaker: { type: "string", default: "Speaker" },
      "cues-only": { type: "boolean", default: false }, "no-web": { type: "boolean", default: false },
      "drain-ms": { type: "string", default: "45000" },
      timeline: { type: "string", default: "cues" },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      ...Object.fromEntries(LANE_TIMERS.map(timer => [timer.flag, { type: "string" }])),
    },
  });
} catch (error) { console.error(`✖ ${error.message}\nRun with --help for usage.`); process.exit(EXIT.setup); }
const { values: args, positionals } = parsed;

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = code => text => (color ? `\x1b[${code}m${text}\x1b[0m` : String(text));
const c = { bold: paint("1"), red: paint("31"), green: paint("32"), yellow: paint("33"), magenta: paint("35"), gray: paint("90") };

function usage() {
  console.log(`Usage: node scripts/cue-replay.mjs <gold.json> [options]

Replays a gold record through the Helix cue lane in scaled real time and writes report.json and
report.md comparing Helix's cues with the reference cues (docs/CUES.md).

Slice and pacing
  --speed <n>            Transcript seconds per wall second. Default 4. Lane timers are scaled by the
                         same factor; provider latency and web-write capacity are not, so high
                         speeds lose web cues and inflate lag. Use --speed 1 to quote a lag
  --from <s> --to <s>    Replay only utterances with from <= t < to (seconds). Cheap smoke runs
  --drain-ms <n>         Longest wall wait after the last utterance. Default 45000

Lane
  --mode <id>            Conversation mode. Default general
  --model <id>           Copilot (detect) model. Default: SDK DEFAULT_COPILOT_MODEL
  --cue-model <id>       Model that writes web-grounded cues. Default: SDK DEFAULT_ANSWER_MODEL, as in the app
  --provider <id>        Non-OpenAI provider id from the SDK registry (key from <CREDENTIAL>_API_KEY)
  --cues-only            Turn the other copilot sections off (summary, concepts, asks, claims, people)
  --no-web               Disable web grounding
  --speaker <label>      Speaker label for every utterance (gold records have none). Default Speaker
${LANE_TIMERS.map(timer => `  --${`${timer.flag} <n>`.padEnd(21)}${timer.help}, real ms. Default ${timer.fallback}`).join("\n")}

Scoring
  --match-window <n>     Our cue matches a gold cue when triggers are within ±n utterances. Default ${DEFAULTS.matchWindow}
  --silence-window <n>   An utterance is gold-quiet when no gold cue is within ±n. Default ${DEFAULTS.silenceWindow}
  --judge                Ask a model to rate matched pairs and a sample of unmatched cues
  --judge-model <id>     Default: SDK DEFAULT_ANSWER_MODEL      --judge-sample <n>  Unmatched cues to judge. Default 20

Run
  --dry-run              Deterministic fake provider; needs no key and no network
  --max-cost <usd>       Stop when usage records exceed this. Default 5
  --out <dir>            Report directory. Default artifacts/cue-replay/<timestamp> (gitignored).
                         Inside this repository only paths under artifacts/ are accepted
  --timeline cues|all    Timeline rows in report.md. Default cues (utterances that triggered a cue)
  --quiet                Do not print cue titles while replaying

Key: export OPENAI_API_KEY in your shell. It is never accepted as an argument.
Exit: 0 ok, 1 stopped early (Ctrl-C or --max-cost), 3 setup error`);
}
function die(message, code = EXIT.setup) { console.error(c.red(`✖ ${message}`)); process.exit(code); }

if (args.help) { usage(); process.exit(EXIT.ok); }
if (process.argv.slice(2).some(a => /^(?:sk-|sess-)[A-Za-z0-9_-]{10,}/.test(a) || /api[-_]?key/i.test(a) || /^--?(?:key|token)\b/i.test(a))) die("Do not pass API keys on the command line. Use the OPENAI_API_KEY environment variable.");
if (positionals.length !== 1) { usage(); die("Give exactly one gold file path."); }
const number = (name, { min = 0, integer = false, optional = false } = {}) => {
  if (args[name] === undefined) { if (optional) return undefined; die(`--${name} is required.`); }
  const value = Number(args[name]);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) die(`--${name} must be ${integer ? "an integer" : "a number"} >= ${min}.`);
  return value;
};
const speed = number("speed", { min: 0.01 });
const from = number("from", { optional: true }) ?? 0, to = number("to", { optional: true }) ?? Infinity;
const maxCostUsd = number("max-cost"), drainMs = number("drain-ms");
const matchWindow = number("match-window", { integer: true }), silenceWindow = number("silence-window", { integer: true }), judgeSample = number("judge-sample", { integer: true });
if (!["cues", "all"].includes(args.timeline)) die("--timeline must be cues or all.");
const dryRun = args["dry-run"];

/* ------------------------------------------------------------------ gold */
const goldPath = resolve(positionals[0]);
if (!existsSync(goldPath)) die(`Gold file not found: ${goldPath}`);
let gold, slice;
try {
  let raw;
  try { raw = JSON.parse(readFileSync(goldPath, "utf8")); } catch { throw new GoldError("Malformed gold file: it is not valid JSON."); }
  gold = validateGold(raw);
  slice = sliceGold(gold, from, to);
} catch (error) {
  if (error instanceof GoldError) die(`${error.message}\n  Expected: {"durationSeconds": n, "utterances": [{"t": seconds, "text": "..."}], "cues": [{"t": seconds, "title": "...", "body": "...", "type": "...", "triggerUtteranceIndex": n, "needsWeb": bool}]}`);
  throw error;
}

/* ------------------------------------------------------------------ output directory */
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = args.out ? resolve(args.out) : join(OUT_ROOT, `${stamp}${dryRun ? "-dry" : ""}`);
{
  // Reports quote the conversation. Inside the repository they may only go where .gitignore covers them.
  const inside = relative(ROOT, outDir), inRepo = !inside.startsWith("..") && !isAbsolute(inside);
  if (inRepo && !(inside === "artifacts" || inside.startsWith(`artifacts${sep}`))) die(`--out ${outDir} is inside the repository but not under artifacts/ (gitignored). The report contains private conversation text; choose a path under artifacts/ or outside the repository.`);
}

/* ------------------------------------------------------------------ SDK */
if (!existsSync(SDK_DIST)) die("SDK build not found. Run: npm run build -w @helix/conversation-sdk");
const sdk = await import(pathToFileURL(SDK_DIST).href);
const { ConversationCopilot, DEFAULT_COPILOT_SETTINGS } = sdk;
if (typeof ConversationCopilot !== "function" || !DEFAULT_COPILOT_SETTINGS) die("SDK build is missing ConversationCopilot/DEFAULT_COPILOT_SETTINGS. Rebuild: npm run build -w @helix/conversation-sdk");
// The contract adds cues to an existing class, so an old build still imports. Look for the engine itself.
let cueEngine = false;
try { cueEngine = /onCue/.test(readFileSync(join(dirname(SDK_DIST), "copilot.js"), "utf8")); } catch { cueEngine = false; }

const provider = args.provider ? sdk.answerProviderInfo?.(args.provider) : undefined;
if (args.provider && !provider) die(`Unknown --provider "${args.provider}". Known: ${(sdk.ANSWER_PROVIDER_CATALOG ?? []).map(p => p.id).join(", ") || "none in this SDK build"}`);
const chatProvider = provider && provider.api !== "openai" ? provider : undefined;
const keyEnv = chatProvider ? `${String(chatProvider.credential).toUpperCase()}_API_KEY` : "OPENAI_API_KEY";
const KEY = dryRun ? "dry-run-no-key" : process.env[keyEnv]?.trim();
if (!KEY) die(`${keyEnv} is not set. Run: export ${keyEnv}=... (the key is read from the environment only), or use --dry-run.`);
const scrub = text => (dryRun ? String(text) : String(text).split(KEY).join("[redacted]"));

const COPILOT_MODEL = args.model ?? chatProvider?.defaultCopilotModel ?? sdk.DEFAULT_COPILOT_MODEL ?? DEFAULT_COPILOT_SETTINGS.copilotModel;
// Same default as the G2 app (apps/g2-plugin/src/config.ts): web-grounded cues are written by the answer model.
const CUE_MODEL = args["cue-model"] ?? (chatProvider ? undefined : sdk.DEFAULT_ANSWER_MODEL);
const JUDGE_MODEL = args["judge-model"] ?? chatProvider?.defaultModel ?? sdk.DEFAULT_ANSWER_MODEL ?? COPILOT_MODEL;
const BASE = chatProvider?.baseUrl ?? "https://api.openai.com/v1";

/* ------------------------------------------------------------------ preflight */
async function preflight() {
  const unreachable = `${new URL(BASE).host} unreachable: run outside the sandbox / allow the domain`;
  let response;
  try { response = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(10_000), redirect: "error" }); }
  catch (error) { die(`${unreachable} (${error?.cause?.code ?? error?.name ?? "network error"}).`); }
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("json") && !response.ok) die(`${unreachable} (HTTP ${response.status} from an intermediary).`);
  if (response.status === 401) die(`The provider rejected the key (401). Check ${keyEnv}.`);
  if (response.status === 429) die("Provider rate/quota limit (429). Check billing.");
  // Some compatible providers have no /models; anything else non-fatal is left to the first real call.
  if (!response.ok && !chatProvider) die(`Provider preflight failed (HTTP ${response.status}).`);
}
if (!dryRun) await preflight();

/* ------------------------------------------------------------------ lane */
const dry = dryRun ? createDryRunFetch() : undefined;
const tracker = trackFetch(dry ? dry.fetch : (url, init) => globalThis.fetch(url, init));
const laneTiming = {}, laneOptions = {};
for (const timer of LANE_TIMERS) {
  const real = args[timer.flag] !== undefined ? number(timer.flag) : (timer.timing && sdk.CUE_TIMING?.[timer.timing]) ?? timer.fallback;
  laneOptions[timer.option] = Math.max(0, Math.round(real / speed));
  laneTiming[timer.option] = { real, scaled: laneOptions[timer.option] };
}
const off = args["cues-only"] ? { summarize: false, concepts: false, conflicts: false, suggestions: false, implicitAsks: false, claims: false, people: false } : {};
const settings = Object.freeze({ ...DEFAULT_COPILOT_SETTINGS, ...off, cues: true, mode: args.mode, copilotModel: COPILOT_MODEL, ...(CUE_MODEL ? { cueModel: CUE_MODEL } : {}), ...(args["no-web"] ? { webGrounding: false } : {}) });
const sessionId = `cue_replay_${stamp}`;

const startedWall = Date.now();
const log = (...parts) => console.log(c.gray(`[${((Date.now() - startedWall) / 1000).toFixed(1).padStart(6)}s]`), ...parts);
let interrupted = false;
process.on("SIGINT", () => { if (interrupted) process.exit(EXIT.notFinished); interrupted = true; console.log(c.yellow("\nStopping; the partial report will be written. (Ctrl-C again to force)")); });

console.log(c.bold("Helix cue replay"), c.gray(`· ${basename(goldPath)} · ${clock(slice.from)}–${clock(slice.to)} (${slice.utterances.length} utterances, ${slice.cues.length} gold cues) · detect ${COPILOT_MODEL}${CUE_MODEL ? ` · write ${CUE_MODEL}` : ""} · mode ${args.mode} · speed ${speed}x ≈ ${Math.ceil(slice.spanSeconds / speed)} s${dryRun ? " · DRY RUN" : ` · max cost $${maxCostUsd}`}`));
if (!cueEngine) console.log(c.yellow("This SDK build shows no cue engine (no onCue call in dist/copilot.js). The replay will run, but expect zero cues. Rebuild: npm run build -w @helix/conversation-sdk"));

const makeCopilot = ({ onCue, onUsage, onOther }) => new ConversationCopilot({
  fetch: tracker.fetch, key: KEY, sessionId, onUsage,
  ...(chatProvider ? { provider: chatProvider } : {}),
  ...laneOptions,
  callbacks: {
    enabled: () => true, settings: () => settings, onCue,
    onSummary: () => onOther("summary"), onConcept: () => onOther("concept"), onConflict: () => onOther("conflict"), onSuggestions: () => onOther("suggestions"),
    onAsk: ask => { if (ask.status !== "pending") onOther(`ask-${ask.status}`); }, onClaim: () => onOther("claim"), onPerson: () => onOther("person"), onVerification: () => onOther("verification"),
  },
});
let lastTick = 0;
const run = await runReplay({
  slice, makeCopilot, speed, speaker: args.speaker, tracker, maxCostUsd, drainMs,
  // After the last line the replay calls runNow(), which skips settle and gate; what remains is a
  // cooldown and a late settle, so cover those before calling the lane finished.
  quietMs: Math.max(2500, laneOptions.cueCooldownMs + laneOptions.maxSettleMs + 1000),
  shouldStop: () => interrupted,
  onProgress: event => {
    if (event.type === "cue") {
      const r = event.record;
      log(c.magenta(`CUE #${r.n} [${r.cue.type}]`), args.quiet ? "" : scrub(r.cue.title), c.gray(`← #${r.triggerIndex ?? "?"} @${clock(r.triggerSeconds)} · +${r.lagSeconds ?? "?"} s transcript / ${r.lagRealMs ?? "?"} ms real · ${r.cue.grounded ?? "?"}${r.cue.sources?.length ? ` · ${r.cue.sources.length} src` : ""}`));
    } else if (event.type === "stop") log(c.red(`Cost guard: usage reached $${event.costUsd.toFixed(4)} > --max-cost $${maxCostUsd}. Stopping.`));
    else if (event.type === "utterance" && Date.now() - lastTick > 10_000) { lastTick = Date.now(); log(c.gray(`… transcript ${clock(event.transcriptSeconds)} · utterance #${event.utterance.index}`)); }
  },
});
log(c.gray(`Replay ${run.stopped ? `stopped (${run.stopped})` : "finished"}: ${run.submitted}/${run.total} utterances, ${run.records.length} cues${run.drainedClean ? "" : run.stopped ? "" : " · drain timed out, late cues may be missing"}`));

/* ------------------------------------------------------------------ score */
const allUsage = [...run.usage];
const metrics = computeMetrics({ slice, records: run.records, usage: allUsage, matchWindow, silenceWindow });

/* ------------------------------------------------------------------ judge */
let judge;
if (args.judge && run.records.length && !interrupted) {
  let spent = run.costUsd;
  const record = (usageRaw, measured) => {
    const item = sdk.usageRecord ? sdk.usageRecord("judge", JUDGE_MODEL, usageRaw, measured) : { kind: "judge", model: JUDGE_MODEL, inputTokens: usageRaw.inputTokens ?? 0, outputTokens: usageRaw.outputTokens ?? 0, measured };
    allUsage.push(item); spent += item.costUsd ?? 0;
  };
  const call = async ({ instructions, input, schema, schemaName }) => {
    if (chatProvider) {
      const completion = await sdk.chatComplete(tracker.fetch, chatProvider, KEY, JUDGE_MODEL,
        [{ role: "system", content: `${instructions}\nReturn one JSON object and nothing else, matching this JSON Schema exactly:\n${JSON.stringify(schema)}` }, { role: "user", content: input }],
        { maxTokens: 1500, json: true, signal: AbortSignal.timeout(60_000), purpose: "cue judge" });
      record(completion.usage, completion.measured);
      return JSON.parse(completion.text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    }
    const effort = sdk.liveReasoningEffort?.(JUDGE_MODEL);
    const body = JSON.stringify({ model: JUDGE_MODEL, store: false, instructions, input, max_output_tokens: effort ? 2500 : 800, ...(effort ? { reasoning: { effort } } : {}),
      text: { format: { type: "json_schema", name: schemaName, schema, strict: true } } });
    const response = await tracker.fetch(`${BASE}/responses`, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(60_000), redirect: "error" });
    if (!response.ok) throw new Error(`judge HTTP ${response.status}`);
    const value = await response.json();
    const text = (value.output ?? []).flatMap(item => (item?.type === "message" ? item.content ?? [] : [])).filter(part => part?.type === "output_text").map(part => part.text).join("") || value.output_text || "";
    const u = value.usage ?? {};
    record({ inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, cachedInputTokens: u.input_tokens_details?.cached_tokens ?? 0, reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0 }, value.usage !== undefined);
    return JSON.parse(text);
  };
  log(c.gray(`Judging ${metrics.matching.pairs.length} matched pairs and up to ${judgeSample} unmatched cues with ${JUDGE_MODEL}…`));
  const result = await runJudge({ records: run.records, gold: slice.cues, utterances: slice.utterances, pairs: metrics.matching.pairs, unmatchedOurs: metrics.matching.unmatchedOurs, sample: judgeSample, call,
    shouldStop: () => interrupted || spent > maxCostUsd });
  if (spent > maxCostUsd) log(c.red(`Cost guard: judge stopped at $${spent.toFixed(4)} > --max-cost $${maxCostUsd}.`));
  judge = { model: JUDGE_MODEL, promptVersion: JUDGE_PROMPT_VERSION, ...result, summary: aggregateJudgements(result.results) };
  metrics.usage = summarizeUsage(allUsage);
} else if (args.judge) log(c.yellow("Judge skipped: no cues to judge."));

/* ------------------------------------------------------------------ report */
const lane = tracker.calls.filter(call => call.ms !== undefined);
const report = {
  version: "helix-cue-replay/1",
  privacy: PRIVACY_NOTICE,
  startedAt: new Date(startedWall).toISOString(),
  gold: { file: goldPath, utterances: gold.utterances.length, cues: gold.cues.length, durationSeconds: gold.durationSeconds },
  slice: { from: slice.from, to: slice.to, spanSeconds: slice.spanSeconds, utterances: slice.utterances.length, cues: slice.cues.length },
  config: { speed, mode: args.mode, copilotModel: COPILOT_MODEL, cueModel: CUE_MODEL ?? null, provider: chatProvider?.id ?? null, judgeModel: args.judge ? JUDGE_MODEL : null, dryRun, cuesOnly: args["cues-only"], webGrounding: settings.webGrounding,
    speaker: args.speaker, matchWindow, silenceWindow, maxCostUsd, drainMs, laneTiming, settings },
  sdk: { cueEngine, cuePromptVersion: sdk.CUE_PROMPT_VERSION ?? null, cueLimits: sdk.CUE_LIMITS ?? null, pricingCheckedAt: sdk.PRICING_CHECKED_AT ?? null },
  run: { wallMs: run.wallMs, fedWallMs: run.fedWallMs, submitted: run.submitted, total: run.total, stopped: run.stopped ?? null, drainedClean: run.drainedClean, otherCopilotOutput: run.other,
    provider: { calls: lane.length, failed: lane.filter(call => !call.ok).length, latencyMs: distribution(lane.map(call => call.ms)), byPath: Object.fromEntries([...new Set(lane.map(call => call.path))].map(path => [path, lane.filter(call => call.path === path).length])) } },
  metrics,
  ...(judge ? { judge } : {}),
  cues: run.records,
  goldCues: slice.cues,
  utterances: slice.utterances,
};
report.timeline = buildTimeline(report, false);

mkdirSync(outDir, { recursive: true });
const jsonPath = join(outDir, "report.json"), markdownPath = join(outDir, "report.md");
writeFileSync(jsonPath, scrub(JSON.stringify(report, null, 2)) + "\n");
writeFileSync(markdownPath, scrub(renderMarkdown(report, { timeline: args.timeline })));
console.log(`\n${scrub(renderConsole(report, { json: jsonPath, markdown: markdownPath }))}`);
process.exit(run.stopped || interrupted ? EXIT.notFinished : EXIT.ok);
