/**
 * End to end over a real WebSocket on an ephemeral port: the Node server (with a synthetic source,
 * so no Swift binary and no audio permission is involved) and the SDK client the plugin will use.
 */
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  AUDIO_TAP_PATH, AudioTapClient, formatAudioTapCode, generateAudioTapSecret,
  type AudioTapClientOptions, type AudioTapClientState, type AudioTapFrame, type AudioTapSocket, type AudioTapStateDetail, type AudioTapStatus,
} from "@helix/conversation-sdk";
import { startTapServer, type RunningTapServer, type TapServerOptions } from "../src/server.js";
import { HelperSource, ToneSource, WavSource, type TapSource, type TapSourceSink } from "../src/sources.js";

const tone = (samples: number, amplitude: number, hz: number) => Int16Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin(2 * Math.PI * hz * i / 16000)));
const silence = (samples: number) => new Int16Array(samples);
const join = (...parts: Int16Array[]) => { const out = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; };
const until = async (condition: () => boolean, what: string, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) { if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`); await new Promise(resolve => setTimeout(resolve, 10)); }
};

const secret = generateAudioTapSecret(), code = formatAudioTapCode(secret);
const open: Array<{ close(): unknown }> = [];
afterEach(async () => { for (const item of open.splice(0).reverse()) await item.close(); });

interface Counted { source?: TapSource; starts: number; stops: number }
async function server(make: (sink: TapSourceSink) => TapSource, extra: Partial<TapServerOptions> = {}) {
  const counted: Counted = { starts: 0, stops: 0 }, logs: string[] = [];
  const running: RunningTapServer = await startTapServer({
    secret, port: 0, host: "127.0.0.1", log: line => logs.push(line), ...extra,
    source: sink => {
      const inner = make(sink); counted.source = inner;
      return { description: inner.description, prepare: () => inner.prepare?.(), start: () => { counted.starts++; inner.start(); }, stop: () => { counted.stops++; inner.stop(); }, dispose: () => inner.dispose() };
    },
  });
  open.push(running);
  return { running, counted, logs, url: `ws://127.0.0.1:${running.port}${AUDIO_TAP_PATH}` };
}
function client(url: string, overrides: Partial<AudioTapClientOptions> = {}) {
  const frames: AudioTapFrame[] = [], statuses: AudioTapStatus[] = [], states: Array<[AudioTapClientState, AudioTapStateDetail]> = [];
  const tap = new AudioTapClient({ code, urls: [url], onAudio: frame => frames.push(frame), onStatus: status => statuses.push(status), onState: (state, detail) => states.push([state, detail]), ...overrides });
  open.push(tap);
  return { tap, frames, statuses, states };
}

describe("mac-tap end to end", () => {
  it("streams a file through capture pipeline, encryption and a real socket, with the right speaker tags", async () => {
    // Stereo test material: left = system audio (the other party), right = microphone (the wearer).
    const wearer = tone(6400, 6000, 440), other = tone(6400, 5000, 880), both = tone(3200, 5000, 600), gap = silence(3200);
    const left = join(silence(6400), gap, other, gap, both, gap), right = join(wearer, gap, silence(6400), gap, both, gap);
    const { url, counted, logs, running } = await server(sink => new WavSource(sink, { sampleRate: 16000, channels: [left, right] }, { loop: false, speed: 2 }));
    expect(counted.starts).toBe(0); // idle: nothing is read from the source

    // The default socket factory: the global WebSocket, the same API the phone's WebView provides.
    const phone = client(url);
    phone.tap.start();
    await until(() => phone.frames.length >= left.length / 320, "the whole file");
    expect(phone.states.map(([state]) => state)).toEqual(["connecting", "authenticating", "streaming"]);
    expect(counted.starts).toBe(1);

    const frames = phone.frames;
    expect(frames.every(frame => frame.pcm.length === 320 && frame.source === "mac-tap")).toBe(true);
    expect(frames.map(frame => frame.seq)).toEqual(frames.map((_, i) => i));
    expect(frames.every((frame, i) => i === 0 || frame.captureTimeMs > frames[i - 1]!.captureTimeMs)).toBe(true);
    expect(frames.every(frame => frame.ageMs < 1000)).toBe(true);
    // The decrypted audio is the file, sample for sample (one source at a time is below the limiter's knee).
    const received = join(...frames.map(frame => frame.pcm));
    expect(Array.from(received.subarray(0, 6400))).toEqual(Array.from(wearer));
    expect(Array.from(received.subarray(9600, 16000))).toEqual(Array.from(other));
    // Tags follow who is audible; silence keeps the previous tag.
    const tagAt = (seconds: number) => frames[Math.round(seconds * 50)]!.speaker;
    expect([tagAt(0.1), tagAt(0.3), tagAt(0.5)]).toEqual(["wearer", "wearer", "wearer"]);
    expect([tagAt(0.7), tagAt(0.9)]).toEqual(["other", "other"]);
    expect(tagAt(1.1)).toBe("other");
    expect(tagAt(1.3)).toBe("mixed");
    expect(frames[5]!.speakerRole).toBe("self");
    expect(frames[40]!.speakerRole).toBe("other");

    phone.tap.close();
    await until(() => counted.stops === 1, "capture to stop");
    expect(running.session.streaming).toBe(false);
    // The log tells the story without the code or any audio.
    const text = logs.join("\n");
    expect(text).toMatch(/phone authenticated from 127\.0\.0\.1/);
    expect(text).toMatch(/capture: starting/);
    expect(text).toMatch(/capture: stopped/);
    expect(text).not.toContain(code);
    expect(text).not.toContain(code.slice(0, 5));
  });

  it("serves the tone pattern and only captures while the phone is connected and unpaused", async () => {
    const { url, counted } = await server(sink => new ToneSource(sink));
    const phone = client(url, { socketFactory: target => new WebSocket(target) as unknown as AudioTapSocket });
    phone.tap.start();
    await until(() => phone.frames.length >= 10, "tone frames");
    expect(phone.frames.slice(0, 10).every(frame => frame.speaker === "wearer")).toBe(true); // the pattern opens with the wearer
    expect(Math.max(...Array.from(phone.frames[3]!.pcm))).toBeGreaterThan(5000);
    phone.tap.pause();
    await until(() => counted.stops === 1, "capture to stop on pause");
    const paused = phone.frames.length;
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(phone.frames.length).toBe(paused);
    phone.tap.resume();
    await until(() => phone.frames.length > paused + 5, "frames after resume");
    expect(counted.starts).toBe(2);
    expect(phone.tap.stats.rttMs).toBeGreaterThanOrEqual(0);
  });

  it("refuses a wrong code without ever starting capture, and locks out repeated attempts", async () => {
    const { url, counted, logs, running } = await server(sink => new ToneSource(sink), { session: { lockout: { maxFailures: 2, baseMs: 60_000 } } });
    const wrong = formatAudioTapCode(generateAudioTapSecret());
    for (let i = 0; i < 2; i++) {
      const intruder = client(url, { code: wrong });
      intruder.tap.start();
      await until(() => intruder.tap.state === "failed", "the refusal");
      expect(intruder.states.at(-1)![1]).toMatchObject({ reason: "bad-code" });
      expect(intruder.frames).toHaveLength(0);
    }
    expect(counted.starts).toBe(0);
    expect(running.session.stats.authFailures).toBe(2);
    const owner = client(url); // the right code, but this address is now locked out
    owner.tap.start();
    await until(() => owner.tap.state === "reconnecting", "the lockout");
    expect(owner.states.at(-1)![1]).toMatchObject({ reason: "locked-out" });
    expect(owner.states.at(-1)![1].retryInMs).toBeGreaterThan(50_000);
    expect(counted.starts).toBe(0);
    expect(logs.join("\n")).toMatch(/wrong pairing code from 127\.0\.0\.1 \(2 in a row\)/);
    expect(logs.join("\n")).toMatch(/locked out for 60 s/);
    expect(logs.join("\n")).not.toContain(wrong);
  });

  it("only upgrades the protocol path and honours an Origin allow-list without depending on it", async () => {
    const { url, running } = await server(sink => new ToneSource(sink), { allowedOrigins: ["https://plugin.example"] });
    const attempt = (target: string, origin?: string) => new Promise<string>(resolve => {
      const socket = new WebSocket(target, origin ? { origin } : {});
      socket.on("open", () => { resolve("open"); socket.close(); });
      socket.on("unexpected-response", (_request, response) => resolve(String(response.statusCode)));
      socket.on("error", () => resolve("error"));
    });
    expect(await attempt(`ws://127.0.0.1:${running.port}/`)).toBe("404");
    expect(await attempt(`ws://127.0.0.1:${running.port}/other`)).toBe("404");
    expect(await attempt(url, "https://evil.example")).toBe("403");
    expect(await attempt(url, "https://plugin.example")).toBe("open");
    expect(await attempt(url)).toBe("open"); // no Origin header: not a browser, the code decides
    expect((await fetch(`http://127.0.0.1:${running.port}/`)).status).toBe(404);
    // A text frame or an oversized frame is not the protocol: the connection is dropped, the server lives on.
    const rude = new WebSocket(url);
    await new Promise(resolve => rude.on("open", resolve));
    rude.send("hello");
    await new Promise(resolve => rude.on("close", resolve));
    const big = new WebSocket(url);
    await new Promise(resolve => big.on("open", resolve));
    big.send(new Uint8Array(5000));
    await new Promise(resolve => big.on("close", resolve));
    const phone = client(url);
    phone.tap.start();
    await until(() => phone.frames.length > 0, "audio after the rude clients");
  });

  it("reports a missing source to the phone and reconnects after the server restarts", async () => {
    const mono = tone(16000, 4000, 500); // system audio only: no microphone channel
    const first = await server(sink => new WavSource(sink, { sampleRate: 16000, channels: [mono] }), { monitor: { startGraceMs: 300 } });
    const port = first.running.port;
    const phone = client(first.url, { reconnectBaseMs: 100 });
    phone.tap.start();
    await until(() => phone.statuses.some(status => status.microphone === "unavailable"), "the microphone status");
    expect(phone.statuses.at(-1)).toMatchObject({ systemAudio: "ok", microphone: "unavailable", message: expect.stringContaining("microphone") });
    expect(phone.frames.every(frame => frame.speaker === "other")).toBe(true);

    await first.running.close();
    await until(() => phone.tap.state === "reconnecting", "the client to notice");
    const second = await startTapServer({ secret, port, host: "127.0.0.1", source: sink => new ToneSource(sink) });
    open.push(second);
    const before = phone.frames.length;
    await until(() => phone.tap.state === "streaming" && phone.frames.length > before, "audio from the restarted server");
    expect(phone.tap.stats.reconnects).toBe(1);
  });

  it("drives a capture helper process: start and stop on demand, permission messages, restart after a crash", async () => {
    const helper = fileURLToPath(new URL("./fake-helper.mjs", import.meta.url));
    const ok = await server(sink => new HelperSource(sink, process.execPath, [helper]));
    await until(() => ok.logs.some(line => line.includes("capture helper ready")), "the helper's permission report");
    const phone = client(ok.url);
    phone.tap.start();
    await until(() => phone.frames.length >= 20, "helper audio");
    expect(phone.frames.at(-1)!.speaker).toBe("wearer");
    phone.tap.close();
    await until(() => ok.logs.some(line => line.includes("microphone stopped")), "the helper to stop capturing");

    const denied = await server(sink => new HelperSource(sink, process.execPath, [helper, "denied"]));
    const second = client(denied.url);
    second.tap.start();
    await until(() => second.statuses.some(status => status.systemAudio === "unavailable"), "the permission status");
    expect(second.statuses.find(status => status.systemAudio === "unavailable")!.message).toContain("Screen & System Audio Recording");
    await until(() => second.frames.length > 5, "microphone audio despite the denial");
    second.tap.close();

    const crashing = await server(sink => new HelperSource(sink, process.execPath, [helper, "crash"]));
    const third = client(crashing.url);
    third.tap.start();
    await until(() => crashing.logs.filter(line => line.includes("stopped unexpectedly")).length >= 2, "two crashes and restarts");
    expect(third.frames.length).toBeGreaterThanOrEqual(5);
    expect(third.tap.state).toBe("streaming");
  });
});
