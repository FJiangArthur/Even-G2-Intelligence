import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { expand, extract } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_TAP_DEFAULT_PORT, AUDIO_TAP_PROTOCOL, AudioTapClient, AudioTapServer, INITIAL_AUDIO_TAP_MIX_STATE, SpeakerRoleTally,
  audioTapCandidateUrls, audioTapOrigins, audioTapSpeakerRole, formatAudioTapCode, generateAudioTapSecret, mixAudioTapChunk, parseAudioTapCode,
  type AudioTapClientOptions, type AudioTapClientState, type AudioTapFrame, type AudioTapMixState, type AudioTapServerEvent,
  type AudioTapServerOptions, type AudioTapSocket, type AudioTapSpeaker, type AudioTapStateDetail, type AudioTapStatus,
} from "../src/index.js";

// ---- synthetic audio ----
const tone = (samples: number, amplitude: number, hz = 440) => Int16Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin(2 * Math.PI * hz * i / 16000)));
const silence = (samples: number) => new Int16Array(samples);
const peak = (pcm: Int16Array) => pcm.reduce((max, value) => Math.max(max, Math.abs(value)), 0);

// ---- in-memory network: WebSocket-like pairs with latency and a hook to interfere with frames ----
type Direction = "c2s" | "s2c";
class MemorySocket implements AudioTapSocket {
  binaryType?: string;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  peer?: MemorySocket;
  closed = false;
  readonly sent: Uint8Array[] = [];
  constructor(private readonly link: Link, private readonly direction: Direction) {}
  send(data: Uint8Array): void {
    if (this.closed) throw new Error("socket is closed");
    const frame = data.slice();
    this.sent.push(frame);
    for (const out of this.link.interfere?.(this.direction, frame) ?? [frame]) {
      if (this.link.blackhole) continue;
      setTimeout(() => { if (!this.peer!.closed) this.peer!.onmessage?.({ data: out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) }); }, this.link.latencyMs);
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    setTimeout(() => this.onclose?.({}), 0);
    // Like TCP: what was sent before the close still arrives first.
    setTimeout(() => { if (this.peer && !this.peer.closed && !this.link.blackhole) { this.peer.closed = true; this.peer.onclose?.({}); } }, this.link.latencyMs);
  }
}
class Link {
  latencyMs = 1;
  blackhole = false;
  interfere?: (direction: Direction, frame: Uint8Array) => Uint8Array[];
  readonly client = new MemorySocket(this, "c2s");
  readonly server = new MemorySocket(this, "s2c");
  constructor(readonly url: string) { this.client.peer = this.server; this.server.peer = this.client; }
  /** The network drops the connection: both ends see a close. */
  cut(): void { this.client.close(); }
}
class Network {
  readonly hosts = new Map<string, (socket: AudioTapSocket, link: Link) => void>();
  readonly hanging = new Set<string>();
  readonly links: Link[] = [];
  readonly dialled: string[] = [];
  readonly factory = (url: string): AudioTapSocket => {
    this.dialled.push(url);
    const link = new Link(url), host = this.hosts.get(url);
    if (this.hanging.has(url)) return link.client; // never opens, never fails
    setTimeout(() => {
      if (link.client.closed) return;
      if (!host) { link.client.closed = true; link.client.onerror?.({}); link.client.onclose?.({}); return; }
      this.links.push(link);
      host(link.server, link);
      link.client.onopen?.({});
    }, 1);
    return link.client;
  };
  get last(): Link { return this.links[this.links.length - 1]!; }
}

const MAC = "ws://helix-tap.local:8787/helix-tap/1";
const secret = Uint8Array.from({ length: 16 }, (_, i) => i * 7 + 3);
const otherSecret = Uint8Array.from({ length: 16 }, (_, i) => 250 - i);
const tick = (ms = 20) => vi.advanceTimersByTimeAsync(ms);

interface Rig {
  net: Network; server: AudioTapServer; events: AudioTapServerEvent[]; streaming: boolean[];
  client(overrides?: Partial<AudioTapClientOptions>): ClientRig;
}
interface ClientRig {
  tap: AudioTapClient; frames: AudioTapFrame[]; statuses: AudioTapStatus[];
  states: Array<{ state: AudioTapClientState; detail: AudioTapStateDetail }>; drops: Array<[string, number]>;
  names(): AudioTapClientState[];
}
function rig(serverOptions: Partial<AudioTapServerOptions> = {}, remote = "192.0.2.10"): Rig {
  const net = new Network(), events: AudioTapServerEvent[] = [], streaming: boolean[] = [];
  const server = new AudioTapServer({ secret, onEvent: event => events.push(event), onStreamingChange: on => streaming.push(on), ...serverOptions });
  net.hosts.set(MAC, socket => server.accept(socket, remote));
  return {
    net, server, events, streaming,
    client(overrides = {}) {
      const frames: AudioTapFrame[] = [], statuses: AudioTapStatus[] = [], states: ClientRig["states"] = [], drops: Array<[string, number]> = [];
      const tap = new AudioTapClient({
        code: formatAudioTapCode(secret), urls: [MAC], socketFactory: net.factory,
        onAudio: frame => frames.push(frame), onStatus: status => statuses.push(status),
        onState: (state, detail) => states.push({ state, detail }), onDrop: (reason, count) => drops.push([reason, count]), ...overrides,
      });
      return { tap, frames, statuses, states, drops, names: () => states.map(entry => entry.state) };
    },
  };
}
const send = (server: AudioTapServer, speaker: AudioTapSpeaker = "other", pcm = tone(320, 3000), captureTimeMs = Date.now()) => server.sendAudio({ captureTimeMs, speaker, pcm });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00Z")); });
afterEach(() => { vi.useRealTimers(); });

describe("helix-tap pairing code", () => {
  it("formats 128 bits as six typable groups and parses them back", () => {
    const code = formatAudioTapCode(secret);
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]{5}$/);
    const parsed = parseAudioTapCode(code);
    expect(parsed).toEqual({ ok: true, secret, code });
    for (let i = 0; i < 50; i++) {
      const fresh = generateAudioTapSecret();
      expect(fresh).toHaveLength(16);
      const round = parseAudioTapCode(formatAudioTapCode(fresh));
      expect(round.ok && Array.from(round.secret)).toEqual(Array.from(fresh));
    }
    expect(formatAudioTapCode(generateAudioTapSecret())).not.toBe(formatAudioTapCode(generateAudioTapSecret()));
  });
  it("accepts lower case, spaces, missing dashes and the usual look-alikes", () => {
    const code = formatAudioTapCode(secret);
    const sloppy = `  ${code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l")} `;
    expect(parseAudioTapCode(sloppy)).toEqual({ ok: true, secret, code });
    expect(parseAudioTapCode(code.replace(/-/g, "").replace(/1/g, "I"))).toMatchObject({ ok: true });
  });
  it("catches every single-character typo, wrong lengths and characters outside the alphabet before connecting", () => {
    const symbols = formatAudioTapCode(secret).replace(/-/g, "");
    for (let i = 0; i < symbols.length; i++) {
      const typo = symbols.slice(0, i) + (symbols[i] === "7" ? "8" : "7") + symbols.slice(i + 1);
      expect(parseAudioTapCode(typo)).toMatchObject({ ok: false, reason: "checksum" });
    }
    expect(parseAudioTapCode(symbols.slice(1))).toMatchObject({ ok: false, reason: "length" });
    expect(parseAudioTapCode("")).toMatchObject({ ok: false, reason: "length" });
    expect(parseAudioTapCode("U" + symbols.slice(1))).toMatchObject({ ok: false, reason: "characters" });
    expect(parseAudioTapCode(symbols.slice(0, -1) + "!")).toMatchObject({ ok: false, reason: "characters" });
    expect(() => formatAudioTapCode(new Uint8Array(8))).toThrow(TypeError);
    expect(() => new AudioTapClient({ code: symbols.slice(2), onAudio: () => undefined })).toThrow(TypeError);
    expect(() => new AudioTapServer({ secret: new Uint8Array(4) })).toThrow(TypeError);
  });
  it("lists the fixed origins the plugin manifest must contain", () => {
    expect(AUDIO_TAP_DEFAULT_PORT).toBe(8787);
    const origins = audioTapOrigins();
    expect(origins[0]).toBe("ws://helix-tap.local:8787");
    expect(origins.slice(1)).toEqual(Array.from({ length: 13 }, (_, i) => `ws://172.20.10.${i + 2}:8787`));
    expect(audioTapCandidateUrls()).toEqual(origins.map(origin => `${origin}/helix-tap/1`));
    expect(audioTapCandidateUrls(9000)[0]).toBe("ws://helix-tap.local:9000/helix-tap/1");
  });
});

describe("helix-tap handshake and stream", () => {
  it("authenticates both ways, then delivers encrypted audio with speaker tags and status", async () => {
    const r = rig();
    r.server.sendStatus({ systemAudio: "ok", microphone: "muted", message: "Microphone is muted." });
    const c = r.client();
    expect(c.tap.state).toBe("idle");
    c.tap.start();
    expect(r.server.streaming).toBe(false);
    await tick();
    expect(c.names()).toEqual(["connecting", "authenticating", "streaming"]);
    const streaming = c.states[2]!.detail;
    expect(streaming).toMatchObject({ protocol: AUDIO_TAP_PROTOCOL, url: MAC, attempt: 0, paused: false });
    expect(r.events.find(event => event.type === "authenticated")).toMatchObject({ remote: "192.0.2.10", sessionId: streaming.sessionId, paused: false });
    expect(streaming.sessionId).toMatch(/^[0-9a-f]{8}$/);
    expect(r.streaming).toEqual([true]);
    expect(c.statuses).toEqual([{ systemAudio: "ok", microphone: "muted", message: "Microphone is muted." }]);

    const wearer = tone(320, 5000, 300), other = tone(640, 2000, 900);
    expect(send(r.server, "wearer", wearer, Date.now())).toBe(true);
    send(r.server, "other", other, Date.now());
    send(r.server, "mixed", tone(160, 100), Date.now());
    r.server.sendStatus({ systemAudio: "silent", microphone: "ok" });
    await tick();
    expect(c.frames.map(frame => [frame.seq, frame.speaker, frame.speakerRole, frame.pcm.length, frame.source])).toEqual([
      [0, "wearer", "self", 320, "mac-tap"], [1, "other", "other", 640, "mac-tap"], [2, "mixed", "unknown", 160, "mac-tap"],
    ]);
    expect(Array.from(c.frames[0]!.pcm)).toEqual(Array.from(wearer));
    expect(Array.from(c.frames[1]!.pcm)).toEqual(Array.from(other));
    expect(c.frames[0]!.captureTimeMs).toBeGreaterThan(0);
    expect(c.frames[0]!.ageMs).toBeLessThan(50);
    expect(c.statuses[1]).toEqual({ systemAudio: "silent", microphone: "ok" });
    expect(c.tap.stats).toMatchObject({ framesDelivered: 3, framesDroppedStale: 0, framesMissed: 0, samplesDelivered: 1120 });
    expect(r.server.stats).toMatchObject({ framesSent: 3, framesDropped: 0, authFailures: 0 });

    // The frame roles feed the existing per-turn tally unchanged.
    const tally = new SpeakerRoleTally();
    for (const frame of c.frames) tally.add(frame.speakerRole, frame.pcm.length, true);
    expect(tally.dominant()).toBe("other");
    expect([audioTapSpeakerRole("wearer"), audioTapSpeakerRole("other"), audioTapSpeakerRole("mixed")]).toEqual(["self", "other", "unknown"]);
  });

  it("puts neither the secret, the code nor the audio on the wire", async () => {
    const r = rig(), c = r.client();
    c.tap.start(); await tick();
    const pcm = Int16Array.from({ length: 320 }, (_, i) => 0x1234 + (i % 2)); // a recognisable byte pattern
    send(r.server, "other", pcm); await tick();
    expect(c.frames).toHaveLength(1);
    const link = r.net.last, wire = [...link.client.sent, ...link.server.sent];
    const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    const all = wire.map(hex).join("|");
    expect(all).not.toContain(hex(secret));
    expect(all).not.toContain("34123512"); // S16LE 0x1234, 0x1235
    expect(new TextDecoder().decode(Uint8Array.from(wire.flatMap(frame => Array.from(frame))))).not.toContain(formatAudioTapCode(secret).slice(0, 5));
    // Two sessions never reuse nonces or keys: the same audio encrypts differently.
    const audioRecord = link.server.sent.find(frame => frame[0] === 0x10 && frame.length > 600)!;
    const r2 = rig(), c2 = r2.client();
    c2.tap.start(); await tick(); send(r2.server, "other", pcm); await tick();
    const audioRecord2 = r2.net.last.server.sent.find(frame => frame[0] === 0x10 && frame.length > 600)!;
    expect(hex(audioRecord.subarray(9))).not.toBe(hex(audioRecord2.subarray(9)));
  });

  it("refuses a wrong code: the phone learns nothing, the Mac never streams", async () => {
    const r = rig(), c = r.client({ code: formatAudioTapCode(otherSecret) });
    c.tap.start(); await tick();
    expect(c.names()).toEqual(["connecting", "authenticating", "failed"]);
    expect(c.states[2]!.detail).toMatchObject({ reason: "bad-code" });
    expect(c.states[2]!.detail.message).toMatch(/pairing code/i);
    expect(r.server.streaming).toBe(false);
    expect(r.server.connected).toBe(false);
    expect(r.streaming).toEqual([]);
    expect(send(r.server)).toBe(false);
    expect(r.events.map(event => event.type)).toEqual(["connected", "auth-failed"]);
    // The server sent a challenge (random) and a refusal: nothing derived from the secret.
    expect(r.net.last.server.sent.map(frame => frame[0])).toEqual([0x02, 0x05]);
    expect(r.net.last.server.closed).toBe(true);
    await tick(60_000);
    expect(c.tap.state).toBe("failed"); // terminal: no retry storm against the lockout
    expect(r.net.dialled).toHaveLength(1);
    expect(c.frames).toHaveLength(0);
  });

  it("does not trust a server that cannot prove it knows the code", async () => {
    const net = new Network(), frames: AudioTapFrame[] = [], states: Array<[AudioTapClientState, AudioTapStateDetail]> = [];
    // An impostor at the Mac's address: answers the handshake with made-up values and streams anyway.
    net.hosts.set(MAC, socket => {
      const rogue = socket as MemorySocket;
      rogue.onmessage = event => {
        const frame = new Uint8Array(event.data as ArrayBuffer);
        if (frame[0] === 0x01) rogue.send(Uint8Array.from([0x02, 1, ...new Uint8Array(32).fill(9), ...x25519.getPublicKey(new Uint8Array(32).fill(5))]));
        if (frame[0] === 0x03) { rogue.send(Uint8Array.from([0x04, ...new Uint8Array(32).fill(7)])); rogue.send(Uint8Array.from([0x10, ...new Uint8Array(60)])); }
      };
    });
    const tap = new AudioTapClient({ code: secret, urls: [MAC], socketFactory: net.factory, onAudio: frame => frames.push(frame), onState: (state, detail) => states.push([state, detail]) });
    tap.start(); await tick();
    expect(states.map(([state]) => state)).toEqual(["connecting", "authenticating", "reconnecting"]);
    expect(states[2]![1]).toMatchObject({ reason: "untrusted-server", retryInMs: 500, attempt: 1 });
    expect(frames).toHaveLength(0);
    tap.close();
    expect(tap.state).toBe("closed");
  });

  it("refuses a different protocol version", async () => {
    const r = rig();
    r.net.hosts.set("ws://old/", socket => r.server.accept(socket, "192.0.2.77"));
    const link = new Link("ws://old/");
    r.server.accept(link.server, "192.0.2.77");
    link.client.send(Uint8Array.from([0x01, 0x48, 0x54, 0x41, 0x50, 2, ...new Uint8Array(64)])); // version 2
    const replies: number[][] = [];
    link.client.onmessage = event => replies.push(Array.from(new Uint8Array(event.data as ArrayBuffer)));
    await tick();
    expect(replies).toEqual([[0x05, 3, 0, 0]]);
    expect(link.server.closed).toBe(true);
    expect(r.server.stats.authFailures).toBe(0);
  });
});

describe("helix-tap forward secrecy", () => {
  const utf8 = (text: string) => new TextEncoder().encode(text);
  const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap(part => Array.from(part)));
  /** The key schedule from the module header, written out independently: what an eavesdropper would compute. */
  const serverToClientKey = (pairingSecret: Uint8Array, clientHello: Uint8Array, serverHello: Uint8Array, shared: Uint8Array) => {
    const transcript = cat(utf8("helix-tap/1"), Uint8Array.of(0), clientHello, serverHello);
    return expand(sha256, extract(sha256, cat(pairingSecret, shared), transcript), utf8("helix-tap/1 server->client key"), 32);
  };
  const opens = (key: Uint8Array, record: Uint8Array) => {
    const nonce = new Uint8Array(24); nonce[0] = 2; nonce.set(record.subarray(1, 9), 16);
    try { return xchacha20poly1305(key, nonce, record.subarray(0, 9)).decrypt(record.subarray(9)); } catch { return undefined; }
  };
  /** Runs one session whose client randomness is fixed, and returns what a wiretap would have recorded. */
  async function recordedSession(clientRandom: (bytes: number) => Uint8Array) {
    const r = rig(), drawn: Uint8Array[] = [];
    const c = r.client({ random: bytes => { const out = clientRandom(bytes); drawn.push(out.slice()); return out; } });
    c.tap.start(); await tick();
    expect(c.tap.state).toBe("streaming");
    send(r.server, "other", tone(320, 3000)); await tick();
    expect(c.frames).toHaveLength(1);
    const link = r.net.last;
    const clientHello = link.client.sent[0]!.slice(6), serverHello = link.server.sent[0]!.slice(2);
    const audioRecord = link.server.sent.find(frame => frame[0] === 0x10 && frame.length > 600)!;
    c.tap.close();
    return { clientHello, serverHello, audioRecord, clientPrivate: drawn[0]!, wire: [...link.client.sent, ...link.server.sent] };
  }
  const fixed = (bytes: number) => new Uint8Array(bytes).fill(0x42);

  it("puts an ephemeral public key from each side in the handshake and never the private keys", async () => {
    const session = await recordedSession(fixed);
    expect(session.clientHello).toHaveLength(64);
    expect(session.serverHello).toHaveLength(64);
    expect(Array.from(session.clientHello.subarray(32))).toEqual(Array.from(x25519.getPublicKey(session.clientPrivate)));
    const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    // (the fixed test randomness makes nonce and private key equal bytes; the nonce half of HELLO is public)
    expect(session.wire.slice(1).map(hex).join("|")).not.toContain(hex(session.clientPrivate));
  });

  it("derives different keys for two sessions in which one side repeats its nonce and ephemeral key", async () => {
    const a = await recordedSession(fixed), b = await recordedSession(fixed);
    expect(Array.from(a.clientHello)).toEqual(Array.from(b.clientHello)); // the phone's whole contribution is identical
    expect(Array.from(a.serverHello)).not.toEqual(Array.from(b.serverHello));
    const keyA = serverToClientKey(secret, a.clientHello, a.serverHello, x25519.getSharedSecret(a.clientPrivate, a.serverHello.subarray(32)));
    const keyB = serverToClientKey(secret, b.clientHello, b.serverHello, x25519.getSharedSecret(b.clientPrivate, b.serverHello.subarray(32)));
    expect(Array.from(keyA)).not.toEqual(Array.from(keyB));
    expect(opens(keyA, a.audioRecord)).toBeDefined(); // the independent key schedule matches the implementation
    expect(opens(keyB, b.audioRecord)).toBeDefined();
    expect(opens(keyA, b.audioRecord)).toBeUndefined();
    expect(opens(keyB, a.audioRecord)).toBeUndefined();
  });

  it("does not let a recorded session be decrypted with the pairing secret alone", async () => {
    const session = await recordedSession(bytes => crypto.getRandomValues(new Uint8Array(bytes)));
    const { clientHello, serverHello, audioRecord } = session;
    // With the ephemeral private key (which the phone erased after the handshake) the record opens…
    const shared = x25519.getSharedSecret(session.clientPrivate, serverHello.subarray(32));
    const plain = opens(serverToClientKey(secret, clientHello, serverHello, shared), audioRecord)!;
    expect(plain[0]).toBe(1); // an audio message
    expect(plain).toHaveLength(14 + 640);
    // …with everything a wiretap plus a leaked code gives (secret, both nonces, both public keys), it does not:
    const publicOnly: Uint8Array[] = [
      new Uint8Array(0), new Uint8Array(32), clientHello.subarray(32), serverHello.subarray(32),
      cat(clientHello.subarray(32), serverHello.subarray(32)), sha256(cat(clientHello, serverHello)),
      x25519.getSharedSecret(new Uint8Array(32).fill(1), serverHello.subarray(32)), // some other private key
      x25519.getSharedSecret(new Uint8Array(32).fill(1), clientHello.subarray(32)),
    ];
    for (const guess of publicOnly) expect(opens(serverToClientKey(secret, clientHello, serverHello, guess), audioRecord)).toBeUndefined();
    // and the ephemeral key without the pairing secret is no use either
    expect(opens(serverToClientKey(otherSecret, clientHello, serverHello, shared), audioRecord)).toBeUndefined();
  });

  it("refuses low-order ephemeral keys, which would force an all-zero shared secret, on both sides", async () => {
    const lowOrder = [new Uint8Array(32), Uint8Array.of(1, ...new Uint8Array(31)), Uint8Array.from("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800".match(/../g)!.map(pair => parseInt(pair, 16)))];
    for (const point of lowOrder) {
      // a phone sending one: refused as malformed, not counted as a wrong code, never authenticated
      const r = rig(), link = new Link("ws://low/"), replies: number[][] = [];
      r.server.accept(link.server, "192.0.2.60");
      link.client.onmessage = event => {
        const frame = new Uint8Array(event.data as ArrayBuffer); replies.push(Array.from(frame.subarray(0, 2)));
        if (frame[0] === 0x02) link.client.send(Uint8Array.from([0x03, 0, ...new Uint8Array(32)]));
      };
      link.client.send(Uint8Array.from([0x01, 0x48, 0x54, 0x41, 0x50, 1, ...new Uint8Array(32).fill(3), ...point]));
      await tick();
      expect(replies).toEqual([[0x02, 1], [0x05, 3]]);
      expect(r.server.connected).toBe(false);
      expect(r.server.stats.authFailures).toBe(0);

      // a server sending one: the phone drops it without proving anything
      const net = new Network(), states: Array<[AudioTapClientState, AudioTapStateDetail]> = [];
      let proofs = 0;
      net.hosts.set(MAC, socket => {
        const rogue = socket as MemorySocket;
        rogue.onmessage = event => { const frame = new Uint8Array(event.data as ArrayBuffer); if (frame[0] === 0x01) rogue.send(Uint8Array.from([0x02, 1, ...new Uint8Array(32).fill(9), ...point])); else proofs++; };
      });
      const tap = new AudioTapClient({ code: secret, urls: [MAC], socketFactory: net.factory, onAudio: () => undefined, onState: (state, detail) => states.push([state, detail]) });
      tap.start(); await tick();
      expect(states.at(-1)).toMatchObject(["reconnecting", { reason: "protocol" }]);
      expect(proofs).toBe(0);
      tap.close();
    }
  });
});

describe("helix-tap record protection", () => {
  const interfereOnce = (link: Link, direction: Direction, when: (frame: Uint8Array) => boolean, change: (frame: Uint8Array) => Uint8Array[]) => {
    let done = false;
    link.interfere = (dir, frame) => { if (done || dir !== direction || !when(frame)) return [frame]; done = true; return change(frame); };
  };
  const isAudio = (frame: Uint8Array) => frame[0] === 0x10 && frame.length > 200;

  async function streamingRig() {
    const r = rig(), c = r.client();
    c.tap.start(); await tick();
    expect(c.tap.state).toBe("streaming");
    return { r, c, link: r.net.last };
  }

  it("ends the session on a tampered record, in the ciphertext or the header", async () => {
    for (const position of [40, 3, -1]) {
      const { r, c, link } = await streamingRig();
      interfereOnce(link, "s2c", isAudio, frame => { const bad = frame.slice(); bad[position < 0 ? bad.length - 1 : position]! ^= 0x01; return [bad]; });
      send(r.server); send(r.server); await tick(5);
      expect(c.frames).toHaveLength(0); // the altered frame and everything after it on that session
      const lost = c.states.find(entry => entry.state === "reconnecting")!;
      expect(lost.detail.reason).toBe("protocol");
      expect(link.client.closed).toBe(true);
      await tick(1000);
      expect(c.tap.state).toBe("streaming"); // a fresh session with fresh keys
      send(r.server); await tick();
      expect(c.frames).toHaveLength(1);
      c.tap.close();
    }
  });

  it("ends the session on a replayed record", async () => {
    const { r, c, link } = await streamingRig();
    interfereOnce(link, "s2c", isAudio, frame => [frame, frame]);
    send(r.server); await tick(5);
    expect(c.frames).toHaveLength(1); // the original is fine, the copy is fatal
    expect(c.states.at(-1)).toMatchObject({ state: "reconnecting", detail: { reason: "protocol", message: "replayed record" } });
  });

  it("ends the session on reordered or dropped records", async () => {
    for (const mode of ["reorder", "drop"] as const) {
      const { r, c, link } = await streamingRig();
      let held: Uint8Array | undefined;
      interfereOnce(link, "s2c", isAudio, frame => { held = frame; return []; });
      send(r.server, "wearer"); await tick(2);
      link.interfere = (dir, frame) => (mode === "reorder" && held && dir === "s2c" ? (() => { const first = held!; held = undefined; return [frame, first]; })() : [frame]);
      send(r.server, "other"); await tick(5);
      expect(c.frames).toHaveLength(0);
      expect(c.states.at(-1)).toMatchObject({ state: "reconnecting", detail: { reason: "protocol", message: "record out of order" } });
      c.tap.close();
    }
  });

  it("protects the phone-to-Mac direction the same way, and stops capturing when it fails", async () => {
    const { r, c, link } = await streamingRig();
    expect(r.streaming).toEqual([true]);
    interfereOnce(link, "c2s", frame => frame[0] === 0x10, frame => { const bad = frame.slice(); bad[12]! ^= 0x80; return [bad]; });
    c.tap.pause(); // the control record is altered in transit
    await tick(5);
    expect(r.events.at(-1)).toMatchObject({ type: "disconnected", reason: "record failed authentication" });
    expect(r.streaming).toEqual([true, false]);
    expect(r.server.streaming).toBe(false);
  });

  it("rejects a record replayed from the other direction and plaintext after the handshake", async () => {
    const { r, c, link } = await streamingRig();
    const clientRecord = link.client.sent.find(frame => frame[0] === 0x10)!;
    link.server.send(clientRecord); // reflected back at the phone
    await tick(5);
    expect(c.states.at(-1)).toMatchObject({ state: "reconnecting", detail: { reason: "protocol" } });
    await tick(1000);
    r.net.last.client.send(Uint8Array.from([0x01, 0x48, 0x54, 0x41, 0x50, 1, ...new Uint8Array(32)])); // a HELLO mid-stream
    await tick(5);
    expect(r.events.at(-1)).toMatchObject({ type: "disconnected", reason: "not an encrypted record" });
  });
});

describe("helix-tap failure back-off on the Mac", () => {
  async function attempt(r: Rig, code: Uint8Array) {
    const c = r.client({ code });
    c.tap.start(); await tick();
    return c;
  }

  it("locks a remote out after repeated wrong codes, with doubling windows, and recovers", async () => {
    const r = rig({ lockout: { maxFailures: 3, baseMs: 30_000, maxMs: 100_000 } });
    for (let i = 0; i < 3; i++) expect((await attempt(r, otherSecret)).states.at(-1)!.detail.reason).toBe("bad-code");
    expect(r.events.filter(event => event.type === "locked-out")).toEqual([{ type: "locked-out", remote: "192.0.2.10", retryAfterMs: 30_000 }]);

    // Locked: even the right code is not looked at, and the phone is told when to come back.
    const during = await attempt(r, secret);
    expect(during.states.at(-1)).toMatchObject({ state: "reconnecting", detail: { reason: "locked-out" } });
    expect(during.states.at(-1)!.detail.retryInMs).toBeGreaterThanOrEqual(29_000);
    expect(r.server.connected).toBe(false);
    expect(r.net.last.server.sent.map(frame => frame[0])).toEqual([0x05]); // refused before any handshake
    expect(r.server.stats.authFailures).toBe(3);

    await tick(31_000); // the phone retries on its own once the window has passed
    expect(during.tap.state).toBe("streaming");
    during.tap.close(); await tick();

    // A success clears the remote's record; three more failures lock again from the first window.
    for (let i = 0; i < 3; i++) await attempt(r, otherSecret);
    expect(r.events.filter(event => event.type === "locked-out").at(-1)).toMatchObject({ retryAfterMs: 30_000 });
    await tick(30_500);
    for (let i = 0; i < 3; i++) await attempt(r, otherSecret);
    expect(r.events.filter(event => event.type === "locked-out").at(-1)).toMatchObject({ retryAfterMs: 60_000 });
    await tick(60_500);
    for (let i = 0; i < 3; i++) await attempt(r, otherSecret);
    expect(r.events.filter(event => event.type === "locked-out").at(-1)).toMatchObject({ retryAfterMs: 100_000 }); // capped
    await tick(100_000 + 100_001); // a long quiet spell: the escalation is forgotten
    for (let i = 0; i < 3; i++) await attempt(r, otherSecret);
    expect(r.events.filter(event => event.type === "locked-out").at(-1)).toMatchObject({ retryAfterMs: 30_000 });
  });

  it("keeps separate records per remote but locks everyone when failures pile up across addresses", async () => {
    const net = new Network(), events: AudioTapServerEvent[] = [];
    const server = new AudioTapServer({ secret, onEvent: event => events.push(event), lockout: { maxFailures: 2, globalMaxFailures: 5 } });
    let remote = "192.0.2.1";
    net.hosts.set(MAC, socket => server.accept(socket, remote));
    const dial = async (code: Uint8Array) => {
      const states: Array<[AudioTapClientState, AudioTapStateDetail]> = [];
      const tap = new AudioTapClient({ code, urls: [MAC], socketFactory: net.factory, onAudio: () => undefined, onState: (state, detail) => states.push([state, detail]) });
      tap.start(); await tick();
      const last = states.at(-1)!; tap.close(); await tick();
      return last;
    };
    await dial(otherSecret); await dial(otherSecret);
    expect((await dial(secret))[1].reason).toBe("locked-out"); // 192.0.2.1 is locked
    remote = "192.0.2.2";
    expect((await dial(secret))[0]).toBe("streaming"); // another address is not
    for (const address of ["192.0.2.3", "192.0.2.4", "192.0.2.5", "192.0.2.6", "192.0.2.7"]) { remote = address; await dial(otherSecret); }
    expect(events.filter(event => event.type === "locked-out").at(-1)).toMatchObject({ remote: "*" });
    remote = "192.0.2.9";
    expect((await dial(secret))[1].reason).toBe("locked-out"); // an address never seen before
    await tick(31_000);
    expect((await dial(secret))[0]).toBe("streaming");
    // The owner got in: the count across addresses starts again from zero, at the first window.
    for (const address of ["192.0.2.11", "192.0.2.12", "192.0.2.13", "192.0.2.14"]) { remote = address; await dial(otherSecret); }
    remote = "192.0.2.15";
    expect((await dial(secret))[0]).toBe("streaming");
  });

  it("limits unauthenticated connections and times out a silent handshake", async () => {
    const r = rig({ maxPendingHandshakes: 2, handshakeTimeoutMs: 1000 });
    const links = [new Link("a"), new Link("b"), new Link("c")];
    const replies: number[][] = [];
    for (const link of links) { link.client.onmessage = event => replies.push(Array.from(new Uint8Array(event.data as ArrayBuffer))); r.server.accept(link.server, "192.0.2.50"); }
    await tick(5);
    expect(replies).toEqual([[0x05, 4, 0, 0]]); // the third is told "busy"
    expect(links.map(link => link.server.closed)).toEqual([false, false, true]);
    await tick(1100);
    expect(links.map(link => link.server.closed)).toEqual([true, true, true]);
    expect(r.server.stats.authFailures).toBe(0);
  });
});

describe("helix-tap client: freshness, liveness and reconnection", () => {
  it("drops audio that arrives too old instead of delivering a backlog late", async () => {
    const r = rig(), c = r.client({ maxAudioAgeMs: 1000 });
    c.tap.start(); await tick(50);
    send(r.server); await tick(50);
    expect(c.frames).toHaveLength(1);
    // The link stalls: three frames sit in the network for 2.5 s, then arrive together with a fresh one.
    r.net.last.latencyMs = 2500;
    send(r.server, "wearer"); send(r.server, "wearer"); send(r.server, "wearer");
    await tick(2400);
    r.net.last.latencyMs = 100;
    send(r.server, "other");
    await tick(200);
    expect(c.frames.map(frame => frame.speaker)).toEqual(["other", "other"]);
    expect(c.frames[1]!.ageMs).toBeGreaterThanOrEqual(90);
    expect(c.frames[1]!.ageMs).toBeLessThan(400);
    expect(c.tap.stats).toMatchObject({ framesDelivered: 2, framesDroppedStale: 3, framesMissed: 0 });
    expect(c.drops).toEqual([["stale", 1], ["stale", 1], ["stale", 1]]);
  });

  it("measures latency and corrects for a Mac clock that disagrees with the phone clock", async () => {
    const skew = 3_600_000; // the Mac is an hour ahead
    const r = rig({ now: () => Date.now() + skew });
    const latencies: number[] = [];
    const c = r.client({ maxAudioAgeMs: 1000, onLatency: rtt => latencies.push(rtt) });
    c.tap.start(); await tick(10);
    r.net.last.latencyMs = 30;
    await tick(2100); // one ping at 30 ms each way
    expect(latencies.at(-1)).toBe(60);
    expect(c.tap.stats.rttMs).toBe(60);
    expect(Math.abs(c.tap.stats.clockOffsetMs! - skew)).toBeLessThan(40);
    send(r.server, "other", tone(320, 1000), Date.now() + skew); // captured just now, by the Mac clock
    send(r.server, "wearer", tone(320, 1000), Date.now() + skew - 2000); // captured 2 s ago
    await tick(100);
    expect(c.frames.map(frame => frame.speaker)).toEqual(["other"]);
    expect(c.frames[0]!.ageMs).toBeGreaterThanOrEqual(25);
    expect(c.frames[0]!.ageMs).toBeLessThan(80);
    expect(c.tap.stats.framesDroppedStale).toBe(1);
    await tick(4000); // the Mac measures the same link with its own pings
    expect(r.events.some(event => event.type === "latency")).toBe(true);
    expect(r.server.stats.rttMs).toBe(60);
  });

  it("reconnects with a fresh session after the connection drops", async () => {
    const r = rig(), c = r.client();
    c.tap.start(); await tick();
    const first = c.states.at(-1)!.detail.sessionId;
    r.net.last.cut(); await tick(5);
    expect(c.states.at(-1)).toMatchObject({ state: "reconnecting", detail: { reason: "connection-lost", retryInMs: 500 } });
    expect(r.streaming).toEqual([true, false]); // the Mac stopped capturing at once
    expect(send(r.server)).toBe(false);
    await tick(600);
    expect(c.tap.state).toBe("streaming");
    expect(c.states.at(-1)!.detail.sessionId).not.toBe(first);
    expect(r.streaming).toEqual([true, false, true]);
    send(r.server); await tick();
    expect(c.frames).toHaveLength(1);
    expect(c.frames[0]!.seq).toBeGreaterThanOrEqual(0);
    expect(c.tap.stats.reconnects).toBe(1);
  });

  it("backs off while the Mac is away, comes back when it returns, and can give up", async () => {
    const r = rig(), c = r.client({ reconnectBaseMs: 500, reconnectMaxMs: 4000 });
    const host = r.net.hosts.get(MAC)!;
    r.net.hosts.delete(MAC);
    c.tap.start(); await tick(60_000);
    const waits = c.states.filter(entry => entry.state === "reconnecting").map(entry => entry.detail.retryInMs);
    expect(waits.slice(0, 6)).toEqual([500, 1000, 2000, 4000, 4000, 4000]);
    expect(c.states.filter(entry => entry.state === "reconnecting")[0]!.detail).toMatchObject({ reason: "unreachable", attempt: 1 });
    r.net.hosts.set(MAC, host);
    await tick(4100);
    expect(c.tap.state).toBe("streaming");
    c.tap.close();

    const quitter = r.client({ urls: ["ws://nowhere:8787/helix-tap/1"], maxReconnectRounds: 2 });
    quitter.tap.start(); await tick(10_000);
    expect(quitter.states.at(-1)).toMatchObject({ state: "failed", detail: { reason: "gave-up" } });
    const dialled = r.net.dialled.length;
    await tick(60_000);
    expect(r.net.dialled).toHaveLength(dialled); // really stopped
    r.net.hosts.set("ws://nowhere:8787/helix-tap/1", host);
    quitter.tap.start(); await tick(); // start() again after "failed"
    expect(quitter.tap.state).toBe("streaming");
  });

  it("detects a silent link on both ends: the phone reconnects, the Mac stops capturing", async () => {
    const r = rig({ livenessTimeoutMs: 6000 }), c = r.client({ livenessTimeoutMs: 5000, pingIntervalMs: 1000 });
    c.tap.start(); await tick(3000);
    expect(c.tap.state).toBe("streaming");
    const dead = r.net.last;
    dead.blackhole = true; // packets vanish, nobody is told
    await tick(5900);
    expect(c.states.some(entry => entry.state === "reconnecting" && entry.detail.reason === "timeout")).toBe(true);
    expect(c.tap.state).toBe("streaming"); // on a new connection
    expect(r.net.last).not.toBe(dead);
    expect(dead.server.closed).toBe(true); // replaced by the new session
    expect(r.server.streaming).toBe(true);

    // The phone disappears for good: the Mac notices on its own.
    r.net.last.blackhole = true;
    r.net.hosts.delete(MAC);
    await tick(7000);
    expect(r.server.streaming).toBe(false);
    expect(r.events.at(-1)).toMatchObject({ type: "disconnected", reason: "phone stopped answering" });
    expect(r.streaming.at(-1)).toBe(false);
  });

  it("tries candidate URLs in order and remembers the one that worked", async () => {
    const r = rig();
    const dead = "ws://172.20.10.2:8787/helix-tap/1", hang = "ws://172.20.10.3:8787/helix-tap/1", wrong = "ws://172.20.10.4:8787/helix-tap/1";
    r.net.hanging.add(hang);
    r.net.hosts.set(wrong, socket => { (socket as MemorySocket).onmessage = () => (socket as MemorySocket).send(Uint8Array.from([0x48, 0x54, 0x54, 0x50])); }); // some other service on that port
    const c = r.client({ urls: [dead, hang, wrong, MAC], connectTimeoutMs: 800 });
    c.tap.start(); await tick(900);
    expect(c.states.map(entry => `${entry.state} ${entry.detail.url ?? ""}`)).toEqual([
      `connecting ${dead}`, `connecting ${hang}`, `connecting ${wrong}`, `authenticating ${wrong}`, `connecting ${MAC}`, `authenticating ${MAC}`, `streaming ${MAC}`,
    ]);
    r.net.last.cut(); await tick(600);
    expect(c.tap.state).toBe("streaming");
    expect(r.net.dialled).toEqual([dead, hang, wrong, MAC, MAC]); // the known-good address first
    expect(c.tap.endpoint).toBe(MAC);
    // A relaunch that was told the address goes straight to it; an address outside the list is ignored.
    const dialled = r.net.dialled.length;
    const relaunched = r.client({ urls: [dead, hang, wrong, MAC], preferredUrl: MAC });
    expect(relaunched.tap.endpoint).toBe(MAC);
    relaunched.tap.start(); await tick();
    expect(relaunched.tap.state).toBe("streaming");
    expect(r.net.dialled.slice(dialled)).toEqual([MAC]);
    expect(r.client({ preferredUrl: "ws://elsewhere.example:8787/" }).tap.endpoint).toBeUndefined();
  });

  it("prefers the Mac that accepts the code over one that refuses it", async () => {
    const r = rig(), stranger = new AudioTapServer({ secret: otherSecret });
    r.net.hosts.set("ws://172.20.10.2:8787/helix-tap/1", socket => stranger.accept(socket, "192.0.2.99"));
    const c = r.client({ urls: ["ws://172.20.10.2:8787/helix-tap/1", MAC] });
    c.tap.start(); await tick();
    expect(c.tap.state).toBe("streaming");
    expect(c.states.at(-1)!.detail.url).toBe(MAC);
  });

  it("stops everything on close(), including a pending reconnect", async () => {
    const r = rig(), c = r.client();
    c.tap.start(); await tick();
    c.tap.close(); await tick();
    expect(c.names().at(-1)).toBe("closed");
    expect(r.events.at(-1)).toMatchObject({ type: "disconnected" });
    expect(r.streaming).toEqual([true, false]);
    const dialled = r.net.dialled.length;
    c.tap.start(); c.tap.resume(); c.tap.pause(); await tick(30_000);
    expect(r.net.dialled).toHaveLength(dialled);

    const away = r.client({ urls: ["ws://nowhere:8787/x"] });
    away.tap.start(); await tick(100);
    expect(away.tap.state).toBe("reconnecting");
    away.tap.close(); await tick(30_000);
    expect(away.names().at(-1)).toBe("closed");
    expect(r.net.dialled.filter(url => url.includes("nowhere"))).toHaveLength(1);
  });
});

describe("helix-tap server session", () => {
  it("captures only while an authenticated phone is connected and not paused", async () => {
    const r = rig(), c = r.client({ startPaused: true });
    expect(send(r.server)).toBe(false);
    c.tap.start(); await tick();
    expect(c.states.at(-1)).toMatchObject({ state: "streaming", detail: { paused: true } });
    expect(r.server.connected).toBe(true);
    expect(r.server.streaming).toBe(false);
    expect(r.streaming).toEqual([]); // never started
    expect(send(r.server)).toBe(false);

    c.tap.resume(); await tick();
    expect(r.streaming).toEqual([true]);
    expect(send(r.server)).toBe(true); await tick();
    expect(c.frames).toHaveLength(1);

    c.tap.pause();
    send(r.server, "wearer"); // already in flight when the pause lands: not delivered
    await tick();
    expect(r.streaming).toEqual([true, false]);
    expect(send(r.server)).toBe(false);
    expect(c.frames).toHaveLength(1);
    expect(c.tap.paused).toBe(true);
    expect(r.events.filter(event => event.type === "paused" || event.type === "resumed").map(event => event.type)).toEqual(["resumed", "paused"]);

    // The pause survives a reconnect: it is bound into the next handshake.
    r.net.last.cut(); await tick(700);
    expect(c.tap.state).toBe("streaming");
    expect(r.server.streaming).toBe(false);
    expect(r.events.filter(event => event.type === "authenticated").at(-1)).toMatchObject({ paused: true });
    c.tap.resume(); await tick();
    expect(r.server.streaming).toBe(true);
  });

  it("lets a newly authenticated phone replace the current one without interrupting capture", async () => {
    const r = rig(), first = r.client(), second = r.client();
    first.tap.start(); await tick();
    r.server.sendStatus({ systemAudio: "ok", microphone: "ok" });
    second.tap.start(); await tick();
    expect(second.tap.state).toBe("streaming");
    expect(first.states.at(-1)).toMatchObject({ state: "failed", detail: { reason: "replaced" } });
    expect(r.streaming).toEqual([true]); // no stop / start flap
    expect(r.events.filter(event => event.type === "replaced")).toHaveLength(1);
    expect(second.statuses).toEqual([{ systemAudio: "ok", microphone: "ok" }]);
    send(r.server); await tick();
    expect(second.frames).toHaveLength(1);
    expect(first.frames).toHaveLength(0);
    await tick(30_000);
    expect(first.tap.state).toBe("failed"); // it does not fight to get the session back
    expect(second.tap.state).toBe("streaming");

    // A wrong code never displaces the session.
    const intruder = r.client({ code: otherSecret });
    intruder.tap.start(); await tick();
    expect(second.tap.state).toBe("streaming");
    expect(r.server.streaming).toBe(true);
  });

  it("bounds its send queue: under back-pressure the oldest audio is dropped, the newest kept", async () => {
    const r = rig({ maxQueuedAudioMs: 200, highWaterBytes: 1000 }), c = r.client();
    c.tap.start(); await tick();
    const socket = r.net.last.server;
    socket.bufferedAmount = 50_000; // the link is not draining
    for (let i = 0; i < 100; i++) send(r.server, "other", tone(320, 1000 + i)); // 2 s of audio into a 200 ms queue
    await tick(100);
    expect(c.frames).toHaveLength(0);
    expect(r.server.stats).toMatchObject({ queuedFrames: 10, framesDropped: 90, framesSent: 0 });
    socket.bufferedAmount = 0; // the link recovers
    await tick(50);
    expect(c.frames.map(frame => frame.seq)).toEqual([90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
    expect(r.server.stats).toMatchObject({ queuedFrames: 0, framesDropped: 90, framesSent: 10 });
    send(r.server); await tick();
    expect(c.frames.at(-1)!.seq).toBe(100);
    expect(c.tap.stats.framesMissed).toBe(0); // the first frame of a session has no predecessor to compare with

    socket.bufferedAmount = 50_000;
    for (let i = 0; i < 15; i++) send(r.server);
    socket.bufferedAmount = 0; await tick(50);
    expect(c.tap.stats.framesMissed).toBe(5);
    expect(c.drops).toEqual([["missed", 5]]);

    const huge = tone(16000, 500); // one chunk larger than the whole queue still goes out: never an empty stream
    send(r.server, "other", huge); await tick();
    expect(c.frames.at(-1)!.pcm.length).toBe(16000);
    expect(() => send(r.server, "other", tone(16001, 500))).toThrow(RangeError);
  });

  it("refuses everything after close() and says goodbye to the phone", async () => {
    const r = rig(), c = r.client({ maxReconnectRounds: 1 });
    c.tap.start(); await tick();
    r.server.close(); await tick(5);
    expect(c.states.at(-1)).toMatchObject({ state: "reconnecting", detail: { reason: "server-closed" } });
    expect(r.streaming).toEqual([true, false]);
    await tick(5000);
    expect(c.tap.state).toBe("failed");
    expect(r.server.connected).toBe(false);
  });
});

describe("helix-tap mixing and speaker tagging", () => {
  const CHUNK = 320; // 20 ms
  function run(steps: Array<[system: Int16Array | undefined, microphone: Int16Array | undefined]>, state: AudioTapMixState = INITIAL_AUDIO_TAP_MIX_STATE) {
    const tags: AudioTapSpeaker[] = [];
    for (const [system, microphone] of steps) { const result = mixAudioTapChunk(system, microphone, state); state = result.state; tags.push(result.speaker); }
    return { tags, state };
  }
  const repeat = <T,>(count: number, value: T): T[] => Array.from({ length: count }, () => value);

  it("sums the two sources sample by sample and never clips or wraps", () => {
    const system = Int16Array.from([100, -200, 3000, 0]), microphone = Int16Array.from([50, 50, -1000, 7]);
    expect(Array.from(mixAudioTapChunk(system, microphone).pcm)).toEqual([150, -150, 2000, 7]);
    const loud = mixAudioTapChunk(new Int16Array(4).fill(30000), new Int16Array(4).fill(30000)).pcm;
    expect(peak(loud)).toBeLessThanOrEqual(32767);
    expect(loud[0]).toBeGreaterThan(30000);
    expect(mixAudioTapChunk(new Int16Array(2).fill(-32768), new Int16Array(2).fill(-32768)).pcm[0]).toBeGreaterThanOrEqual(-32767);
    // Monotonic through the knee: louder input is never quieter output.
    let previous = -Infinity;
    for (let level = 0; level <= 32767; level += 257) {
      const out = mixAudioTapChunk(Int16Array.from([level]), Int16Array.from([level])).pcm[0]!;
      expect(out).toBeGreaterThanOrEqual(previous); previous = out;
    }
    expect(Array.from(mixAudioTapChunk(Int16Array.from([1, 2, 3]), Int16Array.from([10])).pcm)).toEqual([11, 2, 3]);
    expect(Array.from(mixAudioTapChunk(undefined, Int16Array.from([5, 6])).pcm)).toEqual([5, 6]);
    expect(Array.from(mixAudioTapChunk(Int16Array.from([5, 6]), undefined).pcm)).toEqual([5, 6]);
    const empty = mixAudioTapChunk(undefined, undefined);
    expect(empty.pcm).toHaveLength(0);
    expect(empty.state).toBe(INITIAL_AUDIO_TAP_MIX_STATE);
    expect(Array.from(mixAudioTapChunk(Int16Array.from([1000]), Int16Array.from([1000]), undefined, { systemGain: 0.5, microphoneGain: 2 }).pcm)).toEqual([2500]);
  });

  it("tags the wearer, the other party, both, and keeps the last tag through silence", () => {
    const speech = tone(CHUNK, 4000), quiet = tone(CHUNK, 40), none = silence(CHUNK);
    expect(run([[none, none]]).tags).toEqual(["mixed"]); // nothing heard yet
    expect(run(repeat(5, [quiet, speech])).tags).toEqual(repeat(5, "wearer"));
    expect(run(repeat(5, [speech, quiet])).tags).toEqual(repeat(5, "other"));
    expect(run(repeat(5, [speech, tone(CHUNK, 3000, 700)])).tags).toEqual(repeat(5, "mixed"));
    expect(run(repeat(3, [undefined, speech])).tags).toEqual(repeat(3, "wearer")); // system audio unavailable
    const turnTaking = run([...repeat(10, [none, speech] as [Int16Array, Int16Array]), ...repeat(50, [none, none] as [Int16Array, Int16Array]), ...repeat(10, [speech, none] as [Int16Array, Int16Array]), ...repeat(50, [quiet, quiet] as [Int16Array, Int16Array])]);
    expect(turnTaking.tags.slice(0, 60)).toEqual(repeat(60, "wearer")); // speech, then a second of silence
    expect(turnTaking.tags.slice(60)).toEqual(repeat(60, "other")); // new speaker tagged from the first chunk after silence
    expect(turnTaking.state.systemActive).toBe(false);
  });

  it("uses hysteresis: a blip does not flip the tag, a sustained change does", () => {
    const speech = tone(CHUNK, 4000), none = silence(CHUNK), loudOther = tone(CHUNK, 16000, 700);
    const wearer = repeat(10, [none, speech] as [Int16Array, Int16Array]);
    // 20 ms of loud system audio (a notification click) while the wearer talks
    expect(run([...wearer, [loudOther, speech], ...wearer.slice(0, 5)]).tags.slice(10)).toEqual(repeat(6, "wearer"));
    // the other party really starts talking over the wearer and keeps going
    const takeover = run([...wearer, ...repeat(8, [loudOther, speech] as [Int16Array, Int16Array])]).tags.slice(10);
    expect(takeover.slice(0, 2)).toEqual(["wearer", "wearer"]);
    expect(takeover.slice(3)).toEqual(repeat(5, "other"));
    // comparable levels settle on "mixed", and the tag returns once one side stops
    const overlap = run([...wearer, ...repeat(8, [speech, speech] as [Int16Array, Int16Array]), ...repeat(30, [none, speech] as [Int16Array, Int16Array])]).tags;
    expect(overlap.slice(13, 18)).toEqual(repeat(5, "mixed"));
    expect(overlap.at(-1)).toBe("wearer");
    // activity itself has hysteresis: a level between the two thresholds keeps an active source active
    const fading = run([...repeat(5, [none, speech] as [Int16Array, Int16Array]), ...repeat(30, [none, tone(CHUNK, 330)] as [Int16Array, Int16Array])]);
    expect(fading.state.microphoneActive).toBe(true); // rms 233: below "on" (300), above "off" (180)
    expect(run(repeat(30, [none, tone(CHUNK, 330)] as [Int16Array, Int16Array])).state.microphoneActive).toBe(false);
  });

  it("is pure: equal inputs give equal outputs and the state is not mutated", () => {
    const system = tone(CHUNK, 2000), microphone = tone(CHUNK, 9000, 300);
    const frozen = Object.freeze({ ...INITIAL_AUDIO_TAP_MIX_STATE });
    const a = mixAudioTapChunk(system, microphone, frozen), b = mixAudioTapChunk(system, microphone, frozen);
    expect(a.state).toEqual(b.state);
    expect(Array.from(a.pcm)).toEqual(Array.from(b.pcm));
    expect(a.speaker).toBe("wearer");
    expect(a.microphoneRms).toBeGreaterThan(a.systemRms * 4);
    expect(Array.from(system)).toEqual(Array.from(tone(CHUNK, 2000)));
  });
});
