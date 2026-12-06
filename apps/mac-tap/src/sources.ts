/**
 * Where the audio comes from: the Swift capture helper (live), a generated tone pattern, or a WAV file.
 * Every source captures only between start() and stop().
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { AUDIO_TAP_SAMPLE_RATE } from "@helix/conversation-sdk";
import { CaptureFrameParser, type CaptureSource } from "./capture-protocol.js";
import type { CaptureSourceState } from "./pipeline.js";

export interface TapSourceSink {
  audio(source: CaptureSource, pcm: Int16Array, timeMs: number): void;
  state(source: CaptureSource, state: CaptureSourceState, message?: string): void;
  log(message: string): void;
}

export interface TapSource {
  readonly description: string;
  /** Optional warm-up at server start (the live helper reports its permissions here). Must not capture. */
  prepare?(): void;
  start(): void;
  stop(): void;
  dispose(): void;
}

// ---- paced synthetic sources ----

const CHUNK = 320; // 20 ms
type ChunkPair = { system?: Int16Array; microphone?: Int16Array };

/** Emits 20 ms chunk pairs in real time (catching up after a late timer), from a pure function of the chunk index. */
abstract class PacedSource implements TapSource {
  abstract readonly description: string;
  private timer?: ReturnType<typeof setInterval>;
  private startedAt = 0;
  private emitted = 0;
  constructor(protected readonly sink: TapSourceSink, private readonly speed = 1) {}
  protected abstract chunk(index: number): ChunkPair | undefined;

  start(): void {
    if (this.timer) return;
    this.startedAt = Date.now(); this.emitted = 0;
    this.sink.state("system", "capturing"); this.sink.state("microphone", "capturing");
    this.timer = setInterval(() => this.tick(), 10);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer); this.timer = undefined;
    this.sink.state("system", "stopped"); this.sink.state("microphone", "stopped");
  }

  dispose(): void { this.stop(); }

  private tick(): void {
    const due = Math.min(this.emitted + 25, Math.floor((Date.now() - this.startedAt) * this.speed / 20)); // at most 0.5 s of catch-up
    const now = Date.now();
    while (this.timer && this.emitted < due) {
      const pair = this.chunk(this.emitted);
      if (!pair) { this.stop(); return; }
      const timeMs = now - (due - this.emitted) * 20 / this.speed;
      this.emitted++;
      if (pair.system) this.sink.audio("system", pair.system, timeMs);
      if (pair.microphone) this.sink.audio("microphone", pair.microphone, timeMs);
    }
  }
}

function sine(index: number, hz: number, amplitude: number): Int16Array {
  const out = new Int16Array(CHUNK), first = index * CHUNK;
  for (let i = 0; i < CHUNK; i++) out[i] = Math.round(amplitude * Math.sin(2 * Math.PI * hz * (first + i) / AUDIO_TAP_SAMPLE_RATE));
  return out;
}

/** Seconds of each phase of the test pattern, repeated: wearer alone, other alone, both, silence. */
export const TONE_PATTERN = Object.freeze({ wearer: 2, other: 2, both: 1, silence: 1 });

/** Which phase of the tone pattern chunk `index` falls in. */
export function tonePhase(index: number): "wearer" | "other" | "both" | "silence" {
  const period = TONE_PATTERN.wearer + TONE_PATTERN.other + TONE_PATTERN.both + TONE_PATTERN.silence;
  const second = (index * 0.02) % period;
  return second < TONE_PATTERN.wearer ? "wearer" : second < TONE_PATTERN.wearer + TONE_PATTERN.other ? "other" : second < period - TONE_PATTERN.silence ? "both" : "silence";
}

/** --tone: 440 Hz on the "microphone", 880 Hz on "system audio", in a fixed pattern that exercises every speaker tag. */
export class ToneSource extends PacedSource {
  readonly description = "test tone (no capture, no permissions)";
  protected chunk(index: number): ChunkPair {
    const phase = tonePhase(index), silent = new Int16Array(CHUNK);
    return {
      microphone: phase === "wearer" || phase === "both" ? sine(index, 440, 6000) : silent,
      system: phase === "other" || phase === "both" ? sine(index, 880, 6000) : silent,
    };
  }
}

export interface WavAudio { readonly sampleRate: number; readonly channels: Int16Array[] }

/** Reads 16-bit PCM WAV (plain or WAVE_FORMAT_EXTENSIBLE), any rate, one or more channels. */
export function parseWav(bytes: Uint8Array): WavAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let format: { channels: number; sampleRate: number } | undefined, data: Uint8Array | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = tag(at), size = view.getUint32(at + 4, true), body = at + 8;
    if (id === "fmt " && size >= 16) {
      const code = view.getUint16(body, true), bits = view.getUint16(body + 14, true);
      const pcm = code === 1 || (code === 0xfffe && size >= 26 && view.getUint16(body + 24, true) === 1);
      if (!pcm || bits !== 16) throw new Error("only 16-bit PCM WAV files are supported");
      format = { channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true) };
    } else if (id === "data") data = bytes.subarray(body, Math.min(bytes.length, body + size));
    at = body + size + (size & 1);
  }
  if (!format || !data || format.channels < 1 || format.sampleRate < 1) throw new Error("the WAV file has no usable audio");
  const frames = Math.floor(data.length / (2 * format.channels)), samples = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const channels = Array.from({ length: format.channels }, () => new Int16Array(frames));
  for (let frame = 0; frame < frames; frame++) for (let channel = 0; channel < format.channels; channel++) channels[channel]![frame] = samples.getInt16((frame * format.channels + channel) * 2, true);
  return { sampleRate: format.sampleRate, channels };
}

/** Linear-interpolation resampler: enough for test material (live capture is resampled by Core Audio). */
export function resampleTo16k(samples: Int16Array, sampleRate: number): Int16Array {
  if (sampleRate === AUDIO_TAP_SAMPLE_RATE) return samples;
  const out = new Int16Array(Math.floor(samples.length * AUDIO_TAP_SAMPLE_RATE / sampleRate)), step = sampleRate / AUDIO_TAP_SAMPLE_RATE;
  for (let i = 0; i < out.length; i++) {
    const at = i * step, left = Math.floor(at), fraction = at - left;
    out[i] = Math.round((samples[left] ?? 0) * (1 - fraction) + (samples[left + 1] ?? samples[left] ?? 0) * fraction);
  }
  return out;
}

/**
 * --source file.wav. Mono: the whole file plays as system audio (the other party). Stereo: the left
 * channel is system audio, the right channel the microphone (the wearer). Loops unless told otherwise.
 */
export class WavSource extends PacedSource {
  readonly description: string;
  private readonly system: Int16Array;
  private readonly microphone?: Int16Array;
  constructor(sink: TapSourceSink, wav: WavAudio, private readonly options: { loop?: boolean; speed?: number; name?: string } = {}) {
    super(sink, options.speed ?? 1);
    this.system = resampleTo16k(wav.channels[0]!, wav.sampleRate);
    this.microphone = wav.channels[1] ? resampleTo16k(wav.channels[1], wav.sampleRate) : undefined;
    if (this.system.length < CHUNK) throw new Error("the WAV file is shorter than 20 ms");
    this.description = `file ${options.name ?? "(wav)"} (${(this.system.length / AUDIO_TAP_SAMPLE_RATE).toFixed(1)} s, ${this.microphone ? "left = other party, right = wearer" : "mono = other party"})`;
  }
  static fromFile(sink: TapSourceSink, path: string, options: { loop?: boolean; speed?: number } = {}): WavSource {
    return new WavSource(sink, parseWav(readFileSync(path)), { ...options, name: path.split("/").pop() });
  }
  protected chunk(index: number): ChunkPair | undefined {
    const chunks = Math.floor(this.system.length / CHUNK);
    if (index >= chunks && this.options.loop === false) return undefined;
    const at = (index % chunks) * CHUNK;
    return { system: this.system.slice(at, at + CHUNK), ...(this.microphone ? { microphone: this.microphone.slice(at, at + CHUNK) } : {}) };
  }
}

// ---- live capture ----

/** Runs capture/main.swift's binary and relays its frames. The helper captures only between "start" and "stop". */
export class HelperSource implements TapSource {
  readonly description = "live capture (system audio + microphone)";
  private child?: ChildProcessWithoutNullStreams;
  private wanted = false;
  private disposed = false;
  private restarts = 0;
  private restartTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly sink: TapSourceSink, private readonly binary: string, private readonly args: readonly string[] = []) {}

  prepare(): void { this.ensure(); }

  start(): void {
    this.wanted = true; this.restarts = 0;
    this.ensure();
    this.command("start");
  }

  stop(): void {
    this.wanted = false;
    this.command("stop");
  }

  dispose(): void {
    this.disposed = true; this.wanted = false;
    clearTimeout(this.restartTimer);
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try { child.stdin.end("quit\n"); } catch { /* already gone */ }
    setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 1000).unref();
  }

  private command(word: string): void {
    try { this.child?.stdin.write(`${word}\n`); } catch { /* the exit handler deals with a dead helper */ }
  }

  private ensure(): void {
    if (this.child || this.disposed) return;
    let child: ChildProcessWithoutNullStreams;
    try { child = spawn(this.binary, [...this.args], { stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { this.unavailable(`The capture helper could not be started: ${(error as Error).message}`); return; }
    this.child = child;
    const parser = new CaptureFrameParser();
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", () => undefined); // framework chatter; the helper reports through events
    child.stdout.on("data", (data: Buffer) => {
      if (this.child !== child) return;
      try {
        for (const frame of parser.push(data)) {
          if (frame.kind === "audio") { if (this.wanted) this.sink.audio(frame.source, frame.pcm, frame.timeMs); }
          else this.event(frame.event);
        }
      } catch (error) { this.sink.log(`capture helper: ${(error as Error).message}; restarting it`); child.kill("SIGKILL"); }
    });
    child.on("error", error => { if (this.child === child) { this.child = undefined; this.unavailable(`The capture helper failed: ${error.message}`); } });
    child.on("exit", code => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.disposed) return;
      this.unavailable(`The capture helper stopped unexpectedly (exit ${code ?? "signal"}).`);
      if (!this.wanted || this.restarts >= 5) return;
      const delay = 500 * 2 ** this.restarts++;
      this.restartTimer = setTimeout(() => { if (this.wanted && !this.disposed) { this.ensure(); this.command("start"); } }, delay);
    });
  }

  private unavailable(message: string): void {
    this.sink.log(message);
    this.sink.state("system", "unavailable", message); this.sink.state("microphone", "unavailable", message);
  }

  private event(event: Readonly<Record<string, string>>): void {
    switch (event.event) {
      case "ready":
        this.sink.log(`capture helper ready: screen & system audio recording ${event.screenRecording ?? "?"}, microphone ${event.microphone ?? "?"}`);
        if (event.screenRecording !== "granted") this.sink.log(`  system audio needs: ${event.screenRecordingPane ?? "Screen & System Audio Recording"} (macOS asks the first time a phone connects)`);
        if (event.microphone === "denied") this.sink.log(`  microphone needs: ${event.microphonePane ?? "Microphone"}`);
        return;
      case "source": {
        const source = event.source === "system" ? "system" : event.source === "microphone" ? "microphone" : undefined;
        const state = event.state === "capturing" || event.state === "stopped" || event.state === "unavailable" ? event.state : undefined;
        if (!source || !state) return;
        this.sink.state(source, state, event.message);
        this.sink.log(`capture: ${source === "system" ? "system audio" : "microphone"} ${state}${event.message ? `: ${event.message}` : ""}`);
        return;
      }
      case "device-change": this.sink.log(`capture: default ${event.kind === "input" ? "input" : "output"} device changed`); return;
      default: return;
    }
  }
}
