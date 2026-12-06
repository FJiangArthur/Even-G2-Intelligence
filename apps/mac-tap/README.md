# Helix Tap (Mac helper)

When you take a call on your Mac with headphones, the glasses microphone hears neither side. Helix Tap
runs on the Mac, captures

- the **system audio output** (the other party), and
- the **Mac microphone** (you),

and streams both, encrypted, over the local network to the Helix plugin on your phone. The plugin feeds
that audio into its normal transcription pipeline in place of the glasses microphone. Each 20 ms chunk is
tagged with who is audible (`wearer`, `other`, `mixed`), so the transcript knows who said what.

> **Status.** The protocol, the server and the capture pipeline are covered by automated tests, and
> system-audio capture was run on one Mac. **Nothing here has been tested with a phone, the Even
> Realities app or the glasses**. The plugin side (Setup → Audio source → Mac audio tap) is wired up and
> tested against this server in memory only; see `docs/AUDIO_TAP.md`. See
> [What is verified](#what-is-verified).

## Requirements

- macOS 14 or later, with the Xcode command line tools (`xcode-select --install`) to build the capture helper.
- Node.js 22 or later, and `npm install` run once in the repository root.
- The phone and the Mac on the same network (see [Connecting](#connecting)).

## Start

From the repository root:

```sh
npm run tap
# the same as: npm run start -w @helix/mac-tap
```

The first run builds the Swift capture helper (about half a minute) and prints something like:

```text
Helix Tap  (helix-tap/1)

  Pairing code   XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
                 New code. Type it into the Helix plugin on your phone. Stored in ~/Library/Application Support/helix-tap/pairing-code
  Audio          live capture (system audio + microphone)
  Reachable at
    ws://helix-tap.local:8787    when the phone is on the same network
    ws://192.168.1.20:8787    en0
  Nothing is captured until the phone connects with the code. Ctrl-C to quit.
```

Leave it running during the call. It captures **only while a phone that knows the code is connected and
not paused**; the moment the phone disconnects, pauses or stops answering, capture stops.

Options (after `--`, for example `npm run tap -- --tone`):

| Option | Meaning |
| --- | --- |
| `--new-code` | Replace the stored pairing code. Phones paired with the old code stop working. |
| `--tone` | Stream a generated test pattern instead of capturing. Needs no permission. |
| `--source <file.wav>` | Stream a 16-bit WAV file instead of capturing. Stereo: left = other party, right = you. Mono: other party. |
| `--app <bundle id>` | Capture only one application's audio (for example `us.zoom.xos`) instead of everything the Mac plays. |
| `--no-microphone` / `--no-system` | Capture only one of the two sources. |
| `--allow-origin <origin>` | Only accept browser connections whose `Origin` header matches (repeatable). |
| `--no-mdns` | Do not advertise `helix-tap.local`. |
| `--port <n>`, `--host <address>`, `--state-dir <path>` | For testing. The plugin only ever connects to port 8787. |

## Permissions

macOS asks the first time a phone connects (not at start-up: nothing is captured before that). The
permissions belong to **the app you launched the helper from**: Terminal, iTerm, your editor's terminal.

| What | Where to allow it |
| --- | --- |
| System audio (the other party) | System Settings > Privacy & Security > **Screen & System Audio Recording** |
| Microphone (you) | System Settings > Privacy & Security > **Microphone** |

After changing either, quit and reopen the terminal app, then start the helper again. If a permission
is missing the helper keeps running with the source it does have, and the phone is told which one is
unavailable and which pane to open.

Why "Screen & System Audio Recording": the helper uses ScreenCaptureKit for system audio, because it
keeps working when the output device changes mid-call (headphones connecting or disconnecting) and it
reports a refusal clearly. It asks for a 2 x 2 pixel video stream it never reads, because the API cannot
capture audio alone; no screen content is used, stored or sent. macOS shows its recording indicator
while a phone is listening, and may periodically ask you to confirm the permission.

## Pairing

1. Start the helper and read the pairing code.
2. Type the code into the Helix plugin on your phone. The code has a built-in checksum, so a typo is
   reported on the phone before anything connects. Case, spaces and dashes do not matter; `O`/`0` and
   `I`/`L`/`1` are interchangeable.
3. The code stays the same until you run `--new-code`. It is stored in
   `~/Library/Application Support/helix-tap/pairing-code`, readable only by your user.

One phone at a time: a second phone that connects with the code takes over from the first.

## Connecting

The plugin runs inside the Even Realities app, which only lets it open connections to addresses listed
in advance. So the phone can reach the Mac in exactly these ways:

1. **Same Wi-Fi.** The helper advertises the name `helix-tap.local` for the Mac's address. Nothing to
   configure. This needs a network that lets devices see each other (many guest and corporate networks
   do not) and that passes mDNS/Bonjour.
2. **Mac joined to the iPhone's Personal Hotspot over Wi-Fi.** The Mac gets an address between
   `172.20.10.2` and `172.20.10.14`, which the plugin tries directly. Use this when there is no shared
   Wi-Fi.
3. **Mac joined to the iPhone's Personal Hotspot over a USB cable.** Same addresses as option 2, with
   a steadier link. Turn on Personal Hotspot on the phone and plug it in; the Mac may ask to trust it.

**Bluetooth is not an option**: the Even Realities app gives plugins no Bluetooth access, so the audio
cannot travel from the Mac to the phone that way.

Android hotspots use other address ranges that are not in the plugin's list; with an Android phone only
option 1 works.

If the Mac is on a VPN, the helper advertises its ordinary network address, not the tunnel's. Some VPNs
block local-network traffic altogether; in that case use the hotspot options or pause the VPN.

## Security model

There is no TLS on a local `ws://` connection (no certificate can be issued for `helix-tap.local`), so
the protection is in the protocol itself, `helix-tap/1`, implemented in
[`packages/conversation-sdk/src/audio-tap.ts`](../../packages/conversation-sdk/src/audio-tap.ts) with the
audited `@noble/hashes`, `@noble/ciphers` and `@noble/curves` libraries.

In plain words:

- **The code is the key.** It carries 128 random bits. It is never sent over the network. Anyone who
  has the code and can reach the Mac on the network can listen while the helper is running; treat it
  like a password and use `--new-code` if it may have leaked.
- **Both sides prove they know the code** before any audio moves. A phone with the wrong code is
  refused and learns nothing. A computer pretending to be your Mac cannot make the phone accept it.
- **Every connection gets its own throwaway keys.** Besides the code, each side contributes a one-time
  key pair (X25519) that exists only for that connection and is erased once the connection is set up.
  The encryption keys need both the code and that one-time exchange. This is forward secrecy: if the
  code leaks next month, traffic recorded today still cannot be decrypted.
- **Everything after that is encrypted and authenticated** (XChaCha20-Poly1305) with keys that are
  different in each direction. Someone on the same Wi-Fi sees only
  that encrypted traffic exists and how much. Altering, replaying, reordering or dropping a message is
  detected and ends the connection.
- **Guessing is throttled.** After 5 wrong codes from one address the helper refuses that address for
  30 seconds, doubling each time up to 15 minutes; 20 wrong codes across all addresses lock everyone
  out the same way. (At 128 bits guessing is hopeless anyway.)
- **Nothing is captured when idle**, nothing is written to disk except the pairing code, and the helper
  talks to nothing but the phone: no telemetry, no cloud. Its log shows connection state only, never
  audio and never the code after the start-up banner.

What it does not protect against:

- **A leaked code, from then on.** Past recordings stay safe (see above), but whoever has the code and
  network access can connect as your phone, or pose as your Mac, in new connections. Rotate the code
  with `--new-code` if it may have been exposed.
- **Denial of service.** Anyone on the same network can deliberately trigger the lockout, or block the
  connection, so that your phone cannot connect for a while. They cannot listen.
- **The `Origin` header is not a security boundary.** By default any origin may attempt the handshake
  (the code decides). `--allow-origin` only stops unrelated web pages from using up wrong-code attempts.
- **Your Mac itself.** Software running as your user can read the stored code.
- The people on the call are being transcribed. Tell them, and follow the law where you are.

## Limitations

- One mono mix, 16 kHz. The two sources are summed; the speaker tag is decided by which is louder,
  20 ms at a time. That is reliable because with headphones on, the other party's voice does not reach
  the Mac microphone. **On speakers it is not**: the microphone picks up the other party and frames will
  be tagged `mixed` or `wearer`.
- When both talk at once the chunk is tagged `mixed` and the transcript cannot separate them.
- If your call app uses a different microphone than the Mac's default input, the helper still captures
  the default input. Set the default input in System Settings > Sound to the one you speak into.
- A push-to-talk or in-app mute does not mute the helper: it hears the microphone, not the app.
- All system audio is captured by default, including notification sounds and music. Use `--app` to
  limit it to the call app.
- Capture-to-client latency measured about 60 ms with both ends on one Mac; it has not been measured
  over Wi-Fi or a hotspot. Audio that arrives on the phone more than 1.5 s old is dropped rather than
  shown late.
- Only one helper per network can own the name `helix-tap.local`.
- The helper must be started from a terminal; there is no menu bar app or launch-at-login yet.

## What is verified

| | How |
| --- | --- |
| Pairing code, handshake with forward secrecy (ephemeral keys, low-order keys refused), wrong-code refusal on both sides, tamper / replay / reorder rejection, lockout, stale-audio dropping, reconnection, candidate fallback, back-pressure, mixing and tagging | Automated tests in `packages/conversation-sdk/test/v15-audio-tap.test.ts` (in-memory transport) |
| Server, WAV / tone sources, helper process handling, status reporting, wrong code, Origin and path checks, restart and reconnect | Automated tests in `apps/mac-tap/test` over a real WebSocket on localhost, with synthetic audio and a stand-in helper process. They run on any OS and need neither Swift nor permissions |
| The Swift helper compiles under Swift 6 with warnings as errors; it starts, reports permissions, starts and stops on command; **system-audio** frames flow through the whole chain to the SDK client | Run by hand on one Mac (macOS 27), on that same Mac over `helix-tap.local`. The system was silent at the time, so the content of captured audio was not checked |
| **Microphone capture**, the permission prompts and refusal messages, device changes mid-call, `--app` | **Not verified.** Written against the documented APIs and compiled, never exercised |
| A phone, the Even Realities app's WebView (including whether `ws://` to these addresses is allowed there), Personal Hotspot over Wi-Fi or USB, the glasses | **Not verified.** Nothing has been tested on a phone or on glasses |

## Development

```sh
npm run test -w @helix/mac-tap        # any OS; no Swift, no permissions
npm run build -w @helix/mac-tap       # type-check (needs the SDK built first)
npm run build:capture -w @helix/mac-tap   # rebuild the Swift helper (macOS)
npm run tap -- --tone --port 18787 --state-dir /tmp/helix-tap-dev   # the whole chain without capture
```

Layout:

```text
capture/main.swift   Swift helper: ScreenCaptureKit + AVCaptureSession -> 16 kHz mono frames on stdout
src/sources.ts       live helper, --tone and --source
src/pipeline.ts      time alignment of the two sources, mixing/tagging (SDK), status
src/server.ts        WebSocket listener running the SDK's AudioTapServer
src/mdns.ts          helix-tap.local via `dns-sd -P`
src/secret-store.ts  the pairing code file
```

The plugin integrates through `AudioTapClient` from `@helix/conversation-sdk`; its manifest must list
the origins returned by `audioTapOrigins()` (`ws://helix-tap.local:8787` and
`ws://172.20.10.2:8787` … `ws://172.20.10.14:8787`).
