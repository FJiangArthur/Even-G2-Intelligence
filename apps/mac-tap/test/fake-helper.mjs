// Stands in for the Swift capture helper in tests: same stdin commands, same stdout framing, synthetic audio.
const frame = (type, payload, timeMs = Date.now()) => {
  const out = Buffer.alloc(16 + payload.length);
  out.write("HT", 0, "latin1"); out[2] = type; out.writeUInt32LE(payload.length, 4); out.writeDoubleLE(timeMs, 8);
  Buffer.from(payload.buffer ?? payload, payload.byteOffset ?? 0, payload.length).copy(out, 16);
  process.stdout.write(out);
};
const event = fields => frame(3, Buffer.from(JSON.stringify(fields)));
const mode = process.argv[2] ?? "ok";
event({ event: "ready", version: "1", screenRecording: mode === "denied" ? "not-granted" : "granted", microphone: "granted" });
let timer, index = 0;
const tone = hz => { const pcm = Buffer.alloc(640); for (let i = 0; i < 320; i++) pcm.writeInt16LE(Math.round(5000 * Math.sin(2 * Math.PI * hz * (index * 320 + i) / 16000)), i * 2); return pcm; };
process.stdin.setEncoding("utf8");
let pending = "";
process.stdin.on("data", text => {
  pending += text;
  for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
    const command = pending.slice(0, at).trim();
    if (command === "start" && !timer) {
      if (mode === "denied") { event({ event: "source", source: "system", state: "unavailable", reason: "permission", message: "Open System Settings > Privacy & Security > Screen & System Audio Recording." }); }
      else event({ event: "source", source: "system", state: "capturing" });
      event({ event: "source", source: "microphone", state: "capturing" });
      timer = setInterval(() => {
        if (mode === "crash" && index === 5) process.exit(3);
        if (mode !== "denied") frame(1, Buffer.alloc(640)); // system audio: silence
        frame(2, tone(440)); // microphone: the wearer
        index++;
      }, 5);
    } else if (command === "stop" && timer) {
      clearInterval(timer); timer = undefined;
      event({ event: "source", source: "system", state: "stopped" }); event({ event: "source", source: "microphone", state: "stopped" });
    } else if (command === "quit") process.exit(0);
  }
});
process.stdin.on("end", () => process.exit(0));
