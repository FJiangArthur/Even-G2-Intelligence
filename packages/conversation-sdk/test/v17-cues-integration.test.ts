import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationCopilot, copilotInstructions, copilotSchema } from "../src/copilot.js";
import { DirectConversationTransport, type DirectConversationOptions } from "../src/direct-transport.js";
import { HelixConversationClient } from "../src/client.js";
import { InMemoryNoteSink } from "../src/notes.js";
import {
  CUE_PROMPT_VERSION, DEFAULT_COPILOT_SETTINGS, OTHER_SPEAKER, SELF_SPEAKER, SPEECH_RECOGNITION_RULE, cueInstructions, cueLanguage, cueWriteInstructions, isBackchannel, isCueFiller,
  type CopilotAsk, type CopilotCue, type CopilotSettings, type GatewayEvent, type SessionConfig,
} from "../src/index.js";
import type { RealtimeSocketLike } from "../src/realtime-transcription.js";

// v0.17: live cues inside the 0.16 pipeline (transport-owned turns, answer queue, monologue guard,
// lines to say, mixed-language speech). All speech and cue content in this file is synthetic.
class FakeSocket implements RealtimeSocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  constructor(public url: string, public protocols: string[]) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  commits() { return this.sent.filter(m => m.type === "input_audio_buffer.commit").length; }
}
const config: SessionConfig = {
  sessionId: "cue", endpoint: { id: "openai-direct", url: "https://api.openai.com/v1/responses", provider: "openai", model: "gpt-6.1-terra" },
  prompt: { id: "p", version: "2", system: "Be brief.", maxResponseSentences: 2 },
  providers: { transcriptionProvider: "openai-realtime", answerProvider: "openai-responses" },
  speaker: { label: "User", role: "unknown" }, mode: "office-discussion", responseStrategy: "reactive", locale: "en-US",
  automation: { detectQuestions: true, answerQuestions: true, saveNotes: false }, memory: { readOmiContext: false, syncNotes: false },
};
const loud = (n = 1600) => new Int16Array(n).fill(4000), quiet = (n = 1600) => new Int16Array(n);
const sse = (text: string) => new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: {"type":"response.completed"}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
const usage = { input_tokens: 10, output_tokens: 10 };
const passReply = (cues: unknown[], asks: unknown[] = []) => ({ status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ summary: { bullets: ["Talk."], keyFacts: [] }, concepts: [], conflicts: [], suggestedQuestions: [], asks, claims: [], people: [], cues }) }] }] });
const card = (type: string, title: string, body: string, trigger: string) => ({ type, title, body, trigger, needsWeb: false, query: "", confident: true });
const MARATHON = card("answer", "Marathon: 26.2 mi (42.195 km)", "The standard distance is 42.195 km, about 26 miles 385 yards.", "How long is a marathon exactly");
const cuesOnly: CopilotSettings = { ...DEFAULT_COPILOT_SETTINGS, summarize: false, concepts: false, conflicts: false, suggestions: false, implicitAsks: false, claims: false, people: false, cues: true };

/** The plugin's wiring: a client with its default voice-activity detector in front of the phone transport. */
async function session(options: DirectConversationOptions = {}, overrides: Partial<SessionConfig> = {}, pass: () => unknown = () => passReply([])) {
  FakeSocket.all = [];
  const events: GatewayEvent[] = [], requests: string[] = [];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("client_secrets")) return Response.json({ value: "ek" });
    const body = String(init?.body ?? "");
    requests.push(body);
    if (body.includes("helix_copilot")) return Response.json(pass());
    return sse("About 42 kilometres.");
  });
  const transport = new DirectConversationTransport({ fetch: fetcher, webSocketFactory: (url, protocols) => new FakeSocket(url, protocols), ...options });
  const client = new HelixConversationClient(transport, { noteSink: new InMemoryNoteSink() });
  client.subscribe(event => events.push(event));
  await client.start({ ...config, ...overrides }, { openai: "k" });
  const speak = async (frames: number) => { for (let i = 0; i < frames; i++) await client.sendAudio(loud()); };
  const pause = async (frames: number) => { for (let i = 0; i < frames; i++) await client.sendAudio(quiet()); };
  const socket = async () => { await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0)); const s = FakeSocket.all.at(-1)!; if (s.readyState !== 1) s.open(); return s; };
  return { client, transport, events, requests, fetcher, speak, pause, socket };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 1500)); // past the 1.2 s cue settle

describe("why utterance coalescing was not ported: the transport owns realtime turn boundaries", () => {
  it("a 400 ms pause and the client's 6 s segment cap no longer end a realtime turn; a real pause does", async () => {
    const h = await session();
    await h.speak(1);                           // the socket opens with the first audio
    const socket = await h.socket();
    await h.speak(19); await h.pause(4);      // 2 s of speech, 400 ms pause: the client VAD commits, the transport ignores it
    expect(socket.commits()).toBe(0);
    await h.speak(70);                          // well past the client's 6 s cap, mid-sentence
    expect(socket.commits()).toBe(0);
    await h.pause(12);                          // 1.2 s of silence: the transport's own endpointing ends the turn
    expect(socket.commits()).toBe(1);
    await h.client.dispose();
  });
});

describe("live cues and the automatic web fact-check lane", () => {
  const run = async (cues: boolean) => {
    const settings: CopilotSettings = { ...cuesOnly, cues };
    const h = await session({ copilot: { enabled: () => true, settings: () => settings }, factCheck: { enabled: () => true, onResult: () => undefined } },
      { providers: { transcriptionProvider: "openai-whisper", answerProvider: "openai-responses" }, automation: { detectQuestions: false, answerQuestions: false, saveNotes: false } });
    await h.transport.injectTranscript("The tower is 500 meters tall.", OTHER_SPEAKER);
    await settled();
    const checks = h.requests.filter(body => body.includes("Check only the public factual claim")).length;
    const passes = h.requests.filter(body => body.includes("cues: cards shown on the glasses")).length;
    await h.client.dispose();
    return { checks, passes };
  };
  it("cues off: the automatic fact check runs as before", async () => { expect(await run(false)).toEqual({ checks: 1, passes: 0 }); });
  it("cues on: the cue pass covers the claim and no separate fact check is sent", async () => { expect(await run(true)).toEqual({ checks: 0, passes: 1 }); });
});

describe("one response per question, through the transport", () => {
  const run = async (options: DirectConversationOptions, overrides: Partial<SessionConfig>, speaker = OTHER_SPEAKER) => {
    const cues: CopilotCue[] = [];
    const h = await session({ copilot: { enabled: () => true, settings: () => cuesOnly, onCue: cue => cues.push(cue) }, ...options },
      { providers: { transcriptionProvider: "openai-whisper", answerProvider: "openai-responses" }, ...overrides }, () => passReply([MARATHON]));
    await h.transport.injectTranscript("How long is a marathon exactly, 26 miles?", speaker);
    await settled();
    const answers = h.events.filter(event => event.type === "answer.completed").length;
    await h.client.dispose();
    return { cues: cues.map(cue => cue.type), answers };
  };
  it("a question the answer lane answers gets no answer cue", async () => {
    expect(await run({}, {})).toEqual({ cues: [], answers: 1 });
  });
  it("with automatic answers off, the same question gets the answer cue, with provenance", async () => {
    const cues: CopilotCue[] = [];
    const h = await session({ copilot: { enabled: () => true, settings: () => cuesOnly, onCue: cue => cues.push(cue) } },
      { providers: { transcriptionProvider: "openai-whisper", answerProvider: "openai-responses" }, automation: { detectQuestions: true, answerQuestions: false, saveNotes: false } }, () => passReply([MARATHON]));
    await h.transport.injectTranscript("How long is a marathon exactly, 26 miles?", OTHER_SPEAKER);
    await settled();
    expect(cues).toHaveLength(1);
    const final = h.events.find(event => event.type === "transcript.final") as Extract<GatewayEvent, { type: "transcript.final" }>;
    expect(cues[0]).toMatchObject({ type: "answer", transcriptId: final.transcriptId, speaker: OTHER_SPEAKER.label, grounded: "model", promptVersion: CUE_PROMPT_VERSION, model: DEFAULT_COPILOT_SETTINGS.copilotModel });
    expect(cues[0]).not.toHaveProperty("transcriptIds");
    await h.client.dispose();
  });
  it("monologue guard: a question put to an audience is neither answered nor given an answer cue", async () => {
    // afterMs 0: the other side holds the floor from its first tagged turn (the guard itself is tested in v16-prompts).
    expect(await run({ monologue: { afterMs: 0 } }, {})).toEqual({ cues: [], answers: 0 });
  });
  it("the guard's exemption holds for cues too: in Interviewer mode the question is the wearer's to handle", async () => {
    expect(await run({ monologue: { afterMs: 0 } }, { mode: "interviewer", automation: { detectQuestions: true, answerQuestions: false, saveNotes: false } })).toEqual({ cues: ["answer"], answers: 0 });
  });
});

describe("copilot: cues respect the monologue flag and stay on this pass's speech", () => {
  afterEach(() => { vi.useRealTimers(); });
  const T0 = new Date(2026, 2, 2, 10, 0, 0).getTime();
  const flush = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0); };
  function harness(responder: (input: { newSpeech: string; earlierConversation: string }) => unknown, settings: Partial<CopilotSettings> = {}) {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const cues: CopilotCue[] = [], asks: CopilotAsk[] = [], inputs: { newSpeech: string; earlierConversation: string }[] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { input: string; text?: unknown };
      if (!body.text) return Response.json({ status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text: "Go with the second vendor." }] }] });
      const input = JSON.parse(body.input) as { newSpeech: string; earlierConversation: string };
      inputs.push(input);
      return Response.json(await responder(input));
    });
    const copilot = new ConversationCopilot({ fetch, key: "k", sessionId: "s", settleMs: 1200, cueCooldownMs: 3000,
      callbacks: { enabled: () => true, settings: () => ({ ...DEFAULT_COPILOT_SETTINGS, cues: true, ...settings }), onCue: cue => cues.push(cue), onAsk: ask => asks.push(ask) } });
    return { copilot, cues, asks, inputs, fetch };
  }
  const DEFINE = card("define", "p99 = the slowest 1% of requests", "p99 latency is the response time that 99% of requests beat, so it describes the tail.", "The p99 is what hurts");
  const PROPOSE = { kind: "propose", topic: "which of the two vendors to choose, and why", trigger: "which of the two vendors would you go with" };

  it("a monologue line keeps its factual cues but gets no answer cue and no proposal", async () => {
    const h = harness(() => passReply([MARATHON, DEFINE], [PROPOSE]));
    h.copilot.submit("t1", "How long is a marathon exactly, 26 miles?", OTHER_SPEAKER, { monologue: true });
    h.copilot.submit("t2", "The p99 is what hurts us here.", OTHER_SPEAKER, { monologue: true });
    h.copilot.submit("t3", "So which of the two vendors would you go with?", OTHER_SPEAKER, { monologue: true });
    await flush(1300);
    expect(h.cues.map(cue => cue.type)).toEqual(["define"]);
    expect(h.asks).toEqual([]);
    h.copilot.cancel();
  });
  it("the same lines in a conversation get the answer cue and one proposal", async () => {
    const h = harness(() => passReply([MARATHON, DEFINE], [PROPOSE]));
    h.copilot.submit("t1", "How long is a marathon exactly, 26 miles?", OTHER_SPEAKER);
    h.copilot.submit("t2", "The p99 is what hurts us here.", OTHER_SPEAKER);
    h.copilot.submit("t3", "So which of the two vendors would you go with?", OTHER_SPEAKER);
    await flush(1300);
    expect(h.cues.map(cue => cue.type).sort()).toEqual(["answer", "define"]);
    expect(h.asks.filter(ask => ask.status === "pending").map(ask => [ask.kind, ask.transcriptId])).toEqual([["propose", "t3"]]);
    h.copilot.cancel();
  });
  it("an answer started for the line suppresses its answer cue, also when it starts after the pass was sent", async () => {
    const h = harness(() => passReply([MARATHON]));
    h.copilot.submit("t1", "How long is a marathon exactly, 26 miles?", OTHER_SPEAKER);
    h.copilot.noteAnswered("t1");
    await flush(1300);
    expect(h.inputs).toHaveLength(1); expect(h.cues).toEqual([]);
    h.copilot.cancel();
  });
  it("a trigger quoted from earlier, already analysed speech gets no card", async () => {
    const math = card("math", "14 weeks ≈ delivery around Jun 8", "14 weeks is 98 days: an order placed today (Mar 2) lands around Jun 8, 2026.", "quoted 14 weeks for the panels");
    const late = { ...math, type: "caveat", title: "Lead times exclude customs", body: "Quoted lead times usually end at the factory gate, so customs and freight come on top." };
    const g = harness(input => passReply(input.newSpeech.includes("lunch") ? [late] : []));
    g.copilot.submit("t1", "The supplier quoted 14 weeks for the panels.", OTHER_SPEAKER);
    await flush(1200);
    g.copilot.submit("t2", "Anyway, shall we break for lunch around one today?", OTHER_SPEAKER);
    await flush(4000);
    expect(g.inputs).toHaveLength(2);
    expect(g.inputs[1]!.earlierConversation).toContain("14 weeks");
    expect(g.cues).toEqual([]);
    g.copilot.cancel();
  });
  it("the wearer's own question never gets a proposal", async () => {
    const h = harness(() => passReply([], [PROPOSE]));
    h.copilot.submit("t1", "So which of the two vendors would you go with?", SELF_SPEAKER);
    await flush(1300);
    expect(h.asks).toEqual([]);
    h.copilot.cancel();
  });
});

describe("one copilot schema and one set of prompt rules", () => {
  const meeting: CopilotSettings = { ...DEFAULT_COPILOT_SETTINGS, mode: "general", cues: true };
  it("cues are a section of the same pass as lines to say, under the same speech-recognition rule", () => {
    const schema = copilotSchema(meeting).properties as Record<string, unknown>;
    expect(Object.keys(schema)).toEqual(["summary", "concepts", "conflicts", "suggestedQuestions", "asks", "claims", "people", "cues"]);
    const text = copilotInstructions(meeting);
    expect(text).toContain(SPEECH_RECOGNITION_RULE);
    expect(text).toContain("no summary bullet, suggestion, ask, cue or note may be about the quality of the text");
    expect(text).toContain("lines the WEARER can say next");
    expect(text).toContain("cues and suggestedQuestions never carry the same point");
    // No second prompt-version scheme: the session prompt keeps its own version, the cue lane has one tag like notes and recaps.
    expect(CUE_PROMPT_VERSION).toBe("cues-v3");
  });
  it("without suggestions there is no cross-rule; with cues off nothing about cues is sent", () => {
    expect(copilotInstructions({ ...meeting, suggestions: false })).not.toContain("never carry the same point");
    expect(copilotInstructions({ ...meeting, cues: false })).not.toMatch(/\bcues\b/u);
  });
  it("the write stage never mentions the transcript and is told the language", () => {
    const text = cueWriteInstructions();
    expect(text).toContain("Never mention the transcript, speech recognition or unclear audio");
    expect(text).toContain("`language` is the language to write in");
  });
});

describe("cue language with several spoken languages (v0.16.1)", () => {
  it("the prompt ties the card to its trigger sentence, not to the latest speech", () => {
    const text = cueInstructions({ ...DEFAULT_COPILOT_SETTINGS, cues: true });
    expect(text).toContain("in the language of the trigger sentence itself, whatever language the lines around it are in");
    expect(text).toContain("for cues this replaces the general language rule");
  });
  it("a web-written card follows the dominant script of the spoken line", () => {
    expect(cueLanguage("这个模组的交期大概要十四周。")).toBe("Chinese");
    expect(cueLanguage("烘豆机就看 Probat那台吧。")).toBe("Chinese");
    // An English sentence that quotes one Chinese term stays English (claimLanguage would say Chinese).
    expect(cueLanguage("They call that pricing model 阶梯 in the contract, I think.")).toContain("English unless");
    expect(cueLanguage("納期は十四週間くらいです。")).toBe("Japanese");
    expect(cueLanguage("납기는 14주 정도입니다.")).toBe("Korean");
    expect(cueLanguage("The supplier quoted 14 weeks for the panels.")).toContain("English unless");
  });
});

describe("two different questions about a short line", () => {
  it("the cue gate lets a short question through; the monologue guard's backchannel test is about taking the floor", () => {
    expect(isCueFiller("What's p99?")).toBe(false);
    expect(isBackchannel("What's p99?")).toBe(true);
    expect(isCueFiller("Yeah, right, got it.")).toBe(true);
    expect(isBackchannel("Yeah")).toBe(true);
  });
});
