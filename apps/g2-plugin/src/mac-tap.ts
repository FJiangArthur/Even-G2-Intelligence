/**
 * v0.17 Mac audio tap, plugin side: the third audio source next to the glasses and phone microphones.
 *
 * The protocol, the crypto and the reconnection logic are the SDK's (`AudioTapClient`). This file is the
 * adaptation: which source is selected, how the pairing code and the last endpoint are stored, one
 * `MacTapLink` that owns the client's lifetime, and the wording shown in Setup and Diagnostics.
 *
 * Privacy rule kept in every path here: the Mac captures only while an authenticated, unpaused phone is
 * connected, so the link is paused or closed whenever Helix is not listening. The pairing code never
 * appears in a view, a log line or a diagnostic.
 */
import type { AudioInputSource } from "@evenrealities/even_hub_sdk";
import {
  AUDIO_TAP_HOSTNAME,
  AudioTapClient,
  audioTapCandidateUrls,
  parseAudioTapCode,
  type AudioTapClientOptions,
  type AudioTapClientState,
  type AudioTapClientStats,
  type AudioTapFrame,
  type AudioTapReason,
  type AudioTapSocketFactory,
  type AudioTapStateDetail,
  type AudioTapStatus,
} from "@helix/conversation-sdk";
import type { LocalConfigStore } from "./config";

/** Provenance label of tap audio (the SDK frame's `source`), and the value of the Setup select. */
export const MAC_TAP_SOURCE = "mac-tap" as const;
/** The plugin's own audio source: an Even microphone, or the Mac audio tap (which is not an Even input). */
export type MicSource = AudioInputSource | typeof MAC_TAP_SOURCE;

export function micSourceFrom(saved: string | undefined): MicSource {
  return saved === "phone" || saved === MAC_TAP_SOURCE ? saved as MicSource : "glasses" as MicSource;
}

// ---------------------------------------------------------------------------------------------------
// Settings and storage
// ---------------------------------------------------------------------------------------------------

/** Narrows the candidate addresses so the first connection does not walk the whole list. */
export type TapConnectionMode = "auto" | "wifi" | "hotspot";
export const TAP_CONNECTION_MODES: readonly TapConnectionMode[] = ["auto", "wifi", "hotspot"];

export interface TapSettings {
  /** As typed. Validated with parseAudioTapCode; never logged, never shown back unmasked. */
  readonly code: string;
  readonly mode: TapConnectionMode;
  /** The URL that authenticated last time (an address, not a secret): tried first. */
  readonly endpoint?: string;
}

/** Candidates for a mode, always a subset of the manifest's origins: the mDNS name, the hotspot range, or both. */
export function tapCandidateUrls(mode: TapConnectionMode): string[] {
  const all = audioTapCandidateUrls();
  const wifi = all.filter(url => url.includes(`//${AUDIO_TAP_HOSTNAME}:`));
  if (mode === "wifi") return wifi;
  if (mode === "hotspot") return all.filter(url => !wifi.includes(url));
  return all;
}

export const TAP_SETTINGS_STORAGE_KEY = "helix.audio-tap.settings.v1";
/** Separate record, written only with the explicit opt-in (same shape and rule as saved API keys). */
export const TAP_CODE_STORAGE_KEY = "helix.audio-tap.code.v1";

export interface TapStoredSettings { readonly mode: TapConnectionMode; readonly endpoint?: string }
export interface TapCodeLoadResult { readonly code: string; readonly saveCodeOnPhone: boolean }
export interface TapCodePersistenceResult { readonly ok: boolean; readonly message: string }

export async function loadTapSettings(store: LocalConfigStore): Promise<TapStoredSettings> {
  try {
    const raw = await store.getLocalStorage(TAP_SETTINGS_STORAGE_KEY);
    if (!raw || raw.length > 2000) return { mode: "auto" };
    const record = JSON.parse(raw) as { version?: unknown; mode?: unknown; endpoint?: unknown };
    if (record.version !== 1) return { mode: "auto" };
    const mode = TAP_CONNECTION_MODES.includes(record.mode as TapConnectionMode) ? record.mode as TapConnectionMode : "auto";
    // Only an address from the fixed candidate list is ever dialled, whatever storage says.
    const endpoint = typeof record.endpoint === "string" && audioTapCandidateUrls().includes(record.endpoint) ? record.endpoint : undefined;
    return { mode, ...(endpoint ? { endpoint } : {}) };
  } catch { return { mode: "auto" }; }
}

export async function saveTapSettings(store: LocalConfigStore, settings: TapStoredSettings): Promise<boolean> {
  try { return await store.setLocalStorage(TAP_SETTINGS_STORAGE_KEY, JSON.stringify({ version: 1, mode: settings.mode, ...(settings.endpoint ? { endpoint: settings.endpoint } : {}) })); }
  catch { return false; }
}

export async function loadTapCode(store: LocalConfigStore): Promise<TapCodeLoadResult> {
  try {
    const raw = await store.getLocalStorage(TAP_CODE_STORAGE_KEY);
    if (!raw || raw.length > 400) return { code: "", saveCodeOnPhone: false };
    const record = JSON.parse(raw) as Record<string, unknown>;
    if (Object.keys(record).some(key => !["version", "optIn", "code"].includes(key)) || record.version !== 1 || record.optIn !== true || typeof record.code !== "string") throw new Error("invalid record");
    const parsed = parseAudioTapCode(record.code);
    return parsed.ok ? { code: parsed.code, saveCodeOnPhone: true } : { code: "", saveCodeOnPhone: false };
  } catch { return { code: "", saveCodeOnPhone: false }; }
}

/** Writes the code only with the opt-in and only when it is valid; anything else clears the record. */
export async function persistTapCode(store: LocalConfigStore, code: string, saveCodeOnPhone: boolean): Promise<TapCodePersistenceResult> {
  const parsed = parseAudioTapCode(code);
  const save = saveCodeOnPhone && parsed.ok;
  try {
    const saved = await store.setLocalStorage(TAP_CODE_STORAGE_KEY, save ? JSON.stringify({ version: 1, optIn: true, code: parsed.code }) : "");
    if (!saved) return { ok: false, message: "Pairing-code storage was not updated. The code stays in memory for now." };
    return { ok: true, message: save ? "Pairing code saved in Even App plugin local storage on this phone." : saveCodeOnPhone ? "Nothing saved yet: the pairing code is not valid." : "Pairing code is kept in memory only, until Helix closes." };
  } catch { return { ok: false, message: "Pairing-code storage could not be updated. The code stays in memory for now." }; }
}

// ---------------------------------------------------------------------------------------------------
// Link: owns the AudioTapClient
// ---------------------------------------------------------------------------------------------------

export type TapLinkState = AudioTapClientState | "off";

/** What Setup and Diagnostics may show. Contains addresses and counters, never the code. */
export interface TapView {
  readonly state: TapLinkState;
  /** Connected but asked not to capture (Helix is paused). */
  readonly paused: boolean;
  readonly hasCode: boolean;
  readonly codeOk: boolean;
  /** Why the typed code is not usable (length, characters, checksum). */
  readonly codeMessage?: string;
  readonly mode: TapConnectionMode;
  readonly reason?: AudioTapReason;
  /** The candidate being tried, or the Mac in use. */
  readonly url?: string;
  /** The Mac that authenticated last. */
  readonly endpoint?: string;
  readonly retryInMs?: number;
  readonly sessionId?: string;
  readonly rttMs?: number;
  /** The Mac's own capture state (permissions, silence, mute). */
  readonly capture?: AudioTapStatus;
  readonly stats?: AudioTapClientStats;
}

export interface MacTapLinkHooks {
  readonly onFrame: (frame: AudioTapFrame) => void;
  /** State, capture status or latency changed. */
  readonly onChange: () => void;
  /** A Mac authenticated at this URL (persist it; it is passed back as `preferredUrl`). */
  readonly onEndpoint?: (url: string) => void;
}

/** A paused connection is dropped after this long: nothing keeps pinging the Mac through a long break. */
export const TAP_PAUSED_IDLE_MS = 120_000;

type TapTimingOptions = Pick<AudioTapClientOptions, "maxAudioAgeMs" | "connectTimeoutMs" | "handshakeTimeoutMs" | "pingIntervalMs" | "livenessTimeoutMs" | "reconnectBaseMs" | "reconnectMaxMs" | "now" | "random">;

export class MacTapLink {
  /** Test seam: in production the client opens the global WebSocket. */
  public socketFactory?: AudioTapSocketFactory;
  /** Test seam: client timing. */
  public clientOptions: TapTimingOptions = {};
  private client?: AudioTapClient;
  private settings: TapSettings = { code: "", mode: "auto" };
  private state: TapLinkState = "off";
  private detail?: AudioTapStateDetail;
  private capture?: AudioTapStatus;
  private rttMs?: number;
  private endpoint?: string;
  private lastStats?: AudioTapClientStats;
  private idleTimer?: ReturnType<typeof setTimeout>;

  public constructor(private readonly hooks: MacTapLinkHooks) {}

  /** New code, mode or remembered endpoint. A changed code or mode replaces a running connection. */
  public configure(next: TapSettings): void {
    const previous = this.settings;
    this.settings = { code: next.code, mode: next.mode, ...(next.endpoint ? { endpoint: next.endpoint } : {}) };
    if (next.endpoint) this.endpoint = next.endpoint;
    const changed = canonicalCode(previous.code) !== canonicalCode(next.code) || previous.mode !== next.mode;
    if (!changed) return;
    const listening = this.client !== undefined && !this.client.paused;
    this.close();
    if (listening && parseAudioTapCode(next.code).ok) this.listen(); else this.hooks.onChange();
  }

  public get codeOk(): boolean { return parseAudioTapCode(this.settings.code).ok; }
  /** True while the Mac may be capturing for this phone: a client exists and is not paused. */
  public get listening(): boolean { return this.client !== undefined && !this.client.paused; }
  public get streaming(): boolean { return this.state === "streaming" && this.listening; }

  /** Connects (or resumes a paused connection). Throws, without connecting, when there is no valid code. */
  public listen(): void {
    const parsed = parseAudioTapCode(this.settings.code);
    if (!parsed.ok) throw new Error(this.settings.code.trim() ? `Mac audio tap: ${parsed.message}` : "Mac audio tap: enter the pairing code shown by the Mac helper in Setup → Audio source.");
    this.clearIdle();
    if (this.client && this.client.state !== "failed" && this.client.state !== "closed") { this.client.resume(); return; }
    this.close();
    const urls = tapCandidateUrls(this.settings.mode);
    const client: AudioTapClient = new AudioTapClient({
      ...this.clientOptions,
      code: parsed.secret,
      urls,
      ...(this.endpoint && urls.includes(this.endpoint) ? { preferredUrl: this.endpoint } : {}),
      ...(this.socketFactory ? { socketFactory: this.socketFactory } : {}),
      onAudio: frame => { if (this.client === client) this.hooks.onFrame(frame); },
      onStatus: status => { if (this.client === client) { this.capture = status; this.hooks.onChange(); } },
      onLatency: rtt => { if (this.client === client) { this.rttMs = rtt; this.hooks.onChange(); } },
      onState: (state, detail) => this.clientState(client, state, detail),
    });
    this.client = client;
    this.capture = undefined; this.rttMs = undefined;
    client.start();
  }

  /**
   * Helix stopped listening for now. A live connection is kept and told to pause (the Mac stops capturing,
   * resuming is instant); one that is still connecting or reconnecting is closed instead of left dialling.
   */
  public pause(): void {
    const client = this.client;
    if (!client) return;
    if (client.state !== "streaming") { this.close(); this.hooks.onChange(); return; }
    client.pause();
    this.clearIdle();
    this.idleTimer = setTimeout(() => { this.idleTimer = undefined; if (this.client === client && client.paused) { this.close(); this.hooks.onChange(); } }, TAP_PAUSED_IDLE_MS);
  }

  /** Ends the connection: the Mac stops capturing and nothing reconnects. Safe to call at any time. */
  public close(): void {
    this.clearIdle();
    const client = this.client;
    this.client = undefined;
    if (client) { this.lastStats = client.stats; try { client.close(); } catch { /* already gone */ } }
    this.state = "off"; this.detail = undefined; this.capture = undefined; this.rttMs = undefined;
  }

  /** The wearer asked to try again (after a terminal failure such as a refused code or a takeover). */
  public retry(): void {
    this.close();
    this.listen();
  }

  public view(): TapView {
    const typed = this.settings.code.trim(), parsed = parseAudioTapCode(typed);
    const detail = this.detail, stats = this.client?.stats ?? this.lastStats;
    return {
      state: this.state,
      paused: this.client?.paused ?? false,
      hasCode: typed.length > 0,
      codeOk: parsed.ok,
      ...(typed && !parsed.ok ? { codeMessage: parsed.message } : {}),
      mode: this.settings.mode,
      ...(detail?.reason ? { reason: detail.reason } : {}),
      ...(detail?.url ? { url: detail.url } : {}),
      ...(this.endpoint ? { endpoint: this.endpoint } : {}),
      ...(detail?.retryInMs !== undefined ? { retryInMs: detail.retryInMs } : {}),
      ...(detail?.sessionId ? { sessionId: detail.sessionId } : {}),
      ...(this.rttMs !== undefined ? { rttMs: this.rttMs } : {}),
      ...(this.capture ? { capture: this.capture } : {}),
      ...(stats ? { stats } : {}),
    };
  }

  private clientState(client: AudioTapClient, state: AudioTapClientState, detail: AudioTapStateDetail): void {
    if (this.client !== client) return; // a client this link already replaced or closed
    this.state = state; this.detail = detail;
    if (state === "streaming" && detail.url && detail.url !== this.endpoint) {
      this.endpoint = detail.url;
      try { this.hooks.onEndpoint?.(detail.url); } catch { /* storage is best effort */ }
    }
    if (state !== "streaming") { this.rttMs = undefined; this.capture = undefined; }
    // Paused and the link dropped: do not keep dialling the Mac while Helix is not listening.
    if (client.paused && state !== "streaming") this.close();
    this.hooks.onChange();
  }

  private clearIdle(): void { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
}

function canonicalCode(code: string): string {
  const parsed = parseAudioTapCode(code);
  return parsed.ok ? parsed.code : `invalid:${code.trim()}`;
}

// ---------------------------------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------------------------------

const hostOf = (url: string | undefined): string => {
  if (!url) return "the Mac";
  try { return new URL(url).hostname; } catch { return "the Mac"; }
};

/** What to do about a connection problem, per reason. Plain and actionable; no secrets. */
export function tapReasonText(reason: AudioTapReason | undefined, mode: TapConnectionMode = "auto"): string {
  switch (reason) {
    case "unreachable": return `The Mac helper was not found. On the Mac, check that "npm run tap" is running. ${mode === "wifi" ? "The Mac and this phone must be on the same Wi-Fi, on a network that lets devices see each other."
      : mode === "hotspot" ? "The Mac must be joined to this iPhone's Personal Hotspot, by Wi-Fi or USB cable." : "The Mac must be on the same Wi-Fi as this phone, or joined to this iPhone's Personal Hotspot."}`;
    case "bad-code": return "The Mac refused the pairing code. Type the code the Mac helper shows now (it changes after --new-code).";
    case "locked-out": return "The Mac is refusing pairing attempts for a while after repeated wrong codes. Check the code; Helix tries again by itself when the wait is over.";
    case "replaced": return "Another phone connected to the Mac with this code and took over. Tap Reconnect to take it back.";
    case "untrusted-server": return "A computer answered at the tap address but could not prove it knows the pairing code, so Helix did not use it. Check the code, and that only your Mac runs the helper on this network.";
    case "version": return "The Mac helper and this plugin use different versions of the tap protocol. Update both from the same Helix release.";
    case "busy": return "The Mac helper has too many connections open. Helix is trying again.";
    case "gave-up": return "Helix stopped trying to reach the Mac. Tap Reconnect to try again.";
    case "timeout": return "The Mac stopped answering. Helix is reconnecting.";
    case "closed-by-user": return "Not connected.";
    default: return "The connection to the Mac was interrupted. Helix is reconnecting.";
  }
}

export interface TapStateText { readonly text: string; readonly tone: "idle" | "ok" | "testing" | "error" }

/** The live connection line in Setup. `listening`: Helix is listening with the tap selected. */
export function tapStateText(view: TapView, listening = false): TapStateText {
  if (view.state === "off" || view.state === "idle" || view.state === "closed") {
    if (!view.hasCode) return { text: "Enter the pairing code shown by the Mac helper.", tone: listening ? "error" : "idle" };
    if (!view.codeOk) return { text: view.codeMessage ?? "The pairing code is not valid.", tone: "error" };
    return { text: "Not connected. Helix connects to the Mac when listening starts, and the Mac captures only while Helix listens.", tone: "idle" };
  }
  if (view.state === "connecting") return { text: `Connecting… trying ${hostOf(view.url)}`, tone: "testing" };
  if (view.state === "authenticating") return { text: `Checking the pairing code with ${hostOf(view.url)}…`, tone: "testing" };
  if (view.state === "streaming") {
    if (view.paused) return { text: `Connected to ${hostOf(view.url)}, paused. The Mac is not capturing.`, tone: "idle" };
    return { text: `Streaming from ${hostOf(view.url)}${view.rttMs === undefined ? "" : ` · ${Math.round(view.rttMs)} ms round trip`}`, tone: "ok" };
  }
  if (view.state === "reconnecting") {
    const seconds = view.retryInMs === undefined ? "" : ` Next try in ${Math.max(1, Math.round(view.retryInMs / 1000))} s.`;
    return { text: `Reconnecting. ${tapReasonText(view.reason, view.mode)}${seconds}`, tone: "error" };
  }
  return { text: `Not connected. ${tapReasonText(view.reason, view.mode)}`, tone: "error" };
}

/** The Mac's capture state as one line, or undefined when both sources are fine or nothing is known. */
export function tapCaptureText(capture: AudioTapStatus | undefined): string | undefined {
  if (!capture) return undefined;
  const parts: string[] = [];
  if (capture.systemAudio === "unavailable") parts.push("The Mac cannot capture system audio, so the other party is not heard (macOS: System Settings → Privacy & Security → Screen & System Audio Recording, for the app that runs the helper).");
  else if (capture.systemAudio === "silent") parts.push("The Mac's system audio is silent right now (normal while nobody on the call is talking).");
  if (capture.microphone === "unavailable") parts.push("The Mac microphone is unavailable, so your own voice is not heard (macOS: System Settings → Privacy & Security → Microphone).");
  else if (capture.microphone === "muted") parts.push("The Mac microphone is muted, so your own voice is not heard.");
  if (capture.message) parts.push(capture.message);
  return parts.length ? parts.join(" ") : undefined;
}

/** True when a source the transcript depends on cannot be captured at all (worth telling the wearer on the glasses). */
export function tapCaptureBroken(capture: AudioTapStatus | undefined): boolean {
  return capture?.systemAudio === "unavailable" || capture?.microphone === "unavailable";
}

/** One line for the Diagnostics report: endpoint, round trip, frame counters, reconnects. Never the code. */
export function tapDiagnosticsLine(view: TapView, selected: boolean): string {
  const stats = view.stats;
  return [
    selected ? "selected" : "not selected",
    `state ${view.state}${view.paused ? " (paused)" : ""}${view.reason ? ` (${view.reason})` : ""}`,
    `pairing code ${view.codeOk ? "set" : view.hasCode ? "invalid" : "not set"}`,
    `mode ${view.mode}`,
    `endpoint ${view.url ?? view.endpoint ?? "none yet"}`,
    `round trip ${view.rttMs === undefined ? "n/a" : `${Math.round(view.rttMs)} ms`}`,
    ...(stats ? [`frames ${stats.framesDelivered} delivered, ${stats.framesDroppedStale} dropped as stale, ${stats.framesMissed} dropped by the Mac`, `reconnects ${stats.reconnects}`] : []),
    ...(view.capture ? [`Mac capture: system audio ${view.capture.systemAudio}, microphone ${view.capture.microphone}`] : []),
  ].join(" · ");
}
