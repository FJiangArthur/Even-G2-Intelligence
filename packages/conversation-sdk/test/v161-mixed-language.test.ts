/**
 * v0.16.1 mixed-language transcription: the spoken-language list and its per-provider form, spelling hints,
 * the transcription prompt, noise reduction, the accuracy choice, a rejected session.update, the idle gate
 * and turn endings for a quiet speaker, and the diagnostics counters.
 * Fake sockets and fetchers only: none of this is evidence about the live API or a real microphone.
 */
import { describe, expect, it, vi } from "vitest";
import { DirectConversationTransport, describeTranscriptionStats, type DirectConversationOptions } from "../src/direct-transport.js";
import { HelixConversationClient } from "../src/client.js";
import { InMemoryNoteSink } from "../src/notes.js";
import { transcribeDirect } from "../src/direct-providers.js";
import type { GatewayEvent, SessionConfig } from "../src/index.js";
import { RealtimeTranscriber, realtimeSessionConfig, realtimeSessionFields, type RealtimeSocketLike } from "../src/realtime-transcription.js";
import {
  buildTranscriptionKeywords, cleanSpeechLanguages, deepgramLanguage, MAX_TRANSCRIPTION_KEYWORDS, normalizeSpeechLanguage, realtimeLanguageCodes,
  sonioxLanguageHints, speechLanguagesFromLocale, transcriptionDelay, transcriptionPrompt, TRANSCRIPTION_PROMPT_MAX, uploadLanguageCode, type TranscriptionSettings,
} from "../src/speech-languages.js";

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
  server(event: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(event) }); }
  drop() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  of(type: string) { return this.sent.filter(m => m.type === type); }
}
type Transcription = { model: string; delay?: string; prompt?: string; keywords?: string[]; languages?: string[] };
const input = (message: Record<string, unknown>) => (message.session as { audio: { input: { noise_reduction?: { type: string }; transcription: Transcription } } }).audio.input;
const transcription = (message: Record<string, unknown>) => input(message).transcription;

const config: SessionConfig = {
  sessionId: "mix", endpoint: { id: "openai-direct", url: "https://api.openai.com/v1/responses", provider: "openai", model: "gpt-6.1-terra" },
  prompt: { id: "p", version: "2", system: "Be brief.", maxResponseSentences: 2 },
  providers: { transcriptionProvider: "openai-realtime", answerProvider: "openai-responses" },
  speaker: { label: "G2 conversation", role: "unknown" }, mode: "general", responseStrategy: "reactive", locale: "en",
  automation: { detectQuestions: false, answerQuestions: false, saveNotes: false }, memory: { readOmiContext: false, syncNotes: false },
};
/** 100 ms of constant-level audio; normalised RMS is amplitude / 32768. */
const level = (amplitude: number, samples = 1600) => new Int16Array(samples).fill(amplitude);
const LOUD = 4000, SOFT = 120, SILENT = 0;

function setup(options: Partial<DirectConversationOptions> = {}, mint: () => Response = () => Response.json({ value: "ek_test" })) {
  FakeSocket.all = [];
  const events: GatewayEvent[] = [], notices: string[] = [];
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith("client_secrets") ? mint() : Response.json({ text: "" }));
  const transport = new DirectConversationTransport({
    fetch: fetcher, webSocketFactory: (url, protocols) => new FakeSocket(url, protocols), realtimeReconnectBaseMs: 5,
    onTranscriptionNotice: (kind, detail) => notices.push(`${kind}: ${detail}`), ...options,
  });
  const client = new HelixConversationClient(transport, { vad: false, noteSink: new InMemoryNoteSink() });
  client.subscribe(event => events.push(event));
  return { fetcher, transport, client, events, notices };
}
async function socket(count = 1) { await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThanOrEqual(count)); const s = FakeSocket.all.at(-1)!; s.open(); return s; }
const mixed: TranscriptionSettings = { languages: ["en", "zh-CN", "yue"], accuracy: "accurate", noiseReduction: "far_field", keywords: ["Mirela Oduya", "Quorvex"] };

describe("spoken languages: tags and the form each provider documents", () => {
  it("normalises what was typed, saved by an older version or reported by the browser", () => {
    expect(normalizeSpeechLanguage("en-US")).toBe("en");
    expect(normalizeSpeechLanguage("zh")).toBe("zh-CN");
    expect(normalizeSpeechLanguage("zh_Hans_CN")).toBe("zh-CN");
    expect(normalizeSpeechLanguage("cmn")).toBe("zh-CN");
    expect(normalizeSpeechLanguage("zh-Hant")).toBe("zh-TW");
    expect(normalizeSpeechLanguage("zh-HK")).toBe("zh-HK");
    expect(normalizeSpeechLanguage("yue-Hant-HK")).toBe("yue");
    for (const value of ["auto", "", "  ", "english", "fil", 7, undefined]) expect(normalizeSpeechLanguage(value)).toBeUndefined();
    expect(cleanSpeechLanguages(["en", "EN-gb", "zh", "auto", "yue", "zh-CN"])).toEqual(["en", "zh-CN", "yue"]);
    expect(cleanSpeechLanguages("en, zh-CN")).toEqual(["en", "zh-CN"]);
    expect(cleanSpeechLanguages(["en", "ja", "ko", "es", "fr", "de", "pt", "it"])).toHaveLength(6);
    expect(speechLanguagesFromLocale("auto")).toEqual([]);
    expect(speechLanguagesFromLocale(undefined)).toEqual([]);
    expect(speechLanguagesFromLocale("ko-KR")).toEqual(["ko"]);
  });
  it("realtime: only documented code forms, and never bare zh", () => {
    expect(realtimeLanguageCodes(["en", "zh-CN", "zh-TW", "yue", "zh-HK", "ja"])).toEqual(["en", "zh-cn", "zh-tw", "yue", "zh-hk", "ja"]);
    expect(realtimeLanguageCodes(["zh"])).toEqual(["zh-cn"]);
    expect(realtimeLanguageCodes([])).toEqual([]);
    for (const code of realtimeLanguageCodes(["en", "zh", "cmn", "zh_TW", "yue", "es", "zh-HK"])) expect(code).toMatch(/^(?:[a-z]{2}|yue|zh-(?:cn|tw|hk))$/u);
  });
  it("the older (prompt, locale) form pinned Chinese as bare zh; it is zh-cn now, and auto still sends no list", () => {
    const languages = (locale?: string) => (realtimeSessionConfig(undefined, locale) as { audio: { input: { transcription: Transcription } } }).audio.input.transcription.languages;
    expect(languages("zh-CN")).toEqual(["zh-cn"]);
    expect(languages("zh")).toEqual(["zh-cn"]);
    expect(languages("en-US")).toEqual(["en"]);
    expect(languages("auto")).toBeUndefined();
  });
  it("uploads take one language or none; Deepgram is English or multilingual; Soniox gets hints", () => {
    expect(uploadLanguageCode(["en"])).toBe("en");
    expect(uploadLanguageCode(["zh-CN"])).toBe("zh");
    expect(uploadLanguageCode(["yue"])).toBeUndefined(); // no ISO 639-1 code
    expect(uploadLanguageCode(["en", "zh-CN"])).toBeUndefined();
    expect(uploadLanguageCode([])).toBeUndefined();
    expect(deepgramLanguage(["en"])).toBeUndefined();
    for (const list of [[], ["zh-CN"], ["en", "zh-CN"]]) expect(deepgramLanguage(list)).toBe("multi");
    expect(sonioxLanguageHints(["en", "zh-CN", "zh-TW", "yue", "ja"])).toEqual(["en", "zh", "ja"]);
    expect(sonioxLanguageHints([])).toEqual([]);
  });
  it("transcribeDirect uses the list over the legacy locale", async () => {
    const signal = new AbortController().signal;
    const whisper = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ text: "ok" }));
    await transcribeDirect(whisper, "openai-whisper", "k", new Int16Array(3200), "en", signal, undefined, { languages: ["en", "zh-CN"] });
    await transcribeDirect(whisper, "openai-whisper", "k", new Int16Array(3200), "en", signal, undefined, { languages: ["zh-CN"] });
    await transcribeDirect(whisper, "openai-transcribe", "k", new Int16Array(3200), "en", signal, undefined, { languages: ["zh-CN"] });
    expect((whisper.mock.calls[0]![1]!.body as FormData).has("language")).toBe(false);
    expect((whisper.mock.calls[1]![1]!.body as FormData).get("language")).toBe("zh");
    expect((whisper.mock.calls[2]![1]!.body as FormData).has("language")).toBe(false); // gpt-transcribe never gets one
    const deepgram = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ results: { channels: [{ alternatives: [{ transcript: "ok" }] }] } }));
    await transcribeDirect(deepgram, "deepgram", "k", new Int16Array(3200), "en", signal, undefined, { languages: ["en", "zh-CN"] });
    await transcribeDirect(deepgram, "deepgram", "k", new Int16Array(3200), "auto", signal, undefined, { languages: ["en"] });
    expect(deepgram.mock.calls[0]![0]).toMatch(/&language=multi$/u);
    expect(deepgram.mock.calls[1]![0]).not.toContain("language=");
  });
});

describe("transcription prompt, spelling hints and accuracy", () => {
  it("the prompt describes the setting and the language mix, never the transcript, within the old 200-character bound", () => {
    expect(transcriptionPrompt(["en", "zh-CN"])).toBe("Live conversation heard through smart-glasses microphones. Speakers mix English and Mandarin Chinese, sometimes within one sentence. Write each language as spoken; do not translate.");
    expect(transcriptionPrompt(["en"])).toMatch(/The speakers talk in English\.$/u);
    expect(transcriptionPrompt([])).toMatch(/may switch languages/u);
    for (const list of [[], ["en"], ["en", "zh-CN"], ["en", "zh-CN", "zh-TW", "yue", "ja", "ko"]]) {
      const prompt = transcriptionPrompt(list);
      expect(prompt.length).toBeLessThanOrEqual(TRANSCRIPTION_PROMPT_MAX);
      expect(prompt).toMatch(/[.]$/u);
    }
  });
  it("keywords: names and terms only, bounded, deduplicated, nothing key-like", () => {
    const key = ["sk", "proj", "abcdefghijklmnop"].join("-");
    expect(buildTranscriptionKeywords(["Mirela Oduya", " mirela  oduya ", "Quorvex", key, "https://example.test/x", "pat@example.test", "20261205", "a",
      "this is a whole sentence that is not a term", "x".repeat(41), "苏禾", undefined], ["Quorvex", "Tessaly"])).toEqual(["Mirela Oduya", "Quorvex", "苏禾", "Tessaly"]);
    const many = Array.from({ length: 80 }, (_, i) => `Term ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
    expect(buildTranscriptionKeywords(many)).toHaveLength(MAX_TRANSCRIPTION_KEYWORDS);
    expect(buildTranscriptionKeywords(undefined, [])).toEqual([]);
  });
  it("accuracy maps to the documented delay values; fast is what earlier versions sent", () => {
    expect([transcriptionDelay("fast"), transcriptionDelay("balanced"), transcriptionDelay("accurate"), transcriptionDelay(undefined)]).toEqual(["low", "medium", "high", "low"]);
  });
  it("session config: every optional field is where the documentation puts it, and can be left out", () => {
    const session = realtimeSessionConfig({ languages: ["en", "zh-CN"], delay: "high", noiseReduction: "far_field", keywords: ["Quorvex"], prompt: "A meeting." });
    expect(session).toEqual({ type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, noise_reduction: { type: "far_field" },
      transcription: { model: "gpt-live-transcribe", delay: "high", prompt: "A meeting.", keywords: ["Quorvex"], languages: ["en", "zh-cn"] }, turn_detection: null } } });
    expect(JSON.stringify(session)).not.toContain('"language":'); // the singular field is never sent with `languages`
    expect(realtimeSessionFields(session)).toEqual(["delay", "keywords", "noise_reduction", "languages", "prompt"]);
    const bare = realtimeSessionConfig({ languages: ["en"], delay: "high", noiseReduction: "far_field", keywords: ["Quorvex"], prompt: "A meeting." }, undefined, new Set(["delay", "keywords", "noise_reduction", "languages", "prompt"] as const));
    expect(bare).toEqual({ type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-live-transcribe" }, turn_detection: null } } });
    expect(realtimeSessionFields(bare)).toEqual([]);
  });
});

describe("realtime session with a language list", () => {
  it("sends languages, delay, noise reduction, keywords and the setting prompt; the client-secret request has no prompt", async () => {
    const { client, fetcher } = setup({ transcription: () => mixed });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    expect(input(s.sent[0]!)).toEqual({ format: { type: "audio/pcm", rate: 24000 }, noise_reduction: { type: "far_field" }, turn_detection: null,
      transcription: { model: "gpt-live-transcribe", delay: "high", prompt: transcriptionPrompt(["en", "zh-CN", "yue"]), keywords: ["Mirela Oduya", "Quorvex"], languages: ["en", "zh-cn", "yue"] } });
    const minted = JSON.parse(fetcher.mock.calls[0]![1]!.body as string) as { session: Record<string, unknown> };
    expect(transcription(minted)).toEqual({ model: "gpt-live-transcribe", delay: "high", keywords: ["Mirela Oduya", "Quorvex"], languages: ["en", "zh-cn", "yue"] });
    await client.dispose();
  });
  it("no language ticked sends no languages field at all; noise reduction off sends none", async () => {
    const { client } = setup({ transcription: () => ({ languages: [], noiseReduction: "off" }) });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    expect("languages" in transcription(s.sent[0]!)).toBe(false);
    expect("noise_reduction" in input(s.sent[0]!)).toBe(false);
    expect(transcription(s.sent[0]!).delay).toBe("low");
    await client.dispose();
  });
  it("without the host option the session is the older one: locale language, delay low, transcript-tail prompt", async () => {
    const { client } = setup();
    await client.start({ ...config, locale: "zh-CN" }, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    expect(input(s.sent[0]!)).toEqual({ format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-live-transcribe", delay: "low", languages: ["zh-cn"] }, turn_detection: null });
    await client.dispose();
  });
});

describe("a rejected session.update", () => {
  const rejection = (param?: string) => ({ type: "error", error: { type: "invalid_request_error", code: "invalid_value", ...(param ? { param } : {}), message: "provider text that is never shown" } });
  it("gives up the named field, then the most doubtful one, keeps transcribing and shows no error", async () => {
    const { client, events, notices, transport } = setup({ transcription: () => mixed });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    s.server(rejection("session.audio.input.transcription.languages"));
    expect(s.of("session.update")).toHaveLength(2);
    expect("languages" in transcription(s.of("session.update")[1]!)).toBe(false);
    expect(transcription(s.of("session.update")[1]!).delay).toBe("high");
    s.server(rejection()); // nothing named: delay is the first to go
    expect(s.of("session.update")).toHaveLength(3);
    expect("delay" in transcription(s.of("session.update")[2]!)).toBe(false);
    expect(transcription(s.of("session.update")[2]!).keywords).toEqual(["Mirela Oduya", "Quorvex"]);
    s.server({ type: "session.updated" });
    expect(notices).toEqual(["session-rejected: languages given up · invalid_value", "session-rejected: delay given up · invalid_value", "session-accepted: keywords, noise_reduction, prompt"]);
    expect(notices.join(" ")).not.toContain("provider text");
    expect(events.filter(event => event.type === "error")).toEqual([]);
    // Transcription goes on.
    await client.sendAudio(level(LOUD)); await client.commitAudio();
    s.server({ type: "input_audio_buffer.committed", item_id: "a" });
    s.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "我们 next week 再确认。" });
    await vi.waitFor(() => expect(events.find(event => event.type === "transcript.final")).toMatchObject({ text: "我们 next week 再确认。" }));
    const stats = transport.transcriptionStats()!;
    expect(stats.rejected).toEqual(["delay", "languages"]);
    expect(stats.languages).toEqual([]);
    expect("delay" in stats).toBe(false);
    expect(stats.sessionAccepted).toBe(true);
    await client.dispose();
  });
  it("the rejected fields stay out after a reconnect", async () => {
    const { client } = setup({ transcription: () => mixed });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const first = await socket();
    first.server(rejection("delay"));
    first.server({ type: "session.updated" });
    first.drop();
    await client.sendAudio(level(LOUD));
    const second = await socket(2);
    expect("delay" in transcription(second.sent[0]!)).toBe(false);
    expect(transcription(second.sent[0]!).languages).toEqual(["en", "zh-cn", "yue"]);
    await client.dispose();
  });
  it("with nothing optional left to give up, the error is reported as before", async () => {
    const { client, events } = setup({ transcription: () => ({ languages: [], noiseReduction: "off" }) });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    s.server(rejection()); s.server(rejection()); // delay, then prompt
    expect(s.of("session.update")).toHaveLength(3);
    expect(transcription(s.of("session.update")[2]!)).toEqual({ model: "gpt-live-transcribe" });
    expect(events.filter(event => event.type === "error")).toEqual([]);
    s.server(rejection());
    expect(s.of("session.update")).toHaveLength(3);
    expect(events.filter(event => event.type === "error")).toHaveLength(1);
    await client.dispose();
  });
  it("an error after the session is confirmed, or one that is not about the request, is not taken for a rejection", async () => {
    const { client, events } = setup({ transcription: () => mixed });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    s.server({ type: "error", error: { type: "server_error", code: "internal" } });
    expect(s.of("session.update")).toHaveLength(1);
    s.server({ type: "session.updated" });
    s.server(rejection("delay"));
    expect(s.of("session.update")).toHaveLength(1);
    expect(events.filter(event => event.type === "error")).toHaveLength(2);
    await client.dispose();
  });
  it("a client secret refused with HTTP 400 is asked for again without the options, so the session stays off the long-lived key", async () => {
    let calls = 0;
    const { client, fetcher, notices } = setup({ transcription: () => mixed }, () => ++calls === 1 ? new Response("", { status: 400 }) : Response.json({ value: "ek_plain" }));
    await client.start(config, { openai: "sk-long-lived" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    expect(s.protocols).toEqual(["realtime", "openai-insecure-api-key.ek_plain"]);
    const second = JSON.parse(fetcher.mock.calls[1]![1]!.body as string) as { session: Record<string, unknown> };
    expect(transcription(second)).toEqual({ model: "gpt-live-transcribe" });
    expect(notices[0]).toMatch(/^secret-options: /u);
    expect(transcription(s.sent[0]!).languages).toEqual(["en", "zh-cn", "yue"]); // the session.update still asks; a rejection is handled there
    await client.dispose();
  });
  it("HTTP 400 twice still falls back to the key, as before", async () => {
    const { client } = setup({ transcription: () => mixed }, () => new Response("", { status: 400 }));
    await client.start(config, { openai: "sk-raw" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    expect(s.protocols).toEqual(["realtime", "openai-insecure-api-key.sk-raw"]);
    await client.dispose();
  });
});

describe("spelling hints that change during a session", () => {
  it("are sent at the next idle pause, not in the middle of a turn", async () => {
    let keywords = ["Quorvex"];
    const { client } = setup({ transcription: () => ({ languages: ["en", "zh-CN"], keywords }) });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(SILENT));
    const s = await socket();
    s.server({ type: "session.updated" });
    keywords = ["Quorvex", "Mirela Oduya"];
    for (let i = 0; i < 20; i++) await client.sendAudio(level(SILENT));
    expect(s.of("session.update")).toHaveLength(1); // not yet idle
    for (let i = 0; i < 15; i++) await client.sendAudio(level(SILENT));
    expect(s.of("session.update")).toHaveLength(2);
    expect(transcription(s.of("session.update")[1]!).keywords).toEqual(["Quorvex", "Mirela Oduya"]);
    // The clear of the silent turn comes first: the server holds no audio when the session changes.
    const order = s.sent.map(message => message.type).filter(type => type === "input_audio_buffer.clear" || type === "session.update");
    expect(order.at(-2)).toBe("input_audio_buffer.clear");
    await client.dispose();
  });
  it("refreshSession refuses while audio of an open turn is on the server or a turn is unfinished", async () => {
    FakeSocket.all = [];
    let keywords = ["Quorvex"];
    const transcriber = new RealtimeTranscriber<string>({
      fetch: async () => Response.json({ value: "ek" }), key: "k", webSocketFactory: (url, protocols) => new FakeSocket(url, protocols),
      session: () => ({ languages: ["en"], keywords }), onPartial: () => undefined, onCompleted: () => undefined, onError: () => undefined,
    });
    transcriber.append(level(LOUD));
    const s = await socket();
    s.server({ type: "session.updated" });
    expect(transcriber.refreshSession()).toBe(false); // nothing changed
    keywords = ["Quorvex", "Tessaly"];
    expect(transcriber.refreshSession()).toBe(false); // audio of the open turn
    transcriber.commit("turn");
    expect(transcriber.refreshSession()).toBe(false); // committed, no result yet
    s.server({ type: "input_audio_buffer.committed", item_id: "a" });
    s.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "Done." });
    expect(transcriber.refreshSession()).toBe(true);
    expect(transcription(s.of("session.update")[1]!).keywords).toEqual(["Quorvex", "Tessaly"]);
    expect(transcriber.refreshSession()).toBe(false); // unanswered update pending
    transcriber.close();
  });
});

describe("a quiet or far speaker (level below the speech threshold)", () => {
  it("is not committed at the first word: the pause is counted from the last word", async () => {
    const { client } = setup({ idleGate: false, realtimeSilenceMs: 250 });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(SOFT));
    const s = await socket();
    for (let i = 0; i < 5; i++) await client.sendAudio(level(SOFT)); // 0.6 s under the loud level: "silence" is already long
    s.server({ type: "conversation.item.input_audio_transcription.delta", item_id: "far", delta: "我们" });
    await client.sendAudio(level(SOFT));
    expect(s.of("input_audio_buffer.commit")).toHaveLength(0); // v0.16.0 committed here, one word in
    s.server({ type: "conversation.item.input_audio_transcription.delta", item_id: "far", delta: " next week" });
    await client.sendAudio(level(SOFT));
    expect(s.of("input_audio_buffer.commit")).toHaveLength(0);
    await new Promise(resolve => setTimeout(resolve, 300)); // no word for longer than the pause
    await client.sendAudio(level(SOFT));
    expect(s.of("input_audio_buffer.commit")).toHaveLength(1);
    await client.dispose();
  });
  it("a loud turn still ends on the measured pause without waiting for words", async () => {
    const { client } = setup({ idleGate: false, realtimeSilenceMs: 250 });
    await client.start(config, { openai: "k" });
    await client.sendAudio(level(LOUD));
    const s = await socket();
    await client.sendAudio(level(LOUD));
    s.server({ type: "conversation.item.input_audio_transcription.delta", item_id: "near", delta: "Sounds good" });
    for (let i = 0; i < 3; i++) await client.sendAudio(level(SILENT));
    expect(s.of("input_audio_buffer.commit")).toHaveLength(1);
    await client.dispose();
  });
  it("does not become the noise floor while words are arriving for the turn", async () => {
    const { client, transport } = setup({ idleGate: false });
    await client.start(config, { openai: "k" });
    for (let i = 0; i < 60; i++) await client.sendAudio(level(SILENT));
    const s = await socket();
    const before = transport.transcriptionStats()!.noiseFloor!;
    expect(before).toBeLessThan(0.0005);
    s.server({ type: "conversation.item.input_audio_transcription.delta", item_id: "far", delta: "所以" });
    for (let i = 0; i < 50; i++) await client.sendAudio(level(150)); // 5 s at 0.0046: under the loud level
    expect(transport.transcriptionStats()!.noiseFloor!).toBeLessThanOrEqual(before);
    await client.dispose();
  });
  it("re-opens the idle gate at 3x a low noise floor, below the old fixed 0.004", async () => {
    const uplink: string[] = [];
    const { client, transport } = setup({ onUplink: state => uplink.push(state) });
    await client.start(config, { openai: "k" });
    for (let i = 0; i < 60; i++) await client.sendAudio(level(SILENT));
    await socket();
    expect(uplink).toEqual(["paused"]);
    await client.sendAudio(level(20)); // 0.0006: under the gate's level, stays held back
    expect(uplink).toEqual(["paused"]);
    expect(transport.transcriptionStats()).toMatchObject({ gatedPeak: expect.closeTo(20 / 32768, 5), gateWakes: 0 });
    await client.sendAudio(level(100)); // 0.0031: more than 3x the floor, less than 0.004
    expect(uplink).toEqual(["paused", "resumed"]);
    expect(transport.transcriptionStats()!.gateWakes).toBe(1);
    await client.dispose();
  });
  it("the gate does not close on sound that would re-open it", async () => {
    const uplink: string[] = [];
    const { client } = setup({ onUplink: state => uplink.push(state) });
    await client.start(config, { openai: "k" });
    for (let i = 0; i < 40; i++) await client.sendAudio(level(SILENT));
    await socket();
    await client.sendAudio(level(LOUD)); // opens the gate; the floor is near zero
    expect(uplink).toEqual(["paused", "resumed"]);
    // 8 s of intermittent faint sound (one frame in five at 0.0046): above the gate's level, under "loud",
    // and too sparse to be learned as the floor. v0.16.0 closed the gate on it every 3 s, clearing the
    // server's audio each time, and re-opened it on the next faint frame.
    for (let i = 0; i < 80; i++) await client.sendAudio(level(i % 5 === 4 ? 150 : SILENT));
    expect(uplink).toEqual(["paused", "resumed"]);
    await client.dispose();
  });
  it("the gate can be switched off live: held audio is sent and nothing is held back afterwards", async () => {
    let gate = true;
    const uplink: string[] = [];
    const { client, transport } = setup({ idleGate: () => gate, onUplink: state => uplink.push(state) });
    await client.start(config, { openai: "k" });
    for (let i = 0; i < 40; i++) await client.sendAudio(level(SILENT));
    const s = await socket();
    expect(uplink).toEqual(["paused"]);
    const appended = s.of("input_audio_buffer.append").length;
    gate = false;
    for (let i = 0; i < 40; i++) await client.sendAudio(level(SILENT));
    expect(uplink).toEqual(["paused", "resumed"]);
    expect(s.of("input_audio_buffer.append").length).toBeGreaterThan(appended + 30);
    expect(transport.transcriptionStats()!.gatedSeconds).toBeLessThanOrEqual(0.2);
    await client.dispose();
  });
});

describe("uploaded transcription: a far speaker under the fixed 0.018 level", () => {
  const upload: SessionConfig = { ...config, providers: { transcriptionProvider: "openai-whisper", answerProvider: "openai-responses" } };
  it("is uploaded once the level is 3x the measured noise floor; silence still is not", async () => {
    FakeSocket.all = [];
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ text: "那个 deadline 是周五。" }));
    const transport = new DirectConversationTransport({ fetch: fetcher, transcription: () => ({ languages: ["en", "zh-CN"] }) });
    const client = new HelixConversationClient(transport, { vad: false, noteSink: new InMemoryNoteSink() });
    const events: GatewayEvent[] = []; client.subscribe(event => events.push(event));
    await client.start(upload, { openai: "k" });
    for (let i = 0; i < 20; i++) await client.sendAudio(level(SILENT));
    await client.commitAudio();
    expect(fetcher).not.toHaveBeenCalled(); // silence only
    for (let i = 0; i < 5; i++) await client.sendAudio(level(300)); // 0.0092: half the fixed level
    await client.commitAudio();
    await vi.waitFor(() => expect(events.find(event => event.type === "transcript.final")).toMatchObject({ text: "那个 deadline 是周五。" }));
    expect((fetcher.mock.calls[0]![1]!.body as FormData).has("language")).toBe(false); // two languages: detected per segment
    expect(transport.transcriptionStats()).toMatchObject({ profile: "openai-whisper", languages: ["en", "zh-CN"], turnsCommitted: 1, turnsCleared: 1, transcripts: 1, uplinkedSeconds: 0.5, gatedSeconds: 2 });
    await client.dispose();
  });
});

describe("diagnostics counters", () => {
  it("count audio in, sent and held back, turns, empty and failed transcripts, latencies and reconnects, without any words", async () => {
    const { client, transport, events } = setup({ transcription: () => mixed, realtimeSilenceMs: 100 });
    await client.start(config, { openai: "k" });
    expect(transport.transcriptionStats()).toMatchObject({ receivedSeconds: 0, languages: ["en", "zh-cn", "yue"], delay: "high", noiseReduction: "far_field", keywords: 2, reconnects: 0 });
    for (let i = 0; i < 3; i++) await client.sendAudio(level(LOUD));
    const s = await socket();
    s.server({ type: "session.updated" });
    s.server({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "那个 report" });
    for (let i = 0; i < 2; i++) await client.sendAudio(level(SILENT)); // pause: the turn is committed
    expect(s.of("input_audio_buffer.commit")).toHaveLength(1);
    s.server({ type: "input_audio_buffer.committed", item_id: "a" });
    s.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "那个 report 我明天发。" });
    await vi.waitFor(() => expect(events.some(event => event.type === "transcript.final")).toBe(true));
    // A turn that comes back with no words at all.
    for (let i = 0; i < 3; i++) await client.sendAudio(level(LOUD));
    await client.commitAudio();
    s.server({ type: "input_audio_buffer.committed", item_id: "b" });
    s.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "b", transcript: "" });
    // A turn the provider fails.
    for (let i = 0; i < 3; i++) await client.sendAudio(level(LOUD));
    await client.commitAudio();
    s.server({ type: "input_audio_buffer.committed", item_id: "c" });
    s.server({ type: "conversation.item.input_audio_transcription.failed", item_id: "c" });
    // Silence long enough to close the gate, then a reconnect.
    for (let i = 0; i < 45; i++) await client.sendAudio(level(SILENT));
    s.drop();
    await client.sendAudio(level(LOUD));
    await socket(2);
    const stats = transport.transcriptionStats()!;
    expect(stats).toMatchObject({ model: "gpt-live-transcribe", turnsCommitted: 3, transcripts: 1, emptyTranscripts: 1, failedTurns: 1, reconnects: 1, rejected: [] });
    expect(stats.receivedSeconds).toBeCloseTo(5.7, 1);
    expect(stats.gatedSeconds).toBeGreaterThan(0.5);
    expect(stats.uplinkedSeconds + stats.gatedSeconds).toBeCloseTo(stats.receivedSeconds, 1);
    expect(stats.commitToFinalMs).toBeGreaterThanOrEqual(0);
    expect(stats.firstDeltaMs).toBeGreaterThanOrEqual(0);
    expect(stats.turnsCleared).toBeGreaterThanOrEqual(1);
    const lines = describeTranscriptionStats(stats);
    for (const line of [lines.setup, lines.counts, lines.gate!]) { expect(line.length).toBeLessThan(300); expect(line).not.toMatch(/report|明天|Mirela|Quorvex/u); }
    expect(lines.setup).toBe("gpt-live-transcribe · languages en+zh-cn+yue · delay high · noise reduction far_field · keywords 2 · session not confirmed by provider");
    expect(lines.counts).toMatch(/^audio 5\.7 s in, .* sent, .* held back as silence.* · turns 3 committed, \d+ dropped as silence · text 1 final, 1 empty, 1 failed · commit to final \d+ ms median · speech to first word \d+ ms median · reconnects 1$/u);
    expect(lines.gate).toMatch(/^opened \d+x · noise floor 0\.\d{4}/u);
    await client.dispose();
    expect(transport.transcriptionStats()).toBeUndefined();
  });
});
