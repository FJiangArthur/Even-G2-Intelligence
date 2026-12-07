import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAudioTapCode, type AudioTapAudioInput } from "@helix/conversation-sdk";
import { CaptureFrameParser, encodeCaptureFrame, type CaptureFrame } from "../src/capture-protocol.js";
import { isHotspotAddress, localIPv4Addresses, primaryIPv4 } from "../src/mdns.js";
import { SourceMonitor, TapAligner } from "../src/pipeline.js";
import { defaultStateDirectory, loadOrCreateSecret } from "../src/secret-store.js";
import { parseWav, resampleTo16k, tonePhase } from "../src/sources.js";

const tone = (samples: number, amplitude: number, hz = 440) => Int16Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin(2 * Math.PI * hz * i / 16000)));

describe("capture helper framing", () => {
  const frames: CaptureFrame[] = [
    { kind: "event", timeMs: 1000, event: { event: "ready", microphone: "granted" } },
    { kind: "audio", source: "system", timeMs: 1020.5, pcm: tone(320, 3000) },
    { kind: "audio", source: "microphone", timeMs: 1020.5, pcm: Int16Array.from([-32768, 32767, 0, 1]) },
  ];
  const stream = Buffer.concat(frames.map(frame => encodeCaptureFrame(frame)));

  it("parses whole frames however stdout happens to be chunked", () => {
    for (const size of [1, 7, 16, 100, stream.length]) {
      const parser = new CaptureFrameParser(), out: CaptureFrame[] = [];
      for (let at = 0; at < stream.length; at += size) out.push(...parser.push(stream.subarray(at, at + size)));
      expect(out).toEqual(frames);
    }
  });
  it("skips frame types and event shapes it does not know, and refuses a corrupt stream", () => {
    const unknown = encodeCaptureFrame(frames[0]!); unknown[2] = 9;
    const notObject = encodeCaptureFrame({ kind: "event", timeMs: 1, event: {} }).slice(0, 16);
    const text = new TextEncoder().encode("[1]");
    const array = new Uint8Array(16 + text.length); array.set(notObject); array[4] = text.length; array.set(text, 16);
    const parser = new CaptureFrameParser();
    expect(parser.push(Buffer.concat([unknown, array, encodeCaptureFrame(frames[2]!)]))).toEqual([frames[2]]);
    expect(() => new CaptureFrameParser().push(new Uint8Array(16).fill(1))).toThrow(/out of sync/);
    const huge = encodeCaptureFrame(frames[0]!); new DataView(huge.buffer).setUint32(4, 0x7fffffff, true);
    expect(() => new CaptureFrameParser().push(huge)).toThrow(/large/);
  });
});

describe("aligning and tagging the two sources", () => {
  const collect = () => { const out: AudioTapAudioInput[] = []; return { out, aligner: new TapAligner({ onChunk: chunk => out.push(chunk) }) }; };
  const quiet = new Int16Array(320);

  it("mixes chunks captured at the same time and tags the speaker", () => {
    const { out, aligner } = collect();
    for (let i = 0; i < 10; i++) { aligner.push("system", quiet, 1000 + i * 20); aligner.push("microphone", tone(320, 5000), 1000 + i * 20); }
    for (let i = 10; i < 20; i++) { aligner.push("microphone", quiet, 1000 + i * 20); aligner.push("system", tone(320, 5000, 900), 1000 + i * 20); }
    expect(out).toHaveLength(20);
    // A change of speaker without a pause in between is confirmed after 60 ms (the mixer's hysteresis).
    expect(out.map(chunk => chunk.speaker)).toEqual([...Array(12).fill("wearer"), ...Array(8).fill("other")]);
    expect(out.map(chunk => chunk.captureTimeMs)).toEqual(Array.from({ length: 20 }, (_, i) => 1000 + i * 20));
    expect(Array.from(out[0]!.pcm)).toEqual(Array.from(tone(320, 5000)));
  });

  it("re-chunks arbitrary buffer sizes to 20 ms", () => {
    const { out, aligner } = collect();
    aligner.push("system", new Int16Array(1024), 5000); // 64 ms, as ScreenCaptureKit delivers
    aligner.push("microphone", tone(480, 4000), 5000); aligner.push("microphone", tone(544, 4000), 5030);
    expect(out.map(chunk => [chunk.pcm.length, chunk.captureTimeMs, chunk.speaker])).toEqual([[320, 5000, "wearer"], [320, 5020, "wearer"], [320, 5040, "wearer"]]);
  });

  it("does not hold audio back for a source that is absent, and only briefly for one that is late", () => {
    const only = collect();
    for (let i = 0; i < 12; i++) only.aligner.push("microphone", tone(320, 5000), i * 20); // system audio never delivers (permission denied)
    expect(only.out).toHaveLength(6); // 120 ms behind: the other source may just be starting a moment later
    for (let i = 12; i < 40; i++) { only.aligner.push("microphone", tone(320, 5000), i * 20); if (i > 13) expect(only.out).toHaveLength(i + 1); } // written off: no delay from here on
    expect(only.out.map(chunk => chunk.speaker)).toEqual(Array(40).fill("wearer"));
    expect(only.out.map(chunk => chunk.captureTimeMs)).toEqual(Array.from({ length: 40 }, (_, i) => i * 20));

    const late = collect();
    late.aligner.push("system", tone(320, 5000), 0); late.aligner.push("microphone", quiet, 0);
    for (let i = 1; i <= 6; i++) late.aligner.push("system", tone(320, 5000), i * 20); // the microphone stalls
    expect(late.out).toHaveLength(1); // 120 ms of patience
    late.aligner.push("system", tone(320, 5000), 140);
    expect(late.out).toHaveLength(2);
    for (let i = 8; i <= 30; i++) late.aligner.push("system", tone(320, 5000), i * 20); // …and stays away: no more waiting
    expect(late.out.length).toBeGreaterThanOrEqual(29);
    // It comes back with fresh audio: paired by capture time again, nothing stale is mixed in.
    const before = late.out.length;
    late.aligner.push("microphone", tone(320, 5000, 300), 620); late.aligner.push("system", quiet, 620);
    expect(late.out.length).toBeGreaterThan(before);
    late.aligner.reset();
    const afterReset = late.out.length;
    for (let i = 0; i < 20; i++) late.aligner.push("system", quiet, i * 20);
    expect(late.out.length).toBeGreaterThan(afterReset);
    expect(late.out.at(-1)!.speaker).toBe("mixed"); // tagging state is reset with the queues
  });
});

describe("capture status", () => {
  const loud = tone(320, 3000), zeros = new Int16Array(320), hiss = Int16Array.from({ length: 320 }, (_, i) => (i % 2 ? 6 : -6));
  it("says nothing at first, then ok / silent / muted / unavailable from what arrives", () => {
    const monitor = new SourceMonitor();
    expect(monitor.status(0)).toBeUndefined();
    monitor.begin(1000);
    expect(monitor.status(1500)).toBeUndefined();
    monitor.audio("system", loud, 1600);
    expect(monitor.status(1650)).toBeUndefined(); // the microphone has not been heard from yet: no guessing
    monitor.audio("microphone", hiss, 1600);
    expect(monitor.status(1700)).toEqual({ systemAudio: "ok", microphone: "ok" });
    for (let t = 1700; t <= 9000; t += 100) { monitor.audio("system", zeros, t); monitor.audio("microphone", t < 4000 ? hiss : zeros, t); }
    expect(monitor.status(6000)).toEqual({ systemAudio: "ok", microphone: "ok" });
    expect(monitor.status(6700)).toEqual({ systemAudio: "silent", microphone: "ok" }); // 5 s without system sound
    expect(monitor.status(9000)).toEqual({ systemAudio: "silent", microphone: "muted" }); // digital silence from the microphone
    monitor.audio("system", loud, 9100);
    expect(monitor.status(9100)!.systemAudio).toBe("ok");
    expect(monitor.status(12_000)).toMatchObject({ systemAudio: "unavailable", microphone: "unavailable" }); // nothing arrives any more
  });
  it("reports a source that never starts, with the helper's instruction", () => {
    const monitor = new SourceMonitor();
    monitor.begin(0);
    monitor.state("system", "unavailable", "Open System Settings > Privacy & Security > Screen & System Audio Recording.");
    monitor.audio("microphone", hiss, 100);
    expect(monitor.status(200)).toEqual({ systemAudio: "unavailable", microphone: "ok", message: "Open System Settings > Privacy & Security > Screen & System Audio Recording." });
    const none = new SourceMonitor({ startGraceMs: 500 });
    none.begin(0);
    expect(none.status(600)).toMatchObject({ systemAudio: "unavailable", microphone: "unavailable", message: expect.stringContaining("No system audio") });
    none.begin(1000); // capture restarted: a clean slate
    expect(none.status(1100)).toBeUndefined();
  });
});

describe("pairing code storage", () => {
  const directory = mkdtempSync(join(tmpdir(), "helix-tap-test-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  it("creates a code once, keeps it private, reloads it and rotates on request", () => {
    const state = join(directory, "state");
    const first = loadOrCreateSecret({ directory: state });
    expect(first.created).toBe(true);
    expect(parseAudioTapCode(first.code)).toMatchObject({ ok: true });
    expect(readFileSync(first.path, "utf8").trim()).toBe(first.code);
    if (process.platform !== "win32") { expect(statSync(first.path).mode & 0o777).toBe(0o600); expect(statSync(state).mode & 0o777).toBe(0o700); }
    const again = loadOrCreateSecret({ directory: state });
    expect(again).toMatchObject({ created: false, code: first.code });
    expect(Array.from(again.secret)).toEqual(Array.from(first.secret));
    if (process.platform !== "win32") { chmodSync(first.path, 0o644); loadOrCreateSecret({ directory: state }); expect(statSync(first.path).mode & 0o777).toBe(0o600); }
    const rotated = loadOrCreateSecret({ directory: state, rotate: true });
    expect(rotated.created).toBe(true);
    expect(rotated.code).not.toBe(first.code);
    expect(loadOrCreateSecret({ directory: state }).code).toBe(rotated.code);
    writeFileSync(first.path, "not a code\n");
    expect(() => loadOrCreateSecret({ directory: state })).toThrow(/--new-code/);
  });
  it("keeps the code under Application Support on macOS", () => {
    expect(defaultStateDirectory("darwin", "/Users/example")).toBe("/Users/example/Library/Application Support/helix-tap");
    expect(defaultStateDirectory("linux", "/home/example")).toBe("/home/example/.config/helix-tap");
  });
});

describe("addresses", () => {
  const interfaces = {
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [{ address: "fe80::1", family: "IPv6", internal: false }, { address: "192.168.1.20", family: "IPv4", internal: false }],
    en5: [{ address: "169.254.10.10", family: "IPv4", internal: false }],
    en7: [{ address: "172.20.10.3", family: "IPv4", internal: false }],
    utun4: [{ address: "10.8.0.2", family: "IPv4", internal: false }],
    bridge100: [{ address: "192.168.64.1", family: "IPv4", internal: false }],
  } as unknown as Parameters<typeof localIPv4Addresses>[0];
  it("picks the default-route address, else a LAN one, else the hotspot one; ignores loopback, link-local, VPN tunnels and bridges", () => {
    const addresses = localIPv4Addresses(interfaces);
    expect(addresses).toEqual([{ interface: "en0", address: "192.168.1.20" }, { interface: "en7", address: "172.20.10.3" }]);
    expect(primaryIPv4(addresses, "en0")).toBe("192.168.1.20");
    expect(primaryIPv4(addresses, "en7")).toBe("172.20.10.3");
    expect(primaryIPv4(addresses, "utun4")).toBe("192.168.1.20"); // VPN is the default route: advertise the LAN address
    expect(primaryIPv4([addresses[1]!], "utun4")).toBe("172.20.10.3");
    expect(primaryIPv4([addresses[0]!])).toBe("192.168.1.20");
    expect(primaryIPv4([])).toBeUndefined();
    expect([isHotspotAddress("172.20.10.2"), isHotspotAddress("172.20.10.14"), isHotspotAddress("172.20.10.1"), isHotspotAddress("192.168.1.20")]).toEqual([true, true, false, false]);
  });
});

describe("test sources", () => {
  const wav = (channels: Int16Array[], sampleRate: number, extensible = false) => {
    const frames = channels[0]!.length, fmtSize = extensible ? 40 : 16, out = Buffer.alloc(12 + 8 + fmtSize + 8 + 6 + 8 + frames * channels.length * 2);
    let at = 0;
    at += out.write("RIFF", at, "latin1"); at = out.writeUInt32LE(out.length - 8, at); at += out.write("WAVE", at, "latin1");
    at += out.write("fmt ", at, "latin1"); at = out.writeUInt32LE(fmtSize, at);
    at = out.writeUInt16LE(extensible ? 0xfffe : 1, at); at = out.writeUInt16LE(channels.length, at); at = out.writeUInt32LE(sampleRate, at);
    at = out.writeUInt32LE(sampleRate * channels.length * 2, at); at = out.writeUInt16LE(channels.length * 2, at); at = out.writeUInt16LE(16, at);
    if (extensible) { at = out.writeUInt16LE(22, at); at = out.writeUInt16LE(16, at); at = out.writeUInt32LE(0, at); at = out.writeUInt16LE(1, at); at += 14; }
    at += out.write("LIST", at, "latin1"); at = out.writeUInt32LE(5, at); at += 6; // an odd-sized chunk plus its pad byte
    at += out.write("data", at, "latin1"); at = out.writeUInt32LE(frames * channels.length * 2, at);
    for (let frame = 0; frame < frames; frame++) for (const channel of channels) at = out.writeInt16LE(channel[frame]!, at);
    return out;
  };
  it("reads mono and stereo 16-bit WAV, plain and extensible, and rejects anything else", () => {
    const left = tone(800, 3000), right = tone(800, 1000, 700);
    expect(parseWav(wav([left], 16000))).toEqual({ sampleRate: 16000, channels: [left] });
    expect(parseWav(wav([left, right], 48000, true))).toEqual({ sampleRate: 48000, channels: [left, right] });
    expect(() => parseWav(Buffer.from("not a wav file at all"))).toThrow(/not a WAV/);
    const float = wav([left], 16000); float.writeUInt16LE(3, 20);
    expect(() => parseWav(float)).toThrow(/16-bit PCM/);
  });
  it("resamples to 16 kHz", () => {
    const at48k = Int16Array.from({ length: 4800 }, (_, i) => Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / 48000)));
    const down = resampleTo16k(at48k, 48000);
    expect(down).toHaveLength(1600);
    const expected = tone(1600, 8000);
    expect(Math.max(...Array.from(down, (value, i) => Math.abs(value - expected[i]!)))).toBeLessThan(40);
    expect(resampleTo16k(expected, 16000)).toBe(expected);
    expect(resampleTo16k(tone(800, 1000), 8000)).toHaveLength(1600);
  });
  it("cycles the tone pattern through every speaker situation", () => {
    expect([0, 99, 100, 199, 200, 249, 250, 299, 300].map(tonePhase)).toEqual(["wearer", "wearer", "other", "other", "both", "both", "silence", "silence", "wearer"]);
  });
});
