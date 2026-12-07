// Pure scoring, matching and statistics for the live-cue replay evaluator (scripts/cue-replay.mjs).
// No I/O, no clock, no network: everything here is deterministic and unit-tested in cue-eval.test.mjs.
//
// Vocabulary
//   gold   A reference record: timestamped utterances plus the cues a reference product showed.
//   ours   Cues Helix emitted while the same utterances were replayed through ConversationCopilot.
//   moment The utterance a cue reacts to (its trigger). Cues are compared by moment, not by wording.

/* ------------------------------------------------------------------ style targets */
export const STYLE_TARGETS = Object.freeze({
  title: { latin: 56, cjk: 28 },
  body: { latin: 300, cjk: 180 },
  sentences: { min: 1, max: 2 },
});
export const CUE_TYPES = Object.freeze(["correct", "math", "counter", "answer", "background", "caveat", "support", "define"]);
export const DEFAULTS = Object.freeze({ matchWindow: 2, silenceWindow: 5, windowSeconds: 300 });

/** Loose aliases from analyst taxonomies to Helix cue types. Unknown labels map to "other". */
const TYPE_ALIASES = Object.freeze({
  correct: "correct", correction: "correct", fact_check: "correct", factcheck: "correct", asr_fix: "correct", fix: "correct",
  math: "math", arithmetic: "math", calculation: "math",
  counter: "counter", counterpoint: "counter", rebuttal: "counter", reframe: "counter",
  answer: "answer", question: "answer",
  background: "background", entity: "background", spec: "background", mechanism: "background", method: "background", context: "background",
  caveat: "caveat", risk: "caveat", limit: "caveat", implication: "caveat",
  support: "support", sourcing: "support", evidence: "support",
  define: "define", definition: "define", term: "define", jargon: "define",
});
export function mapGoldType(label) {
  const key = String(label ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return TYPE_ALIASES[key] ?? "other";
}

/* ------------------------------------------------------------------ gold files */
export class GoldError extends Error { constructor(message) { super(message); this.name = "GoldError"; } }

/**
 * Validates a parsed gold file and returns a normalized copy. Error messages name positions and
 * fields only, never the conversation text, so they are safe to print.
 */
export function validateGold(raw) {
  const fail = message => { throw new GoldError(`Malformed gold file: ${message}`); };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("the top level must be an object with `utterances` and `cues`.");
  if (!Array.isArray(raw.utterances) || raw.utterances.length === 0) fail("`utterances` must be a non-empty array.");
  if (!Array.isArray(raw.cues)) fail("`cues` must be an array (it may be empty).");
  let previous = -Infinity;
  const utterances = raw.utterances.map((item, index) => {
    if (typeof item !== "object" || item === null) fail(`utterances[${index}] must be an object.`);
    if (typeof item.t !== "number" || !Number.isFinite(item.t) || item.t < 0) fail(`utterances[${index}].t must be a non-negative number of seconds.`);
    if (typeof item.text !== "string") fail(`utterances[${index}].text must be a string.`);
    if (item.t < previous) fail(`utterances[${index}].t goes backwards; utterances must be in time order.`);
    previous = item.t;
    return { index, t: item.t, text: item.text, ...(typeof item.speaker === "string" && item.speaker.trim() ? { speaker: item.speaker.trim() } : {}) };
  });
  const cues = raw.cues.map((item, index) => {
    if (typeof item !== "object" || item === null) fail(`cues[${index}] must be an object.`);
    if (typeof item.title !== "string" || !item.title.trim()) fail(`cues[${index}].title must be a non-empty string.`);
    if (typeof item.body !== "string") fail(`cues[${index}].body must be a string.`);
    const trigger = item.triggerUtteranceIndex;
    if (!Number.isInteger(trigger) || trigger < 0 || trigger >= utterances.length) fail(`cues[${index}].triggerUtteranceIndex must be an utterance index (0..${utterances.length - 1}).`);
    const t = typeof item.t === "number" && Number.isFinite(item.t) ? item.t : utterances[trigger].t;
    return { goldIndex: index, t, title: item.title.trim(), body: item.body.trim(), type: typeof item.type === "string" ? item.type : "", triggerIndex: trigger, needsWeb: item.needsWeb === true };
  });
  const last = utterances[utterances.length - 1].t;
  const durationSeconds = typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) && raw.durationSeconds >= last ? raw.durationSeconds : last;
  return { durationSeconds, utterances, cues };
}

/**
 * The part of a gold record with from <= t < to. Utterances and cues keep their original indices,
 * so a slice report lines up with the full record. A gold cue belongs to the slice of its trigger.
 */
export function sliceGold(gold, from = 0, to = Infinity) {
  const start = Math.max(0, Number.isFinite(from) ? from : 0);
  const end = Math.min(Number.isFinite(to) ? to : Infinity, Infinity);
  if (!(end > start)) throw new GoldError("Empty slice: --to must be greater than --from.");
  const utterances = gold.utterances.filter(u => u.t >= start && u.t < end);
  if (!utterances.length) throw new GoldError(`Empty slice: no utterances between ${start}s and ${Number.isFinite(end) ? `${end}s` : "the end"}.`);
  const inSlice = new Set(utterances.map(u => u.index));
  const cues = gold.cues.filter(c => inSlice.has(c.triggerIndex));
  const sliceEnd = Number.isFinite(end) ? Math.min(end, Math.max(gold.durationSeconds, utterances[utterances.length - 1].t)) : Math.max(gold.durationSeconds, utterances[utterances.length - 1].t);
  // A one-utterance record still needs a positive span for per-minute rates.
  const spanSeconds = Math.max(1, sliceEnd - start);
  return { from: start, to: sliceEnd, spanSeconds, utterances, cues, totalUtterances: gold.utterances.length, totalCues: gold.cues.length };
}

/* ------------------------------------------------------------------ text measures */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_ALL = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LETTERS = /\p{L}/gu;
/** Length in code points, which is what a reader counts (an astral character is one, not two). */
export function textLength(text) { return Array.from(String(text ?? "")).length; }
/** True when at least 30% of the letters are CJK: such text is held to the shorter CJK targets. */
export function isCjkText(text) {
  const value = String(text ?? ""), letters = value.match(LETTERS)?.length ?? 0;
  if (!letters) return false;
  return (value.match(CJK_ALL)?.length ?? 0) / letters >= 0.3;
}
/**
 * Sentence count. A Latin full stop only ends a sentence before whitespace or the end, so "3.5 GW",
 * "v0.17" and "example.com" stay whole. Text with no terminator at all is one sentence.
 */
export function countSentences(text) {
  const value = String(text ?? "").trim();
  if (!value) return 0;
  const parts = value.split(/(?:[。！？]+|[.!?]+(?=["”’」』)\]]*(?:\s|$)))["”’」』)\]]*\s*/u).map(part => part.trim()).filter(part => /[\p{L}\p{N}]/u.test(part));
  return Math.max(1, parts.length);
}
/** NFKC, lowercase, letters and digits only. Same rule as the SDK's copilotKey. */
export function normalizeKey(value) { return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""); }

const BACKCHANNEL = new Set(("yeah yes yep yup no nope ok okay right sure exactly totally true correct mhm mm hmm uh um huh oh ah wow nice cool great good fine thanks "
  + "indeed absolutely definitely really gotcha alright i see got it makes sense of course me too so well and but like you know i mean thank you "
  + "嗯 嗯嗯 对 对对 对对对 好 好的 是 是的 是吧 对吧 行 可以 没错 哦 噢 啊 呃 额 那个 就是 然后 所以 哈哈 明白 懂了 谢谢 好吧 没有 不是 对啊 是啊 确实").split(" "));
/**
 * Speech "weight": Latin-script words count 1, CJK characters count 1/2 (roughly two characters a word).
 * A line of weight <= 3 with no figure in it, or one made only of backchannel words, carries no claim worth a cue.
 */
export function utteranceWeight(text) {
  const value = String(text ?? "");
  const cjk = value.match(CJK_ALL)?.length ?? 0;
  const words = value.replace(CJK_ALL, " ").match(/[\p{L}\p{N}]+(?:['’.,][\p{L}\p{N}]+)*/gu)?.length ?? 0;
  return words + cjk / 2;
}
export function isBackchannel(text, maxWeight = 3) {
  const value = String(text ?? "").normalize("NFKC").toLowerCase();
  // A short line that carries a figure ("about 40 percent") can still be a real trigger.
  if (utteranceWeight(value) <= maxWeight) return !/\p{N}/u.test(value);
  const tokens = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!tokens.length) return true;
  if (tokens.length > 8) return false;
  // Every token is filler, or (CJK, unsegmented) the whole line is one filler phrase.
  return tokens.every(token => BACKCHANNEL.has(token)) || BACKCHANNEL.has(tokens.join(" "));
}

const ADVICE = /^(?:you (?:should|could|might|may want)|consider |try |ask (?:them|him|her)|suggest|建议|你可以|可以问|不妨|试试)/iu;
/**
 * Mechanical style check of one cue against STYLE_TARGETS. Catches what a regex can catch
 * (length, sentence count, trailing period, a question, an advice opener); judging whether the
 * content is a finding rather than a topic needs the --judge pass.
 */
export function styleCheck(cue) {
  const title = String(cue?.title ?? ""), body = String(cue?.body ?? "");
  const cjk = isCjkText(`${title} ${body}`);
  const titleLimit = cjk ? STYLE_TARGETS.title.cjk : STYLE_TARGETS.title.latin, bodyLimit = cjk ? STYLE_TARGETS.body.cjk : STYLE_TARGETS.body.latin;
  const titleLength = textLength(title), bodyLength = textLength(body), sentences = countSentences(body);
  const violations = [];
  if (!title.trim()) violations.push("title-empty");
  if (!body.trim()) violations.push("body-empty");
  if (titleLength > titleLimit) violations.push("title-too-long");
  if (bodyLength > bodyLimit) violations.push("body-too-long");
  if (body.trim() && sentences > STYLE_TARGETS.sentences.max) violations.push("body-too-many-sentences");
  if (/[.。]$/u.test(title.trim())) violations.push("title-trailing-period");
  if (/[?？]\s*$/u.test(title.trim()) || /[?？]\s*$/u.test(body.trim())) violations.push("question");
  if (ADVICE.test(body.trim()) || ADVICE.test(title.trim())) violations.push("advice");
  return { script: cjk ? "cjk" : "latin", titleLength, titleLimit, bodyLength, bodyLimit, sentences, violations };
}

/* ------------------------------------------------------------------ statistics */
/** Nearest-rank percentile; undefined for an empty list. */
export function percentile(values, p) {
  const sorted = values.filter(v => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
export function distribution(values) {
  const clean = values.filter(v => typeof v === "number" && Number.isFinite(v));
  if (!clean.length) return { n: 0 };
  const sum = clean.reduce((a, b) => a + b, 0);
  return { n: clean.length, min: Math.min(...clean), p50: percentile(clean, 50), p90: percentile(clean, 90), max: Math.max(...clean), mean: round(sum / clean.length, 2) };
}
export function round(value, digits = 3) { const f = 10 ** digits; return Math.round(value * f) / f; }
const ratio = (a, b) => (b > 0 ? round(a / b) : undefined);
const tally = values => { const out = {}; for (const v of values) out[v] = (out[v] ?? 0) + 1; return out; };

/** Deterministic sample of up to n items, spread evenly across the list (no randomness). */
export function sampleEvenly(items, n) {
  if (n <= 0) return [];
  if (items.length <= n) return [...items];
  const out = [];
  for (let i = 0; i < n; i++) out.push(items[Math.floor((i * items.length) / n)]);
  return out;
}

/* ------------------------------------------------------------------ trigger location */
/** Fraction of the words (or, for CJK, characters) of `quote` that occur in `text`. */
export function overlap(quote, text) {
  const a = normalizeKey(quote), b = normalizeKey(text);
  if (!a || !b) return 0;
  if (b.includes(a)) return 1;
  const units = value => (CJK.test(value) ? Array.from(normalizeKey(value)) : String(value).normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const wanted = units(quote), have = new Set(units(text));
  if (!wanted.length) return 0;
  let hit = 0; for (const unit of wanted) if (have.has(unit)) hit++;
  return hit / wanted.length;
}
/**
 * The submitted utterance whose text best contains the cue's quoted trigger (latest wins ties).
 * Returns undefined below a 0.6 overlap. `submitted` is [{ index, text }] in submission order.
 */
export function locateByText(trigger, submitted) {
  let best, score = 0;
  for (let i = submitted.length - 1; i >= 0 && score < 1; i--) {
    const value = overlap(trigger, submitted[i].text);
    if (value > score) { score = value; best = submitted[i]; }
  }
  return best && score >= 0.6 ? { index: best.index, score: round(score, 2) } : undefined;
}
/**
 * Maps a cue to its trigger utterance: by transcriptId (the contract), else by the quoted trigger
 * text, else the last utterance submitted before the cue arrived. `source` records which was used.
 */
export function locateTrigger(cue, submitted, idToIndex) {
  const byId = typeof cue?.transcriptId === "string" ? idToIndex.get(cue.transcriptId) : undefined;
  const byText = typeof cue?.trigger === "string" && cue.trigger.trim() ? locateByText(cue.trigger, submitted) : undefined;
  if (byId !== undefined) return { index: byId, source: "transcriptId", ...(byText ? { textIndex: byText.index } : {}) };
  if (byText) return { index: byText.index, source: "trigger-text", textIndex: byText.index };
  const last = submitted[submitted.length - 1];
  return last ? { index: last.index, source: "last-submitted" } : { index: undefined, source: "none" };
}

/* ------------------------------------------------------------------ moment matching */
/**
 * One-to-one matching of our cues to gold cues by trigger utterance. A pair is eligible when the
 * triggers are within `window` utterances; pairs are taken closest first (ties: earlier gold, then
 * earlier ours), so each gold cue and each of our cues is used at most once.
 * ours: [{ n, triggerIndex }], gold: [{ goldIndex, triggerIndex }].
 */
export function matchCues(ours, gold, window = DEFAULTS.matchWindow) {
  const candidates = [];
  for (const [o, mine] of ours.entries()) {
    if (!Number.isInteger(mine.triggerIndex)) continue;
    for (const [g, theirs] of gold.entries()) {
      const distance = mine.triggerIndex - theirs.triggerIndex;
      if (Math.abs(distance) <= window) candidates.push({ o, g, distance });
    }
  }
  candidates.sort((a, b) => Math.abs(a.distance) - Math.abs(b.distance) || gold[a.g].triggerIndex - gold[b.g].triggerIndex || a.g - b.g || a.o - b.o);
  const usedOurs = new Set(), usedGold = new Set(), pairs = [];
  for (const candidate of candidates) {
    if (usedOurs.has(candidate.o) || usedGold.has(candidate.g)) continue;
    usedOurs.add(candidate.o); usedGold.add(candidate.g);
    pairs.push({ ours: ours[candidate.o], gold: gold[candidate.g], distance: candidate.distance });
  }
  pairs.sort((a, b) => a.gold.triggerIndex - b.gold.triggerIndex || a.gold.goldIndex - b.gold.goldIndex);
  return {
    pairs,
    unmatchedOurs: ours.filter((_, index) => !usedOurs.has(index)),
    unmatchedGold: gold.filter((_, index) => !usedGold.has(index)),
  };
}
function prf(matched, oursCount, goldCount) {
  const precision = ratio(matched, oursCount), recall = ratio(matched, goldCount);
  const f1 = precision !== undefined && recall !== undefined && precision + recall > 0 ? round((2 * precision * recall) / (precision + recall)) : undefined;
  return { matched, ours: oursCount, gold: goldCount, precision, recall, f1 };
}

/**
 * Silence. An utterance is "quiet" when the gold has no cue triggered within ±window utterances of
 * it: the reference product judged that stretch not worth interrupting. Reported:
 *   cuesInQuiet / shareInQuiet  our cues that landed on quiet utterances (lower is better)
 *   precision                   1 - shareInQuiet: share of our cues that respected the gold's silence
 *   quietKept                   share of quiet utterances on which we also stayed silent
 */
export function silenceMetrics(ours, gold, utterances, window = DEFAULTS.silenceWindow) {
  const goldTriggers = gold.map(c => c.triggerIndex).sort((a, b) => a - b);
  const quiet = index => !goldTriggers.some(t => Math.abs(t - index) <= window);
  const located = ours.filter(c => Number.isInteger(c.triggerIndex));
  const inQuiet = located.filter(c => quiet(c.triggerIndex));
  const quietUtterances = utterances.filter(u => quiet(u.index));
  const cued = new Set(located.map(c => c.triggerIndex));
  const share = ratio(inQuiet.length, located.length);
  return {
    window, cuesInQuiet: inQuiet.length, shareInQuiet: share, precision: share === undefined ? undefined : round(1 - share),
    quietUtterances: quietUtterances.length, quietKept: ratio(quietUtterances.filter(u => !cued.has(u.index)).length, quietUtterances.length),
    cues: inQuiet.map(c => c.n),
  };
}

/* ------------------------------------------------------------------ duplicates */
function bigrams(key) { const out = new Set(); const chars = Array.from(key); for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1]); return out; }
/** Dice coefficient over character bigrams of the normalized titles (1 = identical). */
export function titleSimilarity(a, b) {
  const ka = normalizeKey(a), kb = normalizeKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  const ba = bigrams(ka), bb = bigrams(kb);
  if (!ba.size || !bb.size) return 0;
  let shared = 0; for (const gram of ba) if (bb.has(gram)) shared++;
  return (2 * shared) / (ba.size + bb.size);
}
/** Groups of cues whose titles are the same after normalization (exact) or nearly so (Dice >= threshold). */
export function duplicateTitles(cues, threshold = 0.8) {
  const exact = new Map();
  for (const cue of cues) { const key = normalizeKey(cue.title); if (!key) continue; exact.set(key, [...(exact.get(key) ?? []), cue]); }
  const exactGroups = [...exact.values()].filter(group => group.length > 1).map(group => ({ title: group[0].title, cues: group.map(c => c.n) }));
  const near = [];
  for (let i = 0; i < cues.length; i++) for (let j = i + 1; j < cues.length; j++) {
    const similarity = titleSimilarity(cues[i].title, cues[j].title);
    if (similarity >= threshold && similarity < 1) near.push({ a: cues[i].n, b: cues[j].n, similarity: round(similarity, 2) });
  }
  const duplicated = exactGroups.reduce((sum, group) => sum + group.cues.length - 1, 0);
  return { exact: exactGroups, near, duplicateCues: duplicated, share: ratio(duplicated, cues.length) };
}

/* ------------------------------------------------------------------ usage */
/** Totals of the SDK's UsageRecord list. Unpriced calls are counted, never guessed. */
export function summarizeUsage(records) {
  const total = { calls: records.length, costUsd: 0, unpricedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, webSearchCalls: 0, estimatedCalls: 0 };
  const byKind = {}, byModel = {};
  for (const u of records) {
    const kind = (byKind[u.kind] ??= { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, webSearchCalls: 0 });
    const model = (byModel[u.model] ??= { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });
    for (const bucket of [kind, model]) { bucket.calls++; bucket.inputTokens += u.inputTokens ?? 0; bucket.outputTokens += u.outputTokens ?? 0; bucket.costUsd = round(bucket.costUsd + (u.costUsd ?? 0), 6); }
    kind.webSearchCalls += u.webSearchCalls ?? 0;
    total.inputTokens += u.inputTokens ?? 0; total.cachedInputTokens += u.cachedInputTokens ?? 0; total.outputTokens += u.outputTokens ?? 0;
    total.reasoningTokens += u.reasoningTokens ?? 0; total.webSearchCalls += u.webSearchCalls ?? 0;
    if (u.measured === false) total.estimatedCalls++;
    if (typeof u.costUsd === "number") total.costUsd += u.costUsd; else total.unpricedCalls++;
  }
  total.costUsd = round(total.costUsd, 6);
  return { ...total, byKind, byModel };
}

/* ------------------------------------------------------------------ the metric set */
function styleSummary(cues) {
  const checks = cues.map(cue => styleCheck(cue));
  const count = name => checks.filter(check => check.violations.includes(name)).length;
  return {
    n: cues.length,
    script: tally(checks.map(check => check.script)),
    titleLength: distribution(checks.map(check => check.titleLength)),
    bodyLength: distribution(checks.map(check => check.bodyLength)),
    sentences: distribution(checks.map(check => check.sentences)),
    titleOverLimit: count("title-too-long"), bodyOverLimit: count("body-too-long"), tooManySentences: count("body-too-many-sentences"),
    titleTrailingPeriod: count("title-trailing-period"), question: count("question"), advice: count("advice"),
    clean: checks.filter(check => check.violations.length === 0).length,
    cleanShare: ratio(checks.filter(check => check.violations.length === 0).length, checks.length),
  };
}

/**
 * Everything the report states, from the slice that was replayed and the cue records that came back.
 *   slice    sliceGold() result
 *   records  [{ n, cue, triggerIndex, triggerSource, textTriggerIndex?, emittedTranscriptSeconds, lagSeconds, lagRealMs }]
 *   usage    UsageRecord[]
 */
export function computeMetrics({ slice, records, usage = [], matchWindow = DEFAULTS.matchWindow, silenceWindow = DEFAULTS.silenceWindow, windowSeconds = DEFAULTS.windowSeconds }) {
  const byIndex = new Map(slice.utterances.map(u => [u.index, u]));
  const ours = records.map(record => ({ ...record, title: record.cue.title }));
  const minutes = slice.spanSeconds / 60;
  const matching = matchCues(ours, slice.cues, matchWindow);
  const matchedOurs = new Map(matching.pairs.map(pair => [pair.ours.n, pair]));
  const backchannel = ours.filter(c => byIndex.has(c.triggerIndex) && isBackchannel(byIndex.get(c.triggerIndex).text));
  const located = ours.filter(c => Number.isInteger(c.triggerIndex));
  const idAndText = ours.filter(c => c.triggerSource === "transcriptId" && Number.isInteger(c.textTriggerIndex));

  const windows = [];
  for (let start = Math.floor(slice.from / windowSeconds) * windowSeconds; start < slice.to; start += windowSeconds) {
    const end = start + windowSeconds, inWindow = index => { const u = byIndex.get(index); return u !== undefined && u.t >= start && u.t < end; };
    const span = Math.min(end, slice.to) - Math.max(start, slice.from);
    if (span <= 0) continue;
    const w = { ours: ours.filter(c => inWindow(c.triggerIndex)), gold: slice.cues.filter(c => inWindow(c.triggerIndex)) };
    const matched = matching.pairs.filter(pair => inWindow(pair.gold.triggerIndex)).length;
    const matchedOursHere = w.ours.filter(c => matchedOurs.has(c.n)).length;
    windows.push({
      fromSeconds: Math.max(start, slice.from), toSeconds: Math.min(end, slice.to),
      utterances: slice.utterances.filter(u => u.t >= start && u.t < end).length,
      oursCues: w.ours.length, goldCues: w.gold.length,
      oursPerMinute: round(w.ours.length / (span / 60), 2), goldPerMinute: round(w.gold.length / (span / 60), 2),
      // Precision counts our cues triggered in this window; recall counts gold cues triggered in it.
      precision: ratio(matchedOursHere, w.ours.length), recall: ratio(matched, w.gold.length),
      cuesInQuiet: silenceMetrics(w.ours, slice.cues, [], silenceWindow).cuesInQuiet,
      backchannelCues: w.ours.filter(c => backchannel.includes(c)).length,
      lagP50Seconds: percentile(w.ours.map(c => c.lagSeconds), 50),
    });
  }

  const goldTypes = tally(slice.cues.map(c => c.type || "(none)"));
  const typeAgreement = matching.pairs.filter(pair => mapGoldType(pair.gold.type) !== "other");
  return {
    counts: { utterances: slice.utterances.length, oursCues: ours.length, goldCues: slice.cues.length, minutes: round(minutes, 2), unlocatedCues: ours.length - located.length },
    rate: { oursPerMinute: round(ours.length / minutes, 2), goldPerMinute: round(slice.cues.length / minutes, 2), ratio: ratio(ours.length, slice.cues.length) },
    moment: { window: matchWindow, ...prf(matching.pairs.length, located.length, slice.cues.length), distance: tally(matching.pairs.map(pair => pair.distance)) },
    silence: silenceMetrics(ours, slice.cues, slice.utterances, silenceWindow),
    backchannel: { cues: backchannel.length, share: ratio(backchannel.length, located.length), list: backchannel.map(c => c.n) },
    lag: {
      transcriptSeconds: distribution(ours.map(c => c.lagSeconds)),
      realMs: distribution(ours.map(c => c.lagRealMs)),
      sdkLatencyMs: distribution(ours.map(c => c.cue.latencyMs)),
    },
    trigger: {
      bySource: tally(ours.map(c => c.triggerSource)),
      // When the id and the quoted words point at different lines, the SDK attributed the cue to the wrong moment.
      idDisagreesWithQuote: idAndText.filter(c => c.textTriggerIndex !== c.triggerIndex).length, idAndQuoteCompared: idAndText.length,
    },
    types: {
      ours: tally(ours.map(c => c.cue.type ?? "(none)")), gold: goldTypes, goldMapped: tally(slice.cues.map(c => mapGoldType(c.type))),
      unknownOurs: ours.filter(c => !CUE_TYPES.includes(c.cue.type)).length,
      agreementOnMatched: ratio(typeAgreement.filter(pair => mapGoldType(pair.gold.type) === pair.ours.cue.type).length, typeAgreement.length), agreementCompared: typeAgreement.length,
    },
    grounding: {
      web: ours.filter(c => c.cue.grounded === "web").length, webShare: ratio(ours.filter(c => c.cue.grounded === "web").length, ours.length),
      withSources: ours.filter(c => (c.cue.sources?.length ?? 0) > 0).length, withSourcesShare: ratio(ours.filter(c => (c.cue.sources?.length ?? 0) > 0).length, ours.length),
      webWithoutSources: ours.filter(c => c.cue.grounded === "web" && !(c.cue.sources?.length > 0)).length,
      goldNeedsWeb: slice.cues.filter(c => c.needsWeb).length, goldNeedsWebShare: ratio(slice.cues.filter(c => c.needsWeb).length, slice.cues.length),
    },
    style: { targets: STYLE_TARGETS, ours: styleSummary(ours.map(c => c.cue)), gold: styleSummary(slice.cues) },
    duplicates: duplicateTitles(ours),
    // SDK usage kinds: "copilot" = one detect pass, "lookup" = one web-grounded write. Yield = web cues per write started.
    pipeline: (() => { const passes = usage.filter(u => u.kind === "copilot").length, writes = usage.filter(u => u.kind === "lookup").length, web = ours.filter(c => c.cue.grounded === "web").length;
      return { detectPasses: passes, writeCalls: writes, webCues: web, modelCues: ours.length - web, writeYield: ratio(web, writes), cuesPerPass: ratio(ours.length, passes) }; })(),
    usage: summarizeUsage(usage),
    windows,
    matching: {
      pairs: matching.pairs.map(pair => ({ ours: pair.ours.n, gold: pair.gold.goldIndex, distance: pair.distance })),
      unmatchedOurs: matching.unmatchedOurs.map(c => c.n), unmatchedGold: matching.unmatchedGold.map(c => c.goldIndex),
    },
  };
}

/* ------------------------------------------------------------------ judge */
export const JUDGE_VIOLATIONS = Object.freeze(["advice", "question", "restating", "topic-not-finding", "vague", "unsourced-number", "unrelated", "too-long", "wrong"]);
/** Checks and clamps one judge verdict (untrusted model output). Returns undefined when unusable. */
export function cleanVerdict(value, hasGold) {
  if (typeof value !== "object" || value === null) return undefined;
  const score = v => (Number.isFinite(v) ? Math.min(2, Math.max(0, Math.round(v))) : undefined);
  const specific = score(value.specific), tiesBack = score(value.tiesBack), sourced = score(value.sourced), worth = score(value.worthShowing);
  if (specific === undefined || tiesBack === undefined || sourced === undefined || worth === undefined) return undefined;
  const same = ["same", "related", "different"].includes(value.sameFinding) ? value.sameFinding : undefined;
  if (hasGold && !same) return undefined;
  return {
    ...(hasGold ? { sameFinding: same, better: ["ours", "gold", "tie"].includes(value.better) ? value.better : "tie" } : {}),
    specific, sourced, tiesBack, worthShowing: worth,
    violations: Array.isArray(value.violations) ? [...new Set(value.violations.filter(v => JUDGE_VIOLATIONS.includes(v)))] : [],
    note: typeof value.note === "string" ? value.note.replace(/\s+/g, " ").trim().slice(0, 300) : "",
  };
}
/** Aggregates judge verdicts: [{ kind: "matched" | "unmatched", n, verdict }]. */
export function aggregateJudgements(items) {
  const group = list => {
    if (!list.length) return { n: 0 };
    const mean = key => round(list.reduce((sum, item) => sum + item.verdict[key], 0) / list.length, 2);
    const withViolation = list.filter(item => item.verdict.violations.length > 0).length;
    return {
      n: list.length, specific: mean("specific"), sourced: mean("sourced"), tiesBack: mean("tiesBack"), worthShowing: mean("worthShowing"),
      violationFree: list.length - withViolation, violationFreeShare: ratio(list.length - withViolation, list.length),
      violations: tally(list.flatMap(item => item.verdict.violations)),
    };
  };
  const matched = items.filter(item => item.kind === "matched"), unmatched = items.filter(item => item.kind === "unmatched");
  return {
    matched: { ...group(matched), sameFinding: tally(matched.map(item => item.verdict.sameFinding)), sameFindingShare: ratio(matched.filter(item => item.verdict.sameFinding === "same").length, matched.length), better: tally(matched.map(item => item.verdict.better)) },
    unmatched: group(unmatched),
    all: group(items),
  };
}
