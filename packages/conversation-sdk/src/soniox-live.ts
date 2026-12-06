/**
 * v0.17.1 Soniox live transcription: one WebSocket for the whole conversation, audio streamed as it is
 * captured, words returned while they are spoken.
 *
 * Until 0.17.0 Soniox was used one finished segment at a time: record until a pause, open a socket, replay
 * the segment at real-time pace, wait for the result. Text therefore appeared a whole segment late. Here
 * the socket stays open; tentative (non-final) words arrive within a few hundred milliseconds and Soniox's
 * own endpoint detection (`<end>`) closes each segment. One model handles several languages in one
 * sentence, with the ticked languages sent as hints.
 *
 * The key goes to Soniox only, in the WebSocket subprotocol list (`api_key` inside the config message is
 * deprecated by Soniox and refused from 15 January 2027).
 *
 * Billing is per stream duration, so the socket is ended after a long silence and reopened on the next
 * audio; a keepalive holds it during shorter pauses.
 */
import { DirectProviderError } from "./direct-providers.js";
import { sonioxLanguageHints } from "./speech-languages.js";

/** Minimal browser WebSocket surface so tests can inject a fake socket. */
export interface SonioxSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event?: unknown) => void) | null;
}
export type SonioxSocketFactory = (url: string, protocols: string[]) => SonioxSocketLike;

export const SONIOX_LIVE_MODEL = "stt-rt-v6";
export const SONIOX_LIVE_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
const OPEN = 1;
/** Audio kept while the socket is opening or reconnecting (16 kHz samples); older audio is dropped and counted. */
const MAX_PENDING_SAMPLES = 16000 * 15;
/** Bytes the browser may hold unsent before frames are skipped (about 30 s of audio). */
const MAX_BUFFERED_BYTES = 1_000_000;
const HANDSHAKE_TIMEOUT_MS = 8000;
const MAX_RECONNECTS = 5;
/** Soniox context is limited to about 10,000 characters; terms stay well under it. */
const MAX_TERMS = 100, MAX_TERM_CHARS = 4000;

export interface SonioxLiveSettings {
  /** Spoken languages as tags; sent as ISO 639-1 hints. Empty sends no hint. */
  readonly languages?: readonly string[];
  /** Names and terms that should be spelled as given. */
  readonly terms?: readonly string[];
  /** Longest wait after speech stops before a segment is closed (500–3000 ms, default 1200). */
  readonly endpointDelayMs?: number;
}
export interface SonioxSegment {
  readonly text: string;
  /** Span of the segment's words in the audio, and how far the stream was past its last word when it closed. */
  readonly audioMs: number; readonly lagMs: number;
  /** Languages Soniox identified in the segment. */
  readonly languages: readonly string[];
  readonly reason: "endpoint" | "finalize" | "closed";
}
export interface SonioxLiveStats {
  readonly opens: number; readonly sentSamples: number; readonly skippedSamples: number;
  readonly segments: number; readonly languagesHeard: readonly string[];
}
export interface SonioxLiveOptions {
  readonly key: string;
  readonly webSocketFactory?: SonioxSocketFactory;
  readonly settings?: () => SonioxLiveSettings | undefined;
  /** Everything heard in the open segment so far (final and tentative words). */
  readonly onPartial: (text: string) => void;
  readonly onSegment: (segment: SonioxSegment) => void;
  readonly onError: (error: DirectProviderError) => void;
  /** Diagnostics, never text: "opened", "reconnected", "idle-closed", "stream-error". */
  readonly onNotice?: (kind: string, detail: string) => void;
  readonly reconnectBaseMs?: number;
  /** A keepalive is sent when nothing was sent for this long (default 5 s; Soniox times out at 20 s). */
  readonly keepaliveMs?: number;
  /** The stream is ended after this long without audio and reopened on the next audio (default 45 s). */
  readonly idleCloseMs?: number;
}

export function sonioxTerms(terms: readonly string[] | undefined): string[] {
  const out: string[] = []; let chars = 0;
  for (const raw of terms ?? []) {
    const term = typeof raw === "string" ? raw.trim() : "";
    if (!term || out.includes(term)) continue;
    if (out.length >= MAX_TERMS || chars + term.length > MAX_TERM_CHARS) break;
    out.push(term); chars += term.length;
  }
  return out;
}
/** The config message that opens a stream. No credential in it. */
export function sonioxLiveConfig(settings: SonioxLiveSettings | undefined): Record<string, unknown> {
  const hints = sonioxLanguageHints(settings?.languages), terms = sonioxTerms(settings?.terms);
  const delay = Math.min(3000, Math.max(500, Math.round(settings?.endpointDelayMs ?? 1200)));
  return {
    model: SONIOX_LIVE_MODEL, audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1,
    enable_endpoint_detection: true, max_endpoint_delay_ms: delay, enable_language_identification: true,
    // No language selected sends no hints: Soniox then identifies the language itself, including within one sentence.
    ...(hints.length ? { language_hints: hints } : {}),
    ...(terms.length ? { context: { terms } } : {}),
  };
}
function sonioxError(code: number, type: string): { error: DirectProviderError; fatal: boolean } {
  if (code === 401 || code === 403) return { fatal: true, error: new DirectProviderError("provider-authentication", "Soniox rejected the API key. Check the Soniox key in API keys & setup.") };
  if (code === 402) return { fatal: true, error: new DirectProviderError("provider-billing", "The Soniox account has no balance or reached its budget.") };
  if (type === "model_not_available") return { fatal: true, error: new DirectProviderError("model-access", `Soniox does not offer ${SONIOX_LIVE_MODEL} to this account.`) };
  if (code === 400 && type !== "reconnect_failed" && type !== "connection_replaced") return { fatal: true, error: new DirectProviderError("provider-response", "Soniox rejected the transcription request.") };
  if (code === 429) return { fatal: false, error: new DirectProviderError("provider-rate-limit", "Soniox is limiting requests for this account.", true) };
  return { fatal: false, error: new DirectProviderError("provider-network", "Soniox transcription was interrupted.", true) };
}

export class SonioxLiveTranscriber {
  private socket?: SonioxSocketLike;
  private ready = false;
  private closed = false;
  private ending = false;
  private pending: Int16Array[] = [];
  private pendingSamples = 0;
  private finalText = "";
  private tentative = "";
  private lastPartial = "";
  private firstStartMs?: number;
  private lastEndMs = 0;
  private segmentLanguages = new Set<string>();
  private heard = new Set<string>();
  /** Samples sent on the current socket: the clock of its token timestamps. */
  private streamSamples = 0;
  private sentSamples = 0;
  private skippedSamples = 0;
  private opens = 0;
  private segments = 0;
  private failures = 0;
  private lastSendAt = 0;
  private lastAudioAt = 0;
  private lastMessageAt = 0;
  private lastFinalizeAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private handshake?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: SonioxLiveOptions) {}

  stats(): SonioxLiveStats {
    return { opens: this.opens, sentSamples: this.sentSamples, skippedSamples: this.skippedSamples, segments: this.segments, languagesHeard: [...this.heard] };
  }
  /** True while words of an unfinished segment are held. */
  get hasText(): boolean { return (this.finalText + this.tentative).trim().length > 0; }

  append(frame: Int16Array): void {
    if (this.closed || !frame.length) return;
    this.lastAudioAt = Date.now();
    if (this.ready && this.socket?.readyState === OPEN) { this.sendAudio(frame); return; }
    this.pending.push(frame); this.pendingSamples += frame.length;
    while (this.pendingSamples > MAX_PENDING_SAMPLES && this.pending.length > 1) {
      const dropped = this.pending.shift()!; this.pendingSamples -= dropped.length; this.skippedSamples += dropped.length;
    }
    if (!this.socket && !this.retry) this.connect();
  }
  /** Asks Soniox to close the open segment now (a manual commit, a long turn, or a finished sentence). */
  finalize(): boolean {
    const now = Date.now();
    if (this.closed || !this.ready || this.socket?.readyState !== OPEN || now - this.lastFinalizeAt < 1000) return false;
    this.lastFinalizeAt = now;
    this.sendText(JSON.stringify({ type: "finalize" }));
    return true;
  }
  /** After the app was suspended the socket may be dead without a close event: drop it when it has been silent. */
  resumeAfterSuspend(idleMs = 10_000): boolean {
    if (this.closed || !this.socket || Date.now() - Math.max(this.lastMessageAt, this.lastSendAt) < idleMs) return false;
    this.drop("closed");
    return true;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer); clearTimeout(this.handshake); clearTimeout(this.retry);
    this.timer = undefined; this.retry = undefined;
    const socket = this.socket; this.socket = undefined; this.ready = false;
    this.pending = []; this.pendingSamples = 0; this.finalText = ""; this.tentative = "";
    if (socket) { this.detach(socket); try { socket.close(1000, "session ended"); } catch { /* already closed */ } }
  }

  private connect(): void {
    if (this.closed || this.socket) return;
    const factory = this.options.webSocketFactory ?? ((url, protocols) => new WebSocket(url, protocols) as unknown as SonioxSocketLike);
    let socket: SonioxSocketLike;
    try { socket = factory(SONIOX_LIVE_URL, ["soniox-api-key", this.options.key]); }
    catch { this.unexpected(); return; }
    this.socket = socket; this.ready = false; this.ending = false; this.streamSamples = 0;
    clearTimeout(this.handshake);
    this.handshake = setTimeout(() => { if (this.socket === socket && !this.ready) this.drop("closed", true); }, HANDSHAKE_TIMEOUT_MS);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      clearTimeout(this.handshake);
      let settings: SonioxLiveSettings | undefined;
      try { settings = this.options.settings?.(); } catch { settings = undefined; }
      this.opens++; this.ready = true; this.lastMessageAt = Date.now();
      this.sendText(JSON.stringify(sonioxLiveConfig(settings)));
      this.notice(this.opens > 1 ? "reconnected" : "opened", `stream ${this.opens}`);
      const held = this.pending; this.pending = []; this.pendingSamples = 0;
      for (const frame of held) this.sendAudio(frame);
      this.timer ??= setInterval(() => this.tick(), 1000);
    };
    socket.onmessage = event => { if (this.socket === socket) this.message(event.data); };
    socket.onerror = () => { /* a close event follows */ };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      const asked = this.ending;
      this.socket = undefined; this.ready = false; clearTimeout(this.handshake);
      this.flush("closed", true);
      if (!asked) this.unexpected();
    };
  }
  private detach(socket: SonioxSocketLike): void { socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null; }
  /** Abandons the socket, keeping the words already heard. `failed` counts it as a failure and reconnects. */
  private drop(reason: SonioxSegment["reason"], failed = false): void {
    const socket = this.socket; this.socket = undefined; this.ready = false; clearTimeout(this.handshake);
    if (socket) { this.detach(socket); try { socket.close(); } catch { /* already closed */ } }
    this.flush(reason, true);
    if (failed) this.unexpected();
  }
  private unexpected(): void {
    if (this.closed) return;
    this.failures++;
    if (this.failures > MAX_RECONNECTS) {
      this.failures = 0; this.pending = []; this.pendingSamples = 0;
      this.options.onError(new DirectProviderError("provider-network", "Could not connect directly to Soniox.", true));
      return;
    }
    // Reconnect at once only when there is audio to send; otherwise the next frame opens the stream.
    if (!this.pendingSamples && Date.now() - this.lastAudioAt > 5000) return;
    const base = this.options.reconnectBaseMs ?? 500;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => { this.retry = undefined; this.connect(); }, Math.min(8000, base * 2 ** (this.failures - 1)));
  }
  private tick(): void {
    if (this.closed || !this.ready || this.socket?.readyState !== OPEN) return;
    const now = Date.now();
    if (now - this.lastAudioAt >= (this.options.idleCloseMs ?? 45_000) && !this.hasText) {
      // An empty text frame ends the stream; Soniox answers `finished` and closes.
      this.ending = true; this.ready = false;
      this.sendText("");
      this.notice("idle-closed", `after ${Math.round((now - this.lastAudioAt) / 1000)} s without audio`);
      return;
    }
    if (now - this.lastSendAt >= (this.options.keepaliveMs ?? 5000)) this.sendText(JSON.stringify({ type: "keepalive" }));
  }
  private sendText(text: string): void {
    try { this.socket?.send(text); this.lastSendAt = Date.now(); } catch { /* the close handler recovers */ }
  }
  private sendAudio(frame: Int16Array): void {
    const socket = this.socket;
    if (!socket) return;
    if ((socket.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) { this.skippedSamples += frame.length; return; }
    // PCM S16LE: every supported host is little-endian, so the samples are sent as they lie in memory.
    try { socket.send(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength)); } catch { this.skippedSamples += frame.length; return; }
    this.lastSendAt = Date.now(); this.sentSamples += frame.length; this.streamSamples += frame.length;
  }
  private message(data: unknown): void {
    if (typeof data !== "string") return;
    let result: { tokens?: unknown; finished?: unknown; error_code?: unknown; error_type?: unknown };
    try { result = JSON.parse(data); } catch { return; }
    if (!result || typeof result !== "object") return;
    this.lastMessageAt = Date.now();
    if (result.error_code !== undefined || result.error_type !== undefined) {
      const type = typeof result.error_type === "string" ? result.error_type : "";
      const { error, fatal } = sonioxError(Number(result.error_code), type);
      this.notice("stream-error", `${Number(result.error_code) || "?"} ${type}`.trim());
      if (fatal) { this.flush("closed", true); this.close(); this.options.onError(error); return; }
      // Idle timeout and the 300-minute limit are ordinary: reopen on the next audio without counting a failure.
      if (type === "request_timeout" || type === "max_duration_reached") { this.ending = true; return; }
      if (Number(result.error_code) === 429) this.options.onError(error);
      return;
    }
    this.failures = 0;
    const tokens = Array.isArray(result.tokens) ? result.tokens as { text?: unknown; is_final?: unknown; start_ms?: unknown; end_ms?: unknown; language?: unknown }[] : [];
    let tentative = "";
    for (const token of tokens) {
      if (!token || typeof token.text !== "string") continue;
      if (token.text === "<end>" || token.text === "<fin>") {
        // Words after the marker in the same message belong to the next segment.
        if (token.is_final !== false) { this.tentative = ""; tentative = ""; this.flush(token.text === "<end>" ? "endpoint" : "finalize"); }
        continue;
      }
      if (/^<[^<>]*>$/.test(token.text)) continue;
      if (token.is_final) {
        this.finalText += token.text;
        if (typeof token.start_ms === "number") this.firstStartMs ??= token.start_ms;
        if (typeof token.end_ms === "number") this.lastEndMs = Math.max(this.lastEndMs, token.end_ms);
        if (typeof token.language === "string" && token.language) { this.segmentLanguages.add(token.language); this.heard.add(token.language); }
      } else tentative += token.text;
    }
    this.tentative = tentative;
    const partial = (this.finalText + tentative).trim();
    if (partial && partial !== this.lastPartial) { this.lastPartial = partial; try { this.options.onPartial(partial); } catch { /* host callback isolation */ } }
    if (result.finished === true) this.ending = true;
  }
  /** Closes the open segment. `keepTentative` keeps words Soniox had not confirmed (the stream is gone, they will not be). */
  private flush(reason: SonioxSegment["reason"], keepTentative = false): void {
    const text = (this.finalText + (keepTentative ? this.tentative : "")).trim();
    const first = this.firstStartMs, last = this.lastEndMs, languages = [...this.segmentLanguages];
    this.finalText = ""; this.tentative = ""; this.lastPartial = ""; this.firstStartMs = undefined; this.lastEndMs = 0; this.segmentLanguages = new Set();
    if (!text) return;
    this.segments++;
    const audioMs = first === undefined ? 0 : Math.max(0, last - first);
    const lagMs = last ? Math.max(0, Math.round(this.streamSamples / 16 - last)) : 0;
    try { this.options.onSegment({ text, audioMs, lagMs, languages, reason }); } catch { /* host callback isolation */ }
  }
  private notice(kind: string, detail: string): void {
    try { this.options.onNotice?.(kind, detail); } catch { /* diagnostics only */ }
  }
}
