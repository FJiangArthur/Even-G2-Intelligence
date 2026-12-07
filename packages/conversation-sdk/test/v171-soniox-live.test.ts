/**
 * v0.17.1 Soniox live transcription: one open stream, words as they are spoken, Soniox's own segment ends,
 * mixed-language hints, the silence gate, keepalive, idle close and reconnect.
 * Fake sockets only: none of this is evidence about the live Soniox API, a real key or a real microphone.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectConversationTransport, type DirectConversationOptions } from "../src/direct-transport.js";
import { HelixConversationClient } from "../src/client.js";
import { InMemoryNoteSink } from "../src/notes.js";
import type { GatewayEvent, SessionConfig } from "../src/index.js";
import { SonioxLiveTranscriber, sonioxLiveConfig, sonioxTerms, SONIOX_LIVE_MODEL, SONIOX_LIVE_URL, type SonioxSegment, type SonioxSocketLike } from "../src/soniox-live.js";

class FakeSocket implements SonioxSocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  text: string[] = [];
  audioBytes = 0;
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event?: unknown) => void) | null = null;
  constructor(public url: string, public protocols: string[]) { FakeSocket.all.push(this); }
  send(data: string | Uint8Array) { if (typeof data === "string") this.text.push(data); else this.audioBytes += data.byteLength; }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  server(event: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(event) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
  json() { return this.text.filter(Boolean).map(t => JSON.parse(t) as Record<string, unknown>); }
}
const token = (text: string, is_final: boolean, start_ms = 0, end_ms = 0, language?: string) => ({ text, is_final, start_ms, end_ms, ...(language ? { language } : {}) });
const level = (amplitude: number, samples = 1600) => new Int16Array(samples).fill(amplitude);
const LOUD = 4000, SILENT = 0;

function live(extra: Partial<ConstructorParameters<typeof SonioxLiveTranscriber>[0]> = {}) {
  FakeSocket.all = [];
  const partials: string[] = [], segments: SonioxSegment[] = [], errors: string[] = [], notices: string[] = [];
  const transcriber = new SonioxLiveTranscriber({
    key: "sk-soniox-test", webSocketFactory: (url, protocols) => new FakeSocket(url, protocols), reconnectBaseMs: 5,
    onPartial: text => partials.push(text), onSegment: segment => segments.push(segment),
    onError: error => errors.push(error.code), onNotice: (kind, detail) => notices.push(`${kind}: ${detail}`), ...extra,
  });
  return { transcriber, partials, segments, errors, notices };
}
afterEach(() => { vi.useRealTimers(); });

describe("Soniox live stream", () => {
  it("authenticates in the subprotocol list and never puts the key in a message", () => {
    const { transcriber } = live({ settings: () => ({ languages: ["en", "zh-CN", "yue"], terms: ["Mirela Oduya", "Quorvex"], endpointDelayMs: 800 }) });
    transcriber.append(level(LOUD));
    const socket = FakeSocket.all[0]!;
    expect(socket.url).toBe(SONIOX_LIVE_URL);
    expect(socket.protocols).toEqual(["soniox-api-key", "sk-soniox-test"]);
    socket.open();
    const [config] = socket.json();
    expect(config).toEqual({
      model: SONIOX_LIVE_MODEL, audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1,
      enable_endpoint_detection: true, max_endpoint_delay_ms: 800, enable_language_identification: true,
      language_hints: ["en", "zh"], context: { terms: ["Mirela Oduya", "Quorvex"] },
    });
    expect(socket.text.join("")).not.toContain("sk-soniox-test");
    // The frame captured while the socket was opening is sent once it opens.
    expect(socket.audioBytes).toBe(3200);
    transcriber.close();
  });
  it("sends no hints when no language is ticked, and keeps the endpoint delay inside Soniox's range", () => {
    expect(sonioxLiveConfig({})).not.toHaveProperty("language_hints");
    expect(sonioxLiveConfig({})).not.toHaveProperty("context");
    expect(sonioxLiveConfig({ endpointDelayMs: 50 }).max_endpoint_delay_ms).toBe(500);
    expect(sonioxLiveConfig({ endpointDelayMs: 9000 }).max_endpoint_delay_ms).toBe(3000);
    expect(sonioxTerms(["a", " a ", "", "b"])).toEqual(["a", "b"]);
    expect(sonioxTerms(Array.from({ length: 300 }, (_, i) => `term${i}`)).length).toBe(100);
  });
  it("shows words as they arrive and closes a segment at <end>, mixed languages in one segment", () => {
    const { transcriber, partials, segments } = live();
    transcriber.append(level(LOUD, 16000 * 3));
    const socket = FakeSocket.all[0]!; socket.open();
    socket.server({ tokens: [token("我们", false)] });
    socket.server({ tokens: [token("我们", true, 100, 500, "zh"), token(" ship", false)] });
    socket.server({ tokens: [token(" ship", true, 500, 900, "en"), token(" on Friday", false)] });
    expect(partials).toEqual(["我们", "我们 ship", "我们 ship on Friday"]);
    expect(segments).toEqual([]);
    socket.server({ tokens: [token(" on Friday.", true, 900, 1700, "en"), token("<end>", true)] });
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ text: "我们 ship on Friday.", reason: "endpoint", audioMs: 1600, lagMs: 1300, languages: ["zh", "en"] });
    expect(transcriber.hasText).toBe(false);
    // A new segment starts clean.
    socket.server({ tokens: [token("Next", false)] });
    expect(partials.at(-1)).toBe("Next");
    transcriber.close();
  });
  it("finalize closes the open segment at <fin>, and is not sent more than once a second", () => {
    const { transcriber, segments } = live();
    transcriber.append(level(LOUD)); const socket = FakeSocket.all[0]!; socket.open();
    socket.server({ tokens: [token("Half a", true, 0, 400), token(" thought", false)] });
    expect(transcriber.finalize()).toBe(true);
    expect(transcriber.finalize()).toBe(false);
    expect(socket.json().filter(m => m.type === "finalize")).toHaveLength(1);
    socket.server({ tokens: [token(" thought", true, 400, 800), token("<fin>", true)] });
    expect(segments.map(s => [s.text, s.reason])).toEqual([["Half a thought", "finalize"]]);
    transcriber.close();
  });
  it("keeps the words already heard when the stream drops, and reconnects while audio is arriving", async () => {
    const { transcriber, segments, notices } = live();
    transcriber.append(level(LOUD)); const first = FakeSocket.all[0]!; first.open();
    first.server({ tokens: [token("Budget is", true, 0, 500), token(" forty", false)] });
    first.drop();
    expect(segments.map(s => [s.text, s.reason])).toEqual([["Budget is forty", "closed"]]);
    transcriber.append(level(LOUD));
    await vi.waitFor(() => expect(FakeSocket.all.length).toBe(2));
    const second = FakeSocket.all[1]!; second.open();
    expect(second.audioBytes).toBe(3200);
    expect(notices).toContain("reconnected: stream 2");
    transcriber.close();
  });
  it("reports a rejected key once and stops; gives up after repeated connection failures", async () => {
    const auth = live();
    auth.transcriber.append(level(LOUD)); FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.server({ error_code: 401, error_type: "unauthenticated", error_message: "x" });
    expect(auth.errors).toEqual(["provider-authentication"]);
    auth.transcriber.append(level(LOUD));
    expect(FakeSocket.all).toHaveLength(1);

    const net = live();
    net.transcriber.append(level(LOUD));
    for (let i = 0; i < 6; i++) { await vi.waitFor(() => expect(FakeSocket.all.length).toBe(i + 1)); FakeSocket.all[i]!.drop(); }
    expect(net.errors).toEqual(["provider-network"]);
    net.transcriber.close();
  });
  it("sends a keepalive in silence and ends the stream after a long one; the next audio reopens it", () => {
    vi.useFakeTimers();
    const { transcriber, notices } = live({ keepaliveMs: 5000, idleCloseMs: 45_000 });
    transcriber.append(level(LOUD)); const socket = FakeSocket.all[0]!; socket.open();
    vi.advanceTimersByTime(12_000);
    expect(socket.json().filter(m => m.type === "keepalive").length).toBe(2);
    vi.advanceTimersByTime(40_000);
    // An empty text frame ends the stream.
    expect(socket.text.at(-1)).toBe("");
    expect(notices.some(n => n.startsWith("idle-closed"))).toBe(true);
    socket.server({ tokens: [], finished: true }); socket.drop();
    expect(FakeSocket.all).toHaveLength(1);
    transcriber.append(level(LOUD));
    expect(FakeSocket.all).toHaveLength(2);
    transcriber.close();
  });
});

const config: SessionConfig = {
  sessionId: "sx", endpoint: { id: "openai-direct", url: "https://api.openai.com/v1/responses", provider: "openai", model: "gpt-6.1-terra" },
  prompt: { id: "p", version: "2", system: "Be brief.", maxResponseSentences: 2 },
  providers: { transcriptionProvider: "soniox", answerProvider: "openai-responses" },
  speaker: { label: "G2 conversation", role: "unknown" }, mode: "general", responseStrategy: "reactive", locale: "en",
  automation: { detectQuestions: false, answerQuestions: false, saveNotes: false }, memory: { readOmiContext: false, syncNotes: false },
};
function setup(options: Partial<DirectConversationOptions> = {}) {
  FakeSocket.all = [];
  const events: GatewayEvent[] = [], usage: { model: string; audioSeconds?: number }[] = [];
  const transport = new DirectConversationTransport({
    fetch: vi.fn(async () => Response.json({ text: "" })), sonioxSocketFactory: (url, protocols) => new FakeSocket(url, protocols), realtimeReconnectBaseMs: 5,
    transcription: () => ({ languages: ["en", "zh-CN"], accuracy: "balanced", keywords: ["Quorvex"] }),
    onUsage: record => usage.push({ model: record.model, audioSeconds: (record as { audioSeconds?: number }).audioSeconds }), ...options,
  });
  const client = new HelixConversationClient(transport, { vad: false, noteSink: new InMemoryNoteSink() });
  client.subscribe(event => events.push(event));
  return { transport, client, events, usage };
}

describe("Soniox as the session's transcription", () => {
  it("needs a Soniox key and no OpenAI key for transcription", async () => {
    const { client } = setup();
    await expect(client.start(config, { openai: "k" })).rejects.toThrow(/Soniox API key/);
  });
  it("streams audio as it arrives, emits partial then final text, and reports the provider and model", async () => {
    const { client, events, transport, usage } = setup();
    await client.start(config, { openai: "k", soniox: "sx-key" });
    const started = events.find(e => e.type === "session.started") as { accepted: { transcriptionProvider: unknown } };
    expect(started.accepted.transcriptionProvider).toEqual({ profileId: "soniox", model: "stt-rt-v6" });
    for (let i = 0; i < 10; i++) await client.sendAudio(level(LOUD));
    const socket = FakeSocket.all[0]!; socket.open();
    expect(socket.protocols).toEqual(["soniox-api-key", "sx-key"]);
    expect(socket.json()[0]).toMatchObject({ model: "stt-rt-v6", language_hints: ["en", "zh"], max_endpoint_delay_ms: 1200, context: { terms: ["Quorvex"] } });
    expect(socket.audioBytes).toBe(16000 * 2);
    socket.server({ tokens: [token("Quorvex 下周", false)] });
    socket.server({ tokens: [token("Quorvex 下周 ships.", true, 0, 900, "zh"), token("<end>", true)] });
    await vi.waitFor(() => expect(events.some(e => e.type === "transcript.final")).toBe(true));
    const partial = events.find(e => e.type === "transcript.partial") as { text: string };
    const final = events.find(e => e.type === "transcript.final") as { text: string };
    expect(partial.text).toBe("Quorvex 下周");
    expect(final.text).toBe("Quorvex 下周 ships.");
    expect(usage).toEqual([{ model: "stt-rt-v6", audioSeconds: 1 }]);
    const stats = transport.transcriptionStats()!;
    expect(stats).toMatchObject({ profile: "soniox", model: "stt-rt-v6", languages: ["en", "zh"], keywords: 1, transcripts: 1, turnsCommitted: 1, uplinkedSeconds: 1, reconnects: 0 });
    await client.stop();
  });
  it("pauses the uplink after three seconds of silence and sends the held opening when someone speaks", async () => {
    const uplink: string[] = [];
    const { client, transport } = setup({ onUplink: state => uplink.push(state) });
    await client.start(config, { openai: "k", soniox: "sx-key" });
    await client.sendAudio(level(LOUD));
    const socket = FakeSocket.all[0]!; socket.open();
    for (let i = 0; i < 60; i++) await client.sendAudio(level(SILENT));
    expect(uplink).toEqual(["paused"]);
    const sentWhilePaused = socket.audioBytes;
    for (let i = 0; i < 20; i++) await client.sendAudio(level(SILENT));
    expect(socket.audioBytes).toBe(sentWhilePaused);
    await client.sendAudio(level(LOUD));
    expect(uplink).toEqual(["paused", "resumed"]);
    // Up to 0.8 s of held audio plus the loud frame.
    expect(socket.audioBytes - sentWhilePaused).toBeGreaterThanOrEqual(3200 * 8);
    expect(transport.transcriptionStats()!.gateWakes).toBe(1);
    await client.stop();
  });
  it("does not pause while words of an open segment are still unconfirmed, and a manual commit asks Soniox to close it", async () => {
    const uplink: string[] = [];
    const { client } = setup({ onUplink: state => uplink.push(state) });
    await client.start(config, { openai: "k", soniox: "sx-key" });
    await client.sendAudio(level(LOUD));
    const socket = FakeSocket.all[0]!; socket.open();
    socket.server({ tokens: [token("and then", false)] });
    for (let i = 0; i < 60; i++) await client.sendAudio(level(SILENT));
    expect(uplink).toEqual([]);
    await client.commitAudio("manual");
    expect(socket.json().some(m => m.type === "finalize")).toBe(true);
    await client.stop();
  });
});
