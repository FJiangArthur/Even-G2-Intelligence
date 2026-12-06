// node --test scripts/lib/
// All content here is invented. Never paste real conversation text into this file.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  aggregateJudgements, cleanVerdict, computeMetrics, countSentences, distribution, duplicateTitles, GoldError, isBackchannel, isCjkText, locateByText, locateTrigger,
  mapGoldType, matchCues, percentile, sampleEvenly, silenceMetrics, sliceGold, styleCheck, summarizeUsage, textLength, titleSimilarity, utteranceWeight, validateGold,
} from "./cue-eval.mjs";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../fixtures");
const load = name => validateGold(JSON.parse(readFileSync(join(FIXTURES, name), "utf8")));
const ours = (n, triggerIndex, extra = {}) => ({ n, triggerIndex, triggerSource: "transcriptId", lagSeconds: 4, lagRealMs: 500, emittedTranscriptSeconds: 0, cue: { type: "math", title: `Finding ${n}`, body: "One fact. How it relates.", grounded: "model", sources: [], latencyMs: 500, ...extra } });

test("validateGold normalizes the fixtures and keeps original indices", () => {
  for (const [name, utterances, cues] of [["gold-mini-en.json", 18, 6], ["gold-mini-zh.json", 14, 6]]) {
    const gold = load(name);
    assert.equal(gold.utterances.length, utterances);
    assert.equal(gold.cues.length, cues);
    assert.deepEqual(gold.utterances.map(u => u.index), [...gold.utterances.keys()]);
    for (const cue of gold.cues) assert.ok(gold.utterances[cue.triggerIndex]);
  }
});

test("validateGold rejects malformed files without echoing their text", () => {
  const good = { utterances: [{ t: 1, text: "secret words" }], cues: [] };
  const cases = [
    [[], /top level/], [{ cues: [] }, /utterances/], [{ utterances: [], cues: [] }, /non-empty/], [{ utterances: good.utterances }, /`cues`/],
    [{ utterances: [{ t: "1", text: "secret words" }], cues: [] }, /utterances\[0\]\.t/], [{ utterances: [{ t: 1 }], cues: [] }, /utterances\[0\]\.text/],
    [{ utterances: [{ t: 5, text: "a" }, { t: 2, text: "secret words" }], cues: [] }, /backwards/],
    [{ ...good, cues: [{ title: "x", body: "y", triggerUtteranceIndex: 3 }] }, /triggerUtteranceIndex/],
    [{ ...good, cues: [{ title: "", body: "y", triggerUtteranceIndex: 0 }] }, /title/],
  ];
  for (const [raw, pattern] of cases) {
    assert.throws(() => validateGold(raw), error => error instanceof GoldError && pattern.test(error.message) && !/secret/.test(error.message));
  }
  // durationSeconds shorter than the last utterance is replaced by the last utterance time.
  assert.equal(validateGold({ durationSeconds: 3, utterances: [{ t: 1, text: "a" }, { t: 9, text: "b" }], cues: [] }).durationSeconds, 9);
});

test("sliceGold keeps cues by trigger and clamps the span", () => {
  const gold = load("gold-mini-en.json");
  const slice = sliceGold(gold, 20, 60);
  assert.deepEqual(slice.utterances.map(u => u.index), [4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(slice.cues.map(c => c.triggerIndex), [5, 10]);
  assert.equal(slice.spanSeconds, 40);
  assert.equal(sliceGold(gold).spanSeconds, 100);
  assert.throws(() => sliceGold(gold, 50, 50), GoldError);
  assert.throws(() => sliceGold(gold, 500, 600), /no utterances/);
});

test("script detection, length and sentence counting", () => {
  assert.equal(isCjkText("西湖环湖一圈约15公里"), true);
  assert.equal(isCjkText("Torre is 1,993 m"), false);
  assert.equal(isCjkText("GPU 很贵"), true);
  assert.equal(isCjkText("12345"), false);
  assert.equal(textLength("a𝒳b"), 3);
  assert.equal(countSentences(""), 0);
  assert.equal(countSentences("No terminator here"), 1);
  assert.equal(countSentences("Costs 3.5 million in v0.17 per example.com. That is double."), 2);
  assert.equal(countSentences("One. Two! Three?"), 3);
  assert.equal(countSentences("每晚600元住2晚是1200元。比预算多200元。"), 2);
  assert.equal(countSentences("He said \"no.\" Then left."), 2);
});

test("styleCheck applies Latin and CJK limits and flags questions and advice", () => {
  assert.deepEqual(styleCheck({ title: "60 € × 2 × 6 = 720 €, not 500", body: "Two riders at 60 € a day for six days is 720 €. The 500 € figure is 220 € short." }).violations, []);
  const long = styleCheck({ title: "T".repeat(57), body: `${"word ".repeat(70)}. Two. Three.` });
  assert.deepEqual(long.violations, ["title-too-long", "body-too-long", "body-too-many-sentences"]);
  const zh = styleCheck({ title: "字".repeat(29), body: "句".repeat(181) });
  assert.equal(zh.script, "cjk");
  assert.deepEqual([zh.titleLimit, zh.bodyLimit], [28, 180]);
  assert.deepEqual(zh.violations, ["title-too-long", "body-too-long"]);
  assert.deepEqual(styleCheck({ title: "字".repeat(28), body: "句".repeat(180) }).violations, []);
  assert.deepEqual(styleCheck({ title: "About the tower.", body: "You should ask them about the height?" }).violations, ["title-trailing-period", "question", "advice"]);
  assert.deepEqual(styleCheck({ title: "", body: "" }).violations, ["title-empty", "body-empty"]);
});

test("backchannel and short-utterance detection", () => {
  for (const text of ["Yeah.", "Mm-hmm.", "Okay, right.", "No idea.", "嗯。", "好的。", "对对对", "行，可以。", "Yeah yeah okay sure right", ""]) assert.equal(isBackchannel(text), true, text);
  for (const text of ["It's about 600 kilometers along the coast, I think.", "About 40 percent.", "高铁大概要3个小时吧。", "票价73块", "We should book the hostels this week."]) assert.equal(isBackchannel(text), false, text);
  assert.equal(utteranceWeight("Budget is 60 euros"), 4);
  assert.equal(utteranceWeight("西湖很大"), 2);
});

test("percentile and distribution", () => {
  assert.equal(percentile([], 50), undefined);
  assert.equal(percentile([5], 90), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.deepEqual(distribution([]), { n: 0 });
  assert.deepEqual(distribution([4, 2, undefined, 6]), { n: 3, min: 2, p50: 4, p90: 6, max: 6, mean: 4 });
  assert.deepEqual(sampleEvenly([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 3), [0, 3, 6]);
  assert.deepEqual(sampleEvenly([1, 2], 5), [1, 2]);
});

test("locateTrigger prefers transcriptId, then the quoted words, then the last line", () => {
  const submitted = [{ index: 7, text: "The route is about 600 kilometers along the coast." }, { index: 8, text: "Okay." }, { index: 9, text: "Budget is 60 euros a day each." }];
  const ids = new Map([["u7", 7], ["u8", 8], ["u9", 9]]);
  assert.deepEqual(locateTrigger({ transcriptId: "u9", trigger: "about 600 kilometers" }, submitted, ids), { index: 9, source: "transcriptId", textIndex: 7 });
  assert.deepEqual(locateTrigger({ transcriptId: "gone", trigger: "about 600 kilometers" }, submitted, ids), { index: 7, source: "trigger-text", textIndex: 7 });
  assert.deepEqual(locateTrigger({ trigger: "nothing like any line" }, submitted, ids), { index: 9, source: "last-submitted" });
  assert.deepEqual(locateTrigger({}, [], ids), { index: undefined, source: "none" });
  assert.equal(locateByText("预算每晚600", [{ index: 3, text: "晚上住湖滨，预算每晚600，2晚一共1000。" }]).index, 3);
});

test("matchCues is one-to-one, closest first, within the window", () => {
  const gold = [{ goldIndex: 0, triggerIndex: 10 }, { goldIndex: 1, triggerIndex: 12 }, { goldIndex: 2, triggerIndex: 40 }];
  const mine = [{ n: 0, triggerIndex: 11 }, { n: 1, triggerIndex: 12 }, { n: 2, triggerIndex: 13 }, { n: 3, triggerIndex: 43 }, { n: 4, triggerIndex: undefined }];
  const result = matchCues(mine, gold, 2);
  assert.deepEqual(result.pairs.map(p => [p.ours.n, p.gold.goldIndex, p.distance]), [[0, 0, 1], [1, 1, 0]]);
  assert.deepEqual(result.unmatchedOurs.map(c => c.n), [2, 3, 4]);
  assert.deepEqual(result.unmatchedGold.map(c => c.goldIndex), [2]);
  // A wider window picks up the far pair; two of ours on one gold cue still match it only once.
  assert.equal(matchCues(mine, gold, 3).pairs.length, 3);
  assert.equal(matchCues([{ n: 0, triggerIndex: 5 }, { n: 1, triggerIndex: 5 }], [{ goldIndex: 0, triggerIndex: 5 }], 2).pairs.length, 1);
  assert.deepEqual(matchCues([], gold, 2).pairs, []);
});

test("silenceMetrics counts cues in gold-quiet stretches", () => {
  const utterances = Array.from({ length: 30 }, (_, index) => ({ index }));
  const gold = [{ triggerIndex: 5 }, { triggerIndex: 20 }];
  const result = silenceMetrics([{ n: 0, triggerIndex: 6 }, { n: 1, triggerIndex: 12 }, { n: 2, triggerIndex: 28 }, { n: 3, triggerIndex: 22 }], gold, utterances, 3);
  assert.equal(result.cuesInQuiet, 2);
  assert.deepEqual(result.cues, [1, 2]);
  assert.equal(result.shareInQuiet, 0.5);
  assert.equal(result.precision, 0.5);
  assert.equal(result.quietUtterances, 16); // 30 minus 2..8 and 17..23
  assert.equal(result.quietKept, 0.875);
  assert.equal(silenceMetrics([], gold, utterances, 3).precision, undefined);
});

test("duplicate and near-duplicate titles", () => {
  const cues = [{ n: 0, title: "Torre: 1,993 m" }, { n: 1, title: "torre 1993 M" }, { n: 2, title: "Torre: 1,993 m high" }, { n: 3, title: "Alfa Pendular" }];
  const result = duplicateTitles(cues);
  assert.deepEqual(result.exact, [{ title: "Torre: 1,993 m", cues: [0, 1] }]);
  assert.equal(result.duplicateCues, 1);
  assert.equal(result.near.length, 2);
  assert.equal(titleSimilarity("abc", "abc"), 1);
  assert.equal(titleSimilarity("abc", "xyz"), 0);
});

test("mapGoldType maps analyst labels loosely", () => {
  assert.equal(mapGoldType("fact_check"), "correct");
  assert.equal(mapGoldType("Arithmetic"), "math");
  assert.equal(mapGoldType("entity"), "background");
  assert.equal(mapGoldType("something new"), "other");
  assert.equal(mapGoldType(undefined), "other");
});

test("summarizeUsage totals cost and tokens and counts unpriced calls", () => {
  const usage = summarizeUsage([
    { kind: "copilot", model: "m1", inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0, reasoningTokens: 0, webSearchCalls: 0, costUsd: 0.002, measured: true },
    { kind: "cue", model: "m2", inputTokens: 500, outputTokens: 50, webSearchCalls: 1, costUsd: 0.011, measured: true },
    { kind: "cue", model: "m3", inputTokens: 10, outputTokens: 5, measured: false },
  ]);
  assert.equal(usage.calls, 3);
  assert.equal(usage.costUsd, 0.013);
  assert.equal(usage.unpricedCalls, 1);
  assert.equal(usage.estimatedCalls, 1);
  assert.equal(usage.inputTokens, 1510);
  assert.equal(usage.webSearchCalls, 1);
  assert.equal(usage.byKind.cue.calls, 2);
});

test("computeMetrics on the English fixture", () => {
  const slice = sliceGold(load("gold-mini-en.json"));
  // Ours: exact hit on 2, one late on 3 (trigger 4, a backchannel line), a hit on 15, a cue in a quiet stretch (8), a duplicate title.
  const records = [
    ours(0, 2, { type: "correct", title: "Lisbon–Porto is 310 km", grounded: "web", sources: [{ url: "https://example.com/a", title: "a" }] }),
    ours(1, 4), ours(2, 15, { title: "60 × 2 × 6 = 720" }), ours(3, 8, { type: "caveat", title: "60 × 2 × 6 = 720!" }),
  ];
  records[1].textTriggerIndex = 3;
  const m = computeMetrics({ slice, records, usage: [], matchWindow: 1, silenceWindow: 1 });
  assert.deepEqual(m.counts, { utterances: 18, oursCues: 4, goldCues: 6, minutes: 1.67, unlocatedCues: 0 });
  assert.equal(m.rate.oursPerMinute, 2.4);
  assert.equal(m.rate.goldPerMinute, 3.6);
  assert.equal(m.moment.matched, 3);
  assert.equal(m.moment.precision, 0.75);
  assert.equal(m.moment.recall, 0.5);
  assert.equal(m.moment.f1, 0.6);
  assert.deepEqual(m.matching.pairs, [{ ours: 0, gold: 0, distance: 0 }, { ours: 1, gold: 1, distance: 1 }, { ours: 2, gold: 5, distance: 0 }]);
  assert.deepEqual(m.matching.unmatchedGold, [2, 3, 4]);
  assert.equal(m.silence.cuesInQuiet, 1);
  assert.equal(m.silence.precision, 0.75);
  assert.deepEqual(m.backchannel.list, [1]);
  assert.equal(m.trigger.idDisagreesWithQuote, 1);
  assert.deepEqual(m.types.ours, { correct: 1, math: 2, caveat: 1 });
  assert.equal(m.types.agreementOnMatched, 1);
  assert.equal(m.grounding.web, 1);
  assert.equal(m.grounding.withSourcesShare, 0.25);
  assert.equal(m.grounding.goldNeedsWeb, 3);
  assert.equal(m.duplicates.duplicateCues, 1);
  assert.equal(m.style.ours.clean, 4);
  assert.equal(m.style.gold.clean, 6);
  assert.equal(m.lag.transcriptSeconds.p50, 4);
  assert.equal(m.windows.length, 1);
  assert.deepEqual([m.windows[0].oursCues, m.windows[0].goldCues, m.windows[0].precision, m.windows[0].recall], [4, 6, 0.75, 0.5]);
});

test("computeMetrics on the Chinese fixture uses CJK limits, windows and an empty run", () => {
  const slice = sliceGold(load("gold-mini-zh.json"));
  const empty = computeMetrics({ slice, records: [] });
  assert.equal(empty.moment.precision, undefined);
  assert.equal(empty.moment.recall, 0);
  assert.equal(empty.style.gold.script.cjk, 6);
  assert.equal(empty.style.gold.clean, 6);
  assert.deepEqual(empty.types.goldMapped, { correct: 1, math: 2, background: 2, define: 1 });
  const m = computeMetrics({ slice, records: [ours(0, 3, { title: "73×4×2=584元", body: "73元乘4人乘往返是584元。比500多84元。" }), ours(1, 12)], windowSeconds: 30 });
  assert.equal(m.moment.recall, 0.333);
  assert.equal(m.windows.length, 3);
  assert.deepEqual(m.windows.map(w => w.goldCues), [3, 2, 1]);
  assert.deepEqual(m.windows.map(w => w.oursCues), [1, 0, 1]);
  assert.equal(m.windows[2].toSeconds, 78);
});

test("judge verdicts are clamped and aggregated", () => {
  assert.equal(cleanVerdict(null, true), undefined);
  assert.equal(cleanVerdict({ specific: 1 }, false), undefined);
  assert.equal(cleanVerdict({ sameFinding: "none", specific: 1, sourced: 1, tiesBack: 1, worthShowing: 1 }, true), undefined);
  const a = cleanVerdict({ sameFinding: "same", better: "ours", specific: 9, sourced: 2, tiesBack: 2, worthShowing: 2, violations: ["advice", "made-up"], note: " ok " }, true);
  assert.deepEqual(a, { sameFinding: "same", better: "ours", specific: 2, sourced: 2, tiesBack: 2, worthShowing: 2, violations: ["advice"], note: "ok" });
  const b = cleanVerdict({ sameFinding: "none", better: "none", specific: 0, sourced: 1, tiesBack: 2, worthShowing: 0, violations: [], note: "" }, false);
  assert.equal("sameFinding" in b, false);
  const summary = aggregateJudgements([{ kind: "matched", n: 0, verdict: a }, { kind: "unmatched", n: 1, verdict: b }]);
  assert.equal(summary.matched.sameFindingShare, 1);
  assert.equal(summary.all.specific, 1);
  assert.equal(summary.all.violationFreeShare, 0.5);
  assert.deepEqual(summary.all.violations, { advice: 1 });
  assert.deepEqual(aggregateJudgements([]).all, { n: 0 });
});
