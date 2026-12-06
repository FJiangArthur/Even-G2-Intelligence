/**
 * v0.17 Mac audio tap as the plugin's third audio source.
 *
 * The controller is driven end to end against the SDK's real AudioTapServer over an in-memory socket
 * pair (real handshake, real encryption, synthetic audio), with the scripted legacy conversation socket
 * recording what reaches the transcription transport. Nothing here is hardware evidence: no phone, no
 * Even app WebView, no Mac capture.
 */
import { readFileSync } from "node:fs";
import { AudioEvent, AudioInputSource, AudioSpeakerRole, ImageRawDataUpdateResult, StartUpPageCreateResult } from "@evenrealities/even_hub_sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AudioTapServer, WebSocketConversationTransport, audioTapCandidateUrls, audioTapOrigins, formatAudioTapCode, generateAudioTapSecret,
  type AudioTapServerEvent, type AudioTapSocket, type AudioTapSpeaker, type DirectConversationOptions,
} from "@helix/conversation-sdk";
import { G2ConversationController, MIC_IDLE_INTERACTION, MIC_IDLE_PAUSE_MS, TAP_NOTICE_GRACE_MS, TAP_NOTICE_ID, TAP_NOTICE_REPEAT_MS } from "../src/controller";
import { attachDiagnosticsStore, readDiagnostics, resetDiagnosticsForTest } from "../src/diagnostics";
import { GlassesHud, HUD_LINE_WIDTH, hudTextWidth } from "../src/glasses-hud";
import { GlassesRenderer } from "../src/glasses-renderer";
import {
  MAC_TAP_SOURCE, TAP_CODE_STORAGE_KEY, TAP_PAUSED_IDLE_MS, loadTapCode, loadTapSettings, micSourceFrom, persistTapCode, saveTapSettings,
  tapCandidateUrls, tapCaptureText, tapDiagnosticsLine, tapReasonText, tapStateText, type TapView,
} from "../src/mac-tap";
import { ConversationPresentation } from "../src/presentation";
import { companionMarkup, statusDetail, tapStatusDetail } from "../src/ui";
import { FakeBridge, FakeWebSocket, form } from "./controller-fakes";

// ---- in-memory network: WebSocket-like pairs between the plugin's AudioTapClient and an AudioTapServer ----
class MemorySocket implements AudioTapSocket {
  binaryType?: string;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  peer?: MemorySocket;
  closed = false;
  send(data: Uint8Array): void {
    if (this.closed) throw new Error("socket is closed");
    const frame = data.slice();
    setTimeout(() => { if (!this.peer!.closed) this.peer!.onmessage?.({ data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) }); }, 1);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    setTimeout(() => this.onclose?.({}), 0);
    setTimeout(() => { if (this.peer && !this.peer.closed) { this.peer.closed = true; this.peer.onclose?.({}); } }, 1);
  }
}
class Network {
  readonly hosts = new Map<string, (socket: AudioTapSocket) => void>();
  readonly dialled: string[] = [];
  readonly clients: MemorySocket[] = [];
  readonly factory = (url: string): AudioTapSocket => {
    this.dialled.push(url);
    const client = new MemorySocket(), server = new MemorySocket();
    client.peer = server; server.peer = client;
    setTimeout(() => {
      if (client.closed) return;
      const host = this.hosts.get(url);
      if (!host) { client.closed = true; client.onerror?.({}); client.onclose?.({}); return; }
      this.clients.push(client);
      host(server);
      client.onopen?.({});
    }, 1);
    return client;
  };
  /** The network drops the live connection: both ends see a close. */
  cut(): void { this.clients.at(-1)?.close(); }
}

const MAC = audioTapCandidateUrls()[0]!; // ws://helix-tap.local:8787/helix-tap/1
const HOTSPOT = audioTapCandidateUrls()[1]!; // ws://172.20.10.2:8787/helix-tap/1
const tone = (amplitude: number, samples = 320) => Int16Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin(2 * Math.PI * 440 * i / 16000)));
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

interface AudioFrameCommand { type: string; source?: string; speakerRole?: string; sampleCount?: number }

async function rig(options: { code?: string; at?: string; connect?: boolean } = {}) {
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  vi.stubGlobal("document", { visibilityState: "visible" });
  resetDiagnosticsForTest();
  const stored = new Map<string, string>();
  await attachDiagnosticsStore({ getLocalStorage: async key => stored.get(key) ?? "", setLocalStorage: async (key, value) => { stored.set(key, value); return true; } });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.UTC(2026, 11, 5, 9, 0, 0) });
  const secret = generateAudioTapSecret(), code = formatAudioTapCode(secret);
  const events: AudioTapServerEvent[] = [], capturing: boolean[] = [];
  const server = new AudioTapServer({ secret, onEvent: event => events.push(event), onStreamingChange: streaming => capturing.push(streaming) });
  const net = new Network();
  const accept = (socket: AudioTapSocket) => server.accept(socket, "phone");
  net.hosts.set(options.at ?? MAC, accept);
  const bridge = new FakeBridge();
  const presentation = new ConversationPresentation();
  let transportOptions: DirectConversationOptions | undefined;
  const controller = new G2ConversationController(bridge, new GlassesRenderer(bridge), presentation, given => {
    transportOptions = given;
    return new WebSocketConversationTransport({ url: "ws://127.0.0.1:8787/v2/conversations", protocols: ["helix.v2", "helix-auth.c2hvcnQtbGl2ZWQtdG9rZW4"] });
  });
  controller.audioRealtimeGuard = true; // as in production
  controller.tapSocketFactory = net.factory;
  controller.tapClientOptions = { connectTimeoutMs: 50, reconnectBaseMs: 100, reconnectMaxMs: 400 };
  controller.micSource = MAC_TAP_SOURCE;
  controller.setTapSettings({ code: options.code ?? code, mode: "auto" });
  const interactions: string[] = [];
  const setInteraction = presentation.setInteraction.bind(presentation);
  presentation.setInteraction = message => { if (message?.startsWith("MAC ")) interactions.push(message); setInteraction(message); };
  await controller.initialize();
  if (options.connect !== false) await controller.connect(form);
  const socket = FakeWebSocket.latest!;
  /** audio.frame commands that reached the transcription transport. */
  const uplink = (): AudioFrameCommand[] => socket.sent.filter((item): item is string => typeof item === "string").map(item => JSON.parse(item) as AudioFrameCommand).filter(item => item.type === "audio.frame");
  /** The Mac sends `frames` 20 ms chunks tagged as given, at real-time pace. */
  const speak = async (speakers: readonly AudioTapSpeaker[], amplitude = 6000): Promise<void> => {
    for (const speaker of speakers) { server.sendAudio({ captureTimeMs: Date.now(), speaker, pcm: tone(amplitude) }); await advance(20); }
    await advance(150); // the last partial batch is handed over after 120 ms
  };
  const glassesFrame = () => bridge.emit({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(640).fill(7), source: AudioInputSource.Glasses, speakerRole: AudioSpeakerRole.Other }) });
  const micOpens = () => bridge.calls.filter(call => call.startsWith("audio:true"));
  const notice = () => presentation.snapshot().feed.find(item => item.id === TAP_NOTICE_ID);
  return { controller, presentation, bridge, server, net, events, capturing, code, accept, uplink, speak, glassesFrame, micOpens, notice, interactions, stored, transport: () => transportOptions! };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")) as { permissions: { name: string; desc: string; whitelist?: string[] }[] };
  const network = manifest.permissions.find(item => item.name === "network")!;

  it("lists every Mac audio tap origin from the SDK, and no other unencrypted origin", () => {
    for (const origin of audioTapOrigins()) expect(network.whitelist, origin).toContain(origin);
    expect(network.whitelist!.filter(origin => !/^(?:https|wss):/u.test(origin))).toEqual(audioTapOrigins());
    expect(audioTapOrigins()).toHaveLength(14);
    expect(network.desc).toContain("Mac audio tap");
  });
  it("every connection mode dials only addresses whose origin is in the manifest", () => {
    for (const mode of ["auto", "wifi", "hotspot"] as const) {
      const urls = tapCandidateUrls(mode);
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) expect(network.whitelist, url).toContain(new URL(url).origin);
    }
    expect(tapCandidateUrls("wifi")).toEqual([MAC]);
    expect(tapCandidateUrls("hotspot")).toHaveLength(13);
    expect(tapCandidateUrls("hotspot").every(url => url.startsWith("ws://172.20.10."))).toBe(true);
    expect(tapCandidateUrls("auto")).toEqual(audioTapCandidateUrls());
  });
});

describe("Mac audio tap as the audio source", () => {
  it("feeds tap audio to the transcription transport with speaker roles and never opens an Even microphone", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    expect(t.presentation.snapshot().status).toBe("listening");
    expect(t.server.streaming).toBe(true);
    expect(t.controller.tapSnapshot()).toMatchObject({ state: "streaming", selected: true, listening: true, url: MAC, endpoint: MAC });

    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    await t.speak(Array<AudioTapSpeaker>(5).fill("wearer"));
    await t.speak(Array<AudioTapSpeaker>(5).fill("mixed"));
    const frames = t.uplink();
    expect(frames.map(frame => frame.speakerRole)).toEqual(["other", "self", "unknown"]);
    expect(frames.every(frame => frame.source === "mac-tap" && frame.sampleCount === 1600)).toBe(true);

    expect(t.micOpens()).toEqual([]); // the glasses microphone stays closed
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual([]);
  });

  it("does not fragment batches when the Mac's per-frame tag flips, and gives each batch its dominant role", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    // Cross-talk: the 20 ms tag flips on every frame. Microphone-style batching would flush 10 times.
    await t.speak(["other", "wearer", "other", "wearer", "other", "wearer", "wearer", "other", "wearer", "wearer"]);
    const frames = t.uplink();
    expect(frames.map(frame => frame.sampleCount)).toEqual([1600, 1600]);
    expect(frames.map(frame => frame.speakerRole)).toEqual(["other", "self"]); // 3 of 5, then 4 of 5

    // Loud frames decide: one loud "other" frame outweighs four near-silent frames tagged for the wearer.
    for (const [speaker, amplitude] of [["wearer", 20], ["wearer", 20], ["other", 6000], ["wearer", 20], ["wearer", 20]] as const) {
      t.server.sendAudio({ captureTimeMs: Date.now(), speaker, pcm: tone(amplitude) }); await advance(20);
    }
    await advance(150);
    expect(t.uplink().at(-1)).toMatchObject({ speakerRole: "other", sampleCount: 1600, source: "mac-tap" });
  });

  it("ignores Even microphone audio while the tap is selected", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    for (let i = 0; i < 200; i++) t.glassesFrame();
    await advance(200);
    expect(t.uplink()).toEqual([]);
    expect(t.presentation.snapshot().feed.find(item => item.id === "mic-source")).toBeUndefined(); // no "wrong microphone" warning either
  });

  it("pausing tells the Mac to stop capturing and stops delivery; resuming continues on the same link", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    expect(t.uplink()).toHaveLength(1);

    await t.controller.togglePause();
    await advance(20);
    expect(t.presentation.snapshot().status).toBe("paused");
    expect(t.server.streaming).toBe(false); // the helper captures only while this is true
    expect(t.server.connected).toBe(true);
    expect(t.capturing).toEqual([true, false]);
    expect(t.events.some(event => event.type === "paused")).toBe(true);
    expect(t.controller.tapSnapshot()).toMatchObject({ state: "streaming", paused: true, listening: false });
    await t.speak(Array<AudioTapSpeaker>(5).fill("other")); // a Mac that kept sending anyway is not listened to
    expect(t.uplink()).toHaveLength(1);
    expect(t.notice()).toBeUndefined(); // a wanted pause is not an outage

    await t.controller.togglePause();
    await advance(20);
    expect(t.server.streaming).toBe(true);
    expect(t.net.dialled).toHaveLength(1); // same connection
    await t.speak(Array<AudioTapSpeaker>(5).fill("wearer"));
    expect(t.uplink().map(frame => frame.speakerRole)).toEqual(["other", "self"]);
    expect(t.micOpens()).toEqual([]);
  });

  it("drops a paused link after two minutes and reconnects when listening resumes", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.controller.togglePause();
    await advance(TAP_PAUSED_IDLE_MS + 50);
    expect(t.server.connected).toBe(false);
    expect(t.controller.tapSnapshot().state).toBe("off");
    await t.controller.togglePause();
    await advance(50);
    expect(t.server.streaming).toBe(true);
    expect(t.net.dialled).toHaveLength(2);
  });

  it("hold-to-talk opens and pauses the tap, not the glasses microphone", async () => {
    const t = await rig();
    await t.controller.beginHold();
    await advance(50);
    expect(t.server.streaming).toBe(true);
    await t.speak(Array<AudioTapSpeaker>(5).fill("wearer"));
    await t.controller.releaseHold();
    await advance(20);
    expect(t.server.streaming).toBe(false);
    expect(t.uplink().map(frame => frame.speakerRole)).toEqual(["self"]);
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual([]);
  });

  it("switches source mid-session cleanly, both ways", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));

    await t.controller.setMicSource(AudioInputSource.Glasses);
    await advance(20);
    expect(t.server.connected).toBe(false); // closed, not paused: the Mac is released
    expect(t.capturing.at(-1)).toBe(false);
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual(["audio:true:glasses"]);
    expect(t.presentation.snapshot().status).toBe("listening");
    expect(t.controller.tapSnapshot()).toMatchObject({ state: "off", selected: false, listening: false });
    for (let i = 0; i < 5; i++) t.glassesFrame();
    await advance(150);
    expect(t.uplink().map(frame => frame.source)).toEqual(["mac-tap", "glasses"]);
    // A tap frame that still arrives (it cannot: the link is closed) or a stale server would change nothing.
    expect(t.server.sendAudio({ captureTimeMs: Date.now(), speaker: "other", pcm: tone(6000) })).toBe(false);

    await t.controller.setMicSource(MAC_TAP_SOURCE);
    await advance(50);
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual(["audio:true:glasses", "audio:false:glasses"]);
    expect(t.server.streaming).toBe(true);
    for (let i = 0; i < 5; i++) t.glassesFrame(); // the glasses may deliver for a moment after the close
    await t.speak(Array<AudioTapSpeaker>(5).fill("wearer"));
    expect(t.uplink().map(frame => `${frame.source}:${frame.speakerRole}`)).toEqual(["mac-tap:other", "glasses:other", "mac-tap:self"]);
    expect(readDiagnostics().filter(event => event.kind === "mic-source").map(event => event.detail)).toEqual(["glasses", "mac-tap"]);
  });

  it("switching to the tap without a pairing code leaves Helix paused and says why, with no microphone open", async () => {
    const t = await rig();
    await t.controller.setMicSource(AudioInputSource.Glasses);
    t.controller.setTapSettings({ code: "", mode: "auto" });
    await t.controller.startListening();
    await expect(t.controller.setMicSource(MAC_TAP_SOURCE)).rejects.toThrow(/enter the pairing code/u);
    expect(t.presentation.snapshot().status).toBe("paused");
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual(["audio:true:glasses", "audio:false:glasses"]);
    expect(t.net.dialled).toEqual([]);
    // Typing the code and starting again works.
    t.controller.setTapSettings({ code: t.code, mode: "auto" });
    await t.controller.startListening();
    await advance(50);
    expect(t.server.streaming).toBe(true);
  });

  it("refuses to listen with a mistyped code before anything connects, with the checksum message", async () => {
    const good = formatAudioTapCode(generateAudioTapSecret());
    const typo = `${good[0] === "Z" ? "Y" : "Z"}${good.slice(1)}`; // one wrong character
    const t = await rig({ code: typo });
    await expect(t.controller.startListening()).rejects.toThrow("Mac audio tap: The pairing code does not check out. Compare it with the code shown on the Mac.");
    expect(t.net.dialled).toEqual([]);
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual([]);
    expect(t.controller.tapSnapshot()).toMatchObject({ state: "off", codeOk: false, hasCode: true });
    expect(tapStateText(t.controller.tapSnapshot()).tone).toBe("error");
  });

  it("a code the Mac refuses surfaces the bad-code message on the phone and on the glasses at once", async () => {
    const wrong = formatAudioTapCode(generateAudioTapSecret()); // well-formed, but not this Mac's
    const t = await rig({ code: wrong });
    await t.controller.startListening();
    await advance(100);
    const view = t.controller.tapSnapshot();
    expect(view).toMatchObject({ state: "failed", reason: "bad-code", listening: true });
    expect(tapStateText(view, true)).toEqual({ tone: "error", text: `Not connected. ${tapReasonText("bad-code")}` });
    expect(tapStateText(view, true).text).toContain("The Mac refused the pairing code");
    expect(t.interactions).toEqual(["MAC AUDIO TAP NOT CONNECTED"]);
    expect(t.notice()?.body).toContain("The Mac refused the pairing code");
    expect(t.server.streaming).toBe(false);
    expect(t.capturing).toEqual([]); // never captured
    expect(t.events.some(event => event.type === "auth-failed")).toBe(true);

    // The right code, typed while still listening, connects without another tap on Listen.
    t.controller.setTapSettings({ code: t.code, mode: "auto" });
    await advance(100);
    expect(t.server.streaming).toBe(true);
    expect(t.notice()).toBeUndefined();
    expect(t.interactions.at(-1)).toBe("MAC AUDIO TAP CONNECTED");
  });

  it("a dropped connection raises one glasses notice after a grace period, reminds once a minute, and clears on recovery", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    expect(t.interactions).toEqual([]);

    // A brief drop the client repairs by itself is silent.
    t.net.cut();
    await advance(500);
    expect(t.server.streaming).toBe(true);
    expect(t.interactions).toEqual([]);
    expect(t.notice()).toBeUndefined();

    // A real outage: the Mac is gone.
    t.net.hosts.delete(MAC);
    t.net.cut();
    await advance(TAP_NOTICE_GRACE_MS - 500);
    expect(t.interactions).toEqual([]); // not yet
    await advance(600);
    expect(t.interactions).toEqual(["MAC AUDIO TAP DISCONNECTED"]);
    expect(t.presentation.snapshot().glasses.interaction).toBe("MAC AUDIO TAP DISCONNECTED");
    expect(t.notice()).toMatchObject({ kind: "note", label: "Mac audio tap" });
    expect(t.notice()!.body).toContain("no audio is arriving");
    expect(t.capturing.at(-1)).toBe(false); // and the Mac stopped capturing when the phone went away

    // Reconnect attempts keep failing for a while: no spam, on the glasses or in the phone feed.
    await advance(TAP_NOTICE_REPEAT_MS - 5000);
    expect(t.interactions).toHaveLength(1);
    expect(t.presentation.snapshot().feed.filter(item => item.id === TAP_NOTICE_ID)).toHaveLength(1);
    await advance(6000);
    expect(t.interactions).toEqual(["MAC AUDIO TAP DISCONNECTED", "MAC TAP STILL OFF · 1 MIN"]);

    // The Mac is back.
    t.net.hosts.set(MAC, t.accept);
    await advance(1000);
    expect(t.server.streaming).toBe(true);
    expect(t.interactions.at(-1)).toBe("MAC AUDIO TAP CONNECTED");
    expect(t.interactions).toHaveLength(3);
    expect(t.notice()).toBeUndefined();
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    expect(t.uplink().at(-1)).toMatchObject({ source: "mac-tap", speakerRole: "other" });
    await advance(2 * TAP_NOTICE_REPEAT_MS);
    expect(t.interactions).toHaveLength(3); // no reminder left running
  });

  it("says nothing on the glasses when Helix is not listening, and stops trying when paused during an outage", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    t.net.hosts.delete(MAC);
    t.net.cut();
    await advance(500);
    await t.controller.togglePause(); // paused while reconnecting: the link is closed, not left dialling
    const dialled = t.net.dialled.length;
    await advance(TAP_NOTICE_REPEAT_MS);
    expect(t.net.dialled).toHaveLength(dialled);
    expect(t.interactions).toEqual([]);
    expect(t.notice()).toBeUndefined();
    expect(t.controller.tapSnapshot().state).toBe("off");
  });

  it("disconnect and dispose close the link so the Mac stops capturing", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.controller.disconnect();
    await advance(20);
    expect(t.server.connected).toBe(false);
    expect(t.capturing).toEqual([true, false]);
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual([]);

    await t.controller.connect(form);
    await t.controller.startListening();
    await advance(50);
    expect(t.server.streaming).toBe(true);
    await t.controller.dispose();
    await advance(20);
    expect(t.server.connected).toBe(false);
    const dialled = t.net.dialled.length;
    await advance(60_000);
    expect(t.net.dialled).toHaveLength(dialled); // nothing reconnects after dispose
    expect(t.bridge.calls.filter(call => call.startsWith("audio:"))).toEqual([]);
  });

  it("a paused link is closed too when the session is disconnected", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.controller.togglePause();
    await advance(20);
    expect(t.server.connected).toBe(true);
    await t.controller.disconnect();
    await advance(20);
    expect(t.server.connected).toBe(false);
  });

  it("a page freeze pauses capture at once and the return resumes it, without a notice; a hidden page keeps listening", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    // Phone locked: the page is hidden but running. Listening continues, as with the glasses microphone.
    (document as { visibilityState: string }).visibilityState = "hidden";
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    expect(t.uplink()).toHaveLength(1);
    expect(t.server.streaming).toBe(true);

    t.controller.suspendTapForPage("freeze");
    await advance(20);
    expect(t.server.streaming).toBe(false);
    expect(t.presentation.snapshot().status).toBe("listening"); // the wearer did not pause
    await advance(TAP_NOTICE_GRACE_MS + 1000);
    expect(t.interactions).toEqual([]);

    (document as { visibilityState: string }).visibilityState = "visible";
    await t.controller.resumeFromBackground("resume");
    await advance(50);
    expect(t.server.streaming).toBe(true);
    expect(t.micOpens()).toEqual([]); // the resume path must not open the glasses microphone
    expect(t.interactions).toEqual([]);

    // Twice within the resume debounce: the second return must still resume the link.
    t.controller.suspendTapForPage("pagehide");
    await advance(20);
    expect(t.server.streaming).toBe(false);
    await t.controller.resumeFromBackground("pageshow");
    await advance(50);
    expect(t.server.streaming).toBe(true);
  });

  it("remembers the endpoint that worked, tries it first next time, and honours the connection mode", async () => {
    const t = await rig({ at: HOTSPOT });
    const endpoints: string[] = [];
    t.controller.subscribeTapEndpoint(url => endpoints.push(url));
    await t.controller.startListening();
    await advance(500);
    expect(t.server.streaming).toBe(true);
    expect(t.net.dialled).toEqual([MAC, HOTSPOT]); // mDNS name first, then the hotspot range
    expect(endpoints).toEqual([HOTSPOT]);

    await t.controller.disconnect();
    await advance(20);
    t.net.dialled.length = 0;
    t.controller.setTapSettings({ code: t.code, mode: "auto", endpoint: HOTSPOT }); // what app.ts does after a relaunch
    await t.controller.connect(form);
    await t.controller.startListening();
    await advance(50);
    expect(t.net.dialled).toEqual([HOTSPOT]);

    // "Same Wi-Fi" never dials the hotspot range (and a remembered hotspot endpoint is not used).
    t.net.dialled.length = 0;
    t.controller.setTapSettings({ code: t.code, mode: "wifi", endpoint: HOTSPOT });
    await advance(300);
    expect(t.net.dialled.length).toBeGreaterThan(0);
    expect(new Set(t.net.dialled)).toEqual(new Set([MAC]));
  });

  it("reports the Mac's capture state: a missing permission reaches the glasses once, silence does not", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    t.server.sendStatus({ systemAudio: "silent", microphone: "ok" });
    await advance(20);
    expect(t.controller.tapSnapshot().capture).toEqual({ systemAudio: "silent", microphone: "ok" });
    expect(t.interactions).toEqual([]);
    expect(tapCaptureText(t.controller.tapSnapshot().capture)).toContain("silent right now");

    t.server.sendStatus({ systemAudio: "unavailable", microphone: "muted" });
    await advance(20);
    t.server.sendStatus({ systemAudio: "unavailable", microphone: "muted" });
    await advance(20);
    expect(t.interactions).toEqual(["MAC TAP: NO SYSTEM AUDIO"]);
    const card = t.presentation.snapshot().feed.find(item => item.id === "mac-tap-capture");
    expect(card?.body).toContain("Screen & System Audio Recording");
    expect(card?.body).toContain("microphone is muted");

    t.server.sendStatus({ systemAudio: "ok", microphone: "ok" });
    await advance(20);
    expect(t.presentation.snapshot().feed.find(item => item.id === "mac-tap-capture")).toBeUndefined();
    expect(tapCaptureText(t.controller.tapSnapshot().capture)).toBeUndefined();
  });

  it("Reconnect takes the Mac back after another phone took over; the takeover itself is terminal", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    // A second phone with the same code.
    const other = await import("@helix/conversation-sdk").then(sdk => new sdk.AudioTapClient({ code: t.code, urls: [MAC], socketFactory: t.net.factory, onAudio: () => undefined }));
    other.start();
    await advance(100);
    expect(t.controller.tapSnapshot()).toMatchObject({ state: "failed", reason: "replaced" });
    expect(t.interactions).toEqual(["MAC AUDIO TAP DISCONNECTED"]);
    expect(t.notice()?.body).toContain("Another phone connected");
    const dialled = t.net.dialled.length;
    await advance(30_000);
    expect(t.net.dialled).toHaveLength(dialled); // no tug of war
    other.close();
    t.controller.retryTap();
    await advance(100);
    expect(t.controller.tapSnapshot().state).toBe("streaming");
    expect(t.interactions.at(-1)).toBe("MAC AUDIO TAP CONNECTED");
  });

  it("never puts the pairing code in a view, a notice, the diagnostics or the feed", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    t.net.hosts.delete(MAC);
    t.net.cut();
    await advance(TAP_NOTICE_GRACE_MS + 500);
    const view = t.controller.tapSnapshot();
    const line = tapDiagnosticsLine(view, true);
    expect(line).toContain("selected");
    expect(line).toContain(`endpoint ${MAC}`);
    expect(line).toMatch(/frames 5 delivered, 0 dropped as stale, 0 dropped by the Mac · reconnects 1/u);
    expect(line).toContain("pairing code set");
    const everything = JSON.stringify([view, line, readDiagnostics(), t.presentation.snapshot(), [...t.stored.values()], [...t.bridge.storage.values()]]);
    const symbols = t.code.replace(/-/gu, "");
    expect(everything).not.toContain(t.code);
    expect(everything).not.toContain(symbols);
    for (const group of t.code.split("-")) expect(everything).not.toContain(group);
    expect(readDiagnostics().filter(event => event.kind === "mac-tap").map(event => event.detail)).toContain(`streaming · ${MAC}`);
  });
});

describe("Mac audio tap with the microphone reliability of 0.15 to 0.16.1", () => {
  const micCalls = (t: Awaited<ReturnType<typeof rig>>) => t.bridge.calls.filter(call => call.startsWith("audio:"));

  it("the idle auto-pause stops the Mac capturing after 10 minutes without speech, and resuming continues on the tap", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    expect(t.server.streaming).toBe(true);
    t.transport().onUplink!("paused"); // the transport's silence gate: nothing but silence from here
    await advance(MIC_IDLE_PAUSE_MS - 15_000);
    expect(t.presentation.snapshot().status).toBe("listening");
    expect(t.server.streaming).toBe(true);
    await advance(30_000);
    const snapshot = t.presentation.snapshot();
    expect(snapshot.status).toBe("paused");
    expect(snapshot.glasses.interaction).toBe(MIC_IDLE_INTERACTION);
    expect(t.server.streaming).toBe(false); // the Mac was told to stop
    expect(t.controller.tapSnapshot()).toMatchObject({ selected: true, listening: false });
    expect(micCalls(t)).toEqual([]); // no Even microphone was closed, because none was open
    // Resume (phone button, or the tap on the glasses that the idle notice names): the tap again, not the glasses microphone.
    await t.controller.togglePause();
    await advance(200);
    expect(t.presentation.snapshot().status).toBe("listening");
    expect(t.server.streaming).toBe(true);
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    expect(t.uplink().at(-1)).toMatchObject({ source: "mac-tap", speakerRole: "other" });
    expect(micCalls(t)).toEqual([]);
  });

  it("no watchdog, resume or link event ever opens an Even microphone while the tap is selected", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    await t.speak(Array<AudioTapSpeaker>(5).fill("other"));
    // The silent-microphone watch (10 s checks), a glasses link that drops and returns, and a return from the background.
    await advance(120_000);
    t.controller.setGlassesLink({ connectType: "disconnected" });
    t.controller.setGlassesLink({ connectType: "connected" });
    await t.controller.resumeFromBackground("visible");
    await advance(5000);
    await t.controller.resumeFromBackground("foreground-enter");
    await advance(60_000);
    expect(t.micOpens()).toEqual([]);
    expect(micCalls(t)).toEqual([]);
    expect(t.presentation.snapshot().status).toBe("listening");
    // The overload guard is the Even host queue's: tap audio never trips it, however much arrives.
    for (let i = 0; i < 40; i++) await t.speak(Array<AudioTapSpeaker>(5).fill("wearer"));
    expect(readDiagnostics().filter(event => /^audio-(?:overload|pause|resume)/u.test(event.kind))).toEqual([]);
    expect(micCalls(t)).toEqual([]);
  });

  it("an Even microphone that keeps delivering while the tap is selected is closed, never used", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    const before = t.uplink().length;
    // A close that was lost before the switch: the glasses microphone still delivers 42 events a second.
    for (let elapsed = 0; elapsed < 3000; elapsed += 24) { await advance(24); t.glassesFrame(); }
    expect(t.uplink().length).toBe(before); // none of it is the session's audio
    const calls = micCalls(t);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.every(call => call.startsWith("audio:false"))).toBe(true);
    expect(calls[0]).toContain(String(AudioInputSource.Glasses));
    expect(t.micOpens()).toEqual([]);
    expect(readDiagnostics().filter(event => event.kind === "mic-stray")).toHaveLength(1);
  });

  it("asks for near-field noise reduction on tap audio where a microphone would get far-field; Off stays off", async () => {
    const t = await rig();
    // Setup says far-field (the default, for glasses in a room). Tap audio is the call's own signal: near-field.
    expect(t.transport().transcription!()!).toMatchObject({ noiseReduction: "near_field" });
    expect(readDiagnostics().find(event => event.kind === "stt-start")?.detail).toMatch(/noise reduction near_field .* mic mac-tap/u);
    await t.controller.saveSettings({ ...form, speechNoiseReduction: "off" });
    expect(t.transport().transcription!()!).toMatchObject({ noiseReduction: "off" });
    await t.controller.saveSettings({ ...form, speechNoiseReduction: "near_field", ...{ speechKeywords: true } });
    const settings = t.transport().transcription!()!;
    expect(settings).toMatchObject({ noiseReduction: "near_field" });
    expect(Array.isArray(settings.keywords)).toBe(true); // spelling hints and languages apply as for any source
    expect(settings.languages).toEqual(t.transport().transcription!()!.languages);
    // Back on a microphone the saved setting applies unchanged.
    await t.controller.saveSettings({ ...form });
    await t.controller.setMicSource(AudioInputSource.Glasses);
    expect(t.transport().transcription!()!).toMatchObject({ noiseReduction: "far_field" });
    await t.controller.setMicSource(MAC_TAP_SOURCE);
    expect(t.transport().transcription!()!).toMatchObject({ noiseReduction: "near_field" });
  });

  it("disconnect closes the link without waiting on any Even microphone reply", async () => {
    const t = await rig();
    await t.controller.startListening();
    await advance(50);
    expect(t.server.streaming).toBe(true);
    await t.controller.disconnect();
    await advance(20);
    expect(t.server.streaming).toBe(false);
    expect(t.controller.tapSnapshot()).toMatchObject({ state: "off", listening: false });
    expect(micCalls(t)).toEqual([]);
    expect(readDiagnostics().filter(event => event.kind === "mic-close-unconfirmed")).toEqual([]);
  });
});

describe("glasses feedback", () => {
  it("shows the controller's tap line on the hidden glasses display for a few seconds, then blanks again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: Date.UTC(2026, 11, 5, 9, 0, 0) });
    // v0.16 hidden display: one container over the canvas; feedback is its last line and nothing else is drawn.
    const written: string[] = [];
    const record = (items: { containerName?: string; content?: string }[] | undefined) => { for (const item of items ?? []) if (item.containerName === "hud-ambient") written.push((item.content ?? "").trim()); };
    const hud = new GlassesHud({
      createStartUpPageContainer: async page => { record(page.textObject); return StartUpPageCreateResult.success; },
      rebuildPageContainer: async page => { record(page.textObject); return true; },
      textContainerUpgrade: async update => { record([update]); return true; },
      updateImageRawData: async () => ImageRawDataUpdateResult.success,
    }, { tickMs: 0, writeGapMs: 0 });
    const presentation = new ConversationPresentation();
    presentation.subscribe(snapshot => hud.render(snapshot.glasses, snapshot));
    await hud.initialize();
    presentation.setStatus("listening");
    await advance(6000); // the mode notice and "● listening" have gone: the steady blank state
    expect(written.at(-1)).toBe("");
    presentation.setInteraction("MAC AUDIO TAP DISCONNECTED");
    await advance(500);
    expect(written.at(-1)).toBe("mac audio tap disconnected");
    await advance(5000);
    expect(written.at(-1)).toBe("");
    // Every line the controller can raise fits unshortened, on the hidden display and in the woken HUD's status line (the reminder even at three digits).
    for (const line of ["MAC TAP STILL OFF · 120 MIN", "MAC AUDIO TAP NOT CONNECTED", "MAC TAP: NO SYSTEM AUDIO", "MAC TAP: NO MICROPHONE", "MAC AUDIO TAP DID NOT START", "MICROPHONE DID NOT START"]) {
      presentation.setInteraction(line);
      await advance(500);
      expect(written.at(-1)).toBe(line.toLowerCase());
      expect(hudTextWidth(line.toLowerCase())).toBeLessThanOrEqual(HUD_LINE_WIDTH.status);
    }
    presentation.setInteraction("MAC AUDIO TAP CONNECTED");
    await advance(500);
    expect(written.at(-1)).toBe("mac audio tap connected");
    await advance(5000);
    expect(written.at(-1)).toBe("");
    hud.dispose();
  });
});

describe("Mac audio tap settings, storage and wording", () => {
  const store = () => { const data = new Map<string, string>(); return { data, getLocalStorage: async (key: string) => data.get(key) ?? "", setLocalStorage: async (key: string, value: string) => { data.set(key, value); return true; } }; };
  const code = formatAudioTapCode(generateAudioTapSecret());

  it("saves the pairing code only with the opt-in, and clears it without", async () => {
    const s = store();
    expect(await loadTapCode(s)).toEqual({ code: "", saveCodeOnPhone: false });
    expect((await persistTapCode(s, code, false)).ok).toBe(true);
    expect(s.data.get(TAP_CODE_STORAGE_KEY)).toBe("");
    expect((await persistTapCode(s, code.toLowerCase().replace(/-/gu, " "), true)).message).toContain("saved in Even App plugin local storage");
    expect(await loadTapCode(s)).toEqual({ code, saveCodeOnPhone: true });
    await persistTapCode(s, code, false);
    expect(await loadTapCode(s)).toEqual({ code: "", saveCodeOnPhone: false });
    // An invalid code is never written, opt-in or not.
    const typo = await persistTapCode(s, `${code.slice(0, -1)}!`, true);
    expect(typo.message).toContain("not valid");
    expect(s.data.get(TAP_CODE_STORAGE_KEY)).toBe("");
    // A tampered record is ignored.
    s.data.set(TAP_CODE_STORAGE_KEY, JSON.stringify({ version: 1, optIn: false, code }));
    expect(await loadTapCode(s)).toEqual({ code: "", saveCodeOnPhone: false });
  });

  it("stores mode and endpoint, and never returns an endpoint outside the fixed candidates", async () => {
    const s = store();
    expect(await loadTapSettings(s)).toEqual({ mode: "auto" });
    await saveTapSettings(s, { mode: "hotspot", endpoint: HOTSPOT });
    expect(await loadTapSettings(s)).toEqual({ mode: "hotspot", endpoint: HOTSPOT });
    expect([...s.data.values()].join("")).not.toContain(code);
    s.data.set([...s.data.keys()][0]!, JSON.stringify({ version: 1, mode: "anything", endpoint: "ws://192.0.2.7:8787/helix-tap/1" }));
    expect(await loadTapSettings(s)).toEqual({ mode: "auto" });
  });

  it("resolves the saved source and names it in the status line", () => {
    expect(micSourceFrom("mac-tap")).toBe(MAC_TAP_SOURCE);
    expect(micSourceFrom("phone")).toBe(AudioInputSource.Phone);
    expect(micSourceFrom("")).toBe(AudioInputSource.Glasses);
    expect(micSourceFrom("bluetooth")).toBe(AudioInputSource.Glasses);
    expect(statusDetail("listening")).toBe("Listening through the G2 microphone");
    expect(tapStatusDetail("listening")).toBe("Listening through the Mac audio tap");
    expect(tapStatusDetail("listening", "Provider request timed out. Try again.")).toBe("Provider request timed out. Try again.");
    expect(tapStatusDetail("paused")).toBe(statusDetail("paused"));
  });

  it("has an actionable line for every state and reason", () => {
    const base: TapView = { state: "off", paused: false, hasCode: false, codeOk: false, mode: "auto" };
    expect(tapStateText(base).text).toBe("Enter the pairing code shown by the Mac helper.");
    expect(tapStateText({ ...base, hasCode: true, codeMessage: "The pairing code does not check out. Compare it with the code shown on the Mac." })).toMatchObject({ tone: "error", text: expect.stringContaining("does not check out") });
    expect(tapStateText({ ...base, hasCode: true, codeOk: true }).text).toContain("captures only while Helix listens");
    expect(tapStateText({ ...base, state: "connecting", url: HOTSPOT }).text).toBe("Connecting… trying 172.20.10.2");
    expect(tapStateText({ ...base, state: "authenticating", url: MAC }).text).toContain("Checking the pairing code with helix-tap.local");
    expect(tapStateText({ ...base, state: "streaming", url: MAC, rttMs: 41.6 })).toEqual({ tone: "ok", text: "Streaming from helix-tap.local · 42 ms round trip" });
    expect(tapStateText({ ...base, state: "streaming", url: MAC, paused: true }).text).toContain("The Mac is not capturing");
    expect(tapStateText({ ...base, state: "reconnecting", reason: "locked-out", retryInMs: 30_000 }).text).toMatch(/^Reconnecting\. The Mac is refusing pairing attempts.+Next try in 30 s\.$/u);
    expect(tapStateText({ ...base, state: "reconnecting", reason: "unreachable", mode: "hotspot", retryInMs: 500 }).text).toContain("Personal Hotspot, by Wi-Fi or USB cable");
    expect(tapReasonText("unreachable", "wifi")).toContain("same Wi-Fi");
    expect(tapReasonText("unreachable")).toContain("npm run tap");
    expect(tapStateText({ ...base, state: "failed", reason: "replaced" }).text).toContain("Another phone connected");
    expect(tapStateText({ ...base, state: "failed", reason: "version" }).text).toContain("different versions");
    expect(tapReasonText("untrusted-server")).toContain("could not prove it knows the pairing code");
    const texts = (["unreachable", "bad-code", "untrusted-server", "locked-out", "version", "replaced", "busy", "timeout", "protocol", "connection-lost", "server-closed", "gave-up"] as const).map(reason => tapReasonText(reason));
    expect(texts.every(text => text.length > 20)).toBe(true);
    expect(tapCaptureText({ systemAudio: "ok", microphone: "ok" })).toBeUndefined();
    expect(tapCaptureText({ systemAudio: "ok", microphone: "unavailable", message: "Allow the microphone for Terminal." })).toMatch(/Mac microphone is unavailable.+Allow the microphone for Terminal\./u);
  });

  it("Setup offers the source, a masked code field, the connection mode, the save opt-in and the how-to", () => {
    const markup = companionMarkup();
    expect(markup).toContain('<option value="mac-tap">Mac audio tap (untested on a phone)</option>');
    expect(markup).toMatch(/<input id="tap-code" type="password" autocomplete="off"/u);
    for (const id of ["mic-source", "tap-panel", "tap-code", "tap-code-status", "tap-mode", "tap-save-code", "tap-reconnect", "tap-state", "tap-capture"]) expect(markup.split(`id="${id}"`).length - 1, id).toBe(1);
    expect(markup).toContain('run "npm run tap"');
    expect(markup).toContain("The Mac captures only while Helix is listening");
    expect(markup).toContain("Not tested on a phone yet");
    expect(markup).toMatch(/id="tap-panel" class="tap-panel" hidden/u);
    // The whole section is outside the saved session settings: the code never rides along with them.
    expect(markup).toMatch(/<section class="config-group" aria-labelledby="audio-source-title" data-no-persist>/u);
  });
});
