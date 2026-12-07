/**
 * v0.16.1 speech recognition on the phone side: the spoken-language list (default, migration, Setup), what
 * the controller asks the transport for (languages, accuracy, noise reduction, spelling hints, silence gate)
 * and the `stt` lines in Setup → Diagnostics. Fakes only: no microphone, no provider.
 */
import { readFileSync } from "node:fs";
import { WebSocketConversationTransport, type DirectConversationOptions, type HistorySession, type TranscriptionStats } from "@helix/conversation-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONFIG, defaultConfigFor, defaultSpeechLanguages, loadPersistedConfig, normalizePluginConfig, pinnedSpeechLanguage, serializePersistedConfig,
  speechLanguageSettings, spokenLanguages, type SessionFormState,
} from "../src/config";
import { G2ConversationController } from "../src/controller";
import { attachDiagnosticsStore, readDiagnostics, resetDiagnosticsForTest } from "../src/diagnostics";
import { GlassesRenderer } from "../src/glasses-renderer";
import { resetMicProbeForTest } from "../src/mic-probe";
import { ConversationPresentation } from "../src/presentation";
import { companionMarkup, speechSetupNotes } from "../src/ui";
import { FakeBridge, FakeWebSocket, form } from "./controller-fakes";

const blank: SessionFormState = { ...DEFAULT_CONFIG, accessToken: "", openaiApiKey: "", deepgramApiKey: "", sonioxApiKey: "", omiApiKey: "", saveApiKeysOnPhone: false };
const store = (value: unknown) => ({ getLocalStorage: vi.fn(async () => value === undefined ? "" : JSON.stringify(value)), setLocalStorage: vi.fn(async () => true) });
/** What a version before 0.16.1 saved: no language list. */
const legacy = (locale: string) => ({ ...DEFAULT_CONFIG, speechLanguages: undefined, speechAccuracy: undefined, speechNoiseReduction: undefined, speechKeywords: undefined, speechSilenceGate: undefined, locale });

describe("spoken languages: the default for a phone with nothing saved", () => {
  it("is the phone's languages plus English, and English alone on an English phone", () => {
    expect(defaultSpeechLanguages(undefined, ["zh-CN", "en-US"])).toEqual(["zh-CN", "en"]);
    expect(defaultSpeechLanguages(undefined, ["zh-Hans-CN"])).toEqual(["zh-CN", "en"]);
    expect(defaultSpeechLanguages(undefined, ["ja-JP"])).toEqual(["ja", "en"]);
    expect(defaultSpeechLanguages(undefined, ["en-US", "en"])).toEqual(["en"]);
    expect(defaultSpeechLanguages(undefined, [])).toEqual(["en"]);
    expect(defaultSpeechLanguages(undefined, ["en", "zh-CN", "yue", "ja", "ko", "fr"])).toHaveLength(4);
  });
  it("loadPersistedConfig applies it, with the locale mirroring the first language", async () => {
    await expect(loadPersistedConfig(store(undefined), ["zh-CN", "en-US"])).resolves.toMatchObject({ locale: "zh-CN", speechLanguages: ["zh-CN", "en"], speechAccuracy: "fast", speechNoiseReduction: "far_field" });
    expect(await loadPersistedConfig(store(undefined), ["en-US"])).toBe(DEFAULT_CONFIG);
    expect(defaultConfigFor([])).toBe(DEFAULT_CONFIG);
    // An unreadable record gets the same defaults.
    await expect(loadPersistedConfig({ getLocalStorage: async () => "{not json", setLocalStorage: async () => true }, ["ko-KR"])).resolves.toMatchObject({ speechLanguages: ["ko", "en"] });
  });
});

describe("spoken languages: settings saved by an older version", () => {
  it("a single language is kept and widened by the phone's languages", async () => {
    await expect(loadPersistedConfig(store(legacy("en")), ["zh-CN", "en-US"])).resolves.toMatchObject({ locale: "en", speechLanguages: ["en", "zh-CN"] });
    await expect(loadPersistedConfig(store(legacy("zh-CN")), ["en-US"])).resolves.toMatchObject({ locale: "zh-CN", speechLanguages: ["zh-CN", "en"] });
    await expect(loadPersistedConfig(store(legacy("ko-KR")), ["ko-KR"])).resolves.toMatchObject({ locale: "ko", speechLanguages: ["ko"] });
    // An English phone gives no sign of a second language: the saved English stays alone (the wearer adds the rest in Setup).
    await expect(loadPersistedConfig(store(legacy("en")), ["en-US"])).resolves.toMatchObject({ locale: "en", speechLanguages: ["en"] });
  });
  it("'Mixed languages' (locale auto) stays what it was: no hint", async () => {
    const loaded = await loadPersistedConfig(store({ ...legacy("Auto"), speechLanguage: "zh-CN" }), ["zh-CN"]);
    expect(loaded).toMatchObject({ locale: "auto", speechLanguages: [] });
  });
  it("a list the wearer saved is never widened or replaced, an empty one included", async () => {
    await expect(loadPersistedConfig(store({ ...DEFAULT_CONFIG, ...speechLanguageSettings(["en"]) }), ["zh-CN"])).resolves.toMatchObject({ speechLanguages: ["en"], locale: "en" });
    await expect(loadPersistedConfig(store({ ...DEFAULT_CONFIG, ...speechLanguageSettings([]) }), ["zh-CN"])).resolves.toMatchObject({ speechLanguages: [], locale: "auto" });
    await expect(loadPersistedConfig(store({ ...DEFAULT_CONFIG, ...speechLanguageSettings(["en", "zh-CN", "yue"]) }), [])).resolves.toMatchObject({ speechLanguages: ["en", "zh-CN", "yue"], locale: "en" });
  });
  it("without the phone's languages (a form, a literal) nothing is guessed", () => {
    expect(normalizePluginConfig(legacy("zh-CN"))).toMatchObject({ locale: "zh-CN", speechLanguages: ["zh-CN"] });
    expect(normalizePluginConfig(legacy("ko-KR"))).toMatchObject({ locale: "ko-KR", speechLanguages: ["ko"] });
    expect(normalizePluginConfig({})).toMatchObject({ locale: "en", speechLanguages: ["en"] });
    expect(spokenLanguages({ locale: "zh_TW" })).toEqual(["zh-TW"]);
    expect(spokenLanguages({ locale: "auto" })).toEqual([]);
  });
  it("the new options are validated and default to what earlier versions did, except noise reduction", () => {
    expect(normalizePluginConfig({ speechAccuracy: "accurate", speechNoiseReduction: "off", speechKeywords: false, speechSilenceGate: false }))
      .toMatchObject({ speechAccuracy: "accurate", speechNoiseReduction: "off", speechKeywords: false, speechSilenceGate: false });
    expect(normalizePluginConfig({ speechAccuracy: "best", speechNoiseReduction: "max", speechKeywords: "yes", speechSilenceGate: 0 }))
      .toMatchObject({ speechAccuracy: "fast", speechNoiseReduction: "far_field", speechKeywords: true, speechSilenceGate: true });
    const saved = JSON.parse(serializePersistedConfig({ ...blank, ...speechLanguageSettings(["en", "zh-CN"]), speechAccuracy: "balanced" })) as Record<string, unknown>;
    expect(saved).toMatchObject({ locale: "en", speechLanguages: ["en", "zh-CN"], speechAccuracy: "balanced", speechNoiseReduction: "far_field" });
  });
  it("a single-language service (an export) gets a language only when exactly one is set", () => {
    expect(pinnedSpeechLanguage({ locale: "en", speechLanguages: ["en"] })).toBe("en");
    expect(pinnedSpeechLanguage({ locale: "en", speechLanguages: ["en", "zh-CN"] })).toBeUndefined();
    expect(pinnedSpeechLanguage({ locale: "auto", speechLanguages: [] })).toBeUndefined();
  });
});

describe("Setup → Speech recognition", () => {
  const markup = companionMarkup();
  it("offers the language list, accuracy, noise reduction, spelling hints and the silence gate", () => {
    for (const tag of ["en", "zh-CN", "zh-TW", "yue", "ja", "ko", "es", "fr"]) expect(markup).toContain(`data-speech-language="${tag}"`);
    expect(markup).not.toContain('data-speech-language="zh-HK"'); // valid when saved, not offered
    expect(markup).toContain("Chinese (Mandarin, Simplified)");
    expect(markup).toContain("Cantonese");
    for (const id of ["speech-accuracy", "speech-noise", "speech-keywords", "speech-silence-gate", "speech-languages-note", "speech-accuracy-note"]) expect(markup).toContain(`id="${id}"`);
    for (const value of ["fast", "balanced", "accurate", "far_field", "near_field", "off"]) expect(markup).toContain(`<option value="${value}">`);
    // These are saved settings: none of them sits in a data-no-persist block.
    const group = markup.slice(markup.indexOf('aria-labelledby="speech-title"'), markup.indexOf('aria-labelledby="diagnostics-title"'));
    expect(group).toContain('id="speech-silence-gate"');
    expect(group).not.toContain("data-no-persist");
  });
  it("says what one, several and no languages mean, and warns only for one", () => {
    const one = speechSetupNotes(["en"], "openai-realtime", "fast");
    expect(one.single).toBe(true);
    expect(one.languages).toBe("Recognition expects English only. Speech in any other language may be written wrongly or left out. Tick every language spoken in your conversations.");
    const two = speechSetupNotes(["en", "zh-CN", "yue"], "openai-realtime", "fast");
    expect(two.single).toBe(false);
    expect(two.languages).toBe("Recognition expects English, Chinese (Mandarin, Simplified) and Cantonese, including switches inside a sentence.");
    expect(speechSetupNotes([], "openai-realtime", "fast")).toMatchObject({ single: false, languages: expect.stringMatching(/^No language is ticked: recognition gets no hint/u) });
  });
  it("is honest about the other transcription choices", () => {
    expect(speechSetupNotes(["en", "zh-CN"], "openai-transcribe", "fast").languages).toMatch(/GPT Transcribe takes no language setting/u);
    expect(speechSetupNotes(["en", "zh-CN"], "openai-whisper", "fast").languages).toMatch(/takes one language at most/u);
    expect(speechSetupNotes(["zh-CN"], "openai-whisper", "fast").languages).not.toMatch(/at most/u);
    expect(speechSetupNotes(["en", "zh-CN"], "deepgram", "fast").languages).toMatch(/has not been checked/u);
    expect(speechSetupNotes(["en", "zh-CN"], "soniox", "fast").languages).toMatch(/language hints/u);
  });
  it("the accuracy note names the real setting and does not promise a result", () => {
    expect(speechSetupNotes(["en"], "openai-realtime", "fast").accuracy).toMatch(/^Words appear soonest \(delay "low", as in earlier versions\)\./u);
    const accurate = speechSetupNotes(["en"], "openai-realtime", "accurate").accuracy;
    expect(accurate).toMatch(/delay "high"/u);
    expect(accurate).toMatch(/has not been measured/u);
    expect(accurate).toMatch(/If OpenAI rejects the setting, Helix drops it, keeps transcribing and notes it in Diagnostics\./u);
    expect(speechSetupNotes(["en"], "openai-realtime", "balanced").accuracy).toMatch(/delay "medium"/u);
    expect(speechSetupNotes(["en"], "deepgram", "accurate").accuracy).toMatch(/Has no effect with the selected transcription/u);
    expect(accurate).not.toMatch(/best|guarantee|always/iu);
  });
  it("the form reads and writes the list and the options", () => {
    const source = readFileSync(new URL("../src/ui.ts", import.meta.url), "utf8");
    expect(source).toContain("...speechLanguageSettings(this.checkedSpeechLanguages())");
    expect(source).toContain('speechAccuracy: cleanTranscriptionAccuracy(this.select("speech-accuracy").value)');
    expect(source).toContain('speechSilenceGate: this.input("speech-silence-gate").checked');
  });
});

describe("controller: what speech recognition is asked for, and the stt diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers(); vi.unstubAllGlobals(); FakeWebSocket.latest = undefined;
    resetDiagnosticsForTest(); resetMicProbeForTest();
  });
  const stats: TranscriptionStats = {
    profile: "openai-realtime", model: "gpt-live-transcribe", languages: ["en", "zh-cn"], delay: "high", noiseReduction: "far_field", keywords: 3, rejected: [], sessionAccepted: true,
    receivedSeconds: 312, uplinkedSeconds: 204, gatedSeconds: 108, clearedSeconds: 3, skippedSeconds: 0, turnsCommitted: 41, turnsCleared: 6, transcripts: 39, emptyTranscripts: 1, failedTurns: 1,
    lostTurns: 0, timedOutTurns: 0, commitToFinalMs: 640, firstDeltaMs: 900, reconnects: 0, gateWakes: 14, noiseFloor: 0.0021, gatedPeak: 0.0038, gatedPeakWake: 0.004,
  };
  async function start(overrides: Partial<SessionFormState> = {}, people: HistorySession["people"] = []) {
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("document", { visibilityState: "visible" });
    resetDiagnosticsForTest(); resetMicProbeForTest();
    const stored = new Map<string, string>();
    await attachDiagnosticsStore({ getLocalStorage: async key => stored.get(key) ?? "", setLocalStorage: async (key, value) => { stored.set(key, value); return true; } });
    const bridge = new FakeBridge(), presentation = new ConversationPresentation();
    let options: DirectConversationOptions | undefined;
    let current = stats;
    const controller = new G2ConversationController(bridge, new GlassesRenderer(bridge), presentation, given => {
      options = given;
      const transport = new WebSocketConversationTransport({ url: "ws://127.0.0.1:8787/v2/conversations", protocols: ["helix.v2", "helix-auth.c2hvcnQtbGl2ZWQtdG9rZW4"] });
      return Object.assign(transport, { transcriptionStats: () => current });
    });
    await controller.initialize();
    if (people?.length) {
      const at = "2026-11-30T10:00:00.000Z";
      await (controller as unknown as { history: { upsertSession(session: HistorySession): Promise<void> } }).history.upsertSession({ id: "earlier", source: "helix", title: "Earlier", startedAt: at, updatedAt: at, people });
    }
    await controller.connect({ ...form, ...overrides });
    const log = (kind: string) => readDiagnostics().filter(event => event.kind === kind).map(event => event.detail ?? "");
    return { controller, options: options!, log, setStats: (next: TranscriptionStats) => { current = next; } };
  }

  it("passes the ticked languages, accuracy and noise reduction, read live from Setup", async () => {
    const t = await start({ ...speechLanguageSettings(["en", "zh-CN", "yue"]), speechAccuracy: "accurate", speechNoiseReduction: "near_field" });
    expect(t.options.transcription!()!).toMatchObject({ languages: ["en", "zh-CN", "yue"], accuracy: "accurate", noiseReduction: "near_field", keywords: [] });
    expect((t.options.idleGate as () => boolean)()).toBe(true);
    // A change saved in Setup during the session is what the transport reads next.
    await t.controller.saveSettings({ ...form, ...speechLanguageSettings(["ja"]), speechSilenceGate: false });
    expect(t.options.transcription!()!).toMatchObject({ languages: ["ja"], noiseReduction: "far_field" });
    expect((t.options.idleGate as () => boolean)()).toBe(false);
    await t.controller.disconnect();
  });
  it("a form from before the list (locale only) still gives its one language", async () => {
    const t = await start({ locale: "zh-CN" });
    expect(t.options.transcription!()!).toMatchObject({ languages: ["zh-CN"], noiseReduction: "far_field" });
    await t.controller.disconnect();
  });
  it("spelling hints: people of this conversation, people from People, terms explained now; off sends none", async () => {
    const t = await start({}, [{ name: "Mirela Oduya", mentions: 4 }, { name: "Tavish Brennock", mentions: 9 }]);
    expect(t.options.transcription!()!.keywords).toEqual(["Tavish Brennock", "Mirela Oduya"]);
    const at = new Date().toISOString();
    t.options.copilot!.onPerson!({ id: "p1", name: "Ilse Varga", context: "owns the rollout", mentions: 2 } as Parameters<NonNullable<NonNullable<DirectConversationOptions["copilot"]>["onPerson"]>>[0]);
    t.options.copilot!.onConcept!({ id: "c1", term: "Quorvex", explanation: "An invented scheduling product.", createdAt: at, origin: "copilot" });
    expect(t.options.transcription!()!.keywords).toEqual(["Ilse Varga", "Tavish Brennock", "Mirela Oduya", "Quorvex"]);
    await t.controller.saveSettings({ ...form, speechKeywords: false });
    expect("keywords" in t.options.transcription!()!).toBe(false);
    await t.controller.disconnect();
  });
  it("logs what was asked for at the start and what happened at stop, with no words in it", async () => {
    const t = await start({ ...speechLanguageSettings(["en", "zh-CN"]), speechAccuracy: "accurate", transcriptionProvider: "openai-realtime" }, [{ name: "Mirela Oduya", mentions: 2 }]);
    expect(t.log("stt-start")).toEqual(["openai-realtime · languages en+zh-CN · accuracy accurate · noise reduction far_field · spelling hints 1 · silence gate on · mic glasses"]);
    t.options.onTranscriptionNotice!("session-rejected", "delay given up · invalid_value");
    expect(t.log("stt-session-rejected")).toEqual(["delay given up · invalid_value"]);
    expect(t.log("stt")).toEqual(["gpt-live-transcribe · languages en+zh-cn · delay high · noise reduction far_field · keywords 3"]);
    expect(t.log("stt-stats")).toEqual([]); // a rejection logs the setup line only
    const { delay: _dropped, ...rest } = stats;
    t.setStats({ ...rest, rejected: ["delay"] });
    await t.controller.disconnect();
    expect(t.log("stt")).toEqual([
      "gpt-live-transcribe · languages en+zh-cn · delay high · noise reduction far_field · keywords 3",
      "gpt-live-transcribe · languages en+zh-cn · noise reduction far_field · keywords 3 · rejected by provider and dropped: delay",
    ]);
    expect(t.log("stt-stats")).toEqual(["stop · audio 312 s in, 204 s sent, 108 s held back as silence, 3.0 s sent then cleared · turns 41 committed, 6 dropped as silence · text 39 final, 1 empty, 1 failed · commit to final 640 ms median · speech to first word 900 ms median · reconnects 0"]);
    expect(t.log("stt-gate")).toEqual(["opened 14x · noise floor 0.0021 · loudest frame held back 0.0038 (gate opens at 0.0040)"]);
    expect(readDiagnostics().filter(event => event.kind.startsWith("stt")).map(event => event.detail).join(" ")).not.toMatch(/Mirela|Oduya/u);
  });
  it("writes nothing when no audio arrived", async () => {
    const t = await start();
    t.setStats({ ...stats, receivedSeconds: 0 });
    await t.controller.disconnect();
    expect(t.log("stt-stats")).toEqual([]);
  });
});
