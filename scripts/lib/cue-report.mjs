// Report rendering for scripts/cue-replay.mjs: Markdown summary and the one-screen console summary.
// Pure functions of the report object; no I/O.
import { mapGoldType } from "./cue-eval.mjs";

export const PRIVACY_NOTICE = "PRIVATE: this report quotes the replayed conversation and the reference cues. Keep it out of version control (the default output directory, artifacts/, is gitignored) and do not paste or share it.";

const pct = value => (value === undefined || value === null ? "n/a" : `${Math.round(value * 100)}%`);
const num = (value, unit = "") => (value === undefined || value === null ? "n/a" : `${value}${unit}`);
const usd = value => (value === undefined ? "n/a" : value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);
export function clock(seconds) {
  if (!Number.isFinite(seconds)) return "--:--";
  const s = Math.max(0, Math.floor(seconds)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
}
const cell = (text, max = 90) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return (chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat).replace(/\|/g, "\\|");
};
const dist = (d, unit = "") => (d?.n ? `p50 ${d.p50}${unit} · p90 ${d.p90}${unit} · max ${d.max}${unit} (n=${d.n})` : "n/a (no cues)");
const mix = counts => Object.entries(counts ?? {}).sort((a, b) => b[1] - a[1]).map(([key, value]) => `${key} ${value}`).join(" · ") || "none";
const table = (head, rows) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map(row => `| ${row.join(" | ")} |`)].join("\n");

/**
 * Side-by-side timeline rows: one per utterance that triggered a gold cue or one of ours
 * (`all` = every utterance). Each row carries the cues attached to that utterance.
 */
export function buildTimeline(report, all = false) {
  const matchedOurs = new Map(report.metrics.matching.pairs.map(pair => [pair.ours, pair])), matchedGold = new Set(report.metrics.matching.pairs.map(pair => pair.gold));
  const ours = new Map(), gold = new Map();
  for (const record of report.cues) if (Number.isInteger(record.triggerIndex)) ours.set(record.triggerIndex, [...(ours.get(record.triggerIndex) ?? []), record]);
  for (const cue of report.goldCues) gold.set(cue.triggerIndex, [...(gold.get(cue.triggerIndex) ?? []), cue]);
  return report.utterances.filter(u => all || ours.has(u.index) || gold.has(u.index)).map(u => ({
    index: u.index, t: u.t, text: u.text,
    gold: (gold.get(u.index) ?? []).map(cue => ({ goldIndex: cue.goldIndex, title: cue.title, type: cue.type, matched: matchedGold.has(cue.goldIndex) })),
    ours: (ours.get(u.index) ?? []).map(record => ({ n: record.n, title: record.cue.title, type: record.cue.type, lagSeconds: record.lagSeconds, matchedGold: matchedOurs.get(record.n)?.gold, distance: matchedOurs.get(record.n)?.distance })),
  }));
}

export function renderMarkdown(report, { timeline = "cues" } = {}) {
  const m = report.metrics, c = report.config, out = [];
  out.push(`# Helix cue replay report`, "", `> ${PRIVACY_NOTICE}`, "");
  if (c.dryRun) out.push("> DRY RUN: every provider reply came from a deterministic fake. The numbers below prove the pipeline runs; they say nothing about cue quality.", "");
  if (report.run.stopped) out.push(`> INCOMPLETE: the replay stopped early (${report.run.stopped}) after ${report.run.submitted} of ${report.run.total} utterances. Metrics cover the whole slice, so recall is understated.`, "");
  if (!report.sdk.cueEngine) out.push("> The SDK build shows no cue engine (no `onCue` call in dist/copilot.js). Zero cues below means \"not implemented in this build\", not \"stayed silent\".", "");
  out.push(table(["", ""], [
    ["Gold", `${cell(String(report.gold.file).split(/[\\/]/).pop(), 60)} · ${report.gold.utterances} utterances · ${report.gold.cues} cues · ${clock(report.gold.durationSeconds)}`],
    ["Slice", `${clock(report.slice.from)} to ${clock(report.slice.to)} · ${m.counts.utterances} utterances · ${m.counts.goldCues} gold cues`],
    ["Run", `${report.startedAt} · speed ${c.speed}x · wall ${Math.round(report.run.wallMs / 1000)} s · mode ${c.mode} · ${c.cuesOnly ? "cues only" : "all copilot sections on"}`],
    ["Models", `detect ${c.copilotModel} · write ${c.cueModel ?? "(same)"}${c.provider ? ` · provider ${c.provider}` : ""}${report.judge ? ` · judge ${c.judgeModel}` : ""}`],
    ["Lane timing", Object.entries(c.laneTiming ?? {}).map(([key, value]) => `${key} ${value.real} ms real → ${value.scaled} ms`).join(" · ") || "SDK defaults (unscaled)"],
    ["Prompt versions", [...new Set(report.cues.map(record => record.cue.promptVersion).filter(Boolean))].join(", ") || "n/a"],
  ]), "");

  out.push("## Headline", "", table(["Metric", "Ours", "Gold", "Note"], [
    ["Cues", m.counts.oursCues, m.counts.goldCues, `ratio ${num(m.rate.ratio)}`],
    ["Cues per minute", m.rate.oursPerMinute, m.rate.goldPerMinute, `over ${m.counts.minutes} min`],
    ["Moment precision", pct(m.moment.precision), "", `${m.moment.matched} of our ${m.moment.ours} cues fall within ±${m.moment.window} utterances of a gold cue`],
    ["Moment recall", pct(m.moment.recall), "", `${m.moment.matched} of ${m.moment.gold} gold cues matched (each at most once) · F1 ${num(m.moment.f1)}`],
    ["Silence precision", pct(m.silence.precision), "", `${m.silence.cuesInQuiet} of our cues landed where the gold stayed silent for ±${m.silence.window} utterances (lower count is better)`],
    ["Quiet stretches kept quiet", pct(m.silence.quietKept), "", `${m.silence.quietUtterances} gold-quiet utterances`],
    ["Cues on short / backchannel lines", m.backchannel.cues, "", `${pct(m.backchannel.share)} of ours; should be 0`],
    ["Lag, transcript seconds", dist(m.lag.transcriptSeconds, " s"), "", `as replayed at ${c.speed}x (provider time is inflated ${c.speed}x)`],
    ["Lag, real ms", dist(m.lag.realMs, " ms"), "", "wall clock, trigger submitted → cue; lower bound for live lag"],
    ["Web-grounded", `${m.grounding.web} (${pct(m.grounding.webShare)})`, `${m.grounding.goldNeedsWeb} (${pct(m.grounding.goldNeedsWebShare)}) need web`, `${m.grounding.withSources} with sources (${pct(m.grounding.withSourcesShare)}); ${m.grounding.webWithoutSources} claim web but list none`],
    ["Pipeline", `${m.pipeline.detectPasses} detect passes · ${m.pipeline.writeCalls} web writes`, "", `${m.pipeline.webCues} web cues (yield ${pct(m.pipeline.writeYield)} of writes) · ${m.pipeline.modelCues} from the detect pass alone`],
    ["Style-clean cues", `${m.style.ours.clean} (${pct(m.style.ours.cleanShare)})`, `${m.style.gold.clean} (${pct(m.style.gold.cleanShare)})`, "mechanical checks only"],
    ["Duplicate titles", m.duplicates.duplicateCues, "", `${m.duplicates.near.length} near-duplicate pairs`],
    [c.dryRun ? "Cost (fake tokens at list prices; nothing was billed)" : "Cost", usd(m.usage.costUsd), "", `${m.usage.calls} calls · ${m.usage.inputTokens} in / ${m.usage.outputTokens} out tokens · ${m.usage.webSearchCalls} web searches${m.usage.unpricedCalls ? ` · ${m.usage.unpricedCalls} unpriced calls not counted` : ""}`],
  ]), "");

  out.push("## How to read the timing", "",
    `The replay ran at ${c.speed}x. Timers inside the lane were scaled by the same factor (see Lane timing above), but a provider call takes the same wall time at any speed: a call that takes 3 s is ${3 * c.speed} transcript seconds here. Three consequences. (1) "Lag, transcript seconds" overstates live lag and "Lag, real ms" understates it; live lag lies between them. (2) Speech arrives ${c.speed}x faster than the two web writers can work, and the SDK drops web candidates that wait more than 20 s (wall) or would land after 60 s, so above 1x the replay loses web cues that a live session would show: recall and the web share are lower bounds. (3) Each pass sees more speech than it would live, which shifts which utterance a cue is attributed to. Re-run a slice with \`--speed 1\` before quoting a lag or a web-cue count.`, "",
    `Provider calls: ${report.run.provider.calls} · latency ${dist(report.run.provider.latencyMs, " ms")} · ${report.run.provider.failed} failed.`, "");

  out.push("## Per 5-minute window", "", table(["Window", "Utterances", "Ours", "Gold", "Ours/min", "Gold/min", "Precision", "Recall", "In quiet", "Backchannel", "Lag p50 (s)"],
    m.windows.map(w => [`${clock(w.fromSeconds)}–${clock(w.toSeconds)}`, w.utterances, w.oursCues, w.goldCues, w.oursPerMinute, w.goldPerMinute, pct(w.precision), pct(w.recall), w.cuesInQuiet, w.backchannelCues, num(w.lagP50Seconds)])), "");

  out.push("## Types", "", `- Ours: ${mix(m.types.ours)}${m.types.unknownOurs ? ` (${m.types.unknownOurs} with a type outside the contract)` : ""}`,
    `- Gold (analyst labels): ${mix(m.types.gold)}`, `- Gold mapped loosely to Helix types: ${mix(m.types.goldMapped)}`,
    `- Type agreement on matched pairs: ${pct(m.types.agreementOnMatched)} of ${m.types.agreementCompared} (informational; the taxonomies differ)`,
    `- Trigger located by: ${mix(m.trigger.bySource)}; id and quoted words disagree on ${m.trigger.idDisagreesWithQuote} of ${m.trigger.idAndQuoteCompared}`, "");

  const style = (label, s) => [label, s.n, dist(s.titleLength), s.titleOverLimit, dist(s.bodyLength), s.bodyOverLimit, dist(s.sentences), s.tooManySentences, s.titleTrailingPeriod, s.question, s.advice];
  out.push("## Style", "", `Targets: title ≤ ${m.style.targets.title.latin} Latin / ${m.style.targets.title.cjk} CJK characters; body ≤ ${m.style.targets.body.latin} Latin / ${m.style.targets.body.cjk} CJK; ${m.style.targets.sentences.min}–${m.style.targets.sentences.max} sentences.`, "",
    table(["", "n", "Title length", "Over", "Body length", "Over", "Sentences", "> 2", "Title ends in period", "Question", "Advice opener"], [style("Ours", m.style.ours), style("Gold", m.style.gold)]), "");
  if (m.duplicates.exact.length) out.push("Duplicate titles:", "", ...m.duplicates.exact.map(group => `- ${cell(group.title, 80)} (cues ${group.cues.map(n => `#${n}`).join(", ")})`), "");

  if (report.judge) {
    const j = report.judge.summary, row = (label, g) => [label, g.n, num(g.specific), num(g.sourced), num(g.tiesBack), num(g.worthShowing), pct(g.violationFreeShare), mix(g.violations)];
    out.push("## Judge", "", `Model ${c.judgeModel}, prompt ${report.judge.promptVersion}. Scores are 0–2 means. ${report.judge.failed} of ${report.judge.requested} verdicts failed; ${report.judge.unmatchedSampled} of ${report.judge.unmatchedTotal} unmatched cues were sampled. A model judging a model: treat it as a screen, then read the cues.`, "",
      table(["Group", "n", "Specific", "Sourced", "Ties back", "Worth showing", "Violation-free", "Violations"], [row("Matched to gold", j.matched), row("Unmatched (sample)", j.unmatched), row("All judged", j.all)]), "",
      `Matched pairs: same finding ${pct(j.matched.sameFindingShare)} (${mix(j.matched.sameFinding)}) · better: ${mix(j.matched.better)}`, "");
  }

  const rows = buildTimeline(report, timeline === "all");
  const verdicts = new Map((report.judge?.results ?? []).map(item => [item.n, item.verdict]));
  out.push("## Timeline", "", `${timeline === "all" ? "Every utterance" : "Utterances that triggered a cue on either side"}. \`=\` marks a matched pair (Δ = our trigger minus the gold trigger, in utterances); lag is transcript seconds.`, "",
    table(["Time", "#", "Utterance", "Gold cue", "Our cue"], rows.map(row => [
      clock(row.t), row.index, cell(row.text),
      row.gold.map(g => `${g.matched ? "= " : ""}[${cell(g.type, 14)}] ${cell(g.title, 60)}`).join("<br>"),
      row.ours.map(o => `${o.matchedGold !== undefined ? `= (Δ${o.distance >= 0 ? "+" : ""}${o.distance}) ` : ""}#${o.n} [${o.type}] ${cell(o.title, 60)} · +${num(o.lagSeconds, " s")}${verdicts.has(o.n) ? ` · judge ${verdicts.get(o.n).worthShowing}/2${verdicts.get(o.n).violations.length ? ` ✗ ${verdicts.get(o.n).violations.join(",")}` : ""}` : ""}`).join("<br>"),
    ])), "");

  const goldByIndex = new Map(report.goldCues.map(cue => [cue.goldIndex, cue]));
  if (m.matching.unmatchedGold.length) out.push("## Gold cues we missed", "", ...m.matching.unmatchedGold.map(index => { const cue = goldByIndex.get(index); return `- ${clock(cue.t)} · #${cue.triggerIndex} · [${cell(cue.type, 14)} → ${mapGoldType(cue.type)}]${cue.needsWeb ? " (web)" : ""} ${cell(cue.title, 80)}`; }), "");
  const byN = new Map(report.cues.map(record => [record.n, record]));
  if (m.matching.unmatchedOurs.length) out.push("## Our cues with no gold counterpart", "", ...m.matching.unmatchedOurs.map(n => { const record = byN.get(n); return `- ${clock(record.triggerSeconds)} · #${num(record.triggerIndex)} · [${record.cue.type}] ${cell(record.cue.title, 80)}${m.silence.cues.includes(n) ? " · in a gold-quiet stretch" : ""}${m.backchannel.list.includes(n) ? " · on a backchannel line" : ""}`; }), "");
  out.push("## Our cues in full", "", ...report.cues.flatMap(record => [`**#${record.n} [${record.cue.type}] ${cell(record.cue.title, 120)}** · ${clock(record.triggerSeconds)} · +${num(record.lagSeconds, " s")} / ${num(record.lagRealMs, " ms")} real · ${record.cue.grounded ?? "?"}${record.cue.sources?.length ? ` · ${record.cue.sources.length} sources` : ""}`, "", cell(record.cue.body, 400), ""]));
  return `${out.join("\n").trimEnd()}\n`;
}

/** One screen for the terminal. No conversation text: titles stay in the report files. */
export function renderConsole(report, paths = {}) {
  const m = report.metrics, c = report.config, lines = [];
  lines.push(`Helix cue replay${c.dryRun ? " (DRY RUN: fake provider, numbers are not quality)" : ""}`);
  lines.push(`  slice           ${clock(report.slice.from)}–${clock(report.slice.to)} · ${m.counts.utterances} utterances · speed ${c.speed}x · wall ${Math.round(report.run.wallMs / 1000)} s${report.run.stopped ? ` · STOPPED EARLY (${report.run.stopped})` : ""}`);
  lines.push(`  cues            ours ${m.counts.oursCues} (${m.rate.oursPerMinute}/min) · gold ${m.counts.goldCues} (${m.rate.goldPerMinute}/min)`);
  lines.push(`  moment ±${m.moment.window}       precision ${pct(m.moment.precision)} · recall ${pct(m.moment.recall)} · F1 ${num(m.moment.f1)} · matched ${m.moment.matched}`);
  lines.push(`  silence ±${m.silence.window}      precision ${pct(m.silence.precision)} · ${m.silence.cuesInQuiet} cues in gold-quiet stretches · ${m.backchannel.cues} on short/backchannel lines`);
  lines.push(`  lag             transcript ${dist(m.lag.transcriptSeconds, " s")}`);
  lines.push(`                  real       ${dist(m.lag.realMs, " ms")}`);
  lines.push(`  types           ${mix(m.types.ours)}`);
  lines.push(`  grounding       web ${pct(m.grounding.webShare)} · with sources ${pct(m.grounding.withSourcesShare)} · gold needs web ${pct(m.grounding.goldNeedsWebShare)}`);
  lines.push(`  style           clean ${pct(m.style.ours.cleanShare)} · title over ${m.style.ours.titleOverLimit} · body over ${m.style.ours.bodyOverLimit} · >2 sentences ${m.style.ours.tooManySentences} · questions ${m.style.ours.question} · advice ${m.style.ours.advice} · duplicate titles ${m.duplicates.duplicateCues}`);
  if (report.judge) { const j = report.judge.summary; lines.push(`  judge           n ${j.all.n} · specific ${num(j.all.specific)} · sourced ${num(j.all.sourced)} · ties back ${num(j.all.tiesBack)} · worth ${num(j.all.worthShowing)} (0–2) · same finding ${pct(j.matched.sameFindingShare)} · violation-free ${pct(j.all.violationFreeShare)}`); }
  lines.push(`  cost            ${usd(m.usage.costUsd)}${c.dryRun ? " (fake tokens; nothing billed)" : ""} · ${m.usage.calls} calls · ${m.usage.inputTokens} in / ${m.usage.outputTokens} out tokens · ${m.usage.webSearchCalls} web searches${m.usage.unpricedCalls ? ` · ${m.usage.unpricedCalls} unpriced` : ""}`);
  if (!report.sdk.cueEngine) lines.push("  note            this SDK build has no cue engine; zero cues is expected until it is rebuilt");
  if (paths.markdown) lines.push(`  report          ${paths.markdown}`, `                  ${paths.json}`, "                  (private: quotes the conversation; never commit or share these files)");
  return lines.join("\n");
}
