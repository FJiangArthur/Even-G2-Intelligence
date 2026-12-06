// node --test scripts/lib/
// End-to-end exercise of the replay pipeline with invented fixtures, a stub copilot that follows
// the CopilotCue contract, and the deterministic dry-run provider. No network, no key.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { aggregateJudgements, computeMetrics, sliceGold, validateGold } from "./cue-eval.mjs";
import { createDryRunFetch, JUDGE_INSTRUCTIONS, JUDGE_SCHEMA, JUDGE_SCHEMA_NAME, judgeInput, runJudge, runReplay, trackFetch } from "./cue-replay-core.mjs";
import { buildTimeline, clock, PRIVACY_NOTICE, renderConsole, renderMarkdown } from "./cue-report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, "../..");
const load = name => validateGold(JSON.parse(readFileSync(join(HERE, "../fixtures", name), "utf8")));

/** Follows the contract: submit() is synchronous, cues arrive later through onCue with the trigger's transcriptId. */
function stubCopilot({ onCue, onUsage }, { delayMs = 5, fetch } = {}) {
  let pending = 0, count = 0;
  return {
    get busy() { return pending > 0; },
    submit(transcriptId, text, speaker) {
      if (!/\d/.test(text)) return;
      const spokenAt = Date.now(); pending++;
      setTimeout(async () => {
        if (fetch) await fetch("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "stub", input: JSON.stringify({ newSpeech: `${speaker}: ${text}` }) }) });
        onUsage({ kind: "cue", model: "stub", inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, reasoningTokens: 0, webSearchCalls: 0, costUsd: 0.001, measured: true });
        onCue({ id: `c${count}`, type: count % 2 ? "math" : "correct", title: `Stub finding ${count++}`, body: "A stub fact. It relates to the line.", trigger: text.slice(0, 30), transcriptId, speaker,
          spokenAt, createdAt: new Date().toISOString(), latencyMs: Date.now() - spokenAt, grounded: "model", sources: [], priority: 1, model: "stub", promptVersion: "stub/1" });
        pending--;
      }, delayMs);
    },
    cancel() { /* nothing in flight to abort in the stub */ },
  };
}

test("runReplay feeds utterances in scaled time and records trigger, lag and usage", async () => {
  const slice = sliceGold(load("gold-mini-en.json"));
  const tracker = trackFetch(createDryRunFetch({ latencyMs: 1 }).fetch);
  const events = [];
  const run = await runReplay({ slice, makeCopilot: hooks => stubCopilot(hooks, { fetch: tracker.fetch }), speed: 400, tracker, drainMs: 2000, quietMs: 60, onProgress: event => events.push(event.type) });
  assert.equal(run.submitted, 18);
  assert.equal(run.stopped, undefined);
  assert.equal(run.drainedClean, true);
  // Lines with a digit: 2, 3, 15.
  assert.deepEqual(run.records.map(r => r.triggerIndex), [2, 3, 15]);
  assert.ok(run.records.every(r => r.triggerSource === "transcriptId" && r.lagSeconds >= 0 && r.lagRealMs >= 0 && r.cue.promptVersion === "stub/1"));
  assert.deepEqual(run.records.map(r => r.triggerSeconds), [9, 15, 77]);
  assert.equal(run.usage.length, 3);
  assert.equal(run.costUsd, 0.003);
  assert.equal(tracker.calls.length, 3);
  assert.ok(tracker.calls.every(call => call.ok && call.path === "api.openai.com/v1/responses"));
  assert.equal(events.filter(type => type === "utterance").length, 18);

  const metrics = computeMetrics({ slice, records: run.records, usage: run.usage });
  assert.equal(metrics.moment.matched, 3);
  assert.equal(metrics.moment.precision, 1);
  assert.equal(metrics.moment.recall, 0.5);
  assert.equal(metrics.usage.costUsd, 0.003);
});

test("runReplay stops at the cost guard and on interrupt", async () => {
  const slice = sliceGold(load("gold-mini-zh.json"));
  const capped = await runReplay({ slice, makeCopilot: hooks => stubCopilot(hooks, { delayMs: 0 }), speed: 200, maxCostUsd: 0.0015, drainMs: 200, quietMs: 30 });
  assert.equal(capped.stopped, "max-cost");
  assert.ok(capped.submitted < slice.utterances.length);
  const interrupted = await runReplay({ slice, makeCopilot: hooks => stubCopilot(hooks), speed: 200, shouldStop: () => true, drainMs: 200, quietMs: 30 });
  assert.equal(interrupted.stopped, "interrupted");
  assert.equal(interrupted.submitted, 0);
});

test("dry-run provider fills a cue-shaped schema, cites when searching, and answers the judge", async () => {
  const { fetch, requests } = createDryRunFetch({ latencyMs: 0 });
  const schema = { type: "object", properties: { cues: { type: "array", items: { type: "object", properties: { type: { type: "string", enum: ["correct", "math"] }, title: { type: "string" }, body: { type: "string" }, trigger: { type: "string" } } } }, notes: { type: "array", items: { type: "string" } } } };
  const post = body => fetch("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify(body) }).then(response => response.json());
  const speech = JSON.stringify({ newSpeech: "Speaker: Okay.\nSpeaker: Budget is 60 euros a day." });
  const first = await post({ model: "m", input: speech, text: { format: { type: "json_schema", name: "x", schema } } });
  const filled = JSON.parse(first.output[0].content[0].text);
  assert.equal(filled.cues.length, 1);
  assert.equal(filled.cues[0].trigger, "Budget is 60 euros a day.");
  assert.match(filled.cues[0].title, /^Dry-run finding /);
  assert.deepEqual(filled.notes, []);
  assert.ok(first.usage.input_tokens > 0);
  // Same request, same answer; no figure in the speech, no cue.
  assert.deepEqual(await post({ model: "m", input: speech, text: { format: { type: "json_schema", name: "x", schema } } }), first);
  const quiet = await post({ model: "m", input: JSON.stringify({ newSpeech: "Speaker: Okay." }), text: { format: { type: "json_schema", name: "x", schema } } });
  assert.deepEqual(JSON.parse(quiet.output[0].content[0].text).cues, []);
  const web = await post({ model: "m", input: speech, tools: [{ type: "web_search" }] });
  assert.equal(web.output[0].type, "web_search_call");
  assert.equal(web.output[1].content[0].annotations[0].url, "https://example.com/dry-run-source");
  const chat = await fetch("https://api.example.com/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: speech }] }) }).then(r => r.json());
  assert.match(chat.choices[0].message.content, /^Dry-run finding /);
  assert.equal(requests.length, 5);
  assert.deepEqual((await fetch("https://api.openai.com/v1/models").then(r => r.json())).data, []);
});

test("judge prompt carries no conversation text and the judge runs over pairs and a sample", async () => {
  // The prompt is static task text: none of the fixture utterances (stand-ins for any transcript) appear in it.
  const gold = load("gold-mini-en.json"), slice = sliceGold(gold);
  for (const u of gold.utterances) if (u.text.length > 12) assert.equal(JUDGE_INSTRUCTIONS.includes(u.text), false);
  assert.deepEqual(JUDGE_SCHEMA.required.sort(), Object.keys(JUDGE_SCHEMA.properties).sort());

  const run = await runReplay({ slice, makeCopilot: hooks => stubCopilot(hooks), speed: 400, drainMs: 1000, quietMs: 60 });
  const metrics = computeMetrics({ slice, records: run.records });
  const input = judgeInput(run.records[0], slice.cues[0], slice.utterances);
  assert.equal(input.conversation.filter(line => line.trigger).length, 1);
  assert.equal(input.reference.title, slice.cues[0].title);
  assert.equal(judgeInput(run.records[0], undefined, slice.utterances).reference, null);

  const { fetch } = createDryRunFetch({ latencyMs: 0 });
  const call = async ({ instructions, input: text, schema, schemaName }) => {
    assert.equal(schemaName, JUDGE_SCHEMA_NAME);
    const value = await fetch("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "judge", instructions, input: text, text: { format: { type: "json_schema", name: schemaName, schema } } }) }).then(r => r.json());
    return JSON.parse(value.output[0].content[0].text);
  };
  const judged = await runJudge({ records: run.records, gold: slice.cues, utterances: slice.utterances, pairs: metrics.matching.pairs, unmatchedOurs: metrics.matching.unmatchedOurs, sample: 5, call });
  assert.equal(judged.requested, 3);
  assert.equal(judged.failed, 0);
  assert.ok(judged.results.every(item => item.kind === "matched" && ["same", "related", "different"].includes(item.verdict.sameFinding)));
  const failing = await runJudge({ records: run.records, gold: slice.cues, utterances: slice.utterances, pairs: metrics.matching.pairs, unmatchedOurs: [], call: async () => { throw new Error("down"); } });
  assert.equal(failing.failed, 3);
  assert.equal(aggregateJudgements(judged.results).matched.n, 3);
});

test("report rendering: privacy notice first, timeline side by side, console summary without speech", async () => {
  const gold = load("gold-mini-zh.json"), slice = sliceGold(gold);
  const run = await runReplay({ slice, makeCopilot: hooks => stubCopilot(hooks), speed: 400, drainMs: 1000, quietMs: 60 });
  const metrics = computeMetrics({ slice, records: run.records, usage: run.usage });
  const report = {
    startedAt: "2026-01-01T00:00:00.000Z", gold: { file: "/tmp/gold-mini-zh.json", utterances: gold.utterances.length, cues: gold.cues.length, durationSeconds: gold.durationSeconds },
    slice: { from: slice.from, to: slice.to }, config: { speed: 400, mode: "general", copilotModel: "stub", cueModel: null, dryRun: true, cuesOnly: false, laneTiming: { cooldownMs: { real: 8000, scaled: 20 } } },
    sdk: { cueEngine: true }, run: { wallMs: run.wallMs, submitted: run.submitted, total: run.total, stopped: null, provider: { calls: 0, failed: 0, latencyMs: { n: 0 } } },
    metrics, cues: run.records, goldCues: slice.cues, utterances: slice.utterances,
  };
  const timeline = buildTimeline(report);
  assert.deepEqual(timeline.map(row => row.index), [2, 3, 5, 7, 8, 12]);
  assert.equal(timeline[0].ours[0].matchedGold, 0);
  assert.equal(buildTimeline(report, true).length, 14);
  const markdown = renderMarkdown(report);
  assert.ok(markdown.indexOf(PRIVACY_NOTICE) < markdown.indexOf("## Headline"));
  assert.match(markdown, /DRY RUN/);
  assert.match(markdown, /\| 0:10 \| 2 \| 高铁大概要3个小时吧。 \| = \[fact_check\] 沪杭高铁最快约45分钟 \| = \(Δ\+0\) #0 \[correct\] Stub finding 0/);
  assert.match(markdown, /## Gold cues we missed/);
  assert.match(markdown, /cooldownMs 8000 ms real → 20 ms/);
  const consoleText = renderConsole(report, { json: "/x/report.json", markdown: "/x/report.md" });
  assert.ok(consoleText.split("\n").length <= 20);
  for (const u of gold.utterances) assert.equal(consoleText.includes(u.text), false);
  assert.match(consoleText, /moment ±2\s+precision 100% · recall 50%/);
  assert.equal(clock(3725), "1:02:05");
});

test("CLI: argument and gold errors are clear, and --dry-run writes a report outside the repository", { skip: existsSync(join(ROOT, "packages/conversation-sdk/dist/index.js")) ? false : "SDK dist not built" }, () => {
  const cli = join(ROOT, "scripts/cue-replay.mjs"), fixture = join(ROOT, "scripts/fixtures/gold-mini-en.json");
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "", NO_COLOR: "1" } });
  assert.match(run().stderr, /exactly one gold file/);
  assert.match(run("/nonexistent/gold.json", "--dry-run").stderr, /Gold file not found/);
  assert.match(run(fixture).stderr, /OPENAI_API_KEY is not set/);
  assert.match(run(fixture, "--dry-run", "--out", join(ROOT, "docs/leak")).stderr, /not under artifacts\//);
  assert.match(run(fixture, "sk-abcdefghijklmnop").stderr, /Do not pass API keys/);
  assert.match(run(join(ROOT, "package.json"), "--dry-run").stderr, /Malformed gold file/);

  const out = mkdtempSync(join(tmpdir(), "cue-replay-"));
  try {
    const result = run(fixture, "--dry-run", "--speed", "100", "--judge", "--drain-ms", "3000", "--out", out);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /DRY RUN/);
    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
    assert.equal(report.version, "helix-cue-replay/1");
    assert.equal(report.run.submitted, 18);
    assert.equal(report.metrics.counts.goldCues, 6);
    assert.equal(report.config.dryRun, true);
    assert.ok(readFileSync(join(out, "report.md"), "utf8").startsWith("# Helix cue replay report\n\n> PRIVATE"));
  } finally { rmSync(out, { recursive: true, force: true }); }
});
