/**
 * The helper's network face: one WebSocket listener on the fixed port, running the SDK's helix-tap/1
 * server session. Audio is captured only while an authenticated, unpaused phone is connected.
 * Logs carry connection state only: never audio, never the pairing code.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import {
  AUDIO_TAP_PATH, AudioTapServer,
  type AudioTapServerEvent, type AudioTapServerOptions, type AudioTapSocket, type AudioTapStatus,
} from "@helix/conversation-sdk";
import { SourceMonitor, TapAligner, type SourceMonitorOptions } from "./pipeline.js";
import type { TapSource, TapSourceSink } from "./sources.js";

export interface TapServerOptions {
  readonly secret: Uint8Array;
  /** Builds the audio source around the sink the server gives it. */
  readonly source: (sink: TapSourceSink) => TapSource;
  /** 8787 in real use (it is part of the plugin manifest); 0 picks a free port for tests. */
  readonly port: number;
  /** Bind address. Default "0.0.0.0": the phone must be able to reach it. */
  readonly host?: string;
  /**
   * When non-empty, a connection that sends an Origin header must match one of these. This only keeps
   * unrelated web pages from spending the wrong-code budget; authentication never depends on it.
   */
  readonly allowedOrigins?: readonly string[];
  readonly log?: (message: string) => void;
  readonly session?: Partial<Omit<AudioTapServerOptions, "secret" | "onStreamingChange" | "onEvent">>;
  readonly monitor?: SourceMonitorOptions;
}

export interface RunningTapServer {
  readonly port: number;
  readonly session: AudioTapServer;
  close(): Promise<void>;
}

function describe(event: AudioTapServerEvent): string | undefined {
  switch (event.type) {
    case "connected": return undefined; // logged with its Origin by the listener
    case "authenticated": return `phone authenticated from ${event.remote} (session ${event.sessionId}${event.paused ? ", paused" : ""})`;
    case "auth-failed": return `wrong pairing code from ${event.remote} (${event.failures} in a row)`;
    case "locked-out": return `${event.remote === "*" ? "all addresses" : event.remote} locked out for ${Math.round(event.retryAfterMs / 1000)} s after repeated wrong codes`;
    case "refused": return event.reason === "locked-out" ? undefined : `connection from ${event.remote} refused (${event.reason})`;
    case "replaced": return `session ${event.sessionId} replaced by a newer connection`;
    case "paused": return `session ${event.sessionId} paused by the phone`;
    case "resumed": return `session ${event.sessionId} resumed by the phone`;
    case "disconnected": return `phone disconnected (session ${event.sessionId}): ${event.reason}`;
    case "latency": return undefined;
  }
}

export async function startTapServer(options: TapServerOptions): Promise<RunningTapServer> {
  const log = options.log ?? (() => undefined);
  const monitor = new SourceMonitor(options.monitor);
  let lastStatus = "", statusTimer: ReturnType<typeof setInterval> | undefined, statsTimer: ReturnType<typeof setInterval> | undefined;

  const publishStatus = () => {
    const status: AudioTapStatus | undefined = monitor.status(Date.now());
    if (!status) return;
    const key = JSON.stringify(status);
    if (key === lastStatus) return;
    lastStatus = key;
    session.sendStatus(status);
    log(`status: system audio ${status.systemAudio}, microphone ${status.microphone}${status.message ? ` (${status.message})` : ""}`);
  };

  const session = new AudioTapServer({
    ...options.session,
    secret: options.secret,
    onEvent: event => { const line = describe(event); if (line) log(line); },
    onStreamingChange: streaming => {
      clearInterval(statusTimer); clearInterval(statsTimer);
      if (streaming) {
        aligner.reset(); monitor.begin(Date.now()); lastStatus = "";
        log("capture: starting (a phone is listening)");
        source.start();
        statusTimer = setInterval(publishStatus, 500);
        statsTimer = setInterval(() => {
          const stats = session.stats;
          log(`stream: ${stats.framesSent} chunks sent, ${stats.framesDropped} dropped${stats.rttMs === undefined ? "" : `, round trip ${Math.round(stats.rttMs)} ms`}`);
        }, 30_000);
      } else {
        source.stop();
        aligner.reset();
        log("capture: stopped (no phone is listening)");
      }
    },
  });
  const aligner = new TapAligner({ onChunk: chunk => { session.sendAudio(chunk); } });
  const source = options.source({
    audio: (from, pcm, timeMs) => {
      if (!session.streaming) return; // a late chunk after stop is discarded, not queued
      monitor.audio(from, pcm, Date.now());
      aligner.push(from, pcm, timeMs);
    },
    state: (from, state, message) => { monitor.state(from, state, message); if (session.streaming) publishStatus(); },
    log,
  });

  const http: Server = createServer((_request, response) => { response.writeHead(404, { "Content-Type": "text/plain", Connection: "close" }).end("Not found\n"); });
  const allowed = new Set(options.allowedOrigins ?? []);
  const seenOrigins = new Set<string>();
  const sockets = new WebSocketServer({
    server: http,
    perMessageDeflate: false, // already encrypted: incompressible
    maxPayload: 1024, // the phone only ever sends handshake frames and tiny records
    verifyClient: (info: { origin: string; req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
      const path = (info.req.url ?? "").split("?")[0];
      if (path !== AUDIO_TAP_PATH) return done(false, 404, "Not found");
      if (allowed.size > 0 && info.origin && !allowed.has(info.origin)) return done(false, 403, "Origin not allowed");
      done(true);
    },
  });
  sockets.on("connection", (socket, request) => {
    const remote = request.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "unknown";
    const origin = String(request.headers.origin ?? "none").replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
    if (seenOrigins.size < 32 && !seenOrigins.has(origin)) { seenOrigins.add(origin); log(`connection from ${remote} (Origin: ${origin})`); }
    request.socket.setNoDelay(true);
    socket.on("error", () => undefined); // the session sees the close; nothing may become an uncaught exception
    session.accept(socket as unknown as AudioTapSocket, remote);
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port, options.host ?? "0.0.0.0", () => { http.off("error", reject); resolve(); });
  });
  source.prepare?.();

  let closed: Promise<void> | undefined;
  return {
    port: (http.address() as AddressInfo).port,
    session,
    close: () => closed ??= (async () => {
      clearInterval(statusTimer); clearInterval(statsTimer);
      session.close("shutdown");
      source.dispose();
      await new Promise<void>(resolve => setTimeout(resolve, 50)); // let the goodbye leave before the sockets go
      for (const client of sockets.clients) client.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      await new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); });
    })(),
  };
}
