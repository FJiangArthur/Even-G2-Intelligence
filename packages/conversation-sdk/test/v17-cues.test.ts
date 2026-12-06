import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationCopilot, copilotInstructions, copilotSchema, type ConversationCopilotOptions } from "../src/copilot.js";
import { DirectConversationTransport } from "../src/direct-transport.js";
import { parseWebSearchSources } from "../src/direct-providers.js";
import { HelixConversationClient } from "../src/client.js";
import {
  CUE_LIMITS, CUE_PROMPT_VERSION, CUE_TIMING, DEFAULT_COPILOT_SETTINGS, MODE_PROFILES, OTHER_SPEAKER, PICKER_MODES, answerProviderInfo, CUE_EXAMPLES, cleanCueBody, cleanCueTitle, compareCuePriority, confirmCueSources, cueInstructions,
  cuePriority, cueSchema, cueToday, cueViolation, cueWriteInstructions, isCueFiller, parseCueCandidate, parseCueWrite, speechGate,
  type CopilotAsk, type CopilotCallbacks, type CopilotCue, type CopilotSettings, type CueType, type SearchRoute, type SessionConfig, type UsageRecord,
} from "../src/index.js";

// All speech and cue content in this file is synthetic.
type Body = { max_output_tokens?: number; max_tokens?: number; include?: string[]; model: string; text?: { format: { schema: { properties: Record<string, unknown> } } }; tools?: { type: string }[]; tool_choice?: string; input: string; instructions: string; messages?: { role: string; content: string }[]; response_format?: unknown };
const usage = { input_tokens: 500, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 } };
/** Stage 1 (detect) reply: the copilot pass JSON. */
const pass = (cues: unknown[], extra: Record<string, unknown> = {}) => ({ status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ summary: { bullets: ["Talk."], keyFacts: [] }, concepts: [], conflicts: [], suggestedQuestions: [], claims: [], people: [], cues, ...extra }), annotations: [] }] }] });
/** Stage 2 (write) reply: a web search call plus the card JSON with URL citations. */
const web = (card: unknown, urls: string[] = ["https://example.org/report"], searched = true) => ({ status: "completed", usage, output: [
  ...(searched ? [{ type: "web_search_call", status: "completed" }] : []),
  { type: "message", content: [{ type: "output_text", text: JSON.stringify(card), annotations: urls.map(url => ({ type: "url_citation", url, title: "Example report", start_index: 0, end_index: 1 })) }] }] });
/** Stage 2 reply whose search returned `pages` (include: web_search_call.action.sources); the card may carry `used` and/or annotations. */
const searched = (card: unknown, pages: string[], cited: string[] = []) => ({ status: "completed", usage, output: [
  { type: "web_search_call", status: "completed", action: { type: "search", query: "q", sources: pages.map(url => ({ type: "url", url })) } },
  { type: "message", content: [{ type: "output_text", text: JSON.stringify(card), annotations: cited.map(url => ({ type: "url_citation", url, title: "Cited page", start_index: 0, end_index: 1 })) }] }] });
const local = (type: CueType, title: string, body: string, trigger: string) => ({ type, title, body, trigger, needsWeb: false, query: "", confident: true });
const lookup = (type: CueType, trigger: string, query: string, draft: { title?: string; body?: string; confident?: boolean } = {}) => ({ type, title: draft.title ?? "", body: draft.body ?? "", trigger, needsWeb: true, query, confident: draft.confident ?? false });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

function harness(responder: (body: Body, url: string) => unknown | Promise<unknown>, settings: Partial<CopilotSettings> = {}, options: Partial<ConversationCopilotOptions> = {}) {
  const cues: CopilotCue[] = [], asks: CopilotAsk[] = [], used: UsageRecord[] = [], summaries: unknown[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const value = await responder(JSON.parse(init!.body as string) as Body, url);
    return value instanceof Response ? value : Response.json(value);
  });
  const callbacks: CopilotCallbacks = { enabled: () => true, settings: () => ({ ...DEFAULT_COPILOT_SETTINGS, cues: true, ...settings }), onCue: c => cues.push(c), onAsk: a => asks.push(a), onSummary: s => summaries.push(s) };
  // Timing is off by default so most tests run a pass as soon as speech arrives; the timing tests set it.
  const copilot = new ConversationCopilot({ fetch, key: "k", sessionId: "s", callbacks, onUsage: u => used.push(u), settleMs: 0, cueCooldownMs: 0, ...options });
  const bodies = () => fetch.mock.calls.map(call => JSON.parse(call[1]!.body as string) as Body);
  return { copilot, fetch, cues, asks, used, summaries, bodies, passes: () => bodies().filter(b => b.text), writes: () => bodies().filter(b => b.tools) };
}
const flush = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0); };
const T0 = new Date(2026, 2, 2, 10, 0, 0).getTime();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

describe("cues off (absent or false)", () => {
  it("keeps the schema, instructions and request input exactly as before", async () => {
    const off = { ...DEFAULT_COPILOT_SETTINGS };
    expect(copilotSchema({ ...off, cues: false })).toEqual(copilotSchema(off));
    expect(copilotInstructions({ ...off, cues: false })).toBe(copilotInstructions(off));
    expect(Object.keys(copilotSchema(off).properties as object)).toEqual(["summary", "concepts", "conflicts", "suggestedQuestions", "asks", "claims", "people"]);
    expect(copilotInstructions(off)).toContain("asks: implicit information needs");
    expect(copilotInstructions(off)).not.toMatch(/cues|needsWeb/u);
    expect(copilotInstructions({ ...off, mode: "technical" })).not.toContain(MODE_PROFILES.technical.cues!);
    const h = harness(() => pass([local("math", "40 riders: $4,400 round trip", "40 people at $55 each way is $2,200 per leg.", "the coach is 55 dollars a head each way")]), { cues: false }, { cooldownMs: 0 });
    h.copilot.submit("t1", "Yeah.");
    h.copilot.submit("t2", "There are 40 of us and the coach is 55 dollars a head each way.");
    await flush();
    // No gate and no settle: the first line starts the pass at once; a `cues` array in the reply is ignored.
    expect(h.fetch).toHaveBeenCalledTimes(2);
    const input = JSON.parse(h.bodies()[0]!.input);
    expect(Object.keys(input)).toEqual(["previousSummary", "earlierConversation", "newSpeech", "alreadyExplainedTerms", "knownConflicts", "previousSuggestions", "existingAsks", "knownClaims", "knownPeople"]);
    expect(input.newSpeech).toBe("Speaker: Yeah.");
    expect(h.cues).toEqual([]); expect(h.copilot.cues).toEqual([]);
  });
  it("keeps the 8 s cooldown between passes", async () => {
    const h = harness(() => pass([]), { cues: false }, {});
    h.copilot.submit("t1", "First topic is the quarterly budget review.");
    await flush();
    h.copilot.submit("t2", "Second topic is the hiring plan for next year.");
    await flush(7900); expect(h.fetch).toHaveBeenCalledTimes(1);
    await flush(200); expect(h.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("cue prompt and schema", () => {
  it("adds the cues section, narrows asks to proposals and keeps concepts terse while cues are on", () => {
    const on = { ...DEFAULT_COPILOT_SETTINGS, cues: true };
    const schema = copilotSchema(on);
    expect(Object.keys(schema.properties as object)).toEqual(["summary", "concepts", "conflicts", "suggestedQuestions", "asks", "claims", "people", "cues"]);
    // Cues replace lookups and factual questions; a question that needs the wearer's own position keeps the proposal path.
    expect((schema.properties as { asks: { items: { properties: { kind: { enum: string[] } } } } }).asks.items.properties.kind.enum).toEqual(["propose"]);
    expect(Object.keys(copilotSchema({ ...on, implicitAsks: false }).properties as object)).not.toContain("asks");
    expect((schema.properties as Record<string, unknown>).cues).toEqual(cueSchema());
    expect(cueSchema()).toMatchObject({ type: "array", items: { required: ["type", "title", "body", "trigger", "needsWeb", "query", "confident"], additionalProperties: false,
      properties: { type: { enum: ["correct", "math", "counter", "answer", "background", "caveat", "support", "define"] } } } });
    const text = copilotInstructions(on);
    expect(text).not.toContain("asks: implicit information needs");
    expect(text).toContain("concepts: glossary entries for the phone");
    expect(text).toContain("At most 2; an empty list is fine");
    expect(text).toContain(cueInstructions(on));
    for (const rule of ["Silence is the default", "Never cue, return nothing for", "at most 3 cues per pass", "at most 2 for one utterance and only of different types", "recentCues", "needsWeb", "No cue ([])", "好像"]) expect(text).toContain(rule);
    expect(new TextEncoder().encode(cueInstructions(on)).length).toBeLessThan(10_000);
  });
  it("carries per-mode cue guidance; cues stay off in social, partner, quiet and notes", () => {
    expect(cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, mode: "general" })).not.toContain("Mode focus");
    expect(cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, mode: "technical" })).toMatch(/Mode focus for cues: .*part numbers.*lead time/u);
    expect(cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, mode: "negotiation" })).toMatch(/Mode focus for cues: .*prices.*arithmetic/u);
    expect(cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, mode: "learning" })).toMatch(/definitions and mechanisms are welcome/u);
    expect(cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, mode: "interviewer" })).toMatch(/checkable public claims.*protected characteristics/u);
    expect(cueWriteInstructions("interviewer")).toMatch(/protected characteristics/u);
    expect(PICKER_MODES.filter(mode => MODE_PROFILES[mode].presets.cues === true)).toEqual(["general", "technical", "interviewer", "negotiation", "learning"]);
  });
  it("write instructions demand a search, real citations and an explicit no-cue", () => {
    const text = cueWriteInstructions();
    expect(text).toContain("using live web search"); expect(text).toContain("{\"none\": true}"); expect(text).toContain("no source, no cue");
    expect(text).toContain("\"used\": string[]"); expect(text).toContain("the body names the publisher in prose and contains no URL");
    expect(text).not.toContain("cite with a URL citation");
    expect(cueWriteInstructions(undefined, true)).toContain("using ONLY the numbered web search results"); expect(cueWriteInstructions(undefined, true)).toContain("\"used\": number[]");
  });
});

describe("cue validation", () => {
  it("clamps titles and bodies and rejects cards that break the rules", () => {
    expect(cleanCueTitle("  **Marathon: 26.2 mi (42.195 km).** ")).toBe("Marathon: 26.2 mi (42.195 km)");
    expect(cleanCueTitle("This is a very long title that goes on and on and on past the sixty character cap for sure").length).toBeLessThanOrEqual(CUE_LIMITS.title);
    expect([...cleanCueTitle("LED灯泡寿命远不止一千小时而且还有很多其他的事情需要说明白才可以结束")].length).toBeLessThanOrEqual(CUE_LIMITS.titleCjk);
    const long = cleanCueBody("The standard distance is 42.195 km, about 26 miles. ".repeat(9));
    expect(long.length).toBeLessThanOrEqual(CUE_LIMITS.body); expect(long.endsWith("26 miles.")).toBe(true);
    const zh = cleanCueBody("主流LED球泡的标称寿命通常在15000–25000小时。".repeat(9));
    expect([...zh].length).toBeLessThanOrEqual(CUE_LIMITS.bodyCjk); expect(zh.endsWith("小时。")).toBe(true);
    expect(cleanCueBody(`${"word ".repeat(100)}`).endsWith("…")).toBe(true);
    expect(cleanCueBody("See https://example.org/a for the figure (https://example.org/b).")).not.toMatch(/https?:/u);
    expect(cueViolation("A finding", "A sourced fact, consistent with what was said.")).toBeUndefined();
    expect(cueViolation("'Dogfood' = use your own product", "To dogfood is to rely on your own product.")).toBeUndefined();
    expect(cueViolation("Is it 26 miles?", "Fact.")).toBe("question");
    expect(cueViolation("Finding", "What was the budget?")).toBe("question");
    expect(cueViolation("渠道决定货期", "按官网库存页目前有现货——所以“要等多久？”取决于渠道。")).toBeUndefined();
    expect(cueViolation("Finding", "You could ask them for the datasheet.")).toBe("advice");
    expect(cueViolation("结论", "建议先确认色彩模式。")).toBe("advice");
    expect(cueViolation("结论", "这一点你需要再确认。")).toBe("second-person");
    expect(cueViolation("Finding", "The transcription probably misheard the name.")).toBe("meta");
    for (const body of ["The transcript says 'Thor' but the module is meant.", "The name was misheard as another product.", "The search results show three vendors.", "这里应是转写有误，指的是另一款产品。", "按上下文应是听错了。"]) expect(cueViolation("Finding", body), body).toBe("meta");
    // "transcription" as a subject is not a remark about this conversation.
    for (const body of ["Transcription copies DNA into messenger RNA; translation then builds the protein.", "A court transcript is the official record of a hearing, prepared by a certified reporter.", "逆转录酶把RNA转写成DNA，这一步在细胞质中完成。"]) expect(cueViolation("Finding", body), body).toBeUndefined();
    // 你 inside product-style or set phrases is not an address to the reader; a real address still is.
    for (const body of ["迷你主机通常没有独立显卡，功耗约在15–65W之间。", "这类合同讲究你情我愿，单方不能强制续约。"]) expect(cueViolation("结论", body), body).toBeUndefined();
    for (const body of ["这款迷你主机你需要先确认接口。", "您可以先看数据手册。"]) expect(cueViolation("结论", body), body).not.toBeUndefined();
    // Signs, operators and symbols survive cleaning; only list bullets and paired Markdown go.
    expect(cleanCueTitle("-40 °C = -40 °F")).toBe("-40 °C = -40 °F");
    expect(cleanCueTitle("12 * 40 = 480")).toBe("12 * 40 = 480");
    expect(cleanCueTitle("- **C#** is not C++.")).toBe("C# is not C++");
    expect(cleanCueBody("In C#, 2*3*4 = 24 and `x += 1` adds one; *about* **-5 °C** overnight.")).toBe("In C#, 2*3*4 = 24 and x += 1 adds one; about -5 °C overnight.");
    expect(cueViolation("", "Fact.")).toBe("empty");
  });
  it("parses candidates defensively", () => {
    expect(parseCueCandidate(local("math", "40 riders: $4,400", "40 x $55 x 2 = $4,400.", "55 dollars a head"))).toEqual({ type: "math", title: "40 riders: $4,400", body: "40 x $55 x 2 = $4,400.", trigger: "55 dollars a head", needsWeb: false, query: "", confident: true });
    expect(parseCueCandidate({ ...local("math", "T", "B.", "x"), type: "joke" })).toBeUndefined();
    expect(parseCueCandidate({ ...local("math", "T", "B.", "") })).toBeUndefined();
    expect(parseCueCandidate(local("define", "T", "", "some words"))).toBeUndefined();
    expect(parseCueCandidate(local("define", "T", "Should we check?", "some words"))).toBeUndefined();
    expect(parseCueCandidate("nope")).toBeUndefined();
    // A web candidate may come without a draft; a rule-breaking draft is blanked, not shown.
    expect(parseCueCandidate(lookup("support", "most adults don't sleep enough", "share of adults short on sleep"))).toMatchObject({ needsWeb: true, title: "", body: "", confident: false, query: "share of adults short on sleep" });
    expect(parseCueCandidate(lookup("support", "most adults don't sleep enough", "", { title: "T", body: "You should sleep more.", confident: true }))).toMatchObject({ needsWeb: true, title: "", body: "", confident: false, query: "most adults don't sleep enough" });
    // Not sure and not asking for the web: it is checked on the web rather than shown.
    expect(parseCueCandidate({ ...local("correct", "LED bulbs last far longer", "Typical rated life is 15,000 hours.", "a thousand hours"), confident: false })).toMatchObject({ needsWeb: true, confident: false, query: "LED bulbs last far longer" });
  });
  it("every few-shot example in the prompt is a complete candidate that the parser accepts", () => {
    const prompt = cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, cues: true });
    expect(CUE_EXAMPLES.length).toBeGreaterThanOrEqual(6);
    for (const example of CUE_EXAMPLES) {
      expect(Object.keys(example.cue).sort()).toEqual(["body", "confident", "needsWeb", "query", "title", "trigger", "type"]);
      expect(prompt).toContain(`${JSON.stringify(example.speech)} -> ${JSON.stringify(example.cue)}`);
      const parsed = parseCueCandidate(JSON.parse(JSON.stringify(example.cue)));
      expect(parsed, example.speech).toBeDefined();
      expect(parsed!.type).toBe(example.cue.type); expect(parsed!.needsWeb).toBe(example.cue.needsWeb);
      if (!example.cue.needsWeb) expect(parsed).toEqual(example.cue);
      else expect(parsed!.query).toBe(example.cue.query);
      expect(example.speech).toContain(example.cue.trigger);
    }
    expect(CUE_EXAMPLES.some(example => example.cue.needsWeb)).toBe(true);
    expect(prompt).not.toContain("sRGB");
  });
  it("confirms sources only from real citations or from used URLs the search returned", () => {
    const cited = [{ url: "https://example.org/a", title: "A" }], pages = [{ url: "https://example.org/b", title: "B", publishedAt: "2026-01-02" }, { url: "https://example.org/a", title: "a (search)" }];
    expect(confirmCueSources(cited, pages, undefined)).toEqual(cited);
    expect(confirmCueSources([], pages, ["https://example.org/b/", "https://EXAMPLE.org/b#top"])).toEqual([pages[0]]);
    expect(confirmCueSources(cited, pages, ["https://example.org/b", "https://example.org/a"])).toEqual([cited[0], pages[0]]);
    expect(confirmCueSources([], pages, ["https://invented.example/x", "not a url", 2, null])).toEqual([]);
    expect(confirmCueSources([], [], ["https://example.org/b"])).toEqual([]);
    expect(parseWebSearchSources(searched({}, ["https://example.org/b", "https://example.org/b", "javascript:alert(1)", "https://example.com/c"]))).toEqual([{ url: "https://example.org/b", title: "example.org" }, { url: "https://example.com/c", title: "example.com" }]);
    expect(parseWebSearchSources({ output: [{ type: "web_search_call" }, { type: "message", content: [] }] })).toEqual([]);
  });
  it("parses the write reply: card, explicit none, junk", () => {
    expect(parseCueWrite("```json\n{\"type\":\"counter\",\"title\":\"Benefits level off below 10,000.\",\"body\":\"A 2019 cohort study found gains flatten near 7,500 steps.\"}\n```")).toMatchObject({ type: "counter", title: "Benefits level off below 10,000" });
    expect(parseCueWrite("Here it is: {\"type\":\"support\",\"title\":\"T\",\"body\":\"B.\"} done")).toMatchObject({ type: "support" });
    expect(parseCueWrite("{\"none\": true}")).toBeUndefined();
    expect(parseCueWrite("{\"type\":\"support\",\"title\":\"T\",\"body\":\"\"}")).toBeUndefined();
    expect(parseCueWrite("{\"type\":\"opinion\",\"title\":\"T\",\"body\":\"B.\"}")).toBeUndefined();
    expect(parseCueWrite("I could not find anything.")).toBeUndefined();
  });
  it("orders waiting candidates by type priority, then recency", () => {
    const items = [{ type: "define" as const, spokenAt: 5 }, { type: "support" as const, spokenAt: 1 }, { type: "correct" as const, spokenAt: 1 }, { type: "correct" as const, spokenAt: 9 }, { type: "math" as const, spokenAt: 3 }];
    expect(items.sort(compareCuePriority).map(item => `${item.type}@${item.spokenAt}`)).toEqual(["correct@9", "correct@1", "math@3", "support@1", "define@5"]);
  });
});

describe("local speech gate", () => {
  it("recognises backchannel and fragments in English and Chinese", () => {
    for (const text of ["Yeah. Right. Exactly.", "I see.", "Oh wow, okay, got it, thanks.", "Yeah, yeah, I know, that makes sense, sure.", "Thank you so much, that sounds good.", "Sounds good to me.", "Really?", "对吧？", "Sure thing.", "有油渍", "...", "嗯嗯，对。", "哦。", "对对对。", "OK。", "我看一下。", "你看这个。", "好的好的，明白了，谢谢。"]) expect(isCueFiller(text), text).toBe(true);
    for (const text of ["Why is that?", "The supplier quoted 14 weeks for the panels.", "We agreed to dogfood it before the client demo.", "X86。", "这么久吗？", "这种LED灯泡寿命也就一千小时吧。", "那就不请同传了，全程用英文讲。", "Budget is 40k.",
      // Short complete statements and questions open the gate; the model decides whether they deserve a cue.
      "LEDs last a thousand hours.", "We ship in March.", "The budget is forty thousand.", "What's the lead time", "It feels right.", "It's just pumping.", "预算是四万", "寿命一千小时", "QSFP", "就用QSFP", "Ask Probat"]) expect(isCueFiller(text), text).toBe(false);
  });
  it("opens on substantive speech, and flushes backchannel by age or line count", () => {
    const line = (text: string, at: number) => ({ text, at });
    expect(speechGate([line("Yeah.", 100), line("Right.", 200)], 300)).toEqual({ open: false, flushAt: 100 + CUE_TIMING.gateFlushMs });
    expect(speechGate([line("Yeah.", 100), line("The panels take 14 weeks.", 200), line("OK.", 250)], 300)).toEqual({ open: true, since: 200 });
    expect(speechGate([line("Yeah.", 100)], 100 + CUE_TIMING.gateFlushMs)).toEqual({ open: true, since: 100, flush: true });
    expect(speechGate(Array.from({ length: 8 }, (_, i) => line("Mm.", i)), 50)).toEqual({ open: true, since: 0, flush: true });
    expect(speechGate([line("Yeah.", 0), line("Ok.", 1)], 10, { flushLines: 2 })).toMatchObject({ open: true });
  });
  it("starts no request for backchannel-only speech, starts one for substantive speech, and still flushes eventually", async () => {
    const h = harness(() => pass([]), {}, { settleMs: 1200, cueCooldownMs: 3000 });
    h.copilot.submit("t1", "Yeah."); h.copilot.submit("t2", "Right, right."); h.copilot.submit("t3", "嗯嗯，对。");
    await flush(10_000);
    expect(h.fetch).not.toHaveBeenCalled();
    h.copilot.submit("t4", "The supplier quoted 14 weeks for the panels.");
    await flush(1100); expect(h.fetch).not.toHaveBeenCalled();
    await flush(200); expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.bodies()[0]!.input).newSpeech).toBe("[-11s] Speaker: Yeah.\n[-11s] Speaker: Right, right.\n[-11s] Speaker: 嗯嗯，对。\n[-1s] Speaker: The supplier quoted 14 weeks for the panels.");
    // Backchannel only: held for 30 s from the oldest line, then one pass keeps the summary current.
    h.copilot.submit("t5", "Mm-hmm.");
    await flush(29_000); expect(h.fetch).toHaveBeenCalledTimes(1);
    await flush(1500); expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.summaries).toHaveLength(2);
    // ... or once 8 lines have piled up.
    for (let i = 0; i < 7; i++) h.copilot.submit(`b${i}`, "Okay.");
    await flush(5000); expect(h.fetch).toHaveBeenCalledTimes(2);
    h.copilot.submit("b7", "Sure.");
    await flush(1300); expect(h.fetch).toHaveBeenCalledTimes(3);
  });
  it("a short factual sentence starts a pass after the normal settle, not after the 30 s flush", async () => {
    const h = harness(() => pass([]), {}, { settleMs: 1200, cueCooldownMs: 3000 });
    h.copilot.submit("t1", "LEDs last a thousand hours.");
    await flush(1200);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps flushing under a steady trickle of fillers (the flush does not wait for speech to settle)", async () => {
    const h = harness(() => pass([]), {}, { settleMs: 1200, maxSettleMs: 4000, cueCooldownMs: 3000 });
    for (let second = 0; second < 90; second++) {
      h.copilot.submit(`t${second}`, second % 2 ? "Yeah." : "Mm-hmm.");
      if (second === 7) { await flush(); expect(h.fetch).toHaveBeenCalledTimes(1); } // the 8th line flushes at once
      await flush(1000);
    }
    expect(h.fetch.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(h.summaries.length).toBe(h.fetch.mock.calls.length);
  });
  it("runNow bypasses the gate and the settle", async () => {
    const h = harness(() => pass([]), {}, { settleMs: 1200, cueCooldownMs: 3000 });
    h.copilot.submit("t1", "Yeah.");
    h.copilot.runNow(); await flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("pass timing with cues on", () => {
  it("waits for speech to settle, but never longer than the maximum wait", async () => {
    const h = harness(() => pass([]), {}, { settleMs: 1200, maxSettleMs: 4000, cueCooldownMs: 3000 });
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels,");
    await flush(800);
    h.copilot.submit("t2", "and the installer needs another two weeks after that.");
    await flush(1100); expect(h.fetch).not.toHaveBeenCalled(); // 1.9 s after the first line, 1.1 s after the second
    await flush(200); expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.bodies()[0]!.input).newSpeech).toContain("another two weeks");
    await flush(10_000);
    // Continuous speech: a line every second never settles, so the pass starts 4 s after the first one.
    const start = Date.now();
    for (let i = 0; i < 5; i++) { h.copilot.submit(`c${i}`, `Point number ${i} is about the delivery schedule for the panels.`); await flush(1000); if (h.fetch.mock.calls.length > 1) break; }
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(Date.now() - start).toBe(4000);
  });
  it("uses the short cue cooldown between passes and the defaults 1.2 s / 4 s / 3 s", async () => {
    expect(CUE_TIMING).toMatchObject({ settleMs: 1200, maxSettleMs: 4000, cooldownMs: 3000, gateFlushMs: 30_000, gateFlushLines: 8 });
    const h = harness(() => pass([]), {}, { settleMs: undefined, cueCooldownMs: undefined });
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.");
    await flush(1200); expect(h.fetch).toHaveBeenCalledTimes(1);
    h.copilot.submit("t2", "The installer needs another two weeks after that.");
    await flush(2900); expect(h.fetch).toHaveBeenCalledTimes(1); // settled long ago, cooldown not over
    await flush(200); expect(h.fetch).toHaveBeenCalledTimes(2);
  });
  it("retries a failed pass on the slower gap, doubled by the failure back-off", async () => {
    let fail = true;
    const h = harness(() => fail ? new Response("{}", { status: 500 }) : pass([]), {}, { settleMs: 0, cueCooldownMs: 0, cooldownMs: 5000 });
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.");
    await flush(); expect(h.fetch).toHaveBeenCalledTimes(1);
    fail = false;
    // One failure in a row: 2 x cooldownMs (the v0.15 back-off), never the short cue cooldown.
    await flush(9900); expect(h.fetch).toHaveBeenCalledTimes(1);
    await flush(200); expect(h.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("cue engine: detect stage", () => {
  it("emits a model-only cue at once with every field filled, and hands recent cues back to the model", async () => {
    const h = harness(() => pass([local("math", "14 weeks ≈ delivery around Jun 8.", "14 weeks is 98 days: an order placed today (Mar 2) lands around Jun 8, 2026, before any shipping time.", "quoted 14 weeks for the panels")]),
      {}, { settleMs: 1200, cueCooldownMs: 3000 });
    h.copilot.submit("t0", "Okay.", "Ann");
    await flush(500);
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.", { label: "Bob", role: "other" });
    await flush(1200);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const request = h.bodies()[0]!, input = JSON.parse(request.input);
    expect(request.instructions).toContain("cues: cards shown on the glasses");
    expect(input).toMatchObject({ today: "2026-03-02 (Monday)", recentCues: [], cuesInProgress: [] });
    expect(input.existingAsks).toEqual([]);
    expect(input.newSpeech).toBe("[-2s] Ann: Okay.\n[-1s] Bob: The supplier quoted 14 weeks for the panels.");
    expect(h.cues).toHaveLength(1);
    expect(h.cues[0]).toEqual({ id: expect.any(String), type: "math", title: "14 weeks ≈ delivery around Jun 8", body: "14 weeks is 98 days: an order placed today (Mar 2) lands around Jun 8, 2026, before any shipping time.",
      trigger: "quoted 14 weeks for the panels", transcriptId: "t1", speaker: "Bob", spokenAt: T0 + 500, createdAt: new Date(T0 + 1700).toISOString(), latencyMs: 1200,
      grounded: "model", sources: [], priority: cuePriority("math"), model: "gpt-6-luna", promptVersion: CUE_PROMPT_VERSION });
    expect(h.copilot.cues).toEqual(h.cues);
    expect(h.used).toHaveLength(1); expect(h.used[0]).toMatchObject({ kind: "copilot", model: "gpt-6-luna", measured: true });
    h.copilot.submit("t2", "Then we need the installer for two more weeks.");
    await flush(3000);
    expect(JSON.parse(h.bodies()[1]!.input).recentCues).toEqual([{ title: h.cues[0]!.title, body: h.cues[0]!.body }]);
  });
  it("rejects ungrounded triggers and invalid candidates", async () => {
    const h = harness(() => pass([
      local("correct", "Budget was 25k, not 40k", "The approved figure was 25k.", "the budget is forty thousand euros for the whole programme"),
      local("define", "Too short a trigger", "A fact.", "is"),
      { ...local("math", "T", "B.", "14 weeks for the panels"), type: "opinion" },
      local("caveat", "Should it ship?", "A fact.", "14 weeks for the panels"),
      "junk", null,
      local("math", "14 weeks = 98 days", "14 x 7 = 98 days.", "quoted 14 weeks for the panels"),
    ]));
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.");
    await flush();
    expect(h.cues.map(c => c.title)).toEqual(["14 weeks = 98 days"]);
  });
  it("caps a pass at 3 cues, an utterance at 2 of different types, and never repeats a title or a trigger+type", async () => {
    const replies = [
      pass([local("define", "'Dogfood' = use your own product", "To dogfood is to rely on the product in daily work before release.", "dogfood it for a week"),
        local("define", "Dogfooding means internal use", "Internal use before release.", "dogfood it for a week before we show the client"),
        local("caveat", "A week of internal use finds few edge cases", "Short internal trials mostly surface setup problems.", "dogfood it for a week"),
        local("math", "One week = 5 working days", "A week is 5 working days.", "dogfood it for a week")]),
      pass([local("define", "'Dogfood' = use your own product!", "Same fact again.", "the dogfood plan"),
        local("caveat", "Another caveat", "Different words, same trigger and type.", "dogfood it for a week"),
        local("math", "40 riders: $4,400 round trip", "40 people at $55 each way is $2,200 per leg.", "55 dollars a head each way"),
        local("math", "$110 per person", "$55 each way is $110 per person.", "40 of us"),
        local("correct", "Fourth in the pass", "Over the per-pass cap.", "the coach is 55 dollars"),
        local("answer", "Fifth in the pass", "Over the per-pass cap.", "There are 40 of us")]),
    ];
    const h = harness(() => replies.shift() ?? pass([]));
    h.copilot.submit("t1", "Let's dogfood it for a week before we show the client.");
    await flush();
    expect(h.cues.map(c => c.type)).toEqual(["define", "caveat"]);
    h.copilot.submit("t2", "The dogfood plan is set. There are 40 of us and the coach is 55 dollars a head each way.");
    await flush();
    // Title duplicate and trigger+type duplicate dropped; t2 takes two cues of different types; nothing beyond.
    expect(h.cues.slice(2).map(c => [c.transcriptId, c.type, c.title])).toEqual([["t2", "math", "40 riders: $4,400 round trip"], ["t2", "correct", "Fourth in the pass"]]);
    expect(h.copilot.cues).toHaveLength(4);
  });
  it("isolates a throwing host callback", async () => {
    const h = harness(() => pass([local("math", "14 weeks = 98 days", "14 x 7 = 98 days.", "14 weeks for the panels"), local("define", "Panel = prefabricated wall unit", "A panel is a prefabricated unit.", "the panels")]));
    const seen: string[] = [];
    const copilot = new ConversationCopilot({ fetch: h.fetch, key: "k", sessionId: "s", settleMs: 0, cueCooldownMs: 0,
      callbacks: { enabled: () => true, settings: () => ({ ...DEFAULT_COPILOT_SETTINGS, cues: true }), onCue: cue => { seen.push(cue.title); throw new Error("host"); } } });
    copilot.submit("t1", "The supplier quoted 14 weeks for the panels.");
    await flush();
    expect(seen).toHaveLength(2); expect(copilot.cues).toHaveLength(2);
  });
});

describe("cue engine: web-grounded write stage", () => {
  const speech = "If you're not hitting ten thousand steps a day it basically doesn't count.";
  const candidate = lookup("support", "ten thousand steps a day", "daily steps mortality benefit plateau study", { title: "10,000 steps is the threshold", body: "Draft." });
  it("sends a web candidate to stage 2 and emits it with real sources, the cue model and the type the evidence supports", async () => {
    const h = harness(body => body.text ? pass([candidate]) : web({ type: "counter", title: "Benefits level off well below 10,000", body: "A 2019 JAMA Internal Medicine study of older women found mortality benefits flattening near 7,500 steps a day - short of the 'ten thousand' just mentioned." }, ["https://example.org/steps", "https://example.org/steps", "https://example.com/history"]),
      { cueModel: "gpt-6.1-terra", mode: "learning" });
    h.copilot.submit("t1", speech, "Bob");
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    const write = h.writes()[0]!, input = JSON.parse(write.input);
    expect(h.fetch.mock.calls[1]![0]).toBe("https://api.openai.com/v1/responses");
    expect(write).toMatchObject({ model: "gpt-6.1-terra", tools: [{ type: "web_search" }], tool_choice: "required", store: false, include: ["web_search_call.action.sources"] });
    expect(write.text).toBeUndefined();
    expect(write.instructions).toBe(cueWriteInstructions("learning"));
    expect(input).toMatchObject({ today: "2026-03-02 (Monday)", trigger: "ten thousand steps a day", type: "support", query: "daily steps mortality benefit plateau study", draft: { title: "10,000 steps is the threshold", body: "Draft." }, recentCues: [] });
    expect(input.conversation).toContain(speech);
    expect(h.cues).toHaveLength(1);
    expect(h.cues[0]).toMatchObject({ type: "counter", title: "Benefits level off well below 10,000", grounded: "web", model: "gpt-6.1-terra", promptVersion: CUE_PROMPT_VERSION, priority: cuePriority("counter"),
      transcriptId: "t1", speaker: "Bob", spokenAt: T0, trigger: "ten thousand steps a day",
      sources: [{ url: "https://example.org/steps", title: "Example report" }, { url: "https://example.com/history", title: "Example report" }] });
    expect(h.used.map(u => [u.kind, u.model, u.webSearchCalls])).toEqual([["copilot", "gpt-6-luna", 0], ["lookup", "gpt-6.1-terra", 1]]);
    expect(h.used[1]!.relatedId).toBe(h.cues[0]!.id);
  });
  it("OpenAI: accepts a card with no annotations when its used URLs are pages the search returned, and never a URL it did not return", async () => {
    const card = (title: string, used: unknown) => ({ type: "counter", title, body: "A 2019 cohort study found gains flatten near 7,500 steps a day.", used });
    const replies = [
      searched(card("Used only", ["https://example.org/steps/"]), ["https://example.org/steps", "https://example.com/other"]),
      searched(card("Used a page the search never returned", ["https://invented.example/study"]), ["https://example.org/steps"]),
      searched(card("Neither annotations nor used", []), ["https://example.org/steps"]),
      searched(card("Annotations only", undefined), [], ["https://example.net/cited"]),
      searched(card("Both", ["https://example.com/other", "https://invented.example/x"]), ["https://example.com/other"], ["https://example.net/cited"]),
    ];
    let n = 0;
    const h = harness(body => body.text ? pass([lookup("support", `doesn't count. Take ${n}`, `query ${n++}`)]) : replies.shift());
    for (let i = 0; i < 5; i++) { h.copilot.submit(`t${i}`, `${speech} Take ${i}.`); await flush(); }
    expect(h.writes()).toHaveLength(5);
    expect(h.cues.map(c => [c.title, c.sources.map(source => source.url)])).toEqual([
      ["Used only", ["https://example.org/steps"]],
      ["Annotations only", ["https://example.net/cited"]],
      ["Both", ["https://example.net/cited", "https://example.com/other"]],
    ]);
    expect(h.cues.every(c => c.grounded === "web")).toBe(true);
  });
  it("lists candidates being looked up so the next pass does not propose them again", async () => {
    const hold = deferred<unknown>();
    const h = harness(body => body.text ? pass(h.passes().length === 1 ? [candidate] : []) : hold.promise);
    h.copilot.submit("t1", speech); await flush();
    h.copilot.submit("t2", "My neighbour walks about four kilometres every single morning."); await flush();
    expect(JSON.parse(h.passes()[1]!.input).cuesInProgress).toEqual(["daily steps mortality benefit plateau study"]);
    h.copilot.cancel();
  });
  it("emits nothing when stage 2 says no cue, cites nothing, did not search, returns junk or fails", async () => {
    const replies: unknown[] = [
      web({ none: true }),
      web({ type: "counter", title: "Unsourced verdict", body: "An opinion with no citation." }, []),
      web({ type: "counter", title: "Did not search", body: "From memory." }, ["https://example.org/a"], false),
      web("not a card"),
      new Response("{}", { status: 500 }),
    ];
    let n = 0;
    const h = harness(body => body.text ? pass([lookup("support", `doesn't count. Take ${n}`, `query ${n++}`)]) : replies.shift());
    for (let i = 0; i < 5; i++) { h.copilot.submit(`t${i}`, `${speech} Take ${i}.`); await flush(); }
    expect(h.writes()).toHaveLength(5);
    expect(h.cues).toEqual([]); expect(h.copilot.cues).toEqual([]);
    expect(h.used.filter(u => u.kind === "lookup")).toHaveLength(4);
  });
  it("without web grounding or a search route, shows a drafted cue only when the model is confident", async () => {
    const drafts = [lookup("support", "ten thousand steps a day", "q1", { title: "Confident draft", body: "A firmly known fact about step counts.", confident: true }),
      lookup("counter", "it basically doesn't count", "q2", { title: "Unsure draft", body: "Maybe a fact.", confident: false }),
      lookup("background", "ten thousand steps", "q3", { confident: true })];
    const off = harness(() => pass(drafts), { webGrounding: false });
    off.copilot.submit("t1", speech); await flush();
    expect(off.fetch).toHaveBeenCalledTimes(1);
    expect(off.cues.map(c => [c.title, c.grounded, c.model, c.sources.length])).toEqual([["Confident draft", "model", "gpt-6-luna", 0]]);
    const none = harness(() => pass(drafts), {}, { search: () => undefined });
    none.copilot.submit("t1", speech); await flush();
    expect(none.fetch).toHaveBeenCalledTimes(1);
    expect(none.cues.map(c => c.title)).toEqual(["Confident draft"]);
  });
  it("runs at most 2 writers, highest priority first, and starts the next when one finishes", async () => {
    const holds = new Map<string, ReturnType<typeof deferred<unknown>>>();
    const h = harness(body => {
      if (body.text) return pass([lookup("define", "the panels", "q-define"), lookup("support", "quoted 14 weeks", "q-support"), lookup("correct", "14 weeks for the panels", "q-correct")]);
      const hold = deferred<unknown>(); holds.set(JSON.parse(body.input).query, hold); return hold.promise;
    }, {}, { settleMs: 50 });
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.");
    h.copilot.submit("t2", "Honestly the panels are the long pole here.");
    await flush(50);
    // Per-utterance cap: t2 holds define, t1 holds support + correct. correct (8) and support (2) go first; define (1) waits.
    expect([...holds.keys()]).toEqual(["q-correct", "q-support"]);
    holds.get("q-support")!.resolve(web({ type: "support", title: "Typical lead time is 12-16 weeks", body: "A trade body survey puts typical panel lead times at 12-16 weeks." }));
    await flush();
    expect([...holds.keys()]).toEqual(["q-correct", "q-support", "q-define"]);
    holds.get("q-define")!.resolve(web({ type: "define", title: "Panel = prefabricated wall unit", body: "A manufacturer glossary defines a panel as a prefabricated wall unit." }));
    holds.get("q-correct")!.resolve(web({ none: true }));
    await flush();
    expect(h.cues.map(c => c.type)).toEqual(["support", "define"]);
  });
  it("bounds the waiting queue by dropping the lowest priority", async () => {
    let round = 0;
    const kinds: CueType[] = ["define", "support", "caveat"];
    const triggers = (n: number) => [`item ${n} ships in the spring`, `item ${n} ships by sea freight`, `And item ${n}`];
    const h = harness(body => body.text ? pass(round < 4 ? kinds.map((type, i) => lookup(type, triggers(round)[i]!, `q-${round}-${type}`)) : []) : new Promise(() => undefined), {}, { timeoutMs: 600_000, settleMs: 50 });
    for (round = 0; round < 4; round++) {
      h.copilot.submit(`a${round}`, `Then item ${round} ships in the spring.`); h.copilot.submit(`b${round}`, `And item ${round} ships by sea freight.`);
      await flush(50);
    }
    // 12 candidates: 2 running, 6 waiting, the rest (lowest priority, then oldest) dropped.
    expect(h.writes().map(b => JSON.parse(b.input).query)).toEqual(["q-0-caveat", "q-0-support"]);
    h.copilot.submit("z", "One more thing about the spring shipment schedule."); await flush(50);
    const waiting = (JSON.parse(h.passes()[4]!.input).cuesInProgress as string[]).slice(2);
    expect(waiting).toEqual(["q-3-caveat", "q-2-caveat", "q-1-caveat", "q-3-support", "q-2-support", "q-1-support"]);
    expect(waiting).toHaveLength(CUE_LIMITS.queue);
    h.copilot.cancel();
  });
  it("drops a candidate that could not start within 20 s and a result that arrives after 60 s", async () => {
    const holds: ReturnType<typeof deferred<unknown>>[] = [];
    const card = (title: string) => web({ type: "support", title, body: "A named report backs the figure." });
    const h = harness(body => {
      if (body.text) return pass(h.passes().length === 1 ? [lookup("correct", "quoted 14 weeks", "q1"), lookup("counter", "14 weeks for the panels", "q2"), lookup("define", "the panels", "q3")] : [lookup("support", "quoted 9 weeks", "q4")]);
      const hold = deferred<unknown>(); holds.push(hold); return hold.promise;
    }, {}, { timeoutMs: 600_000, settleMs: 50 });
    h.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.");
    h.copilot.submit("t2", "Honestly the panels are the long pole here.");
    await flush(50);
    expect(holds).toHaveLength(2);
    await flush(20_950);
    holds[0]!.resolve(card("In time at 21 s"));
    await flush();
    // The waiting candidate is 21 s old when a slot frees: dropped without a request.
    expect(holds).toHaveLength(2);
    expect(h.cues.map(c => [c.title, c.latencyMs])).toEqual([["In time at 21 s", 21_000]]);
    await flush(40_000);
    holds[1]!.resolve(card("Too late at 61 s"));
    await flush();
    expect(h.cues).toHaveLength(1);
    // Still deliverable just inside the minute.
    h.copilot.submit("t3", "The second supplier quoted 9 weeks for the same panels.");
    await flush(50);
    expect(holds).toHaveLength(3);
    await flush(58_950);
    holds[2]!.resolve(card("Just in time at 59 s"));
    await flush();
    expect(h.cues.map(c => c.title)).toEqual(["In time at 21 s", "Just in time at 59 s"]);
  });
  it("drops results after cancel() and does not repeat a title a web cue already used", async () => {
    const holds: ReturnType<typeof deferred<unknown>>[] = [];
    const h = harness(body => {
      const n = h.passes().length;
      if (body.text) return pass([lookup("support", n === 1 ? "ten thousand steps a day" : "doesn't count. Again", `q${n}`), ...(n === 3 ? [lookup("support", "Once more", "q3b")] : [])]);
      const hold = deferred<unknown>(); holds.push(hold); return hold.promise;
    });
    const card = web({ type: "counter", title: "Benefits level off well below 10,000", body: "A 2019 cohort study found gains flatten near 7,500 steps." });
    h.copilot.submit("t1", speech); await flush();
    h.copilot.cancel();
    holds[0]!.resolve(card); await flush();
    expect(h.cues).toEqual([]);
    h.copilot.submit("t2", `${speech} Again.`); await flush();
    holds[1]!.resolve(card); await flush();
    expect(h.cues).toHaveLength(1);
    h.copilot.submit("t3", `${speech} Once more.`); await flush();
    // Same trigger + type as before: not even looked up again. A new trigger is, but the same title is not shown twice.
    expect(h.writes().map(b => JSON.parse(b.input).query)).toEqual(["q1", "q2", "q3b"]);
    holds[2]!.resolve(card); await flush();
    expect(h.cues).toHaveLength(1);
  });
});

describe("noteAnswered", () => {
  const question = "How long is a marathon exactly, 26 miles?";
  it("drops answer cues for a transcript the answer lane is answering, and keeps other types", async () => {
    const h = harness(() => pass([local("answer", "Marathon: 26.2 mi (42.195 km)", "The standard distance is 42.195 km, about 26 miles 385 yards.", "How long is a marathon exactly"),
      local("background", "Distance fixed in 1921", "The distance was standardised in 1921 from the 1908 London Olympic course.", "a marathon exactly, 26 miles")]));
    h.copilot.submit("t1", question);
    h.copilot.noteAnswered("t1");
    // The second pass replays the same reply over unrelated new speech: its triggers quote only the earlier line, so nothing is added.
    h.copilot.submit("t2", "Anyway, the venue is booked for the fourteenth.");
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.cues.map(c => [c.transcriptId, c.type])).toEqual([["t1", "background"]]);
  });
  it("removes a waiting answer candidate and discards one already in flight", async () => {
    const holds: ReturnType<typeof deferred<unknown>>[] = [];
    const h = harness(body => {
      if (body.text) return pass([lookup("correct", "26 miles", "q-correct"), lookup("counter", "a marathon exactly", "q-counter"), lookup("answer", "How long is a marathon", "q-answer")]);
      const hold = deferred<unknown>(); holds.push(hold); return hold.promise;
    });
    h.copilot.submit("t0", "People always say a marathon exactly matches the old 26 miles.");
    h.copilot.submit("t1", "How long is a marathon then?");
    await flush();
    expect(h.writes().map(b => JSON.parse(b.input).query)).toEqual(["q-correct", "q-counter"]);
    h.copilot.noteAnswered("t1"); // q-answer is waiting
    holds[0]!.resolve(web({ none: true })); holds[1]!.resolve(web({ none: true }));
    await flush();
    expect(h.writes()).toHaveLength(2);
    // In flight: the result is discarded.
    const g = harness(body => body.text ? pass([lookup("answer", "How long is a marathon", "q-answer")]) : holds[2] ? holds[2].promise : (holds[2] = deferred<unknown>()).promise);
    g.copilot.submit("t1", question); await flush();
    expect(g.writes()).toHaveLength(1);
    g.copilot.noteAnswered("t1");
    holds[2]!.resolve(web({ type: "answer", title: "Marathon: 26.2 mi (42.195 km)", body: "A federation rulebook sets the distance at 42.195 km." }));
    await flush();
    expect(g.cues).toEqual([]);
  });
  it("is called by the phone transport when it starts an automatic answer, and cues reach the host", async () => {
    vi.useRealTimers();
    const config: SessionConfig = {
      sessionId: "v14", endpoint: { id: "openai-direct", url: "https://api.openai.com/v1/responses", provider: "openai", model: "gpt-6.1-terra" },
      prompt: { id: "p", version: "1", system: "Be brief.", maxResponseSentences: 3 }, providers: { transcriptionProvider: "openai-transcribe", answerProvider: "openai-responses" },
      speaker: { label: "G2 conversation", role: "unknown" }, mode: "general", responseStrategy: "reactive", locale: "en-US",
      automation: { detectQuestions: true, answerQuestions: true, saveNotes: false }, memory: { readOmiContext: false, syncNotes: false },
    };
    const cues: CopilotCue[] = [];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Body & { stream?: boolean };
      if (body.text) return Response.json(pass([local("answer", "Marathon: 26.2 mi (42.195 km)", "The standard distance is 42.195 km.", "How long is a marathon exactly"),
        local("math", "14 weeks = 98 days", "14 x 7 = 98 days.", "quoted 14 weeks for the panels")]));
      return new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "About 26.2 miles." })}\n\ndata: {"type":"response.completed"}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    });
    const transport = new DirectConversationTransport({ fetch: fetcher, copilot: { enabled: () => true, settings: () => ({ ...DEFAULT_COPILOT_SETTINGS, cues: true, summarize: false, concepts: false, conflicts: false, suggestions: false, claims: false, people: false }), onCue: cue => cues.push(cue) } });
    const client = new HelixConversationClient(transport);
    await client.start(config, { openai: "k" });
    await transport.injectTranscript("How long is a marathon exactly, 26 miles?", OTHER_SPEAKER);
    await transport.injectTranscript("The supplier quoted 14 weeks for the panels.", OTHER_SPEAKER);
    transport.runCopilotNow();
    await vi.waitFor(() => expect(cues).toHaveLength(1));
    expect(cues[0]).toMatchObject({ type: "math", speaker: OTHER_SPEAKER.label });
    await client.dispose();
  });
});

describe("cues on other providers and in Chinese", () => {
  const chat = (content: string, extra: Record<string, unknown> = {}) => Response.json({ choices: [{ message: { role: "assistant", content, ...extra }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 10 } });
  const passJson = (cues: unknown[]) => JSON.stringify({ summary: { bullets: ["Talk."], keyFacts: [] }, concepts: [], conflicts: [], suggestedQuestions: [], claims: [], people: [], cues });
  it("DeepSeek: detects in JSON mode with the cue schema in the prompt and writes with its own search tool", async () => {
    const provider = answerProviderInfo("deepseek")!;
    const h = harness((body, url) => {
      expect(url).toBe("https://api.deepseek.com/chat/completions");
      if (!body.tools) return chat(passJson([lookup("background", "Probat那台", "Probat 烘豆机 厂商 历史")]));
      return chat(JSON.stringify({ type: "background", title: "Probat是德国老牌烘豆机厂", body: "按厂商官网，Probat于1868年创立，以滚筒式机型见长——所以“那台”是哪个容量档，报价会差很多。" }), {
        server_tool_calls: [{ calls: [{ type: "deepseek_web_search", status: "completed", sources: [{ url: "https://example.com/about", title: "About", published_at: "2026-01-05" }] }] }],
        annotations: [{ type: "url_citation", url_citation: { url: "https://example.com/about", title: "About" } }] });
    }, { copilotModel: "deepseek-flash" }, { provider, key: "sk-d" });
    h.copilot.submit("t1", "烘豆机就看 Probat那台吧。", "Speaker");
    await flush();
    const [detect, write] = h.bodies();
    expect(detect).toMatchObject({ model: "deepseek-flash", response_format: { type: "json_object" } });
    expect(detect!.messages![0]!.content).toContain("\"cues\""); expect(detect!.messages![0]!.content).toContain("needsWeb");
    expect(write).toMatchObject({ model: "deepseek-flash", tools: [{ type: "deepseek_web_search" }] });
    expect(write!.response_format).toBeUndefined();
    expect(write!.messages![0]!.content).toBe(cueWriteInstructions());
    expect(JSON.parse(write!.messages![1]!.content)).toMatchObject({ language: "Chinese", query: "Probat 烘豆机 厂商 历史" });
    expect(h.cues).toHaveLength(1);
    expect(h.cues[0]).toMatchObject({ type: "background", grounded: "web", model: "deepseek-flash", sources: [{ url: "https://example.com/about", publishedAt: "2026-01-05" }] });
    expect(h.used.map(u => [u.kind, u.webSearchCalls])).toEqual([["copilot", 0], ["lookup", 1]]);
  });
  it("DeepSeek: a card needs cited or used pages from its own search; searched-but-unused pages are not attached", async () => {
    const provider = answerProviderInfo("deepseek")!;
    const tool = { server_tool_calls: [{ calls: [{ type: "deepseek_web_search", status: "completed", sources: [{ url: "https://example.com/about", title: "About", published_at: "2026-01-05" }, { url: "https://example.com/other", title: "Other" }] }] }] };
    const card = (title: string, used: unknown) => JSON.stringify({ type: "background", title, body: "按厂商官网，这家厂商创立于1868年，以滚筒式机型见长。", used });
    const replies = [chat(card("没有引用也没有used", []), tool), chat(card("used不在搜索结果里", ["https://invented.example/x"]), tool), chat(card("只有used", ["https://example.com/about"]), tool)];
    let n = 0;
    const h = harness(body => body.tools ? replies.shift() : chat(passJson([lookup("background", `第${n}台烘豆机`, `查询 ${n++}`)])), { copilotModel: "deepseek-flash" }, { provider, key: "sk-d" });
    for (let i = 0; i < 3; i++) { h.copilot.submit(`t${i}`, `我们再看看第${i}台烘豆机的厂商背景。`); await flush(); }
    expect(h.bodies().filter(b => b.tools)).toHaveLength(3);
    expect(h.cues.map(c => [c.title, c.sources])).toEqual([["只有used", [{ url: "https://example.com/about", title: "About", publishedAt: "2026-01-05", dateSource: "search" }]]]);
  });
  it("Zhipu search route: searches, lets GLM judge only those results, and keeps the ones it used", async () => {
    const zhipu = answerProviderInfo("zhipu")!, qwen = answerProviderInfo("qwen")!;
    const route: SearchRoute = { capability: "zhipu-web-search", provider: zhipu, key: "zk", model: "glm-4.7-flash", fallback: false };
    const urls: string[] = [];
    let reply = JSON.stringify({ type: "correct", title: "LED灯泡寿命远不止1000小时", body: "按厂商数据手册，主流LED球泡标称寿命约15000–25000小时——与“一千小时”差一个量级以上。", used: [2, 9] });
    const h = harness((body, url) => {
      urls.push(url);
      if (url.endsWith("/web_search")) return { search_result: [{ link: "https://example.com/a", title: "A", content: "Text A" }, { link: "https://example.com/b", title: "B", content: "Text B", publish_date: "2026-02-01", media: "Example" }] };
      if (url.startsWith(qwen.baseUrl)) return chat(passJson([lookup("correct", "寿命也就一千小时", "LED 灯泡 标称寿命 小时")]));
      return chat(reply);
    }, {}, { provider: qwen, key: "sk-q", search: () => route });
    h.copilot.submit("t1", "这种LED灯泡寿命也就一千小时吧。");
    await flush();
    expect(urls).toEqual([`${qwen.baseUrl}/chat/completions`, `${zhipu.baseUrl}/web_search`, `${zhipu.baseUrl}/chat/completions`]);
    const write = h.bodies()[2]!;
    expect(write.messages![0]!.content).toBe(cueWriteInstructions(undefined, true));
    expect(JSON.parse(write.messages![1]!.content).results).toHaveLength(2);
    expect(h.cues).toHaveLength(1);
    expect(h.cues[0]).toMatchObject({ type: "correct", grounded: "web", model: "glm-4.7-flash", sources: [{ url: "https://example.com/b", title: "B", publishedAt: "2026-02-01", site: "Example" }] });
    // A card that relies on none of the results is not shown.
    reply = JSON.stringify({ type: "correct", title: "另一个结论", body: "没有依据的说法。", used: [] });
    h.copilot.submit("t2", "那种节能灯寿命也就一千小时吧。");
    await flush();
    expect(h.cues).toHaveLength(1);
  });
  it("a provider without any search drops web candidates unless the draft is confident", async () => {
    const h = harness(() => chat(passJson([lookup("support", "寿命也就一千小时", "q", { title: "有把握的结论", body: "一个确定的事实。", confident: true }), lookup("background", "LED灯泡", "q2")])), {}, { provider: answerProviderInfo("qwen")!, key: "sk-q" });
    h.copilot.submit("t1", "这种LED灯泡寿命也就一千小时吧。");
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.cues.map(c => [c.title, c.grounded])).toEqual([["有把握的结论", "model"]]);
  });
  it("Chinese speech: grounds the trigger, keeps the card in Chinese and clamps an over-long body", async () => {
    const sentence = "主流LED球泡的标称寿命通常在15000–25000小时，1000小时是白炽灯的典型水平。";
    const h = harness(() => pass([local("correct", "LED灯泡寿命远不止1000小时。", sentence.repeat(6), "LED灯泡寿命也就一千小时"),
      local("define", "编造的触发语", "一个事实。", "我们昨天讨论过激光投影仪的亮度")]));
    h.copilot.submit("t0", "嗯嗯，对。");
    await flush(5000);
    expect(h.fetch).not.toHaveBeenCalled();
    h.copilot.submit("t1", "这种LED灯泡寿命也就一千小时吧。", "老板");
    await flush();
    expect(h.cues).toHaveLength(1);
    expect(h.cues[0]).toMatchObject({ type: "correct", title: "LED灯泡寿命远不止1000小时", transcriptId: "t1", speaker: "老板", grounded: "model" });
    expect([...h.cues[0]!.body].length).toBeLessThanOrEqual(CUE_LIMITS.bodyCjk);
    expect(h.cues[0]!.body).toBe(sentence.repeat(Math.floor(CUE_LIMITS.bodyCjk / [...sentence].length)));
  });
});

describe("cueToday", () => {
  it("formats the local date with the weekday", () => { expect(cueToday(T0)).toBe("2026-03-02 (Monday)"); });
});

describe("pass output budget and unparseable output", () => {
  const speech = "The supplier quoted 14 weeks for the panels.";
  it("raises the output cap while cues are on, on OpenAI and on chat providers", async () => {
    const on = harness(() => pass([])), off = harness(() => pass([]), { cues: false }, { cooldownMs: 0 });
    on.copilot.submit("t1", speech); off.copilot.submit("t1", speech); await flush();
    expect(on.bodies()[0]!.max_output_tokens).toBe(3200); expect(off.bodies()[0]!.max_output_tokens).toBe(2500);
    const reply = () => Response.json({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] });
    const qwen = harness(reply, {}, { provider: answerProviderInfo("qwen")!, key: "sk-q" }), qwenOff = harness(reply, { cues: false }, { provider: answerProviderInfo("qwen")!, key: "sk-q", cooldownMs: 0 });
    qwen.copilot.submit("t1", speech); qwenOff.copilot.submit("t1", speech); await flush();
    expect(qwen.bodies()[0]!.max_tokens).toBe(2200); expect(qwenOff.bodies()[0]!.max_tokens).toBe(1500);
  });
  it("retries the same lines after a truncated reply, on the slower gap, then moves on (two retries, as without cues)", async () => {
    const truncated = { status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text: "{\"summary\":{\"bullets\":[\"Panels take 14", annotations: [] }] }] };
    const replies: unknown[] = [truncated, pass([local("math", "14 weeks = 98 days", "14 x 7 = 98 days.", "quoted 14 weeks for the panels")]), truncated, truncated, truncated, pass([])];
    const h = harness(() => replies.shift(), {}, { settleMs: 0, cueCooldownMs: 0, cooldownMs: 5000 });
    h.copilot.submit("t1", speech);
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(1); expect(h.summaries).toHaveLength(0);
    await flush(4900); expect(h.fetch).toHaveBeenCalledTimes(1);
    await flush(200);
    // Same lines again: nothing was lost.
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(h.bodies()[1]!.input).newSpeech).toContain(speech);
    expect(h.summaries).toHaveLength(1); expect(h.cues).toHaveLength(1);
    // Three unusable replies in a row: the lines are given up so a bad model cannot loop on them forever.
    h.copilot.submit("t2", "The installer needs two more weeks after delivery.");
    await flush(); expect(h.fetch).toHaveBeenCalledTimes(3);
    await flush(5000); expect(h.fetch).toHaveBeenCalledTimes(4);
    await flush(5000); expect(h.fetch).toHaveBeenCalledTimes(5);
    await flush(20_000); expect(h.fetch).toHaveBeenCalledTimes(5);
    h.copilot.submit("t3", "And the crane is booked for the first week of July.");
    await flush(5000);
    expect(h.fetch).toHaveBeenCalledTimes(6);
    const last = JSON.parse(h.bodies()[5]!.input);
    expect(last.newSpeech).toContain("crane"); expect(last.newSpeech).not.toContain("installer"); expect(last.earlierConversation).toContain("installer");
  });
  it("anchors cues correctly when lines arriving mid-pass push old ones out of the buffer", async () => {
    const hold = deferred<unknown>();
    const h = harness(body => h.passes().length === 1 && body.text ? hold.promise : pass([]), {}, { settleMs: 200 });
    h.copilot.submit("old", "An early remark about the weather that will leave the buffer soon.");
    await flush(100);
    h.copilot.submit("t1", speech, "Bob");
    await flush(200); // pass 1 is in flight, covering "old" and "t1"
    expect(h.fetch).toHaveBeenCalledTimes(1);
    await flush(2000);
    for (let i = 0; i < 15; i++) h.copilot.submit(`big${i}`, "x".repeat(3995)); // 60k exceeded: only "old" leaves the buffer
    hold.resolve(pass([local("math", "14 weeks = 98 days", "14 x 7 = 98 days.", "quoted 14 weeks for the panels")]));
    await flush();
    expect(h.cues).toHaveLength(1);
    expect(h.cues[0]).toMatchObject({ transcriptId: "t1", speaker: "Bob", spokenAt: T0 + 100 });
    // The lines that arrived during the pass are still unprocessed.
    expect(JSON.parse(h.passes()[1]!.input).earlierConversation).toBe(`Bob: ${speech}`);
    h.copilot.cancel();
  });
});
