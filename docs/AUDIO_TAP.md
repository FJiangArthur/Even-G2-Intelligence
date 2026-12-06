# Mac audio tap

> **Status: not tested on a phone.** The protocol, the Mac helper and the plugin wiring are covered by
> automated tests with synthetic audio. No part of this has run inside the Even Realities app, on a
> phone or with glasses. Whether the Even app lets a plugin open this kind of local connection at all is
> the first [device-only gate](#device-only-gates) below. If it does not, the feature cannot work as built.

## What it is

When you take a call on your Mac with headphones on, the glasses microphone hears neither side: the other
party is in your ears, and your own voice is too quiet and has no context. The Mac audio tap is a third
audio source for Helix, next to the glasses microphone and the phone microphone:

- A small helper on the Mac (`apps/mac-tap`) captures the **system audio** (the other party) and the
  **Mac microphone** (you).
- It sends both, mixed into one 16 kHz stream and encrypted, to the Helix plugin on your phone over the
  local network. Every 20 ms chunk is tagged with who is audible.
- The plugin feeds that audio into its normal pipeline in place of the glasses microphone: transcript,
  question detection, answers, cues and "hold while the wearer speaks" all work from it, with "You" and
  "Other speaker" attributed from the Mac's tags.

While the tap is selected the glasses microphone stays closed. The glasses are only the display.

## Setup

### On the Mac

Requirements: macOS 14 or later, the Xcode command line tools, Node.js 22 or later, and `npm install`
run once in the repository root.

```sh
npm run tap
```

The first run builds the capture helper and prints a **pairing code** (six groups of five characters) and
the addresses it can be reached at. Leave it running during the call. macOS asks for two permissions the
first time a phone connects: **Screen & System Audio Recording** (for the other party's audio; no screen
content is read) and **Microphone**. They belong to the terminal app you started the helper from.

Options, permissions in detail and the helper's limits are in [`apps/mac-tap/README.md`](../apps/mac-tap/README.md).

### On the phone

1. Open Helix in the Even Realities app → **Setup → Audio source**.
2. **Microphone → Mac audio tap**.
3. Type the **pairing code** the Mac printed. Case, spaces and dashes do not matter. The code has a
   checksum, so a typo is reported as you type, before anything connects.
4. Optional: **How the Mac reaches this phone**. "Try both" works everywhere; choosing "Same Wi-Fi" or
   "Personal Hotspot" skips the addresses that cannot answer, so the first connection is faster.
5. Optional: **Save the pairing code on this phone**. Off by default: the code is kept in memory until
   Helix closes. On: it is kept in the Even app's plugin storage, the same place and with the same
   caveat as saved API keys (ordinary app storage, not Keychain). "Clear saved API keys" removes it too.
6. Connect and start listening as usual.

The line under the Reconnect button shows the live state: connecting, checking the code, streaming (with
the round-trip time), reconnecting (with the reason and the next attempt), or what to do when it cannot
connect. A second line appears when the Mac reports a capture problem, for example a missing permission.

Helix remembers the address that worked and tries it first next time.

## The two ways to connect

The plugin runs inside the Even Realities app, which only lets it open connections to addresses listed
in advance in the plugin's manifest. So the phone can reach the Mac at exactly these addresses, on port
8787:

1. **Same Wi-Fi.** The helper advertises the name `helix-tap.local`. Nothing to configure. The network
   must let devices see each other and pass mDNS/Bonjour; many guest, hotel and corporate networks do
   not.
2. **The Mac joined to the iPhone's Personal Hotspot**, either by **Wi-Fi** or by **USB cable**. The
   Mac then gets an address between `172.20.10.2` and `172.20.10.14`, and the plugin tries those. No
   shared Wi-Fi is needed, so this works in a hotel or an office with a locked-down network. Over USB:
   turn on Personal Hotspot on the phone, plug it in, and trust the computer if asked. The cable gives
   the steadier link.

An Android phone's hotspot uses other address ranges, which are not in the list: with Android only the
same-Wi-Fi option can work.

### Why not Bluetooth

It would be the obvious way to link a Mac and a phone, and it is not possible here. The Even Realities
app gives plugins **no Bluetooth API**, and a plugin can only reach **network hosts listed in its
manifest**. A plugin is a web page inside the Even app; it cannot open a Bluetooth connection to the
Mac, and it cannot receive the Mac's audio through the glasses' own Bluetooth link either. A local
network connection to a fixed address is the only door there is.

## When Helix listens, and when the Mac captures

The helper captures **only while a phone that proved it knows the code is connected and not paused**.
The plugin keeps to that in every path:

| What happens | What the plugin does | The Mac |
| --- | --- | --- |
| Start listening, hold to talk | Connects, or resumes a paused connection | Starts capturing |
| Pause, release a hold that started the listening | Tells the Mac to pause; the connection stays for a quick resume | Stops capturing |
| No speech for 10 minutes (the idle auto-pause of 0.15) | Pauses listening, exactly as with a microphone; a tap on the glasses or Resume continues on the tap | Stops capturing |
| Paused for 2 minutes | Closes the connection | Idle |
| Stop / disconnect, exit, switching to another microphone, the AI provider connection failing | Closes the connection | Stops capturing |
| Phone locked or Helix in the background, still running | Keeps listening, as with the glasses microphone | Keeps capturing |
| The phone freezes the page, or the page is closed | Tells the Mac to pause (resumed on return) | Stops capturing |
| The phone suspends the page without warning, or the network drops | Nothing it can do | Stops by itself after 10 s without an answer from the phone |

Other behaviour worth knowing:

- **No stale audio.** Audio that arrives on the phone more than 1.5 s old is dropped instead of being
  transcribed late, the Mac holds at most 1 s for a slow link, and at most 3 s may wait on the phone for
  the transcription service. A backlog cannot build up.
- **Speaker tags are smoothed.** The Mac tags each 20 ms chunk by which source is louder. The plugin
  hands audio on in 100 ms pieces and gives each piece the speaker that dominates its loud part, and
  the transcript line then takes the speaker that dominates the whole utterance.
- **If the tap is not streaming while Helix listens, the glasses say so**: "mac audio tap disconnected"
  on the last line of the hidden display, or the status line of the full HUD, after 3 seconds (at once for a refused code), "mac tap still off · N min" once a
  minute while it lasts, and "mac audio tap connected" when it is back. Each line shows for about 4 seconds. A reconnect that takes less than 3 seconds is
  silent. The phone shows one card with the reason, removed on recovery.
- **The glasses microphone is never opened.** Every path that can open or re-open an Even microphone
  (start, hold, the overload guard's re-open, the silent-microphone watch, the glasses link coming back,
  the return from the background) goes through one place in the controller (`micControl` / `sendMic`),
  which does nothing while the tap is selected. If an Even microphone still delivers audio while the tap
  is selected (a close that was lost before the switch), that audio is ignored and the close is sent again.
- **The microphone guards of 0.13.2 to 0.16.1.** The overload guard and its token bucket measure the Even
  host's audio-event queue, which tap audio never passes through, so they do not apply to it; the limits
  in "No stale audio" above take their place. The silence gate and its noise floor work on the samples
  whatever their source. Tap audio can be digitally silent, which a microphone never is; the gate's
  floor has a minimum, so the wake level stays meaningful.
- **Speech recognition settings (0.16.1).** Languages, accuracy and spelling hints apply as for any
  source. Noise reduction is the exception: where Setup says far-field (the default, meant for glasses in
  a room), tap audio is sent with near-field instead, because it is the call's own signal and a desk
  microphone. "Off" stays off, and the saved setting is not changed. The `stt-start` and `stt` diagnostics
  lines show what was actually asked for, and the source (`mic mac-tap`).
- **Provenance.** Audio from the tap is labelled `mac-tap` on every frame handed to the transcription
  transport; glasses and phone audio keep their own labels.
- **Diagnostics** (Setup → Diagnostics → Show log) has an `audio tap:` line with the state, endpoint,
  round-trip time, frames delivered and dropped, and reconnects, plus a `mac-tap` event per state change.
  The pairing code is never in it.

## Security, in plain words

A local `ws://` connection has no TLS (nobody can issue a certificate for `helix-tap.local`), so the
protection is in the tap's own protocol, `helix-tap/1`
([`packages/conversation-sdk/src/audio-tap.ts`](../packages/conversation-sdk/src/audio-tap.ts)).

- **The pairing code is the key.** It carries 128 random bits and is never sent over the network.
  Anyone who has the code and can reach the Mac on the network can listen while the helper runs. Treat
  it like a password; `npm run tap -- --new-code` replaces it.
- **Both sides prove they know the code** before any audio moves. A phone with the wrong code is
  refused. A computer pretending to be your Mac cannot make the phone accept it.
- **Every connection uses fresh throwaway keys** in addition to the code, so traffic recorded today
  cannot be decrypted with a code that leaks later.
- **Everything is encrypted and authenticated.** Someone on the same network sees that encrypted
  traffic exists and how much. Changing, replaying or reordering it ends the connection.
- **Guessing is throttled** by the Mac (lockouts after repeated wrong codes).
- **On the phone** the code is masked in Setup, kept in memory unless you opt in to saving it, never
  written to the diagnostics, and never sent anywhere. The audio goes from the Mac to the phone and from
  there to the transcription provider you selected, exactly like microphone audio.
- **The addresses are fixed.** The plugin only ever dials `helix-tap.local` and the thirteen hotspot
  addresses, whatever is stored on the phone.

What it does not protect against: someone who has the code and network access (from then on); someone
on the same network blocking the connection or triggering the lockout (they cannot listen); software
running as your user on the Mac. And the people on the call are being transcribed: tell them, and follow
the law where you are.

## Troubleshooting

| The phone says | What to check |
| --- | --- |
| "The Mac helper was not found" | Is `npm run tap` running? Same Wi-Fi: is it really the same network, and does it allow devices to see each other? Try the Personal Hotspot instead. A VPN on the Mac may block local traffic. |
| "The Mac refused the pairing code" | The code on the Mac changed (`--new-code`) or was typed from an older run. Type the one shown now. |
| "The pairing code does not check out" | A typo. Compare with the Mac; `O`/`0` and `I`/`L`/`1` are interchangeable, everything else must match. |
| "refusing pairing attempts for a while" | Too many wrong codes. Fix the code and wait; Helix retries by itself. |
| "Another phone connected … and took over" | One phone at a time. Tap **Reconnect** to take it back. |
| "could not prove it knows the pairing code" | Something else answered at the tap address. Check that only your Mac runs the helper on this network, and the code. |
| "different versions of the tap protocol" | Update the plugin and the helper from the same Helix release. |
| "The Mac cannot capture system audio" | macOS: System Settings → Privacy & Security → Screen & System Audio Recording, for the terminal app; then restart that app and the helper. |
| "The Mac microphone is unavailable / muted" | The same pane's Microphone entry, or the Mac's input is muted. Only your side is missing; the other party is still heard. |
| Streaming, but no transcript | Is the call audio playing on the Mac's output? "System audio is silent" on the phone means the Mac hears nothing to capture. |
| Everything is attributed to "You", or to nobody | You are on speakers: the Mac microphone hears the other party too. The tags are only reliable with headphones. |
| It never connects at all, on any network | See the first device-only gate: the Even app may be blocking the connection. Copy Setup → Diagnostics and check the `mac-tap` lines. |

## Device-only gates

None of the following can be answered by the automated tests or the simulator. Each needs a real phone
running the Even Realities app, and the feature is not accepted until they are checked.

1. **Does the Even app allow `ws://` to a LAN host at all?** Three separate things can stop it, and any
   one of them means **the feature cannot work as built**:
   - *Manifest acceptance.* The manifest (`apps/g2-plugin/app.json`) now lists `ws://helix-tap.local:8787`
     and `ws://172.20.10.2:8787` … `ws://172.20.10.14:8787`. Every earlier entry was a public `https://`
     or `wss://` host. Whether Even Hub accepts a package with unencrypted `ws://` entries, a `.local`
     name and bare IP addresses, at upload and at install, is unknown. (The local `evenhub pack` command,
     CLI 0.1.14, does build a package from this manifest; that says nothing about the portal or the app.)
   - *Mixed content.* If the Even app serves the plugin page from an `https://` origin, a WebView
     normally refuses an unencrypted `ws://` connection from it, whatever the manifest says. If it
     serves the page from a local file or a custom scheme, it may be allowed. Which one it is has not
     been checked.
   - *Platform rules.* iOS App Transport Security and the Local Network permission belong to the Even
     app, not to the plugin; Android's cleartext-traffic policy likewise. If the Even app has not
     enabled local or cleartext traffic, the connection fails and the plugin cannot change that.

   How it shows: the state stays at "The Mac helper was not found" on every network while the Mac's log
   shows no connection attempt at all.
2. **mDNS in the WebView.** Whether `helix-tap.local` resolves inside the Even app's WebView (iOS
   resolves `.local` names system-wide but may first ask for Local Network access for the Even app;
   Android WebView support for `.local` varies by version). If it does not, only the hotspot option works.
3. **Hotspot addressing.** That a Mac on an iPhone's Personal Hotspot, by Wi-Fi and by USB, really gets
   an address in `172.20.10.2`–`172.20.10.14`, that the phone can open a connection to its own hotspot
   client from inside the Even app, and how long the first connection takes when it has to walk the list.
4. **When the phone locks.** Whether the WebView keeps running and the socket stays up with the screen
   off, for how long, and whether the connection comes back by itself after an unlock. The glasses
   microphone path had lock-screen problems of its own (see the 0.13.1 and 0.13.2 notes in the
   changelog); the tap takes a different path through the phone and has never been observed there.
5. **Latency and audio quality over a real link.** About 60 ms was measured with both ends on one Mac.
   Wi-Fi and hotspot figures, and how often frames are dropped as stale, are unknown.
6. **The glasses line.** That "mac audio tap disconnected" is readable on the last line of the hidden
   display, and that its timing (3 s, then once a minute) is right in a real call.
7. **Recognition of tap audio.** Whether near-field noise reduction is the right choice for call audio
   and a Mac microphone, whether the silence gate opens and closes sensibly on digitally silent system
   audio, and whether the 10-minute idle pause is wanted in a long call with long silences.
8. **Speaker attribution in a real call**, with headphones: that "You" and "Other speaker" land on the
   right lines, and that cues are held while the wearer talks.
9. **The Mac side on its own**: microphone capture, the permission prompts and device changes mid-call
   are listed as unverified in [`apps/mac-tap/README.md`](../apps/mac-tap/README.md).
