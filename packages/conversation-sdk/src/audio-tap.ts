/**
 * v0.17 audio tap: "helix-tap/1".
 *
 * A Mac helper captures the call audio the glasses microphone cannot hear (the other party from the
 * system output, the wearer from the Mac microphone) and streams it over the local network to the
 * phone, which feeds it into the transcription pipeline in place of the glasses microphone.
 *
 * Roles: the PHONE is the WebSocket client (a WebView may only open sockets to origins listed in the
 * plugin manifest), the MAC is the server at a fixed origin. TLS is not available for a LAN name and
 * `crypto.subtle` may be missing in the WebView, so all security is in this module, with pure-JS
 * primitives (@noble/hashes, @noble/ciphers) that run identically in Node and any WebView.
 *
 * Wire format (every WebSocket message is one binary frame, first byte = frame type):
 *
 *   0x01 HELLO      client -> server   "HTAP" | version(1) | clientNonce(32) | clientEphemeral(32)
 *   0x02 CHALLENGE  server -> client   version(1) | serverNonce(32) | serverEphemeral(32)
 *   0x03 PROVE      client -> server   flags(1) | clientProof(32)          flags bit0 = start paused
 *   0x04 ACCEPT     server -> client   serverProof(32)
 *   0x05 REJECT     server -> client   code(1) | retryAfterSeconds(u16 BE)  then the server closes
 *   0x10 RECORD     both               counter(u64 BE) | XChaCha20-Poly1305(ciphertext | tag)
 *
 *   clientEphemeral / serverEphemeral: X25519 public keys, generated for this connection only
 *   shared      = X25519(own ephemeral private key, peer ephemeral public key)   (all-zero result refused)
 *   transcript  = "helix-tap/1" | 0x00 | clientNonce | clientEphemeral | serverNonce | serverEphemeral
 *   prk         = HKDF-Extract(SHA-256, salt = transcript, ikm = pairing secret | shared)
 *   key(label)  = HKDF-Expand(prk, "helix-tap/1 " + label, 32)
 *   clientProof = HMAC-SHA256(key("client confirm"), transcript | flags)
 *   serverProof = HMAC-SHA256(key("server confirm"), transcript | clientProof)
 *   records     : key("client->server key") / key("server->client key"); nonce = direction(1) | 0(15) |
 *                 counter(8); AAD = the 9 header bytes. The receiver accepts counter n only when it is
 *                 exactly the next one, so a replayed, reordered, dropped or altered record ends the session.
 *
 * The client proves knowledge of the secret first; the server sends nothing derived from the secret to
 * a peer that has not. The secret itself never crosses the wire.
 *
 * Forward secrecy: the session keys depend on the ephemeral exchange as well as the pairing secret, and
 * the ephemeral private keys are discarded after the handshake. A recording of the traffic stays
 * unreadable even if the pairing code leaks later. (An attacker who already has the code can still
 * impersonate either side in a live connection: the code is what authenticates.)
 *
 * Record plaintext (first byte = message type): audio, status, ping, pong, control, bye. See encode/decode below.
 * Audio is PCM signed 16-bit little-endian, 16 kHz, mono: the format of the existing pipeline.
 */
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { expand, extract } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import type { Speaker } from "./types.js";

// ---------------------------------------------------------------------------------------------------
// Constants and addresses
// ---------------------------------------------------------------------------------------------------

export const AUDIO_TAP_PROTOCOL = "helix-tap/1";
export const AUDIO_TAP_VERSION = 1;
export const AUDIO_TAP_SAMPLE_RATE = 16_000;
/** Fixed: the port is part of the origins listed in the plugin manifest. */
export const AUDIO_TAP_DEFAULT_PORT = 8787;
/** mDNS host name the Mac helper advertises for its primary IPv4 address. */
export const AUDIO_TAP_HOSTNAME = "helix-tap.local";
export const AUDIO_TAP_PATH = "/helix-tap/1";
/** iPhone Personal Hotspot hands its clients 172.20.10.2 … 172.20.10.14 (the phone is 172.20.10.1). */
export const AUDIO_TAP_HOTSPOT_ADDRESSES: readonly string[] = Object.freeze(Array.from({ length: 13 }, (_, i) => `172.20.10.${i + 2}`));

/** WebSocket origins the plugin manifest must list for the default candidates (no path, no wildcard). */
export function audioTapOrigins(port: number = AUDIO_TAP_DEFAULT_PORT): string[] {
  return [AUDIO_TAP_HOSTNAME, ...AUDIO_TAP_HOTSPOT_ADDRESSES].map(host => `ws://${host}:${port}`);
}

/** Candidate URLs in the order the client tries them: the mDNS name first, then the hotspot addresses. */
export function audioTapCandidateUrls(port: number = AUDIO_TAP_DEFAULT_PORT): string[] {
  return audioTapOrigins(port).map(origin => origin + AUDIO_TAP_PATH);
}

// ---------------------------------------------------------------------------------------------------
// Pairing code
// ---------------------------------------------------------------------------------------------------

/** Crockford base32: no I, L, O or U, so a code read aloud or typed from a screen is unambiguous. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const AUDIO_TAP_SECRET_BYTES = 16;
const CODE_SECRET_CHARS = 26; // 16 bytes = 128 bits -> 26 symbols (2 zero pad bits)
const CODE_CHECK_CHARS = 4; // 20 bits of SHA-256: a typo passes with probability 2^-20
const CODE_CHARS = CODE_SECRET_CHARS + CODE_CHECK_CHARS;

export type AudioTapCodeResult =
  | { readonly ok: true; readonly secret: Uint8Array; /** Canonical form: six dash-separated groups of five. */ readonly code: string }
  | { readonly ok: false; readonly reason: "length" | "characters" | "checksum"; readonly message: string };

const utf8 = (text: string) => new TextEncoder().encode(text);

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function base32Encode(bytes: Uint8Array, chars: number): string {
  let out = "", acc = 0, bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; out += CODE_ALPHABET[(acc >> bits) & 31]; }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += CODE_ALPHABET[(acc << (5 - bits)) & 31];
  return out.slice(0, chars);
}

function codeChecksum(secret: Uint8Array): string {
  return base32Encode(sha256(concat(utf8(`${AUDIO_TAP_PROTOCOL} code`), secret)), CODE_CHECK_CHARS);
}

/** A fresh 128-bit pairing secret. Generated on the Mac; shown to the wearer as formatAudioTapCode(secret). */
export function generateAudioTapSecret(random: (bytes: number) => Uint8Array = randomBytes): Uint8Array {
  const secret = random(AUDIO_TAP_SECRET_BYTES);
  if (!(secret instanceof Uint8Array) || secret.length !== AUDIO_TAP_SECRET_BYTES) throw new TypeError("random source returned the wrong number of bytes");
  return secret;
}

/** The human-typable code: 26 symbols of secret + 4 of checksum, e.g. "7K2QD-9M4XA-…" (six groups of five). */
export function formatAudioTapCode(secret: Uint8Array): string {
  if (secret.length !== AUDIO_TAP_SECRET_BYTES) throw new TypeError(`pairing secret must be ${AUDIO_TAP_SECRET_BYTES} bytes`);
  const symbols = base32Encode(secret, CODE_SECRET_CHARS) + codeChecksum(secret);
  return symbols.match(/.{5}/g)!.join("-");
}

/**
 * Validates a typed code before any connection is attempted. Case, spaces and dashes are ignored and the
 * usual look-alikes are folded (O -> 0, I / L -> 1). The checksum catches typos with probability 1 - 2^-20.
 */
export function parseAudioTapCode(text: string): AudioTapCodeResult {
  const symbols = String(text ?? "").toUpperCase().replace(/[\s\-_.]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (symbols.length !== CODE_CHARS) return { ok: false, reason: "length", message: `The pairing code has ${CODE_CHARS} characters (six groups of five); ${symbols.length} were entered.` };
  const secret = new Uint8Array(AUDIO_TAP_SECRET_BYTES);
  let acc = 0, bits = 0, at = 0;
  for (let i = 0; i < CODE_SECRET_CHARS; i++) {
    const value = CODE_ALPHABET.indexOf(symbols[i]!);
    if (value < 0) return { ok: false, reason: "characters", message: `"${symbols[i]}" is not used in pairing codes.` };
    acc = (acc << 5) | value; bits += 5;
    if (bits >= 8) { bits -= 8; if (at < secret.length) secret[at++] = (acc >> bits) & 0xff; acc &= (1 << bits) - 1; }
  }
  for (let i = CODE_SECRET_CHARS; i < CODE_CHARS; i++) {
    if (!CODE_ALPHABET.includes(symbols[i]!)) return { ok: false, reason: "characters", message: `"${symbols[i]}" is not used in pairing codes.` };
  }
  // `acc` now holds the two pad bits, which a genuine code leaves at zero; a wrong one fails like a typo.
  if (acc !== 0 || symbols.slice(CODE_SECRET_CHARS) !== codeChecksum(secret)) {
    return { ok: false, reason: "checksum", message: "The pairing code does not check out. Compare it with the code shown on the Mac." };
  }
  return { ok: true, secret, code: formatAudioTapCode(secret) };
}

// ---------------------------------------------------------------------------------------------------
// Public message types
// ---------------------------------------------------------------------------------------------------

/** Who is audible in a frame: the wearer (Mac microphone), the other party (system audio), or both. */
export type AudioTapSpeaker = "wearer" | "other" | "mixed";
export type AudioTapSourceState = "ok" | "silent" | "unavailable";
export type AudioTapMicrophoneState = "ok" | "muted" | "unavailable";

export interface AudioTapStatus {
  readonly systemAudio: AudioTapSourceState;
  readonly microphone: AudioTapMicrophoneState;
  /** Human-readable detail, e.g. which System Settings pane to open. Never audio content. */
  readonly message?: string;
}

/** What the Mac hands to the server for one chunk. */
export interface AudioTapAudioInput {
  /** Mac clock, milliseconds since the epoch, at the start of the chunk. */
  readonly captureTimeMs: number;
  readonly speaker: AudioTapSpeaker;
  /** PCM signed 16-bit, 16 kHz, mono. */
  readonly pcm: Int16Array;
}

/** One decrypted audio frame as delivered to the phone. */
export interface AudioTapFrame extends AudioTapAudioInput {
  /** Server sequence number (u32, wraps). A gap means the Mac dropped audio under back-pressure. */
  readonly seq: number;
  /** `speaker` mapped onto the SDK speaker role the pipeline tallies: wearer -> "self", other -> "other", mixed -> "unknown". */
  readonly speakerRole: Speaker["role"];
  /** Estimated age of the frame on arrival, on the phone clock (capture -> delivery), in milliseconds. */
  readonly ageMs: number;
  /** Provenance: always "mac-tap" for this transport. */
  readonly source: "mac-tap";
}

/** Maps a tap speaker tag onto the per-frame role consumed by SpeakerRoleTally. */
export function audioTapSpeakerRole(speaker: AudioTapSpeaker): Speaker["role"] {
  return speaker === "wearer" ? "self" : speaker === "other" ? "other" : "unknown";
}

type TapMessage =
  | { readonly type: "audio"; readonly seq: number; readonly captureTimeMs: number; readonly speaker: AudioTapSpeaker; readonly pcm: Int16Array }
  | { readonly type: "status"; readonly status: AudioTapStatus }
  | { readonly type: "ping"; readonly id: number; readonly sentAtMs: number }
  | { readonly type: "pong"; readonly id: number; readonly sentAtMs: number; readonly peerTimeMs: number }
  | { readonly type: "control"; readonly action: "pause" | "resume" }
  | { readonly type: "bye"; readonly reason: string };

// ---------------------------------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------------------------------

const FRAME_HELLO = 0x01, FRAME_CHALLENGE = 0x02, FRAME_PROVE = 0x03, FRAME_ACCEPT = 0x04, FRAME_REJECT = 0x05, FRAME_RECORD = 0x10;
const MSG_AUDIO = 1, MSG_STATUS = 2, MSG_PING = 3, MSG_PONG = 4, MSG_CONTROL = 5, MSG_BYE = 6;
const REJECT_AUTH = 1, REJECT_LOCKED = 2, REJECT_VERSION = 3, REJECT_BUSY = 4;
const MAGIC = utf8("HTAP");
const NONCE_BYTES = 32, EPHEMERAL_BYTES = 32, HELLO_BYTES = NONCE_BYTES + EPHEMERAL_BYTES, PROOF_BYTES = 32, RECORD_HEADER = 9, TAG_BYTES = 16;
const FLAG_START_PAUSED = 1;
/** Largest frame either side accepts: 2 s of audio plus headers. Anything bigger is a protocol error. */
const MAX_FRAME_BYTES = 2 * AUDIO_TAP_SAMPLE_RATE * 2 + 64;
const SPEAKERS: readonly AudioTapSpeaker[] = ["mixed", "wearer", "other"];
const SOURCE_STATES: readonly AudioTapSourceState[] = ["ok", "silent", "unavailable"];
const MIC_STATES: readonly AudioTapMicrophoneState[] = ["ok", "muted", "unavailable"];
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

class TapProtocolError extends Error {}
const fail = (message: string): never => { throw new TapProtocolError(message); };

function pcmToBytes(pcm: Int16Array): Uint8Array {
  if (LITTLE_ENDIAN) return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out = new Uint8Array(pcm.length * 2), view = new DataView(out.buffer);
  for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i]!, true);
  return out;
}

function bytesToPcm(bytes: Uint8Array): Int16Array {
  const samples = bytes.length >> 1;
  if (LITTLE_ENDIAN) return new Int16Array(bytes.slice(0, samples * 2).buffer); // copy: aligned and owned by the frame
  const out = new Int16Array(samples), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < samples; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

function encodeMessage(message: TapMessage): Uint8Array {
  switch (message.type) {
    case "audio": {
      const pcm = pcmToBytes(message.pcm), out = new Uint8Array(14 + pcm.length), view = new DataView(out.buffer);
      out[0] = MSG_AUDIO; view.setUint32(1, message.seq >>> 0); view.setFloat64(5, message.captureTimeMs);
      out[13] = Math.max(0, SPEAKERS.indexOf(message.speaker)); out.set(pcm, 14);
      return out;
    }
    case "status": {
      const text = utf8((message.status.message ?? "").slice(0, 500));
      const out = new Uint8Array(3 + text.length);
      out[0] = MSG_STATUS; out[1] = Math.max(0, SOURCE_STATES.indexOf(message.status.systemAudio)); out[2] = Math.max(0, MIC_STATES.indexOf(message.status.microphone));
      out.set(text, 3);
      return out;
    }
    case "ping": case "pong": {
      const pong = message.type === "pong", out = new Uint8Array(pong ? 21 : 13), view = new DataView(out.buffer);
      out[0] = pong ? MSG_PONG : MSG_PING; view.setUint32(1, message.id >>> 0); view.setFloat64(5, message.sentAtMs);
      if (message.type === "pong") view.setFloat64(13, message.peerTimeMs);
      return out;
    }
    case "control": return new Uint8Array([MSG_CONTROL, message.action === "pause" ? 1 : 2]);
    case "bye": return concat(new Uint8Array([MSG_BYE]), utf8(message.reason.slice(0, 120)));
  }
}

function decodeMessage(bytes: Uint8Array): TapMessage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (from: number) => new TextDecoder().decode(bytes.subarray(from));
  switch (bytes[0]) {
    case MSG_AUDIO: {
      if (bytes.length < 14 || (bytes.length - 14) % 2 !== 0) fail("malformed audio message");
      const speaker = SPEAKERS[bytes[13]!] ?? fail("unknown speaker tag");
      return { type: "audio", seq: view.getUint32(1), captureTimeMs: view.getFloat64(5), speaker, pcm: bytesToPcm(bytes.subarray(14)) };
    }
    case MSG_STATUS: {
      if (bytes.length < 3) fail("malformed status message");
      const systemAudio = SOURCE_STATES[bytes[1]!] ?? fail("unknown system audio state"), microphone = MIC_STATES[bytes[2]!] ?? fail("unknown microphone state");
      const message = text(3);
      return { type: "status", status: message ? { systemAudio, microphone, message } : { systemAudio, microphone } };
    }
    case MSG_PING: if (bytes.length !== 13) fail("malformed ping"); return { type: "ping", id: view.getUint32(1), sentAtMs: view.getFloat64(5) };
    case MSG_PONG: if (bytes.length !== 21) fail("malformed pong"); return { type: "pong", id: view.getUint32(1), sentAtMs: view.getFloat64(5), peerTimeMs: view.getFloat64(13) };
    case MSG_CONTROL: {
      if (bytes.length !== 2 || (bytes[1] !== 1 && bytes[1] !== 2)) fail("malformed control message");
      return { type: "control", action: bytes[1] === 1 ? "pause" : "resume" };
    }
    case MSG_BYE: return { type: "bye", reason: text(1) };
    default: return fail("unknown message type");
  }
}

// ---------------------------------------------------------------------------------------------------
// Key schedule and record layer
// ---------------------------------------------------------------------------------------------------

interface SessionKeys {
  readonly clientToServer: Uint8Array;
  readonly serverToClient: Uint8Array;
  readonly clientProof: Uint8Array;
  readonly serverProof: Uint8Array;
  /** Non-secret label for logs and provenance (8 hex digits). */
  readonly sessionId: string;
}

/** A fresh X25519 key pair for one connection. `random` supplies the 32 private bytes (X25519 clamps them). */
function ephemeralKeyPair(random: (bytes: number) => Uint8Array): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const privateKey = random(EPHEMERAL_BYTES);
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

/** The X25519 shared secret. A low-order peer key (which forces an all-zero result) is a protocol error. */
function ephemeralShared(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  let shared: Uint8Array;
  try { shared = x25519.getSharedSecret(privateKey, peerPublicKey); } catch { return fail("invalid ephemeral key"); }
  let any = 0;
  for (const byte of shared) any |= byte;
  if (shared.length !== EPHEMERAL_BYTES || any === 0) fail("invalid ephemeral key");
  return shared;
}

/**
 * `clientHello` / `serverHello` are each side's nonce followed by its ephemeral public key, exactly as
 * sent; `shared` is the X25519 result. Both the pairing secret and `shared` are needed for any key.
 */
function deriveSession(secret: Uint8Array, clientHello: Uint8Array, serverHello: Uint8Array, shared: Uint8Array, flags: number): SessionKeys {
  const transcript = concat(utf8(AUDIO_TAP_PROTOCOL), new Uint8Array([0]), clientHello, serverHello);
  const prk = extract(sha256, concat(secret, shared), transcript);
  const key = (label: string, length = 32) => expand(sha256, prk, utf8(`${AUDIO_TAP_PROTOCOL} ${label}`), length);
  const clientProof = hmac(sha256, key("client confirm"), concat(transcript, new Uint8Array([flags])));
  const serverProof = hmac(sha256, key("server confirm"), concat(transcript, clientProof));
  const sessionId = Array.from(key("session id", 4), byte => byte.toString(16).padStart(2, "0")).join("");
  return { clientToServer: key("client->server key"), serverToClient: key("server->client key"), clientProof, serverProof, sessionId };
}

/** Constant-time comparison: the time taken does not depend on where the inputs differ. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const DIRECTION_CLIENT_TO_SERVER = 1, DIRECTION_SERVER_TO_CLIENT = 2;

/** One direction of the record layer: a key and a counter that only ever moves forward by one. */
class RecordCipher {
  private counter = 0;
  constructor(private readonly key: Uint8Array, private readonly direction: number) {}

  private nonce(counter: number): Uint8Array {
    const nonce = new Uint8Array(24);
    nonce[0] = this.direction;
    new DataView(nonce.buffer).setUint32(16, Math.floor(counter / 0x1_0000_0000));
    new DataView(nonce.buffer).setUint32(20, counter >>> 0);
    return nonce;
  }

  seal(plaintext: Uint8Array): Uint8Array {
    const counter = this.counter++;
    if (counter >= Number.MAX_SAFE_INTEGER) fail("record counter exhausted");
    const nonce = this.nonce(counter), header = new Uint8Array(RECORD_HEADER);
    header[0] = FRAME_RECORD; header.set(nonce.subarray(16), 1);
    return concat(header, xchacha20poly1305(this.key, nonce, header).encrypt(plaintext));
  }

  open(frame: Uint8Array): Uint8Array {
    if (frame.length < RECORD_HEADER + TAG_BYTES || frame[0] !== FRAME_RECORD) fail("not an encrypted record");
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const counter = view.getUint32(1) * 0x1_0000_0000 + view.getUint32(5);
    if (counter !== this.counter) fail(counter < this.counter ? "replayed record" : "record out of order");
    let plaintext: Uint8Array;
    try { plaintext = xchacha20poly1305(this.key, this.nonce(counter), frame.subarray(0, RECORD_HEADER)).decrypt(frame.subarray(RECORD_HEADER)); }
    catch { return fail("record failed authentication"); }
    this.counter++;
    return plaintext;
  }
}

// ---------------------------------------------------------------------------------------------------
// Transport seam
// ---------------------------------------------------------------------------------------------------

/**
 * The subset of the WebSocket interface both ends use. The browser `WebSocket`, Node's global
 * `WebSocket` and a `ws` socket all satisfy it; tests use an in-memory pair.
 */
export interface AudioTapSocket {
  binaryType?: string;
  /** Bytes accepted by send() but not yet on the wire. Optional; used for back-pressure when present. */
  readonly bufferedAmount?: number;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  onopen: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}
export type AudioTapSocketFactory = (url: string) => AudioTapSocket;

function frameBytes(data: unknown): Uint8Array {
  let bytes: Uint8Array;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else return fail("text frames are not part of the protocol");
  if (bytes.length === 0 || bytes.length > MAX_FRAME_BYTES) fail("frame size out of range");
  return bytes;
}

function detach(socket: AudioTapSocket | undefined, code = 1000, reason = ""): void {
  if (!socket) return;
  socket.onopen = socket.onmessage = socket.onclose = null;
  socket.onerror = () => undefined; // a late error must not surface as an unhandled event
  try { socket.close(code, reason.slice(0, 100)); } catch { /* already closed */ }
}

type Timer = ReturnType<typeof setTimeout>;

// ---------------------------------------------------------------------------------------------------
// Client (phone)
// ---------------------------------------------------------------------------------------------------

export type AudioTapClientState = "idle" | "connecting" | "authenticating" | "streaming" | "reconnecting" | "failed" | "closed";

/**
 * Why the client is in its state.
 * - "unreachable": no candidate answered as a helix-tap server.
 * - "bad-code": a helix-tap server refused the pairing code (terminal: the wearer must re-enter it).
 * - "untrusted-server": the peer did not prove knowledge of the code; it is not the paired Mac.
 * - "locked-out": the Mac is refusing attempts for a while after repeated failures.
 * - "version": the Mac speaks a different protocol version (terminal).
 * - "replaced": another phone authenticated with the same code and took over (terminal).
 * - "busy": the Mac has too many unauthenticated connections open.
 * - "timeout" / "protocol" / "connection-lost" / "server-closed": the stream ended and is being re-established.
 * - "gave-up": `maxReconnectRounds` was exhausted (terminal).
 */
export type AudioTapReason =
  | "unreachable" | "bad-code" | "untrusted-server" | "locked-out" | "version" | "replaced" | "busy"
  | "timeout" | "protocol" | "connection-lost" | "server-closed" | "gave-up" | "closed-by-user";

export interface AudioTapStateDetail {
  readonly protocol: typeof AUDIO_TAP_PROTOCOL;
  /** The candidate being tried, or the endpoint in use while streaming. */
  readonly url?: string;
  /** Reconnect round, 0 for the first pass over the candidates. */
  readonly attempt: number;
  readonly reason?: AudioTapReason;
  readonly message?: string;
  /** While "reconnecting": when the next round starts. */
  readonly retryInMs?: number;
  /** While "streaming": non-secret session label shared with the Mac's log. */
  readonly sessionId?: string;
  readonly paused?: boolean;
}

export interface AudioTapClientStats {
  /** Latest ping round trip, phone -> Mac -> phone. */
  readonly rttMs?: number;
  /** Mac clock minus phone clock, from the lowest-latency recent ping. */
  readonly clockOffsetMs?: number;
  readonly framesDelivered: number;
  /** Frames discarded on the phone because they were older than `maxAudioAgeMs`. */
  readonly framesDroppedStale: number;
  /** Frames the Mac never sent (sequence gaps: its bounded queue overflowed). */
  readonly framesMissed: number;
  readonly samplesDelivered: number;
  readonly reconnects: number;
}

export interface AudioTapClientOptions {
  /** The pairing code as typed (validated with parseAudioTapCode) or the 16-byte secret. The constructor throws on an invalid code. */
  readonly code: string | Uint8Array;
  /** Candidate URLs, tried in order. Default audioTapCandidateUrls(). Every origin must be in the plugin manifest. */
  readonly urls?: readonly string[];
  /**
   * Tried before the others when it is one of `urls`: pass the `endpoint` that worked last time (the
   * plugin may persist it; it is an address, not a secret) so a relaunch connects on the first attempt.
   */
  readonly preferredUrl?: string;
  /** Default: the global WebSocket. */
  readonly socketFactory?: AudioTapSocketFactory;
  /** Called for every fresh frame, in capture order. Never called with audio older than `maxAudioAgeMs`. */
  readonly onAudio: (frame: AudioTapFrame) => void;
  readonly onStatus?: (status: AudioTapStatus) => void;
  readonly onState?: (state: AudioTapClientState, detail: AudioTapStateDetail) => void;
  /** Called after each pong with the measured round trip. */
  readonly onLatency?: (rttMs: number) => void;
  /** Called when audio is skipped: "stale" (too old on arrival) or "missed" (dropped by the Mac under back-pressure). */
  readonly onDrop?: (reason: "stale" | "missed", frames: number) => void;
  /** Audio older than this on arrival is dropped instead of delivered late. Default 1500 ms. */
  readonly maxAudioAgeMs?: number;
  /** Connect in the paused state: the Mac does not start capturing until resume(). Default false. */
  readonly startPaused?: boolean;
  /** Per candidate. Default 2000: an address nobody answers on must not hold up the ones after it for long. */
  readonly connectTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number; // default 4000
  readonly pingIntervalMs?: number; // default 2000
  /** No frame from the Mac for this long while streaming: the link is considered dead. Default 7000. */
  readonly livenessTimeoutMs?: number;
  readonly reconnectBaseMs?: number; // default 500
  readonly reconnectMaxMs?: number; // default 10000
  /** Rounds over all candidates without reaching "streaming" before giving up. Default: never give up. */
  readonly maxReconnectRounds?: number;
  readonly now?: () => number;
  readonly random?: (bytes: number) => Uint8Array;
}

const TERMINAL_REASONS: readonly AudioTapReason[] = ["bad-code", "version", "replaced", "gave-up"];
/** Which failure describes a round best when several candidates failed differently. */
const REASON_RANK: readonly AudioTapReason[] = ["unreachable", "timeout", "protocol", "connection-lost", "server-closed", "busy", "untrusted-server", "locked-out", "version", "bad-code"];

interface ClockSample { readonly rttMs: number; readonly offsetMs: number }

/**
 * Phone side of helix-tap/1. Create it, call start(), feed `onAudio` frames into the pipeline.
 *
 *   const parsed = parseAudioTapCode(typed);              // show parsed.message when !parsed.ok
 *   const tap = new AudioTapClient({ code: typed, onAudio: frame => pipeline(frame.pcm, frame.speakerRole), onState, onStatus });
 *   tap.start();   …   tap.pause(); tap.resume();   …   tap.close();
 */
export class AudioTapClient {
  private readonly secret: Uint8Array;
  private readonly urls: readonly string[];
  private readonly factory: AudioTapSocketFactory;
  private readonly now: () => number;
  private readonly random: (bytes: number) => Uint8Array;
  private readonly maxAudioAgeMs: number;
  private readonly connectTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectRounds: number;

  private currentState: AudioTapClientState = "idle";
  private generation = 0;
  private socket?: AudioTapSocket;
  private phase: "idle" | "connecting" | "hello" | "prove" | "streaming" = "idle";
  private url?: string;
  private order: string[] = [];
  private index = 0;
  private round = 0;
  private roundReason: AudioTapReason = "unreachable";
  private retryAfterMs = 0;
  private lastGoodUrl?: string;
  private timer?: Timer;
  private pingTimer?: Timer;
  private retryTimer?: Timer;
  private clientHello?: Uint8Array;
  private ephemeralKey?: Uint8Array;
  private keys?: SessionKeys;
  private sealer?: RecordCipher;
  private opener?: RecordCipher;
  private wantPaused: boolean;
  /** The pause flag bound into the handshake proof; a later pause() / resume() is sent as a control message. */
  private provedPaused = false;
  private pingId = 0;
  private lastReceivedAt = 0;
  private clock: ClockSample[] = [];
  private arrivalOffsetMs?: number;
  private expectedSeq?: number;
  private rttMs?: number;
  private counters = { framesDelivered: 0, framesDroppedStale: 0, framesMissed: 0, samplesDelivered: 0, reconnects: 0 };

  constructor(private readonly options: AudioTapClientOptions) {
    if (typeof options.code === "string") {
      const parsed = parseAudioTapCode(options.code);
      if (!parsed.ok) throw new TypeError(parsed.message);
      this.secret = parsed.secret;
    } else {
      if (options.code.length !== AUDIO_TAP_SECRET_BYTES) throw new TypeError(`pairing secret must be ${AUDIO_TAP_SECRET_BYTES} bytes`);
      this.secret = options.code.slice();
    }
    this.urls = [...(options.urls ?? audioTapCandidateUrls())];
    if (this.urls.length === 0) throw new TypeError("at least one candidate URL is required");
    this.factory = options.socketFactory ?? (url => new WebSocket(url) as unknown as AudioTapSocket);
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? randomBytes;
    this.maxAudioAgeMs = options.maxAudioAgeMs ?? 1500;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 2000;
    if (options.preferredUrl !== undefined && this.urls.includes(options.preferredUrl)) this.lastGoodUrl = options.preferredUrl;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 4000;
    this.pingIntervalMs = options.pingIntervalMs ?? 2000;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? 7000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 500;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 10_000;
    this.maxReconnectRounds = options.maxReconnectRounds ?? Number.POSITIVE_INFINITY;
    this.wantPaused = options.startPaused ?? false;
  }

  get state(): AudioTapClientState { return this.currentState; }
  get paused(): boolean { return this.wantPaused; }
  /** The URL of the Mac that last authenticated (the one in use while "streaming"). Undefined until a first success. */
  get endpoint(): string | undefined { return this.lastGoodUrl; }
  get stats(): AudioTapClientStats {
    const offset = this.clockOffset();
    return { ...this.counters, ...(this.rttMs === undefined ? {} : { rttMs: this.rttMs }), ...(offset === undefined ? {} : { clockOffsetMs: offset }) };
  }

  /** Begins connecting. Safe to call again after "failed" (for example with the same code once the Mac is reachable). */
  start(): void {
    if (this.currentState !== "idle" && this.currentState !== "failed") return;
    this.round = 0;
    this.beginRound();
  }

  /** Asks the Mac to stop capturing. The connection stays up; no audio is delivered until resume(). */
  pause(): void { this.setPaused(true); }
  resume(): void { this.setPaused(false); }

  /** Ends the session for good: the Mac stops capturing, no reconnect. */
  close(): void {
    if (this.currentState === "closed") return;
    if (this.phase === "streaming") this.sendMessage({ type: "bye", reason: "closed" });
    this.teardown();
    this.setState("closed", { reason: "closed-by-user" });
  }

  private setPaused(paused: boolean): void {
    if (this.wantPaused === paused) return;
    this.wantPaused = paused;
    if (this.phase !== "streaming") return;
    this.sendMessage({ type: "control", action: paused ? "pause" : "resume" });
    this.setState("streaming", { url: this.url, sessionId: this.keys?.sessionId, paused });
  }

  private setState(state: AudioTapClientState, detail: Partial<AudioTapStateDetail> = {}): void {
    this.currentState = state;
    const clean = Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined));
    try { this.options.onState?.(state, { protocol: AUDIO_TAP_PROTOCOL, attempt: this.round, ...clean }); } catch { /* a listener must not break the link */ }
  }

  private teardown(): void {
    this.generation++;
    clearTimeout(this.timer); clearTimeout(this.pingTimer); clearTimeout(this.retryTimer);
    this.timer = this.pingTimer = this.retryTimer = undefined;
    detach(this.socket);
    this.socket = undefined; this.keys = undefined; this.sealer = undefined; this.opener = undefined; this.clientHello = undefined;
    this.ephemeralKey?.fill(0); this.ephemeralKey = undefined;
    this.phase = "idle";
  }

  private beginRound(): void {
    this.order = this.lastGoodUrl ? [this.lastGoodUrl, ...this.urls.filter(url => url !== this.lastGoodUrl)] : [...this.urls];
    this.index = 0; this.roundReason = "unreachable"; this.retryAfterMs = 0;
    this.connectNext();
  }

  private connectNext(): void {
    const url = this.order[this.index++];
    if (url === undefined) return this.endRound();
    const generation = ++this.generation;
    this.url = url; this.phase = "connecting";
    this.setState("connecting", { url });
    if (generation !== this.generation) return; // a listener closed or restarted the client
    let socket: AudioTapSocket;
    try { socket = this.factory(url); } catch { return this.candidateFailed(generation, "unreachable"); }
    this.socket = socket;
    try { socket.binaryType = "arraybuffer"; } catch { /* fixed by the implementation */ }
    this.timer = setTimeout(() => this.candidateFailed(generation, "timeout"), this.connectTimeoutMs);
    socket.onopen = () => {
      if (generation !== this.generation || this.phase !== "connecting") return;
      const ephemeral = ephemeralKeyPair(this.random);
      this.ephemeralKey = ephemeral.privateKey;
      this.clientHello = concat(this.random(NONCE_BYTES), ephemeral.publicKey);
      this.phase = "hello";
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.candidateFailed(generation, "timeout"), this.handshakeTimeoutMs);
      this.setState("authenticating", { url });
      if (generation !== this.generation) return;
      this.sendRaw(concat(new Uint8Array([FRAME_HELLO]), MAGIC, new Uint8Array([AUDIO_TAP_VERSION]), this.clientHello));
    };
    socket.onmessage = event => {
      if (generation !== this.generation) return;
      try { this.receive(frameBytes((event as { data?: unknown })?.data), generation); }
      catch (error) { this.candidateFailed(generation, "protocol", error instanceof TapProtocolError ? error.message : "unexpected error"); }
    };
    socket.onclose = () => this.candidateFailed(generation, this.phase === "streaming" ? "connection-lost" : this.phase === "connecting" ? "unreachable" : "server-closed");
    socket.onerror = () => this.candidateFailed(generation, this.phase === "streaming" ? "connection-lost" : "unreachable");
  }

  /** The current socket is done for: move to the next candidate, or start reconnecting if it was streaming. */
  private candidateFailed(generation: number, reason: AudioTapReason, message?: string): void {
    if (generation !== this.generation) return;
    const wasStreaming = this.phase === "streaming";
    this.teardown();
    if (wasStreaming) {
      if (TERMINAL_REASONS.includes(reason)) return this.setState("failed", { url: this.url, reason, message });
      this.counters.reconnects++;
      this.round = 0; this.roundReason = reason;
      return this.scheduleRound(this.reconnectBaseMs, reason, message);
    }
    if (REASON_RANK.indexOf(reason) > REASON_RANK.indexOf(this.roundReason)) this.roundReason = reason;
    this.connectNext();
  }

  private endRound(): void {
    const reason = this.roundReason;
    this.teardown();
    if (TERMINAL_REASONS.includes(reason)) return this.setState("failed", { reason, message: reasonMessage(reason) });
    this.round++;
    if (this.round > this.maxReconnectRounds) return this.setState("failed", { reason: "gave-up", message: reasonMessage(reason) });
    const backoff = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(this.round - 1, 16));
    this.scheduleRound(Math.max(backoff, this.retryAfterMs), reason, reasonMessage(reason));
  }

  private scheduleRound(delayMs: number, reason: AudioTapReason, message?: string): void {
    const generation = this.generation;
    this.setState("reconnecting", { reason, message, retryInMs: delayMs });
    if (generation !== this.generation || this.currentState !== "reconnecting") return;
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.beginRound(); }, delayMs);
  }

  private sendRaw(frame: Uint8Array): void {
    try { this.socket?.send(frame); } catch { /* the close event follows */ }
  }

  private sendMessage(message: TapMessage): void {
    if (!this.sealer) return;
    this.sendRaw(this.sealer.seal(encodeMessage(message)));
  }

  private receive(frame: Uint8Array, generation: number): void {
    this.lastReceivedAt = this.now();
    if (frame[0] === FRAME_REJECT && this.phase !== "streaming") {
      const code = frame[1], retry = frame.length >= 4 ? ((frame[2]! << 8) | frame[3]!) * 1000 : 0;
      if (code === REJECT_LOCKED) this.retryAfterMs = Math.max(this.retryAfterMs, retry);
      return this.candidateFailed(generation, code === REJECT_AUTH ? "bad-code" : code === REJECT_LOCKED ? "locked-out" : code === REJECT_VERSION ? "version" : code === REJECT_BUSY ? "busy" : "protocol");
    }
    if (this.phase === "hello") {
      if (frame[0] !== FRAME_CHALLENGE || frame.length !== 2 + HELLO_BYTES) fail("expected a challenge");
      if (frame[1] !== AUDIO_TAP_VERSION) return this.candidateFailed(generation, "version");
      const flags = this.wantPaused ? FLAG_START_PAUSED : 0;
      const serverHello = frame.slice(2);
      const shared = ephemeralShared(this.ephemeralKey!, serverHello.subarray(NONCE_BYTES));
      this.keys = deriveSession(this.secret, this.clientHello!, serverHello, shared, flags);
      shared.fill(0); this.ephemeralKey!.fill(0); this.ephemeralKey = undefined; // forward secrecy: nothing left to recover the keys from
      this.phase = "prove";
      this.provedPaused = this.wantPaused;
      this.sendRaw(concat(new Uint8Array([FRAME_PROVE, flags]), this.keys.clientProof));
      return;
    }
    if (this.phase === "prove") {
      if (frame[0] !== FRAME_ACCEPT || frame.length !== 1 + PROOF_BYTES) fail("expected an acceptance");
      if (!sameBytes(frame.subarray(1), this.keys!.serverProof)) return this.candidateFailed(generation, "untrusted-server");
      return this.authenticated();
    }
    if (this.phase !== "streaming") fail("unexpected frame");
    this.dispatch(decodeMessage(this.opener!.open(frame)), generation);
  }

  private authenticated(): void {
    const keys = this.keys!;
    this.sealer = new RecordCipher(keys.clientToServer, DIRECTION_CLIENT_TO_SERVER);
    this.opener = new RecordCipher(keys.serverToClient, DIRECTION_SERVER_TO_CLIENT);
    this.phase = "streaming";
    clearTimeout(this.timer); this.timer = undefined;
    this.lastGoodUrl = this.url; this.round = 0;
    this.clock = []; this.arrivalOffsetMs = undefined; this.expectedSeq = undefined; this.rttMs = undefined;
    // pause() / resume() may have been called while the handshake was in flight.
    if (this.provedPaused !== this.wantPaused) this.sendMessage({ type: "control", action: this.wantPaused ? "pause" : "resume" });
    const generation = this.generation;
    this.setState("streaming", { url: this.url, sessionId: keys.sessionId, paused: this.wantPaused });
    if (generation !== this.generation) return;
    this.ping(generation);
  }

  private ping(generation: number): void {
    if (generation !== this.generation || this.phase !== "streaming") return;
    const now = this.now();
    if (now - this.lastReceivedAt > this.livenessTimeoutMs) return this.candidateFailed(generation, "timeout", "The Mac stopped answering.");
    this.sendMessage({ type: "ping", id: ++this.pingId, sentAtMs: now });
    this.pingTimer = setTimeout(() => this.ping(generation), this.pingIntervalMs);
  }

  /** Mac clock minus phone clock. From pings when available, else from the fastest audio arrival so far. */
  private clockOffset(): number | undefined {
    let best: ClockSample | undefined;
    for (const sample of this.clock) if (!best || sample.rttMs < best.rttMs) best = sample;
    return best?.offsetMs ?? this.arrivalOffsetMs;
  }

  private dispatch(message: TapMessage, generation: number): void {
    switch (message.type) {
      case "audio": return this.audio(message);
      case "status": try { this.options.onStatus?.(message.status); } catch { /* listener */ } return;
      case "ping": return this.sendMessage({ type: "pong", id: message.id, sentAtMs: message.sentAtMs, peerTimeMs: this.now() });
      case "pong": {
        const now = this.now(), rtt = Math.max(0, now - message.sentAtMs);
        this.rttMs = rtt;
        this.clock.push({ rttMs: rtt, offsetMs: message.peerTimeMs - (message.sentAtMs + rtt / 2) });
        if (this.clock.length > 8) this.clock.shift();
        try { this.options.onLatency?.(rtt); } catch { /* listener */ }
        return;
      }
      case "bye": return this.candidateFailed(generation, message.reason === "replaced" ? "replaced" : "server-closed", message.reason === "replaced" ? reasonMessage("replaced") : undefined);
      case "control": return fail("control messages only travel from the phone to the Mac");
    }
  }

  private audio(message: Extract<TapMessage, { type: "audio" }>): void {
    if (this.expectedSeq !== undefined) {
      const missed = (message.seq - this.expectedSeq) >>> 0;
      if (missed > 0 && missed < 0x8000_0000) { this.counters.framesMissed += missed; try { this.options.onDrop?.("missed", missed); } catch { /* listener */ } }
    }
    this.expectedSeq = (message.seq + 1) >>> 0;
    if (this.wantPaused) return; // frames already in flight when pause() was called
    const now = this.now();
    // Without a ping yet, assume the fastest frame seen so far arrived instantly: later ones are measured against it.
    const arrival = message.captureTimeMs - now;
    if (this.arrivalOffsetMs === undefined || arrival > this.arrivalOffsetMs) this.arrivalOffsetMs = arrival;
    const ageMs = Math.max(0, now + (this.clockOffset() ?? arrival) - message.captureTimeMs);
    if (ageMs > this.maxAudioAgeMs) {
      this.counters.framesDroppedStale++;
      try { this.options.onDrop?.("stale", 1); } catch { /* listener */ }
      return;
    }
    this.counters.framesDelivered++; this.counters.samplesDelivered += message.pcm.length;
    try {
      this.options.onAudio({ seq: message.seq, captureTimeMs: message.captureTimeMs, speaker: message.speaker, speakerRole: audioTapSpeakerRole(message.speaker), pcm: message.pcm, ageMs, source: "mac-tap" });
    } catch { /* a failing consumer must not end the stream */ }
  }
}

function reasonMessage(reason: AudioTapReason): string {
  switch (reason) {
    case "bad-code": return "The Mac refused the pairing code. Re-enter the code shown by the Mac helper.";
    case "untrusted-server": return "The computer that answered does not know the pairing code, so it is not the paired Mac.";
    case "locked-out": return "The Mac is refusing pairing attempts for a while after repeated failures.";
    case "version": return "The Mac helper speaks a different helix-tap version. Update the helper or the plugin.";
    case "replaced": return "Another phone connected to the Mac with the same code and took over.";
    case "busy": return "The Mac helper has too many open connections; retrying.";
    case "unreachable": return "The Mac helper was not found. Check that it is running and that the Mac and phone share a network.";
    default: return "The connection to the Mac was interrupted.";
  }
}

// ---------------------------------------------------------------------------------------------------
// Server (Mac)
// ---------------------------------------------------------------------------------------------------

export type AudioTapServerEvent =
  | { readonly type: "connected"; readonly remote: string }
  | { readonly type: "authenticated"; readonly remote: string; readonly sessionId: string; readonly paused: boolean }
  | { readonly type: "auth-failed"; readonly remote: string; readonly failures: number }
  | { readonly type: "locked-out"; readonly remote: string; readonly retryAfterMs: number }
  | { readonly type: "refused"; readonly remote: string; readonly reason: "locked-out" | "busy" | "version" | "protocol" | "timeout" }
  | { readonly type: "replaced"; readonly remote: string; readonly sessionId: string }
  | { readonly type: "paused" | "resumed"; readonly sessionId: string }
  | { readonly type: "disconnected"; readonly remote: string; readonly sessionId: string; readonly reason: string }
  | { readonly type: "latency"; readonly sessionId: string; readonly rttMs: number };

export interface AudioTapLockoutOptions {
  /** Wrong codes from one remote before it is locked out. Default 5. */
  readonly maxFailures?: number;
  /** First lockout; doubles with every further lockout of the same remote. Default 30 s. */
  readonly baseMs?: number;
  readonly maxMs?: number; // default 15 min
  /** Wrong codes from all remotes together before everyone is locked out. Default 20. */
  readonly globalMaxFailures?: number;
}

export interface AudioTapServerOptions {
  readonly secret: Uint8Array;
  /**
   * Called whenever "an authenticated, unpaused phone is connected" changes. The Mac helper captures
   * audio only while this is true, so nothing is recorded when idle.
   */
  readonly onStreamingChange?: (streaming: boolean) => void;
  /** Connection log. Events never contain audio or key material. */
  readonly onEvent?: (event: AudioTapServerEvent) => void;
  /** Audio waiting for a slow link beyond this is dropped oldest-first. Default 1000 ms. */
  readonly maxQueuedAudioMs?: number;
  /** Audio is held in the bounded queue while the socket has more than this buffered. Default 32 KiB (1 s of audio). */
  readonly highWaterBytes?: number;
  readonly handshakeTimeoutMs?: number; // default 5000
  /** No frame from the phone for this long: the session is closed and capture stops. Default 10 s. */
  readonly livenessTimeoutMs?: number;
  /** Unauthenticated connections allowed at once. Default 4. */
  readonly maxPendingHandshakes?: number;
  readonly lockout?: AudioTapLockoutOptions;
  readonly now?: () => number;
  readonly random?: (bytes: number) => Uint8Array;
}

export interface AudioTapServerStats {
  readonly framesSent: number;
  /** Frames discarded because the phone could not keep up (bounded queue, oldest first). */
  readonly framesDropped: number;
  readonly queuedFrames: number;
  readonly authFailures: number;
  readonly rttMs?: number;
}

interface LockEntry { failures: number; level: number; lockedUntil: number }
interface PendingAudio { readonly seq: number; readonly captureTimeMs: number; readonly speaker: AudioTapSpeaker; readonly pcm: Int16Array }

interface ServerPeer {
  readonly socket: AudioTapSocket;
  readonly remote: string;
  phase: "hello" | "prove" | "streaming" | "closed";
  clientHello?: Uint8Array;
  serverHello?: Uint8Array;
  ephemeralKey?: Uint8Array;
  timer?: Timer;
  keys?: SessionKeys;
  sealer?: RecordCipher;
  opener?: RecordCipher;
  paused: boolean;
  lastReceivedAt: number;
}

const GLOBAL_REMOTE = "*";

/**
 * Mac side of helix-tap/1: authenticates phones, keeps at most one session, encrypts what it is given.
 * It owns no listener: pass it every accepted WebSocket with accept(socket, remoteAddress).
 */
export class AudioTapServer {
  private readonly secret: Uint8Array;
  private readonly now: () => number;
  private readonly random: (bytes: number) => Uint8Array;
  private readonly maxQueuedSamples: number;
  private readonly highWaterBytes: number;
  private readonly handshakeTimeoutMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly maxPending: number;
  private readonly lock: Required<AudioTapLockoutOptions>;

  private readonly pending = new Set<ServerPeer>();
  private readonly locks = new Map<string, LockEntry>();
  private active?: ServerPeer;
  private queue: PendingAudio[] = [];
  private queuedSamples = 0;
  private seq = 0;
  private drainTimer?: Timer;
  private livenessTimer?: Timer;
  private lastStatus?: AudioTapStatus;
  private wasStreaming = false;
  private pingId = 0;
  private rttMs?: number;
  private counters = { framesSent: 0, framesDropped: 0, authFailures: 0 };
  private shut = false;

  constructor(private readonly options: AudioTapServerOptions) {
    if (options.secret.length !== AUDIO_TAP_SECRET_BYTES) throw new TypeError(`pairing secret must be ${AUDIO_TAP_SECRET_BYTES} bytes`);
    this.secret = options.secret.slice();
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? randomBytes;
    this.maxQueuedSamples = Math.max(1, Math.round((options.maxQueuedAudioMs ?? 1000) * AUDIO_TAP_SAMPLE_RATE / 1000));
    this.highWaterBytes = options.highWaterBytes ?? 32 * 1024;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5000;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? 10_000;
    this.maxPending = options.maxPendingHandshakes ?? 4;
    this.lock = { maxFailures: options.lockout?.maxFailures ?? 5, baseMs: options.lockout?.baseMs ?? 30_000, maxMs: options.lockout?.maxMs ?? 15 * 60_000, globalMaxFailures: options.lockout?.globalMaxFailures ?? 20 };
  }

  /** True while an authenticated, unpaused phone is connected: the only time audio may be captured. */
  get streaming(): boolean { return this.active !== undefined && !this.active.paused; }
  get connected(): boolean { return this.active !== undefined; }
  get stats(): AudioTapServerStats {
    return { ...this.counters, queuedFrames: this.queue.length, ...(this.rttMs === undefined ? {} : { rttMs: this.rttMs }) };
  }

  /** Hands a freshly accepted WebSocket to the protocol. `remote` (the peer address) keys the failure back-off. */
  accept(socket: AudioTapSocket, remote = "unknown"): void {
    const peer: ServerPeer = { socket, remote, phase: "hello", paused: false, lastReceivedAt: this.now() };
    try { socket.binaryType = "arraybuffer"; } catch { /* fixed by the implementation */ }
    if (this.shut) return this.reject(peer, REJECT_BUSY, 0, "busy");
    const lockedFor = this.lockedFor(remote);
    if (lockedFor > 0) return this.reject(peer, REJECT_LOCKED, lockedFor, "locked-out");
    if (this.pending.size >= this.maxPending) return this.reject(peer, REJECT_BUSY, 0, "busy");
    this.pending.add(peer);
    this.emit({ type: "connected", remote });
    peer.timer = setTimeout(() => this.reject(peer, REJECT_BUSY, 0, "timeout"), this.handshakeTimeoutMs);
    socket.onmessage = event => {
      if (peer.phase === "closed") return;
      try { this.receive(peer, frameBytes((event as { data?: unknown })?.data)); }
      catch (error) { this.drop(peer, error instanceof TapProtocolError ? error.message : "unexpected error"); }
    };
    socket.onclose = () => this.drop(peer, "connection closed");
    socket.onerror = () => this.drop(peer, "connection error");
  }

  /**
   * Queues one chunk (at most one second) for the phone. Returns false (and discards it) when no phone
   * is streaming. The array is kept until it is sent: hand over a chunk you will not write to again.
   */
  sendAudio(input: AudioTapAudioInput): boolean {
    if (input.pcm.length > AUDIO_TAP_SAMPLE_RATE) throw new RangeError("an audio chunk may hold at most one second");
    if (!this.streaming || input.pcm.length === 0) return false;
    this.queue.push({ seq: this.seq, captureTimeMs: input.captureTimeMs, speaker: input.speaker, pcm: input.pcm });
    this.seq = (this.seq + 1) >>> 0;
    this.queuedSamples += input.pcm.length;
    // Bounded queue: when the link cannot keep up, the oldest audio goes. The newest chunk always stays.
    while (this.queuedSamples > this.maxQueuedSamples && this.queue.length > 1) {
      this.queuedSamples -= this.queue.shift()!.pcm.length;
      this.counters.framesDropped++;
    }
    this.drain();
    return true;
  }

  /** Sends the capture status to the phone now, and again to every phone that authenticates later. */
  sendStatus(status: AudioTapStatus): void {
    this.lastStatus = status;
    if (this.active) this.sendTo(this.active, { type: "status", status });
  }

  /** Ends the session and refuses new ones. */
  close(reason = "shutdown"): void {
    this.shut = true;
    for (const peer of [...this.pending]) this.reject(peer, REJECT_BUSY, 0, "busy");
    if (this.active) { this.sendTo(this.active, { type: "bye", reason }); this.drop(this.active, reason); }
    clearTimeout(this.drainTimer); clearTimeout(this.livenessTimer);
  }

  private emit(event: AudioTapServerEvent): void {
    try { this.options.onEvent?.(event); } catch { /* a logger must not break the session */ }
  }

  private streamingChanged(): void {
    const streaming = this.streaming;
    if (streaming === this.wasStreaming) return;
    this.wasStreaming = streaming;
    if (!streaming) { this.queue = []; this.queuedSamples = 0; }
    try { this.options.onStreamingChange?.(streaming); } catch { /* listener */ }
  }

  // ---- failure back-off ----

  private lockedFor(remote: string): number {
    const now = this.now();
    return Math.max(0, (this.locks.get(remote)?.lockedUntil ?? 0) - now, (this.locks.get(GLOBAL_REMOTE)?.lockedUntil ?? 0) - now);
  }

  private recordFailure(remote: string): void {
    this.counters.authFailures++;
    const now = this.now();
    for (const [key, limit] of [[remote, this.lock.maxFailures], [GLOBAL_REMOTE, this.lock.globalMaxFailures]] as const) {
      const entry = this.locks.get(key) ?? { failures: 0, level: 0, lockedUntil: 0 };
      this.locks.delete(key); this.locks.set(key, entry); // most recent last
      // Old history is forgiven: after a quiet spell as long as the longest window, back-off starts over.
      if (entry.lockedUntil > 0 && now - entry.lockedUntil > this.lock.maxMs) { entry.failures = 0; entry.level = 0; entry.lockedUntil = 0; }
      entry.failures++;
      if (key === remote) this.emit({ type: "auth-failed", remote, failures: entry.failures });
      if (entry.failures >= limit) {
        const retryAfterMs = Math.min(this.lock.maxMs, this.lock.baseMs * 2 ** Math.min(entry.level, 20));
        entry.failures = 0; entry.level++; entry.lockedUntil = now + retryAfterMs;
        this.emit({ type: "locked-out", remote: key, retryAfterMs });
      }
    }
    // The table is bounded: an attacker cycling addresses evicts the oldest entries, and still hits the global limit.
    while (this.locks.size > 256) {
      const oldest = [...this.locks.keys()].find(key => key !== GLOBAL_REMOTE);
      if (oldest === undefined) break;
      this.locks.delete(oldest);
    }
  }

  // ---- handshake ----

  private reject(peer: ServerPeer, code: number, retryAfterMs: number, reason: "locked-out" | "busy" | "version" | "protocol" | "timeout"): void {
    if (peer.phase === "closed") return;
    const seconds = Math.min(0xffff, Math.ceil(retryAfterMs / 1000));
    try { peer.socket.send(new Uint8Array([FRAME_REJECT, code, seconds >> 8, seconds & 0xff])); } catch { /* closing anyway */ }
    this.emit({ type: "refused", remote: peer.remote, reason });
    this.drop(peer, reason);
  }

  private receive(peer: ServerPeer, frame: Uint8Array): void {
    peer.lastReceivedAt = this.now();
    if (peer.phase === "hello") {
      if (frame[0] !== FRAME_HELLO || frame.length !== 6 + HELLO_BYTES || !sameBytes(frame.subarray(1, 5), MAGIC)) return this.reject(peer, REJECT_VERSION, 0, "protocol");
      if (frame[5] !== AUDIO_TAP_VERSION) return this.reject(peer, REJECT_VERSION, 0, "version");
      peer.clientHello = frame.slice(6);
      const ephemeral = ephemeralKeyPair(this.random);
      peer.ephemeralKey = ephemeral.privateKey;
      peer.serverHello = concat(this.random(NONCE_BYTES), ephemeral.publicKey);
      peer.phase = "prove";
      try { peer.socket.send(concat(new Uint8Array([FRAME_CHALLENGE, AUDIO_TAP_VERSION]), peer.serverHello)); } catch { /* the close event follows */ }
      return;
    }
    if (peer.phase === "prove") {
      if (frame[0] !== FRAME_PROVE || frame.length !== 2 + PROOF_BYTES) return this.reject(peer, REJECT_VERSION, 0, "protocol");
      const flags = frame[1]!;
      let shared: Uint8Array;
      try { shared = ephemeralShared(peer.ephemeralKey!, peer.clientHello!.subarray(NONCE_BYTES)); }
      catch { return this.reject(peer, REJECT_VERSION, 0, "protocol"); }
      const keys = deriveSession(this.secret, peer.clientHello!, peer.serverHello!, shared, flags);
      shared.fill(0); peer.ephemeralKey!.fill(0); peer.ephemeralKey = undefined;
      if (!sameBytes(frame.subarray(2), keys.clientProof)) {
        this.recordFailure(peer.remote);
        try { peer.socket.send(new Uint8Array([FRAME_REJECT, REJECT_AUTH, 0, 0])); } catch { /* closing anyway */ }
        return this.drop(peer, "wrong code");
      }
      return this.authenticated(peer, keys, (flags & FLAG_START_PAUSED) !== 0);
    }
    if (peer.phase !== "streaming") return;
    const message = decodeMessage(peer.opener!.open(frame));
    switch (message.type) {
      case "ping": return this.sendTo(peer, { type: "pong", id: message.id, sentAtMs: message.sentAtMs, peerTimeMs: this.now() });
      case "pong": {
        this.rttMs = Math.max(0, this.now() - message.sentAtMs);
        return this.emit({ type: "latency", sessionId: peer.keys!.sessionId, rttMs: this.rttMs });
      }
      case "control": {
        const paused = message.action === "pause";
        if (peer.paused === paused) return;
        peer.paused = paused;
        this.emit({ type: paused ? "paused" : "resumed", sessionId: peer.keys!.sessionId });
        return this.streamingChanged();
      }
      case "bye": return this.drop(peer, `phone said bye (${message.reason.replace(/[^\w -]/g, "").slice(0, 40)})`);
      default: return fail("message type not accepted from the phone");
    }
  }

  private authenticated(peer: ServerPeer, keys: SessionKeys, paused: boolean): void {
    clearTimeout(peer.timer); peer.timer = undefined;
    this.pending.delete(peer);
    this.locks.delete(peer.remote); this.locks.delete(GLOBAL_REMOTE); // the owner is here: start counting afresh
    const previous = this.active;
    if (previous) {
      this.emit({ type: "replaced", remote: previous.remote, sessionId: previous.keys!.sessionId });
      this.sendTo(previous, { type: "bye", reason: "replaced" });
    }
    peer.keys = keys; peer.paused = paused; peer.phase = "streaming";
    peer.sealer = new RecordCipher(keys.serverToClient, DIRECTION_SERVER_TO_CLIENT);
    peer.opener = new RecordCipher(keys.clientToServer, DIRECTION_CLIENT_TO_SERVER);
    this.active = peer; // before the old session is dropped: a replacement that keeps streaming is not a change
    if (previous) this.drop(previous, "replaced by a new session");
    try { peer.socket.send(concat(new Uint8Array([FRAME_ACCEPT]), keys.serverProof)); } catch { /* the close event follows */ }
    this.queue = []; this.queuedSamples = 0; this.rttMs = undefined;
    this.emit({ type: "authenticated", remote: peer.remote, sessionId: keys.sessionId, paused });
    if (this.lastStatus) this.sendTo(peer, { type: "status", status: this.lastStatus });
    this.watchLiveness();
    this.streamingChanged();
  }

  private watchLiveness(): void {
    clearTimeout(this.livenessTimer);
    const peer = this.active;
    if (!peer) return;
    const idle = this.now() - peer.lastReceivedAt;
    if (idle >= this.livenessTimeoutMs) return this.drop(peer, "phone stopped answering");
    this.sendTo(peer, { type: "ping", id: ++this.pingId, sentAtMs: this.now() });
    this.livenessTimer = setTimeout(() => this.watchLiveness(), Math.max(250, Math.min(this.livenessTimeoutMs / 3, this.livenessTimeoutMs - idle)));
  }

  private sendTo(peer: ServerPeer, message: TapMessage): void {
    if (peer.phase !== "streaming" || !peer.sealer) return;
    try { peer.socket.send(peer.sealer.seal(encodeMessage(message))); } catch { /* the close event follows */ }
  }

  /** Sends queued audio while the socket has room; what does not fit waits in the bounded queue. */
  private drain(): void {
    clearTimeout(this.drainTimer); this.drainTimer = undefined;
    const peer = this.active;
    if (!peer || peer.paused) { this.queue = []; this.queuedSamples = 0; return; }
    while (this.queue.length > 0 && (peer.socket.bufferedAmount ?? 0) <= this.highWaterBytes) {
      const next = this.queue.shift()!;
      this.queuedSamples -= next.pcm.length;
      this.sendTo(peer, { type: "audio", ...next });
      this.counters.framesSent++;
    }
    if (this.queue.length > 0) this.drainTimer = setTimeout(() => this.drain(), 10);
  }

  private drop(peer: ServerPeer, reason: string): void {
    if (peer.phase === "closed") return;
    const wasStreaming = peer.phase === "streaming";
    peer.phase = "closed";
    peer.ephemeralKey?.fill(0); peer.ephemeralKey = undefined;
    clearTimeout(peer.timer);
    this.pending.delete(peer);
    detach(peer.socket);
    if (this.active === peer) {
      this.active = undefined;
      clearTimeout(this.livenessTimer); clearTimeout(this.drainTimer);
    }
    if (wasStreaming && peer.keys) this.emit({ type: "disconnected", remote: peer.remote, sessionId: peer.keys.sessionId, reason });
    this.streamingChanged();
  }
}

// ---------------------------------------------------------------------------------------------------
// Mixing and speaker tagging (Mac side, pure)
// ---------------------------------------------------------------------------------------------------

export interface AudioTapMixOptions {
  /** Envelope level (RMS, 16-bit scale) above which a source counts as active. Default 300 (about -41 dBFS). */
  readonly activeRms?: number;
  /** An active source stays active until its envelope falls below this. Default 0.6 x activeRms. */
  readonly inactiveRms?: number;
  /** With both active, one must be this many times louder to own the frame; otherwise "mixed". Default 2.5 (8 dB). */
  readonly dominanceRatio?: number;
  /** Mid-speech, a different tag must persist this long before it replaces the current one. Default 60 ms. */
  readonly holdMs?: number;
  /** Envelope release time constant. Default 150 ms: short gaps between words do not read as silence. */
  readonly releaseMs?: number;
  readonly systemGain?: number; // default 1
  readonly microphoneGain?: number; // default 1
}

/** Carried from chunk to chunk; start from INITIAL_AUDIO_TAP_MIX_STATE. Plain data, never mutated. */
export interface AudioTapMixState {
  readonly speaker: AudioTapSpeaker;
  readonly systemEnvelope: number;
  readonly microphoneEnvelope: number;
  readonly systemActive: boolean;
  readonly microphoneActive: boolean;
  readonly candidate?: AudioTapSpeaker;
  readonly candidateMs: number;
}

export const INITIAL_AUDIO_TAP_MIX_STATE: AudioTapMixState = Object.freeze({
  speaker: "mixed" as const, systemEnvelope: 0, microphoneEnvelope: 0, systemActive: false, microphoneActive: false, candidateMs: 0,
});

export interface AudioTapMixResult {
  /** system + microphone, soft-limited so the sum never wraps or hard-clips. */
  readonly pcm: Int16Array;
  readonly speaker: AudioTapSpeaker;
  readonly state: AudioTapMixState;
  readonly systemRms: number;
  readonly microphoneRms: number;
}

function rms(samples: Int16Array | undefined, gain: number): number {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) { const value = samples[i]! * gain; sum += value * value; }
  return Math.sqrt(sum / samples.length);
}

const LIMIT_KNEE = 24_000, LIMIT_ROOM = 32_767 - LIMIT_KNEE;
/** Identity below the knee, then a smooth curve that approaches full scale without reaching past it. */
function softLimit(value: number): number {
  const magnitude = Math.abs(value);
  if (magnitude <= LIMIT_KNEE) return Math.round(value);
  return Math.round(Math.sign(value) * (LIMIT_KNEE + LIMIT_ROOM * Math.tanh((magnitude - LIMIT_KNEE) / LIMIT_ROOM)));
}

/**
 * Mixes simultaneous 16 kHz mono chunks of system audio (the other party) and the Mac microphone (the
 * wearer) into one chunk and tags who is speaking. Pure: the same inputs and state give the same result.
 *
 * The wearer listens on headphones, so system audio does not leak into the microphone; that is what
 * makes a plain energy comparison reliable. Tagging: the microphone clearly louder -> "wearer"; system
 * audio clearly louder -> "other"; both active and comparable -> "mixed"; silence keeps the previous tag.
 * Either input may be missing (source unavailable) or shorter than the other.
 */
export function mixAudioTapChunk(
  system: Int16Array | undefined,
  microphone: Int16Array | undefined,
  state: AudioTapMixState = INITIAL_AUDIO_TAP_MIX_STATE,
  options: AudioTapMixOptions = {},
): AudioTapMixResult {
  const activeRms = options.activeRms ?? 300, inactiveRms = options.inactiveRms ?? activeRms * 0.6;
  const ratio = options.dominanceRatio ?? 2.5, holdMs = options.holdMs ?? 60, releaseMs = options.releaseMs ?? 150;
  const systemGain = options.systemGain ?? 1, microphoneGain = options.microphoneGain ?? 1;
  const length = Math.max(system?.length ?? 0, microphone?.length ?? 0);
  const pcm = new Int16Array(length);
  for (let i = 0; i < length; i++) pcm[i] = softLimit((system?.[i] ?? 0) * systemGain + (microphone?.[i] ?? 0) * microphoneGain);

  const chunkMs = length * 1000 / AUDIO_TAP_SAMPLE_RATE;
  const systemRms = rms(system, systemGain), microphoneRms = rms(microphone, microphoneGain);
  if (length === 0) return { pcm, speaker: state.speaker, state, systemRms, microphoneRms };
  const release = Math.exp(-chunkMs / Math.max(1, releaseMs));
  const follow = (envelope: number, level: number) => level >= envelope ? level : envelope * release + level * (1 - release);
  const systemEnvelope = follow(state.systemEnvelope, systemRms), microphoneEnvelope = follow(state.microphoneEnvelope, microphoneRms);
  const active = (was: boolean, envelope: number) => envelope >= (was ? inactiveRms : activeRms);
  const systemActive = active(state.systemActive, systemEnvelope), microphoneActive = active(state.microphoneActive, microphoneEnvelope);

  // Who is audible in THIS chunk is decided on its own level, so a click does not linger; the slower
  // envelope only says whether a source is still mid-speech (a gap between words is not silence).
  const systemLoud = systemRms >= (state.systemActive ? inactiveRms : activeRms), microphoneLoud = microphoneRms >= (state.microphoneActive ? inactiveRms : activeRms);
  let target: AudioTapSpeaker | undefined;
  if (systemLoud && microphoneLoud) target = microphoneRms >= systemRms * ratio ? "wearer" : systemRms >= microphoneRms * ratio ? "other" : "mixed";
  else if (microphoneLoud) target = "wearer";
  else if (systemLoud) target = "other";

  let speaker = state.speaker, candidate: AudioTapSpeaker | undefined, candidateMs = 0;
  if (target !== undefined && target !== speaker) {
    const fromSilence = !state.systemActive && !state.microphoneActive;
    const heldMs = (state.candidate === target ? state.candidateMs : 0) + chunkMs;
    if (fromSilence || heldMs >= holdMs) speaker = target; // after silence the new speaker is tagged from the first chunk
    else { candidate = target; candidateMs = heldMs; }
  }
  const next: AudioTapMixState = { speaker, systemEnvelope, microphoneEnvelope, systemActive, microphoneActive, candidateMs, ...(candidate ? { candidate } : {}) };
  return { pcm, speaker, state: next, systemRms, microphoneRms };
}
