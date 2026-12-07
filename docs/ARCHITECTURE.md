# Phone-only architecture — v0.5

```text
G2 microphone / gestures / 576×288 HUD
               ↕ Even SDK bridge (BLE owned by Even)
Even Realities app on the phone
  G2 adapter + companion UI
               ↕
  Helix conversation SDK
  VAD → PCM/WAV → transcript → question/mode policy → streamed answer
  Session history, prompt, provenance, conservative automatic notes
               ↕ direct HTTPS / provider WSS
  OpenAI | Deepgram | Soniox | optional Omi
```

There is no Helix server. `DirectConversationTransport` is an in-process adapter for existing typed SDK commands/events, despite legacy names such as `GatewayEvent`. The plugin never instantiates the legacy WebSocket gateway transport. The old gateway imports shared question/mode/note policy for regression compatibility only.

## Providers

> The table below is the v0.5 state. Since 0.13 answers can also come from DeepSeek, Qwen, Zhipu GLM and Moonshot Kimi, and the OpenAI transcription options have changed. The current lists are in [PROVIDERS_AND_SEARCH.md](PROVIDERS_AND_SEARCH.md) and the [README](../README.md#providers). The glasses presentation described under "Runtime and safety" is also historical: see [PIXEL_GESTURES.md](PIXEL_GESTURES.md).

| Purpose | Profile / model | Direct destination |
| --- | --- | --- |
| Whisper transcription (default) | openai-whisper / whisper-1 | OpenAI HTTPS audio/transcriptions |
| GPT transcription | openai-compatible / gpt-4o-mini-transcribe | OpenAI HTTPS audio/transcriptions |
| Deepgram transcription | deepgram / nova-3 | Deepgram HTTPS listen |
| Soniox transcription | soniox / stt-rt-v6 (one live stream) | Soniox provider WSS |
| GPT answers | Responses or Chat Completions; GPT-4.1 mini or GPT-4o mini | OpenAI HTTPS |
| Optional memory | explicitly enabled read/sync | Omi HTTPS |

The manifest contains fixed provider origins and, since 0.17, the fixed local addresses of the optional Mac audio tap: `ws://helix-tap.local:8787` and `ws://172.20.10.2:8787` … `ws://172.20.10.14:8787` (the list returned by `audioTapOrigins()`; a test keeps the two in step). Those are the only unencrypted entries; they reach a helper on the wearer's own Mac, never a Helix server, are dialled only when "Mac audio tap" is selected as the audio source, and carry audio encrypted by the tap's own protocol. Whether the Even app accepts and permits them is unverified: see [AUDIO_TAP.md](AUDIO_TAP.md). Soniox WSS belongs to Soniox, not a user-hosted Helix server. Arbitrary custom endpoints are not exposed in this release. Provider availability and WebView networking still need physical-device verification.

## Runtime and safety

- Keys are provided separately from non-secret config and remain session-private; disconnect clears credentials and aborts requests. No redirects or cookie credentials on provider fetches.
- Persistence is opt-in ordinary Even plugin local storage; never described as Keychain/secure storage. QA refuses key persistence.
- VAD submits short speech clips; continuously submitted PCM is committed at six-second boundaries. Silence-only/tiny clips do not upload. Pending STT segments are capped at four, with bounded request timeouts.
- Ordered STT ingestion is independent from answer generation. An explicit request aborts the previous answer immediately and waits only for the snapshot of speech already queued when pressed. Epoch checks suppress stale deltas/completions/errors and post-cancellation notes. New automatic requests do not preempt active manual help.
- Speech recognition settings (v0.16.1) are a live host callback, `DirectConversationOptions.transcription`: spoken languages as tags, accuracy, noise reduction and spelling hints. The SDK turns the tags into each provider's documented form (`speech-languages.ts`): the `languages` array for `gpt-live-transcribe` (ISO 639-1, `yue`, `zh-cn` / `zh-tw` / `zh-hk`; never bare `zh`), one `language` or none for uploads, `language=multi` for Deepgram unless English is the only language, `language_hints` for Soniox. The session `locale` stays in the protocol as the first language, or `auto` for an empty list. The realtime `prompt` is a one-line description of the setting and the language mix; `delay`, `keywords`, `noise_reduction`, `languages` and `prompt` are given up one at a time, in that order unless the error names one, when the provider rejects a `session.update`. `transcriptionStats()` returns counters with no text; the plugin writes them to Diagnostics as `stt`, `stt-stats` and `stt-gate`.
- A dedicated raw transcript retains the current session up to 96,000 UTF-8 bytes, and from v0.15 drops the oldest speech at that limit instead of ending the session. Answer requests carry the newest 20,000 characters unless the wearer asks about the whole session; the request says so when earlier speech is left out. Local focus is six sentences with lexically related earlier background; global context includes the whole captured session. Typed follow-ups use separate bounded manual/assistant history. Selected question/proactive instructions remain explicit answer targets.
- The glasses presentation is answer-only. One full-screen event-capture text container remains visually empty while idle; a timed pager advances through answers and expires the last page. Phone transcript updates cannot revive expired answers. Single and double press request local and global help; phone controls retain microphone pause/disconnect.
- Provider errors are sanitized. Auth/billing errors block further automatic calls and stop the microphone. Exit cancels work and suppresses late output.
- Omi is off by default. Enabling context sends selected memory content to the answer provider. Enabling sync sends accepted notes directly to Omi, with pending/synced/failed status.
- Automatic notes pass useful-content, uncertainty, sensitive-content and duplicate filters. Explicit spoken decisions can be captured before the answer. Without Omi, notes live only in the session's in-memory sink.

Historical server design is in LEGACY_GATEWAY_ARCHITECTURE.md, not the deployment target.
