/**
 * Framing of the capture helper's stdout (see capture/main.swift):
 *   "HT" | type(1) | 0 | payloadLength(u32 LE) | timeMs(f64 LE) | payload
 * type 1 = system audio, 2 = microphone audio (PCM S16LE 16 kHz mono), 3 = event (UTF-8 JSON object of strings).
 */
export type CaptureSource = "system" | "microphone";
export type CaptureFrame =
  | { readonly kind: "audio"; readonly source: CaptureSource; readonly timeMs: number; readonly pcm: Int16Array }
  | { readonly kind: "event"; readonly timeMs: number; readonly event: Readonly<Record<string, string>> };

export const CAPTURE_HEADER_BYTES = 16;
const TYPE_SYSTEM = 1, TYPE_MICROPHONE = 2, TYPE_EVENT = 3;
/** Nothing the helper writes comes near this; a larger length means the stream is corrupt. */
const MAX_PAYLOAD_BYTES = 1 << 20;

function pcmFromLittleEndian(bytes: Uint8Array): Int16Array {
  const samples = new Int16Array(bytes.length >> 1), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true);
  return samples;
}

/** Incremental parser: feed it stdout chunks of any size, get whole frames back. Throws on a corrupt stream. */
export class CaptureFrameParser {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): CaptureFrame[] {
    if (this.buffer.length === 0) this.buffer = chunk;
    else { const joined = new Uint8Array(this.buffer.length + chunk.length); joined.set(this.buffer); joined.set(chunk, this.buffer.length); this.buffer = joined; }
    const frames: CaptureFrame[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= CAPTURE_HEADER_BYTES) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, CAPTURE_HEADER_BYTES);
      if (view.getUint8(0) !== 0x48 || view.getUint8(1) !== 0x54) throw new Error("capture stream is out of sync");
      const type = view.getUint8(2), length = view.getUint32(4, true), timeMs = view.getFloat64(8, true);
      if (length > MAX_PAYLOAD_BYTES) throw new Error("capture frame is implausibly large");
      if (this.buffer.length - offset < CAPTURE_HEADER_BYTES + length) break;
      const payload = this.buffer.subarray(offset + CAPTURE_HEADER_BYTES, offset + CAPTURE_HEADER_BYTES + length);
      offset += CAPTURE_HEADER_BYTES + length;
      if (type === TYPE_SYSTEM || type === TYPE_MICROPHONE) frames.push({ kind: "audio", source: type === TYPE_SYSTEM ? "system" : "microphone", timeMs, pcm: pcmFromLittleEndian(payload) });
      else if (type === TYPE_EVENT) {
        let parsed: unknown;
        try { parsed = JSON.parse(new TextDecoder().decode(payload)); } catch { continue; }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const event: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") event[key] = value;
        frames.push({ kind: "event", timeMs, event });
      } // unknown types are skipped: a newer helper may add some
    }
    this.buffer = offset === this.buffer.length ? new Uint8Array(0) : this.buffer.slice(offset);
    return frames;
  }
}

/** The inverse of the parser, for tests and synthetic sources. */
export function encodeCaptureFrame(frame: CaptureFrame): Uint8Array {
  let type: number, payload: Uint8Array;
  if (frame.kind === "audio") {
    type = frame.source === "system" ? TYPE_SYSTEM : TYPE_MICROPHONE;
    payload = new Uint8Array(frame.pcm.length * 2);
    const view = new DataView(payload.buffer);
    frame.pcm.forEach((sample, i) => view.setInt16(i * 2, sample, true));
  } else { type = TYPE_EVENT; payload = new TextEncoder().encode(JSON.stringify(frame.event)); }
  const out = new Uint8Array(CAPTURE_HEADER_BYTES + payload.length), view = new DataView(out.buffer);
  out[0] = 0x48; out[1] = 0x54; out[2] = type;
  view.setUint32(4, payload.length, true); view.setFloat64(8, frame.timeMs, true);
  out.set(payload, CAPTURE_HEADER_BYTES);
  return out;
}
