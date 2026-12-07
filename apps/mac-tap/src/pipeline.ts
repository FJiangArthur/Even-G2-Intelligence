/**
 * Between the capture source and the protocol: pairs the two 16 kHz streams by time, mixes and tags
 * them with the SDK's pure mixer, and derives the capture status the phone is shown.
 */
import {
  AUDIO_TAP_SAMPLE_RATE, INITIAL_AUDIO_TAP_MIX_STATE, mixAudioTapChunk,
  type AudioTapAudioInput, type AudioTapMixOptions, type AudioTapMixState, type AudioTapStatus,
} from "@helix/conversation-sdk";
import type { CaptureSource } from "./capture-protocol.js";

const MS_PER_SAMPLE = 1000 / AUDIO_TAP_SAMPLE_RATE;

class SampleQueue {
  private chunks: Int16Array[] = [];
  private offset = 0;
  length = 0;
  /** Capture time of the first queued sample. */
  headMs = 0;
  /** Capture time just past the last sample ever pushed; undefined until the source delivers. */
  endMs?: number;

  push(pcm: Int16Array, timeMs: number): void {
    if (pcm.length === 0) return;
    if (this.length === 0) this.headMs = timeMs;
    this.chunks.push(pcm); this.length += pcm.length;
    this.endMs = timeMs + pcm.length * MS_PER_SAMPLE;
  }

  take(count: number): Int16Array {
    const out = new Int16Array(count);
    let filled = 0;
    while (filled < count) {
      const chunk = this.chunks[0]!, part = Math.min(count - filled, chunk.length - this.offset);
      out.set(chunk.subarray(this.offset, this.offset + part), filled);
      filled += part; this.offset += part;
      if (this.offset === chunk.length) { this.chunks.shift(); this.offset = 0; }
    }
    this.length -= count; this.headMs += count * MS_PER_SAMPLE;
    return out;
  }

  clear(): void { this.chunks = []; this.offset = 0; this.length = 0; this.endMs = undefined; }
}

export interface TapAlignerOptions {
  readonly onChunk: (chunk: AudioTapAudioInput) => void;
  /** Output chunk size. Default 320 samples (20 ms). */
  readonly chunkSamples?: number;
  /** How far one source may run ahead before its audio goes out without the other. Default 120 ms. */
  readonly maxLagMs?: number;
  /** A source that has delivered nothing for this long is treated as absent: the other is not held back. Default 250 ms. */
  readonly absentMs?: number;
  readonly mix?: AudioTapMixOptions;
}

/**
 * The two sources deliver independently (different devices, buffer sizes and start times). The aligner
 * pairs samples captured at the same time, never waits long for a source that is behind or absent, and
 * hands fixed 20 ms mixed and tagged chunks to `onChunk`. It adds no timers: output follows input.
 */
export class TapAligner {
  private readonly system = new SampleQueue();
  private readonly microphone = new SampleQueue();
  private readonly size: number;
  private readonly maxLagMs: number;
  private readonly absentMs: number;
  private mixState: AudioTapMixState = INITIAL_AUDIO_TAP_MIX_STATE;
  /** Capture time of the first audio since reset: a source still silent `absentMs` later is not coming. */
  private firstMs?: number;

  constructor(private readonly options: TapAlignerOptions) {
    this.size = options.chunkSamples ?? 320;
    this.maxLagMs = options.maxLagMs ?? 120;
    this.absentMs = options.absentMs ?? 250;
  }

  push(source: CaptureSource, pcm: Int16Array, timeMs: number): void {
    this.firstMs ??= timeMs;
    (source === "system" ? this.system : this.microphone).push(pcm, timeMs);
    this.pump();
  }

  reset(): void { this.system.clear(); this.microphone.clear(); this.mixState = INITIAL_AUDIO_TAP_MIX_STATE; this.firstMs = undefined; }

  private pump(): void {
    const { system, microphone, size } = this;
    for (;;) {
      const haveSystem = system.length >= size, haveMicrophone = microphone.length >= size;
      if (!haveSystem && !haveMicrophone) return;
      if (haveSystem && haveMicrophone) {
        // Same moment: mix. One far behind the other: its old audio goes out alone until they line up again.
        const skew = system.headMs - microphone.headMs;
        if (Math.abs(skew) <= this.maxLagMs) this.emit(true, true);
        else this.emit(skew < 0, skew > 0);
        continue;
      }
      const ready = haveSystem ? system : microphone, other = haveSystem ? microphone : system;
      // The two sources start a moment apart: one that has not delivered yet is only written off after `absentMs`.
      const otherAbsent = other.endMs === undefined ? ready.endMs! - this.firstMs! > this.absentMs : ready.headMs - other.endMs > this.absentMs;
      if (!otherAbsent && ready.length * MS_PER_SAMPLE < size * MS_PER_SAMPLE + this.maxLagMs) return; // give the other source a moment
      this.emit(haveSystem, haveMicrophone);
    }
  }

  private emit(useSystem: boolean, useMicrophone: boolean): void {
    const systemAt = this.system.headMs, microphoneAt = this.microphone.headMs;
    const system = useSystem ? this.system.take(this.size) : undefined, microphone = useMicrophone ? this.microphone.take(this.size) : undefined;
    const mixed = mixAudioTapChunk(system, microphone, this.mixState, this.options.mix);
    this.mixState = mixed.state;
    const captureTimeMs = useSystem && useMicrophone ? Math.min(systemAt, microphoneAt) : useSystem ? systemAt : microphoneAt;
    this.options.onChunk({ captureTimeMs, speaker: mixed.speaker, pcm: mixed.pcm });
  }
}

export type CaptureSourceState = "capturing" | "stopped" | "unavailable";

interface Watched { state?: CaptureSourceState; message?: string; lastChunkAt?: number; lastLoudAt?: number }

export interface SourceMonitorOptions {
  /** System audio below this RMS for `systemSilentMs` reads as "silent". Default 8 (16-bit scale). */
  readonly systemQuietRms?: number;
  readonly systemSilentMs?: number; // default 5000
  /** A live microphone always has a noise floor; at or below this RMS for `microphoneMutedMs` it reads as "muted". Default 1.5. */
  readonly microphoneQuietRms?: number;
  readonly microphoneMutedMs?: number; // default 3000
  /** No chunk for this long after capture was asked for: "unavailable". Default 2000. */
  readonly startGraceMs?: number;
}

/** Turns what the sources deliver (or fail to) into the status message of the protocol. Pure given the clock values passed in. */
export class SourceMonitor {
  private readonly watched: Record<CaptureSource, Watched> = { system: {}, microphone: {} };
  private startedAt?: number;
  constructor(private readonly options: SourceMonitorOptions = {}) {}

  /** Capture was just asked for. */
  begin(now: number): void { this.startedAt = now; this.watched.system = {}; this.watched.microphone = {}; }

  state(source: CaptureSource, state: CaptureSourceState, message?: string): void {
    const watched = this.watched[source];
    watched.state = state; watched.message = message;
  }

  audio(source: CaptureSource, pcm: Int16Array, now: number): void {
    const watched = this.watched[source];
    watched.lastChunkAt = now;
    if (watched.state !== "capturing") { watched.state = "capturing"; watched.message = undefined; }
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) sum += pcm[i]! * pcm[i]!;
    const level = pcm.length ? Math.sqrt(sum / pcm.length) : 0;
    if (level > (source === "system" ? this.options.systemQuietRms ?? 8 : this.options.microphoneQuietRms ?? 1.5)) watched.lastLoudAt = now;
  }

  /** Undefined until there is something to say (the first moments after capture starts). */
  status(now: number): AudioTapStatus | undefined {
    if (this.startedAt === undefined) return undefined;
    const grace = this.options.startGraceMs ?? 2000, sinceStart = now - this.startedAt;
    const read = (source: CaptureSource, quietMs: number): "ok" | "quiet" | "unavailable" | undefined => {
      const watched = this.watched[source];
      if (watched.state === "unavailable") return "unavailable";
      if (watched.lastChunkAt === undefined) return sinceStart >= grace ? "unavailable" : undefined;
      if (now - watched.lastChunkAt >= grace) return "unavailable";
      return now - Math.max(watched.lastLoudAt ?? this.startedAt!, this.startedAt!) >= quietMs ? "quiet" : "ok";
    };
    const system = read("system", this.options.systemSilentMs ?? 5000), microphone = read("microphone", this.options.microphoneMutedMs ?? 3000);
    if (system === undefined || microphone === undefined) return undefined; // still starting: say nothing rather than guess
    const messages = (["system", "microphone"] as const)
      .filter(source => (source === "system" ? system : microphone) === "unavailable")
      .map(source => this.watched[source].message ?? (source === "system" ? "No system audio is arriving from the Mac." : "No microphone audio is arriving from the Mac."));
    return {
      systemAudio: system === "quiet" ? "silent" : system,
      microphone: microphone === "quiet" ? "muted" : microphone,
      ...(messages.length ? { message: messages.join(" ") } : {}),
    };
  }
}
