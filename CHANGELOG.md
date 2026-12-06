# Changelog

Newest first. Entries are engineering notes written at release time; measurements name the harness they came from.

## v0.17.1 — Soniox live transcription

Soniox was already selectable, but one finished segment at a time: record until a pause, open a socket, replay the segment at real-time pace, wait. Text arrived a whole segment late. Choosing **Soniox** under Transcription now opens one stream for the conversation. **Proven with fake sockets only: no Soniox key, phone or glasses was used.**

- `soniox-live.ts` (`SonioxLiveTranscriber`): audio is sent as it is captured; tentative words are shown within the model's own latency and Soniox's endpoint detection (`<end>`) closes each segment. Words already heard are kept when a stream drops.
- Model `stt-rt-v6`. `stt-rt-v5`, which every earlier version asked for, is removed by Soniox on 15 December 2026.
- The key is sent in the WebSocket subprotocol list (`soniox-api-key`), to Soniox only. `api_key` inside the config message is deprecated by Soniox and refused from 15 January 2027; no message carries the key now.
- Mixed languages: the ticked languages go as `language_hints` (hints, not a restriction), language identification is on, and spelling hints go as `context.terms` (100 terms at most).
- Accuracy sets the longest pause that ends a sentence: Fast 0.8 s, Balanced 1.2 s, Accurate 2 s. Helix also asks Soniox to close a segment after a finished sentence and a short pause, after 25 s, and on a manual commit.
- Silence: the uplink pauses after 3 s with no words (same levels as OpenAI Realtime, 0.8 s of held audio sent first on resume). A keepalive holds the stream; after 45 s without audio it is ended and reopened on the next sound, because Soniox bills the open stream.
- Failures: a rejected key, an empty balance or an unavailable model stops the session with its own message; anything else reconnects (five tries).
- Usage records count every second sent, attached to the segment that follows. Idle keepalive time is billed by Soniox and not counted here. No price is shown: none was verified.
- Diagnostics `stt` lines report Soniox's hints, term count, reconnects and gate levels.

Not done: Soniox speaker diarization (speaker labels still come from the microphone or the Mac tap), and noise reduction (Soniox has no such setting).

## v0.17.0 — live cues and Mac audio tap

Two features that were written against 0.13.2 and never released, ported onto 0.16.1. It is a port by meaning, not a patch: where 0.14 to 0.16.1 already solved the same problem, their solution was kept. **Nothing here was run against a live model, on a phone, in the Even Realities app or on glasses.** No provider key and no hardware were available. Evidence: `npm run check` (conversation-sdk 916 tests, gateway 104, g2-plugin 710 and 1 skipped, mac-tap 19; before the port 802 / 104 / 651 and 1 skipped), `node --test scripts/lib/` (22), and the replay evaluator's dry run with a fake provider (`node scripts/cue-replay.mjs scripts/fixtures/gold-mini-en.json --dry-run`). The plugin tests drive the controller against the SDK's real tap server over an in-memory socket with synthetic audio. Design notes: `docs/CUES.md`, `docs/AUDIO_TAP.md`, `apps/mac-tap/README.md`.

**Live cues**
- A cue (`CopilotCue`, `cues.ts`) is a card whose title states a finding and whose one or two sentences bring one fact to bear on what was just said. Eight types, in priority order: correct, math, counter, answer, background, caveat, support, define. No advice, no questions to the wearer, no restating the speech, no mention of the transcript or the search; model output that breaks those rules is rejected in code.
- Two stages. Candidates are one section of the existing copilot JSON pass (one schema, no second detect call). A candidate the model can state firmly is shown at once; one that needs a current or sourced fact goes to a web-grounded writer (two at a time, highest priority first) and is shown only with sources the search really returned.
- Timing. With cues on, a pass starts 1.2 s after the latest substantive line (4 s at most) and at least 3 s after the previous one, and not for filler-only speech. A candidate not started within 20 s or not delivered within 60 s of its words is dropped. The existing failure back-off (the gap doubles after a failed pass, two retries of a bad reply) is kept.
- Settings: "Live cues" and "Cue model" (default: the answer model) in Setup. On by mode preset in Meeting, Technical, Interviewer, Negotiation and Learning; off in Partner, Social, Quiet, Notes and Candidate. A config saved by 0.16.1 has no switch, so the mode preset decides: **an upgrade turns cues on in those five modes.** The picker marks models that cannot search the web, and a note says who will search, or that cues will be unsourced.
- Cues are saved with the session (History entry kind `cue`, with trigger, sources, grounding, model, prompt version `cues-v3`, spoken time and latency), listed under History → AI cues, exported to Markdown as `> Helix cue:` lines and read back by the Markdown import. They are not used as knowledge for later answers. A session whose only content is a cue is not proposed by History clean-up as empty.
- Evaluator (`scripts/cue-replay.mjs`, `scripts/lib`, invented fixtures): replays a timestamped transcript through the lane and scores the cues against a reference record. Only its dry run has been exercised.
- Fixed on the way (both from the original work): speech arriving during a copilot pass could be skipped once the 60,000-character buffer rolled over; a cue could attach to a sentence an earlier pass had already analysed.

**How cues fit what 0.14 to 0.16.1 added**
- One pop-up scheduler on the hidden display (`glasses-hud.ts`) for cues, verdicts, conflicts, to-do confirmations, proposals, the suggested line or question, and (with cues off) concepts and lookups. Rank on one scale: correct 8; math, contradicted check 7; counter, conflict 6; answer cue, other verdicts 5; background, to-do 4; caveat, proposal, suggested line 3; support 2; define, concept, lookup 1. Waiting pop-ups go by rank, then by the most recent words; six wait at most.
- Pacing, for every pop-up: 4 s of quiet between two pop-ups unless the next has rank 7 or more; at most six start per minute; a higher-ranked one may replace one that has been up 3 s; none starts while the wearer is speaking; a cue is dropped 60 s after its words were spoken. An answer always takes the display first. **This applies with live cues off too**, so pop-ups no longer follow each other without a pause as in 0.16.1.
- Cues use the 0.16 hidden-display page as it is: content only, centred, no type tag. The tags (FIX, MATH, COUNTER, ANSWER, CONTEXT, CAVEAT, EVIDENCE, TERM) appear on the phone, in History and in the LIVE view of the woken HUD.
- A line to say (0.16) keeps its rules: one at a time, one per 20 s, at least 10 s on screen, tap marks it said. Only a pop-up of rank 7 or more interrupts it, and it then comes back. Its rank (3, with a proposal) is a judgement made without a device; see the gates.
- One response per question. A question the answer queue (0.14) answered, deduplicated or answered proactively gets no `answer` cue and no proposal (`noteAnswered`). A line the monologue guard (0.15) marks as monologue gets neither as well; factual cues about it are still allowed. While cues are on, lookups are not requested and the automatic web fact check stands down (unchanged with cues off; manual verify unchanged). Concept and lookup pop-ups give way to cues; proposals do not.
- Language (0.16.1): a cue is written in the language of the sentence it responds to, not of the session. The prompt says so, and for the web-grounded write the code decides from the trigger line (`cueLanguage`).
- Prompt versions stay per lane, as 0.16 has them: cues carry `cues-v3`.

**Mac audio tap**
- For calls taken on a Mac with headphones, where the glasses microphone hears neither side. A helper on the Mac (`apps/mac-tap`, `npm run tap`) captures system audio (the other party) and the Mac microphone (the wearer) and serves 20 ms frames over a local WebSocket, encrypted and authenticated by a pairing code (`helix-tap/1`, `audio-tap.ts`, `@noble/*` pinned to exact versions).
- Setup → Audio source (the microphone choice moved here from Diagnostics): Glasses, Phone, or Mac audio tap, with a masked pairing-code field checked as typed, a connection mode, live state, a Reconnect button and a save opt-in for the code.
- With the tap selected the glasses microphone is never opened. Every open and re-open path of 0.13.2 to 0.16 (start, hold, the overload guard's re-open, the silent-microphone watch, the glasses link returning, the return from the background) goes through `micControl` / `sendMic`, which do nothing for the tap. New: an Even microphone that still delivers while the tap is selected (a close lost before the switch) is closed again.
- The Mac captures only while Helix listens: pause, a released hold and the 10-minute idle auto-pause (0.15) pause it; disconnect, exit, dispose, a failed provider session and switching away close the link; a page freeze pauses it and the return resumes it; a link paused for 2 minutes is closed.
- The overload guard and token bucket do not apply to tap audio (they measure the Even host's event queue). A backlog is bounded by the tap's own limits: 1 s on the Mac, 1.5 s on arrival, 3 s waiting for the uplink.
- Speech recognition (0.16.1): languages, accuracy and spelling hints apply as for any source. Where Setup says far-field noise reduction, tap audio is sent with near-field; Off stays off; the saved setting is not changed. The silence gate works on tap audio unchanged: its noise floor has a minimum, so digitally silent audio does not break the wake level (the existing gate test already uses all-zero samples).
- Glasses: "mac audio tap disconnected", "mac tap still off · N min", "mac audio tap connected" and the missing-permission lines show on the last line of the hidden display (the status line of the full HUD). Diagnostics has an `audio tap:` line and `mac-tap` events; `stt-start` names the source and the noise reduction actually asked for. The pairing code is in none of them (pinned by a test that searches the view, the log, the feed and storage).
- Manifest: `network.whitelist` gains exactly `audioTapOrigins()` (`ws://helix-tap.local:8787` and `ws://172.20.10.2:8787` to `.14`); a test fails if the two drift or any other non-TLS origin appears. `app.json` is 0.17.0; `min_app_version` and `min_sdk_version` are unchanged.

**Dropped or adapted in the port, and why**
- `utterance.ts` (`UtteranceCoalescer`) and `CopilotCue.transcriptIds`: dropped. It joined lines that the client's 300 ms / 6 s commits split mid-sentence. Since 0.14 the transport ignores a `vad` commit with realtime transcription and ends turns itself (`direct-transport.ts`, `audio.commit`), so the split no longer happens on the default path; a test pins that. Uploaded transcription still splits and is not joined (0.16.1 lists the fixed 300 ms pause and 6 s segments as left as they were).
- The original cue header ("FIX 1/2" in the title, hints in the status line) and its wide BODY panel: dropped for the 0.16 one-container page and its footer line.
- The original gate name `isBackchannel` in `cues.ts`: renamed `isCueFiller`, because the transport has its own, narrower `isBackchannel` for the monologue guard.
- The original retry of a cut-off copilot reply (once) and its fixed cue cooldown after a failure: replaced by the target's two retries and doubling back-off.
- The original `micControl(open)` wrapper: folded into the target's deadline-aware `micControl`.
- Candidate mode: cues off by preset. That mode is built around replies to say and questions the interviewer may ask, and a stream of cue pop-ups beside them was not judged safe without a device. The switch in Setup still turns them on.

**Existing tests changed**
- Pacing: `glasses-hud-ambient.test.ts` (one wait for the quiet gap), `v16-display-fix.test.ts` and `v16-glasses.test.ts` (waits between consecutive pop-ups lengthened from 6 s to 9.1 s, and one to 15 s for the per-minute cap).
- Types only: `v15-mic.test.ts`, `v15-mic-fix.test.ts` (`micSource` is now glasses, phone or `mac-tap`).
- Defaults: `config.test.ts` and `v13-providers-length.test.ts` expect `cues` and `cueModel` in the copilot settings; the whitelist test exempts exactly the fourteen tap origins.
- Lanes that stand down with cues on: `history.integration.test.ts` (automatic fact-check tests connect with cues off) and one `rehearsal.e2e.test.ts` case (lookup and proposal expectations, cues off); each has a new neighbour that runs the same flow with cues on.

**Not verified**
- No live model: whether cues appear at the right moment, are worth reading, come out in the right language in a mixed conversation, and whether a live model keeps opinion questions (proposal) and factual ones (answer cue) apart. The evaluator has never been run with a key.
- Cost: with cues on the copilot pass runs as often as every 3 s of substantive talk instead of on the slower timer, plus up to two web-grounded writes at a time. Not measured.
- Device-only, cues: readability and pacing of cue pop-ups on the lens, the rank of a line to say against cues in a real interview, the 4 s gap and six-per-minute cap for verdicts and conflicts with cues off, the hold while the wearer speaks (needs correct speaker roles), behaviour with uploaded transcription where lines still split.
- Device-only, tap: whether the Even app accepts `ws://`, `.local` and IP entries in the manifest and lets the plugin page open `ws://` to a LAN host; mDNS in the WebView; Personal Hotspot addressing; behaviour when the phone locks; latency over a real link; near-field noise reduction and the silence gate on real call audio; the 10-minute idle pause in a long quiet call; speaker attribution with headphones. Full list in `docs/AUDIO_TAP.md`. Microphone capture on the Mac and its permission prompts are listed as unverified in `apps/mac-tap/README.md`.

## v0.16.1 — mixed-language transcription

A wearer reported poor live transcription in conversations that mix English and Mandarin: wrong words, missing words and whole sentences, and a long wait before text appears, for both speakers. There was no diagnostics log, and nothing here was run against a provider or on glasses. Each change below follows from reading the code path and the provider's documentation, and is covered by tests on fake sockets and fetchers.

**What the code did (evidence from the source)**
- Recognition was limited to one language: `languages: ["en"]` by default. "Mixed languages" (0.16.0) sent no language at all and was off by default.
- A Chinese setting was sent as bare `zh`, a code the provider's documentation does not list; unsupported codes are rejected.
- A rejected `session.update` was reported once as "OpenAI Realtime reported a transcription error" and then ignored. The session went on without its language, delay and prompt.
- The transcription prompt was the last 200 characters of the transcript, sent once when the socket opened: empty at the start of a session and never updated.
- A speaker quieter than the speech level (3x the noise floor, at least 0.006) had every turn committed at its first recognised word, so each word became a turn of its own. Their voice also became the noise floor within about two seconds.
- The silence gate re-opened only above a fixed 0.004, however low the room's noise floor was, and it closed on sound that re-opened it at once, clearing the audio the server held.
- Uploaded transcription (GPT Transcribe, Whisper, Deepgram, Soniox) dropped any segment that never reached a fixed 0.018, without a trace.
- A turn that came back with no words was dropped silently. A turn with no result held every later caption for up to 15 s.

**Languages**
- Setup → Speech recognition has a list of spoken languages in place of the single language and the "Mixed languages" switch. Tick several; none ticked means no hint.
- OpenAI Realtime gets the list as `languages`, in documented code forms only: two-letter codes, `yue`, and `zh-cn` / `zh-tw` / `zh-hk` for Chinese. Bare `zh` is never sent.
- Other transcription choices: Whisper and `gpt-4o-mini-transcribe` get one `language` when exactly one is ticked, otherwise none. `gpt-transcribe` gets none, as before. Deepgram gets `language=multi` unless English is the only language. Soniox gets `language_hints` for every ticked language.
- Default with nothing saved: the phone's languages plus English; English alone on an English-only phone. A single language saved by an older version is kept and the phone's languages are added. "Mixed languages" stays "no hint". A list saved by the wearer is never changed. iOS reports only the phone's first language, so an English-set iPhone still starts with English alone: tick the other languages.
- `locale` in the session protocol is the first language, or `auto`.

**Recognition options (OpenAI Realtime)**
- The prompt is one line describing the setting and the language mix ("Speakers mix English and Mandarin Chinese, sometimes within one sentence…"), 200 characters at most.
- Spelling hints (`keywords`): people named in this conversation, people from the People tab, terms explained in this conversation. At most 40 terms of 40 characters, no URLs, numbers or key-like text. Sent when the socket opens and, after a change, at the next pause in speech. A switch turns it off.
- Noise reduction: `far_field` by default; Near-field or Off in Setup.
- Accuracy: Fast (`delay: "low"`, as before), Balanced (`medium`), Accurate (`high`).
- A rejected `session.update` is no longer ignored. The field the error names, or else the next of `delay`, `keywords`, `noise_reduction`, `languages`, `prompt`, is left out and the session is sent again, for the rest of the session. No error is shown; Diagnostics gets a line. A client secret refused with HTTP 400 is requested once more without options before falling back to the key.

**Endpointing and the silence gate**
- A turn that never reached the speech level ends after a pause counted from its last recognised word.
- While words are arriving for a turn, the noise floor can fall but not rise.
- The gate re-opens at 1.8x the measured noise floor and, in a quiet room, at no more than 3x the floor (0.004 was a fixed minimum). It closes only after 3 s below its own re-open level.
- Setup → "Pause the audio upload during silence" turns the gate off.
- Uploaded transcription also uploads a segment with 0.2 s of sound at 3x the measured noise floor.

**Diagnostics** (no words, no keys)
- `stt-start`: provider, languages, accuracy, noise reduction, number of spelling hints, gate, microphone.
- `stt`: what the provider was asked for and what it rejected. `stt-session-rejected`, `stt-session-accepted`, `stt-reconnected` as they happen.
- `stt-stats` at pause, stop and every 5 minutes: seconds of audio received, sent and held back as silence, turns committed and dropped, final, empty and failed transcripts, median commit-to-final and speech-to-first-word times, reconnects.
- `stt-gate`: times the gate opened, the noise floor, and the loudest frame it held back next to the level that would have opened it.

**Not verified**
- No live provider call and no glasses. Whether recognition of a mixed conversation improves is not known.
- Not confirmed with the provider: that `gpt-live-transcribe` accepts `delay` (its documentation contradicts itself), `keywords`, `noise_reduction` and each two-letter code in the list beyond the documented examples; that a rejection arrives as an `error` event before any transcript; that `session.updated` confirms an update; that an update sent between turns is harmless; that the prompt influences which language is written; whether the model keeps context across turns; that Deepgram's multilingual mode covers Chinese.
- Device-only: real microphone levels of a far speaker against the gate and the speech level; whether far-field noise reduction helps or removes a distant voice; latency of Balanced and Accurate; data and battery with the gate re-opening lower.
- Left as it was: the 0.8 s of audio kept from before the gate opens, the 16 to 24 kHz linear resampler, the 25 s turn limit, the fixed 300 ms pause and 6 s segments of uploaded transcription, and the rate guard that drops audio on a phone that falls behind (already logged as `mic` lines).

## v0.16.0 — lines to say, centred full-canvas pop-ups, history clean-up, imports

Prompted by a real session (a podcast about being present) that produced "Could you clarify…", an interviewer answer key, repeated "asked Helix…" lines, and pop-ups in the top-left corner.

**Glasses, display hidden**
- The hidden-display page is one text container over the canvas (560×272, 10 lines). Pop-ups are centred with leading spaces and blank lines; the SDK has no alignment. A streaming answer stays top-left and is centred when its page is complete.
- Content only: no "Q:", "Why:", "ASK THEM", "CONCEPT" headings. A concept is "Term — explanation"; verdicts read "Correction: / True: / Unsure: / Not checked: …"; a Candidate "they may ask" item keeps the prefix "They may ask:".
- The question is no longer repeated above an answer on the hidden display. The awake HUD and the phone are unchanged.
- "Mode: <name>" shows for 4 s at session start, so a mode left on from last time is visible.
- If the glasses reject the hidden-display page, pop-ups fall back to the old body box.

**Prompts**
- Meeting, Learning, Social and Partner modes now propose up to 3 lines to say (`CopilotSuggestion.kind: "say"`): written to be read aloud word for word, in the language being spoken. Interviewer, Candidate, Negotiation and Technical keep question suggestions.
- A tap on a line marks it said (phone and glasses) instead of asking Helix about it.
- Speech-recognition rule in the answer and copilot prompts: infer the likely meaning silently; never mention the transcript or ask the wearer to clarify. Prompt version 2.
- Manual tap ("last few sentences" / "whole conversation") returns the one best thing to say next, plus "Correction: …" when something just said was wrong. The answer key is only for the wearer's own spoken question in Interviewer mode.
- Fewer answers to rhetorical questions: wider rhetorical and self-answered filters, Korean patterns, and a monologue guard (the other side has held the floor 60 s; short backchannels such as "Yeah" do not reset it). The guard needs speaker tags and is off in Interviewer and Candidate modes.
- Setup: "Mixed languages (do not assume English)" stops pinning recognition to one language.

**History**
- "Clean up" proposes near-empty Helix sessions, answer-only sessions and duplicate imports, with a preview and confirm; merges are offered unticked. "Remove all" by source.
- Repeated "asked Helix…" lines are collapsed into a "you asked" mark on the answer. Cut-off answers are marked.

**Imports**
- Imports (Omi, Obsidian) have their own 5 MiB budget, so a full import can no longer stop a live conversation from saving. Errors and counts show on the import card.
- Re-import replaces a session instead of leaving stale lines; on-phone summaries are kept. Summaries, key facts and concepts of imports are searchable at answer time.
- Omi: the wearer is "You", "SPEAKER_00" is "Speaker 1", lenient timestamps, conversations sent from Helix are skipped, local-time date filters, "Summaries only" option.
- Obsidian: same-named notes no longer overwrite each other; files are read one at a time with progress; undated notes use the file date.

**Not verified**
- Nothing here ran on the phone, the glasses or a live provider. Fake providers show the plumbing, not the quality of a real model's lines.
- Device-only: centring with the real glasses font and whether all 10 lines show; whether the bridge holds more than 5 MiB in total; Omi from the Even WebView; mixed-language recognition; whether a real session tags a podcast speaker reliably (untagged or mis-tagged, the monologue guard does not apply).
- Left out: zipped-vault import; the awake HUD still titles the suggestions view "ASK THEM"; `docs/MODES*.md` and `docs/MEMORY_GUIDE.md` still quote the old prompt wording and the single 5 MiB limit.

## v0.15.1 — Even Hub SDK 0.0.16 (timer fix reported by Even Realities as the cause of the iPhone freeze)

An Even Realities engineer reported the cause of the iPhone freeze and the white page after unlock: a defect in the timer implementation inside `@evenrealities/even_hub_sdk` 0.0.14. They repacked this plugin with SDK 0.0.16 and ran it in the background for 10 minutes with no freeze and no white page. The SDK 0.0.16 changelog reads "Fixed repeated execution of `setTimeout` / `setInterval` callbacks".

- `@evenrealities/even_hub_sdk` 0.0.14 -> 0.0.16. No plugin source changed.
- Minimum Even App is now 2.2.10 (required since SDK 0.0.15).
- Not verified by us: the fix on our own phone, and whether the mic probe (`mic-probe.ts`), which watches an SDK-internal entry point found in 0.0.14, still sees audio in 0.0.16. The probe is passive; if the entry point moved it reports `none` and nothing else is affected.
- The earlier explanation in this file (page heap growth from the saved-knowledge search) was a hypothesis and is superseded. A timer callback running repeatedly fits the same evidence: per-call cost that steps up and never recovers, and a heap of hundreds of MB.

Gate: conversation-sdk 635, gateway 104, g2-plugin 516 passed + 1 skipped.

## v0.15.0 — hang prevention, microphone on-time, long-session cost

Nothing in this release was run on real glasses, an iPhone or a live provider. Every change is covered by unit tests on fakes (fake socket, fake bridge, fake timers). None of it is confirmed as the cause of the iPhone freeze described under v0.12.x; that root cause is still open.

How it was produced: five audit agents (microphone path, hangs, rendering, memory, network) each followed by a verifier that tried to refute the findings, then six implementation agents in separate worktrees, each followed by an independent reviewer and a fix pass. 37 findings were verified (many duplicates); the reviewers found 14 further problems in the first fixes, all handled.

**Speech-to-text connection**
- After five failed reconnects, every 100 ms audio batch used to start a new connection attempt and a new error event (about ten a second, microphone open). Now the outage is reported once and retried every 30 s; coming back to the page retries at once.
- 10 s deadline on the token request and on the socket handshake. Before, a stalled connect stopped captions for good with no error.
- A turn the server never acknowledges or never finishes no longer blocks every later caption: the socket is replaced after 10 s without acknowledgement, and a turn with no result after 15 s is delivered with what was streamed. Deadlines start only once the commit has left the send buffer.
- Audio is skipped while more than 1 MB waits in the socket send buffer; audio queued while disconnected is capped at the newest 30 s and dropped when the turn was cleared.

**Microphone**
- The microphone pauses after 10 minutes with no detected speech (realtime transcription only), with `PAUSED · NO SPEECH · TAP TO RESUME` on the phone. There is no Setup switch yet; `MIC_IDLE_PAUSE_MS` in `controller.ts`.
- Stop, Pause, Connect and Exit no longer wait without limit on the host's microphone reply (2 s on teardown, 5 s on open). A close that got no reply is sent once more after the session is released.
- The close is sent from `pagehide` as well as `beforeunload`.
- Audio that keeps arriving while the app considers the microphone off is detected and the close is sent again. An open that got no reply is checked: if no audio arrives it is retried once, then reported.
- Coming back from the background re-opens the microphone before the glasses page is pushed again, not after.
- Not done on purpose: pausing when the glasses report "not worn" or "in case". Host semantics are unverified on hardware and a wrong report would stop a live conversation.

**Glasses display**
- Every bridge write has a deadline (15 s text, 20 s image and page). One write that never answered used to halt the whole write queue. A text answer that arrives late is still accepted for 30 s, so slow links do not cause resends.
- The diagnostics mirror recovers after an unanswered storage write instead of switching itself off.
- Answer text on the glasses is rate-limited while its first page streams, like captions.

**History**
- Saving a line no longer copies and sorts the whole session list twice; the index is written when a session changes, not every 10 s.
- Storage writes have a deadline. A lost reply keeps a live session's pending lines and retries; Stop no longer hangs behind it.

**Phone page**
- Feed signatures no longer serialise every answer's saved-knowledge sources on every render; hidden panels are not rebuilt; the glasses mirror is not redrawn while off screen.
- A long single-speaker stretch is split into paragraphs (12 lines, then two-minute windows) so one paragraph is not re-laid-out on every partial.

**Long sessions**
- The session used to end with a fatal `context-limit` error at 96,000 bytes of transcript (roughly 100–130 minutes of speech). Now the oldest speech rolls off.
- Automatic answers and typed questions carry the newest 20,000 characters instead of the whole transcript; an explicit whole-session ask still sends everything. The request tells the model when earlier speech is not included. Side effect: "Ask about <name>" on the People panel sees only the newest 20,000 characters in long sessions.
- A failing copilot analysis backs off instead of retrying every 8 s.

**Left out**
- Soniox upload pacing (needs the provider's ingest limits checked with a real key).
- Background lanes yielding to a live answer (kept as a design choice).
- A notice on the phone when old speech rolls off.

Gate: conversation-sdk 635, gateway 104, g2-plugin 516 passed + 1 skipped.

**Device-only gates**
- That WKWebView reports `bufferedAmount` falling as data leaves the page (the send-buffer rules rely on it).
- That the host tolerates a second `audioControl(true)` while the first is still queued.
- Whether a quiet room really reaches 10 minutes without a transcript event, and whether the pause notice is readable on the glasses.
- That the provider acknowledges a commit within 10 s under normal load; if not, the new rule reconnects needlessly.

## v0.14.0 — interview reliability: Candidate mode, answer queue, suggested questions on the glasses, scenario harness

Nothing in this release was run on real glasses or against a live provider. Numbers come from the scripted interview harness (`apps/g2-plugin/qa/interview.html`, `tests/interview-scenario.test.ts`): the real controller, display and transport on a fake bridge and a fake provider.

Harness result, questions answered exactly once out of those a script expects (typed lines, speed 1):

| Run | 0.13.2 interviewer / candidate | 0.14.0 interviewer / candidate |
|---|---|---|
| Clean | 5 of 8 / 6 of 7 | 8 of 8 / 7 of 7 |
| One failed request (HTTP 500 once) | first question also lost | none lost (one retry) |
| Cut-off answer | text wiped by the error | kept, marked "cut off" |
| 6 lines 150 ms apart | 1 of 3 answered | 3 of 3, in order |

- **Candidate mode.** The hidden `interviewee` mode is now a picker mode, **Candidate** (`CAND`): first-person replies to the interviewer's questions, examples only from saved knowledge (résumé, job description), never invented experience. The Q&A panel shows "They may ask" and "Ask them".
- **Answers queue instead of cancelling each other.** Automatic questions are answered one at a time, in order; every question in a line is answered, not just the last; an interviewer's answer key is no longer cancelled by the candidate's next question. A manual ask still pre-empts. At most 3 wait; one older than 20 s is dropped at its turn.
- **Long utterances are no longer cut into pieces.** With streaming speech-to-text the client's 6 s segment cap (meant for uploaded audio) ended the turn, so a long question was detected and answered in fragments (22 spoken lines became 33 transcripts in the harness). The transport now owns turn boundaries.
- **Question detection.** Requests without a question mark ("I'd like to hear about…", "Describe a time…") are detected. Questions people put to themselves ("Where do I even start?", "How should I put it?") are ignored. The same question within 10 s is not answered twice.
- **Provider faults.** One retry on a network error, 5xx, 408 or 429 before any text arrived; first-token timeout 15 s (30 s for web-grounded answers); a malformed stream event before any text is skipped and an unusable stream is reported as a provider error, not "check your connection"; a cut-off answer is kept as `answer.completed` with `partial: true`.
- **Glasses.** A new suggested question pops up in ambient display (top one only, never over an answer, at most one per 20 s). Only session-ending errors clear an answer; others show as a 6 s notice. A newer answer waits until the current one has had its reading time (`+1` mark).
- **Suggested questions** are marked once said aloud and then dropped, expire after 3 minutes, and clear on a mode change. A copilot reply with bad JSON no longer loses that stretch of speech.
- **Prompts.** With an unknown speaker in Interviewer mode Helix gives a plain answer, never an answer key. The interviewer fairness rule and the Candidate no-invention rule survive a custom mode prompt. Brief length no longer contradicts the three-part answer key. Knowledge search uses the bare question.
- **Phone.** A wearer question that got an answer key no longer says "Not auto-answered".
- **After an independent review of the diff (ten findings, all fixed with tests):** a question still queued or streaming counts as a repeat at any age, and the 10 s window runs from when its answer finished; short follow-ups ("Can you give an example?") are answered again once other speech came in between; proactive remarks never take a queue slot from a question; "Give me time to think." and "I want you to take a look at the doc" are no longer read as questions; "What's the term for that?" and "What else?" are no longer treated as rhetorical; an answer with a dropped stream event mid-way is marked cut off; a content-filter stop is reported as a provider error, not as a cut-off answer; an error mid-answer marks that answer cut off on the phone and glasses, where before it stayed "answering"; a glasses answer that waited more than 30 s behind another is dropped from the glasses (it stays in the phone feed).

Device-only gates, not run: suggestion pop-up timing and title widths on G2; speaker separation with the real microphones (everything about who asked depends on it); real model quality of answer keys, candidate replies and suggestions; the 10 s repeat window and the rhetorical-question list against real transcripts.

## v0.13.2 — microphone: foreground overload guard, per-event probe, non-blocking knowledge search

Report (real iPhone, screen on or locked): 20–60 s after listening starts, captions stop, the phone page stops responding and the phone heats up. A USB system log showed each microphone call going from 0.5–1 ms to 36–47 ms after one long call at the first answer request, with about 25 calls a second served against 42 arriving. **The root cause is not confirmed and nothing in this release was run on a phone.** Evidence: `npm run check` (conversation-sdk 435 tests, gateway 104, g2-plugin 357), Node and JavaScriptCore timings on a Mac, and a desktop-browser simulation (`qa/mic-guard.html`).

- **Saved-knowledge search no longer blocks the page.** It ran in one task at every answer, re-tokenized the whole archive and deep-copied every match: 462–654 ms on a 5 MB synthetic archive (Node on a Mac). It now uses a cached token index (`history-retrieval.ts`) and runs in ~5 ms slices (`retrieveAsync`, `warmRetrieval`): 10–16 ms total for the same query, index built once in about 190 ms of slices, longest slice 7.6 ms. Results are byte-identical to the old search on 470 random queries, including after history changes. An answer waits at most 2.5 s for the search (`knowledgeSearchDeadlineMs`); after that it goes out without saved knowledge and `memory-search-timeout` is counted. The index retains about 12 MiB for that archive (Node heap figure). On the phone, turning "Use saved knowledge in answers" off had stopped the freeze, which is why this is the first suspect for the long call. Diagnostics: `memory-search`, `memory-search-timeout`, `memory-index`, `memory-block`.
- **Overload guard on screen.** The 0.13.1 pause only worked on a hidden page. Now, when audio arrives below 72 % of this phone's normal rate in steady 2 s windows and a second signal confirms a backlog (a bridge ping unanswered for 1.5 s, a bridge call pending 3 s, or a late timer), Helix commits the current turn, closes the microphone, waits until audio events stop (at least 1 s closed, 0.5 s quiet, 10 s at most) and re-opens it. The third flush within a minute becomes a 30 s pause (doubling to 4 minutes) with a message on the glasses and the phone. A slow stream with no second signal gets one flush after 16 s and is then accepted as this phone's normal rate. Pause, stop and hold always win. Log lines: `audio-overload`, `audio-flush`, `audio-resume`.
- **The Even SDK's per-frame console line is skipped by default.** SDK 0.0.14 calls `console.log("[EvenAppBridge] EvenHub event:", event)` for every event, audio frames included (pinned by a test that loads the installed bundle). If the host forwards console output to the native side, that is about 42 messages a second carrying the audio. The diagnostics say so if the host replaces the console afterwards (`SDK audio log NOT skipped`). Whether this is the 40 ms is not known; Setup → Diagnostics → "Let the Even SDK log every audio frame" turns it back on for a comparison run.
- **Per-event probe** (`mic-probe.ts`, aggregates only, no audio or text): every 10 s the diagnostics gain a `mic` line (rate, gap between events, time in our handler, payload bytes, dropped frames, event-loop lag) and a `mic-sdk` line (which host entry point was seen, time inside the SDK before our handler, time in the SDK console line, raw payload size). A 2–3 minute run shows whether the time is in Helix, in the SDK, or outside the JavaScript call.
- **Microphone source** in Setup → Diagnostics: Glasses (default) or Phone. Untested on hardware; `app.json` gains the `phone-microphone` permission.
- Host entry point, read from the SDK bundle: the host calls `window._listenEvenAppMessage`; 0.0.14 has no window `message` listener.

Not verified on a phone: that the freeze is gone; that the WebView runs queued microphone calls between search slices; that closing the microphone drains the host queue; that bridge replies queue behind audio (the basis of the ping); the Phone source; false flushes on a weak BLE link or in a quiet room. Known and unchanged: each archived line still copies and sorts the whole session list twice (about 5 ms per line on a Mac with a 4.6 MB archive).

## v0.13.1 — lock screen: no replay of queued audio

Report: after locking the phone, captions stop within a minute; on unlock the page is frozen or white and the phone is hot.

- **Cause reproduced in `qa/perf.html` (`window.__burst`)**: while the WebView is suspended the microphone events queue up, and on resume they arrive at once. Helix processed all of them: after a 5 minute pause it uploaded 21 MB of stale audio in a burst (3,393 socket sends) with the main thread blocked for 4.7 s (Chrome, 4x CPU throttle, measured on the 0.12 line). With the fix the same resume uploads only live audio and the longest block is 0.4 s.
- **Audio intake** (`controller.audioRealtimeGuard`, on in the app): microphone audio is accepted only at its real-time rate (2 s burst allowance); a queued backlog is dropped before the PCM is converted and logged as `audio-backlog`. At most 3 s may wait for the session.
- **Batching:** 20 ms frames are handed to the session in ~100 ms batches (one hand-off instead of five promise chains).
- **Suspension detected without a visibility event:** 15 s without a timer runs the resume path (glasses re-push, microphone re-open, stale socket check) and logs `suspended`.
- Private builds are still stopped by the Even app shortly after the phone locks (Even docs, Private Testing); staying alive while locked needs a Beta or published build.
- **Overload pause** (from a system log of a real iPhone running 0.11.3 Beta, 2026-11-21): 17 s after the screen locked, every microphone event took 41–47 ms in the backgrounded WebView (0.5–0.8 ms in the foreground), back to back at 100 %, while events kept arriving faster; after unlock the page stayed frozen and blank for 35 s behind that queue. No process was killed. Helix now learns the phone's normal audio delivery rate on screen; on a hidden page, audio below 72 % of it for 6 s stops the glasses microphone ("MIC PAUSED · PHONE BUSY · UNLOCK TO RESUME", `audio-overload` in the log). It comes back when the page is visible, or on a retry after 30 s (doubling to 4 minutes).
- Not verified on a phone: the resume burst is a simulation, and the overload pause is tested against the measured rates only.

## v0.13.0 — ambient glasses display, more answer providers, news-backed checks, PDFs, Notes mode, History

Nothing in this release was run on G2 glasses or inside the Even Realities app, and no live request was made to DeepSeek, Qwen, Zhipu, Moonshot, OpenAI or Omi. Evidence: `npm run check` (conversation-sdk 425 tests, gateway 104, g2-plugin 333, all with fake providers and a fake bridge), one simulator smoke run of the ambient display, and a desktop browser with a fake bridge for the knowledge transfers. The device-only gates are listed in `docs/PIXEL_GESTURES.md`, `docs/PROVIDERS_AND_SEARCH.md` and `docs/MEMORY_GUIDE.md`.

**Review fixes (after the first 0.13.0 cut).**

- PDF save is all-or-nothing (`LocalHistoryStore.replaceSession`): a PDF that does not fit the 5 MiB phone archive fails whole. Before, an empty `pdf:` document stayed in History (and was synced to the OpenAI knowledge base), and a re-import that failed had already deleted the working copy. The PDF card and the docs now state the shared 5 MiB cap.
- Ambient HUD: a wake left over from an ended session no longer closes the Connect/Mode menu opened afterwards; a MENU click that arrives after the woken menu closed itself (idle or hide) is dropped instead of becoming a tap on the blank display, which asked a billed question.
- Answer length now also sizes automatically explained terms (Brief: one short sentence, up to 200 characters; Standard unchanged, 500; Detailed: two to four sentences, 900).
- Copy and docs corrected: "Detailed" raises the sentence limit to at least 6 (it is not a minimum); the tap on the blank display asks about the last few sentences (6), not "the last minute"; "via <provider>" appears only with a non-OpenAI answer provider; on DeepSeek, search results stand in as sources when the answer carries no citation; an entered OpenAI key is available to every session; Quiet-mode captions are on the phone and in the woken HUD; `docs/MEMORY_GUIDE.md` rewritten for provider-routed search, the ambient display and current gestures.

**Glasses: ambient display (new default).** Details: `docs/PIXEL_GESTURES.md`.

- During a session the glasses are blank: no caption, views, clock or images. The start screen still shows when not connected, connecting, ended or waiting for "tap to resume"; a failed session shows the full HUD.
- Answers pop up (THEY ASKED, a requested ANSWER with "Thinking…" while pending, ANSWER KEY), page by themselves and disappear 8 s after they finish. Cues pop up as `CONCEPT` / `LOOKUP` / `CHECK` / `FACT CHECK` / `TO-DO` (concept, finished lookup, conflict, verification and fact-check verdicts, and to-do changes in Notes mode), last page at least 5 s. An answer has the display first; up to 3 cues wait and one that waited more than 45 s is dropped. Suggestions, summaries, key facts, claims and pending or failed lookups do not pop up.
- Double-tap wakes the full HUD with the menu open; double-tap on the menu, or 20 s without a glasses gesture, returns to blank. While blank: tap pages or closes a pop-up, or asks about the last few sentences when nothing is showing; swipes page a pop-up; hold is unchanged. Selecting a phone tab does not wake the glasses.
- `● listening` / `○ paused` / `○ mic off` shows in the status corner for 4 s on a mic change.
- Pop-ups and their expiry are text writes only, under the existing debounce and write pacing; wake and hide are one page swap each.
- Setup → G2 controls → "Always show the glasses HUD" restores the previous HUD (stored as `helix.glasses.display.v1`, applies live).
- Simulator (evenhub-simulator 0.9.5, `scripts/qa_ambient.mjs`, fake provider): the blank frames had 0 lit pixels; the run printed `G2_AMBIENT_SMOKE_PASSED`. Simulator only, not hardware acceptance.

**Answer providers: DeepSeek, Qwen, Zhipu GLM, Moonshot Kimi.** Details: `docs/PROVIDERS_AND_SEARCH.md`.

- Six new profiles for answers and copilot through Chat Completions: `deepseek`, `qwen` (Beijing), `qwen-intl` (Singapore), `zhipu` (bigmodel.cn), `zai` (Z.ai), `moonshot`. Base URLs are fixed; all six origins are in the `app.json` whitelist. Per-provider differences (thinking switch, token-limit parameter, streaming usage, JSON mode) are explicit in `provider-registry.ts`.
- A DeepSeek, Qwen, Zhipu or Moonshot key joins a session only when that provider is selected for answers; an entered OpenAI key is available to every session for OpenAI-only features (search fallback, knowledge base, OpenAI transcription). No key is written to the settings record, and each is sent only to its own provider's URL. Setup → API keys → "Test provider key" sends one small request.
- A session no longer needs an OpenAI key (for example DeepSeek with Deepgram or Soniox). Connect names the missing key; Setup lists what is reduced without OpenAI (Responses API, model-list check, vector store, OpenAI transcription). History → Generate summary and OpenAI PDF parsing stay on an OpenAI model. A model id from another provider is replaced with a visible "Model switched" notice. Tap-to-resume accepts any key the selected session can use.
- Provenance (endpoint id, URL, provider, model) names the real provider, e.g. `deepseek-direct`.
- Cost estimates: DeepSeek uses its published peak rate (an upper bound); Qwen, GLM and Kimi show "price n/a".
- Built from provider documentation read on 2026-11-19 and tested with mocked responses only. Not added: Doubao and SiliconFlow (parameters could not be verified) and the mainland Moonshot host.

**News-backed fact checks.**

- Setup → Copilot → "Prefer latest news in fact checks" (`newsSearch`, on by default). The check lanes themselves are still opt-in. The prompt carries today's date, and time-sensitive claims (English and Chinese keywords) are marked `recency: "news"`. With the lane enabled, statements about current events also qualify, so it runs somewhat more checks.
- Citations carry `publishedAt` with `dateSource: "search"` (DeepSeek, Zhipu) or `"model"` (OpenAI, only for a URL that is a real citation). A verdict without a real source is still "uncertain".
- Search route: DeepSeek `deepseek_web_search`, Zhipu Web Search API (`oneMonth` for time-sensitive claims, widened once), OpenAI Responses `web_search` (no recency parameter, so prompt-only). Qwen, Z.ai and Kimi fall back to OpenAI search when an OpenAI key is entered; otherwise the automatic lane stays silent and Verify says no web search is available. Setup shows which applies.
- Phone: Checks cards show "latest news" and source chips with site and date, plus "via <provider>" when a non-OpenAI answer provider is selected. Glasses: a news verdict reads `news check` and its pop-up ends with `Src: site · date · +n` for the newest dated source.

**Answer length.** Setup → How Helix should help → Answer length: Brief / Standard / Detailed (`answerLength`, default `standard`). It drives live answers (sentence cap, wording, output tokens), copilot lookups and proposals, web-check verdicts and concept explanations. Standard sends the same prompts and limits as before (tested). Detailed lets an ambient cue use 6 pages instead of 3. Not covered: the legacy insight lane's explanation cap and the summary bullet counts.

**Knowledge: transfers fixed, Omi automatic import, PDFs.** Details: `docs/MEMORY_GUIDE.md`.

- **Export fix:** export clicked a hidden download link and always reported "Prepared …", although the Even bridge has no file-save API. It now tries a browser download (outside the embedded WebView), the share sheet, the clipboard, then an in-page Markdown view, and says which one happened.
- **Note import fix:** one unreadable file used to reject the whole batch without a message, and notes past 200 were dropped silently. Each file is now read on its own and gets a result row; the picker no longer filters by type; paste and `https://` link import are fallbacks (link import is expected to fail inside the Even app, where only whitelisted origins are reachable).
- **Omi automatic import** (new, off by default): at startup, on return to the foreground and every 30 min while open; retry 5 min after a failure. The switch and last outcome are stored under `helix.omi.auto-import.v1`; the key is not. An unreadable Omi conversation is skipped and counted instead of failing the import.
- **PDF → Helix** (new): up to 20 PDFs per batch, 30 MB each, 400,000 characters kept per PDF, per-file progress and Cancel. Parser choice: on the phone (pdf.js 4.10.38, lazy-loaded, text layer only, first 500 pages, no OCR) or with OpenAI (Files API upload with `purpose=user_data`, Responses `input_file`, upload deleted afterwards; "Add a PDF by link" passes the URL to OpenAI). Parsed text is saved as a history session tagged `pdf` with page numbers, found by the existing keyword retrieval, and synced to the OpenAI knowledge base when that is in use.
- **Package size:** pdf.js adds about 1.8 MB of lazily loaded chunks to the build, so the `.ehpk` grows: `npm run pack:g2` on 2026-11-19 produced a 1,534,915-byte `helix-g2.ehpk` (not committed).

**Notes mode (new, ninth picker mode).** Details: `docs/MODES.md` → Notes.

- Mode id `notes`, tag `NOTES`. Preset: summary, people and web search on; concept cards, conflicts, suggestions, "answer things people mention", claims and automatic answers off; plus `noteTaking`, a preset flag without a Setup switch.
- The copilot lane returns `todoOps` (add / update / complete / remove, each with a verbatim quote) and `notes`. An item whose quote is not found in the recent speech is dropped; at most 4 to-do changes and 3 notes per pass; a session holds up to 60 to-dos and 80 notes. A repeated or reworded item updates the existing one. Provenance per to-do: transcript id, quote, speaker, model, prompt version `notes-1`.
- Spoken commands on the wearer's own lines are applied on the phone without a model call: add (with owner and due date), complete, reopen, change owner, change due date, rename, remove; basic Chinese forms for add, complete and remove.
- Phone: Summary tab leads with the editable list (check, edit text / owner / due, reorder, delete, where each item came from) and the notes. History shows and edits the saved list; Markdown export writes `## To-dos` as task checkboxes and `## Notes`, and import reads the to-dos back.
- Glasses: one line per change (`TODO + …`, `TODO ~ …`, `TODO done: …`, `TODO open: …`, `TODO removed: …`). On the ambient display it pops up under `TO-DO` and expires like the other cues; in the woken HUD the SUMMARY view is `TO-DO` (view list, header, menu item `To-do`).
- On DeepSeek, Qwen, Zhipu and Moonshot the schema, including `todoOps` and `notes`, travels in the prompt (no strict JSON schema there); replies are validated the same way.
- Not run against a live model: the capture prompts were tested with mocked replies. Voice commands are pattern matches, so a mis-transcribed command is missed and an ordinary sentence that starts like one can change the list.

**History: summary after each conversation, cleaner list, one scroll.** Details: `README.md` → History.

- A session record is created with its first content (a saved line, summary item, to-do or note), not at Connect. Helix records with nothing in them, left by earlier versions (one per Connect or resume), are removed at startup. Tap-to-resume within 30 minutes continues the interrupted session: the parts are merged into one record, including one to-do list and one set of notes.
- When a session ends with at least 40 characters of speech and an OpenAI key in the session, one call (`session-digest-v2`) writes title, overview, summary, key facts and concepts; model, prompt version, endpoint, latency and time are stored as `session.recap` and shown in the session view. Otherwise the title is derived on the phone (never the first thing said) and Generate summary retries. With a DeepSeek, Qwen, Zhipu or Moonshot answer provider the call still goes to OpenAI with the default copilot model; imported sessions and PDFs keep their own title when a summary is generated for them.
- Cards are grouped by day and show title, time and duration, overview and labelled counts ("10 speaker turns · 2 Helix answers", plus to-dos and notes). PDF documents are listed last under Documents, described by page count and parser.
- Select → Remove for several sessions, Remove in the session view; both confirm in the page (no `window.confirm`, which can block the WebView), and so does Knowledge → Delete from OpenAI. Removal deletes the record, its shards, its to-dos and notes, and its file in the OpenAI knowledge base (immediately with a key, otherwise at the next Sync).
- History → "Let the knowledge base read history" is the existing `useLocalMemory` setting (Knowledge → "Use saved knowledge in answers"). Off: nothing saved is read for answers, and Sync to OpenAI is refused. It covers everything in the phone archive, imported Omi conversations, Obsidian notes and PDFs included; the note under the switch says so.
- Editing a saved session's to-dos does not touch `updatedAt`; the OpenAI sync stamp now includes a hash of the to-dos and notes, so an edit marks the session as changed. Sessions without a notebook keep their old stamp (no re-upload).
- The document is the only vertical scroller (tab bar sticky at the top, composer sticky at the bottom); the Setup fields, the PDF card and the notebook add no scroll container of their own (tested against the stylesheet).
- Not verified: the summary call with a live model, and the History page inside the Even app's WebView.

**Docs:** `docs/MODES.md` and `docs/MODES.zh-CN.md` (a guide to all nine modes), `docs/PROVIDERS_AND_SEARCH.md`, a rewritten `README.md` and a new `README.zh-CN.md`. The app UI is still English only, so `supported_languages` is unchanged.

## v0.12.1 — cooler phone during long sessions

Even's docs state no CPU, heat, memory or update-rate limits (Display, Device APIs, Networking, Background & Lifecycle, App Submission checked 2026-11-19). Measured in `qa/perf.html`, Helix's own JavaScript uses about 4 % of one core while listening, so the load that heats the phone is mostly radio and native work that Helix triggers. Reduced:

- **Idle gate on the audio uplink:** realtime transcription streamed ~64 KB/s (24 kHz PCM, base64) for as long as the mic was open, silence included. After 3 s of silence with no words the uplink now pauses; a sound slightly above the noise floor resumes it and the previous 0.8 s is sent first (`idleGate`, `onUplink`).
- **Glasses writes:** captions at most once a second (was 500 ms): 137 → 85, 128 → 77, 123 → 61 writes per minute over the first three minutes of the same simulated conversation.
- **History saves:** live-session saves every 10 s (was 3 s); still flushed on pause, stop, hide and page close.
- **Phone UI:** at most 4 renders a second during a session; the listening dot, mic bars and live caret no longer animate forever.
- **Diagnostics:** the heartbeat (every 10 s) is its own ~300-byte key instead of rewriting the whole log; the log adds per-10 s counters (`audio`, `render`, `uplink-pause`, `timer-late`) to show what the phone was doing before a freeze.

## v0.12.0 — one page scroller, OpenAI knowledge base

- **Phone layout:** the whole page scrolls (status, mode bar and the glasses mirror scroll away); the tab bar sticks to the top and the Answers composer to the bottom. Before, only the tab panel scrolled, in the space left under the open mirror.
- **Knowledge base for answers** (Knowledge → Memory): *On this phone* (the existing BM25 lookup over saved sessions, default) or *OpenAI knowledge base*: saved sessions are uploaded as Markdown files to a vector store in the user's own OpenAI project (`packages/conversation-sdk/src/openai-knowledge.ts`: Files API, `POST /v1/vector_stores`, `/vector_stores/{id}/files` with 300-token chunks, `/vector_stores/{id}/search`). Each answer searches the store with the question (1.5 s budget) and quotes the passages to the model exactly like local memories (`[M1]` citations); on no match, error or timeout it falls back to the phone lookup. Sync is manual and incremental (new / changed / deleted sessions), resumable, and the phone stores ids only (`helix.openai.knowledge.v1`). "Delete from OpenAI" removes the files and the store.
- Uploading is opt-in: nothing is sent until the user selects the OpenAI option and taps Sync.

## v0.11.4 — paced glasses writes (Even docs + community advice)

Even docs (Display & UI System): an `updateImageRawData` result of `success` means the update was accepted, not displayed; no concurrent image sends; 100 ms is the floor between image sends; a full-screen image takes about 800 ms. So awaiting the bridge promise is not an acknowledgement from the glasses.

- Every glasses write is followed by a pause before the next one: 80 ms by default, at least 300 ms after a page create / rebuild, and after an image 100 ms + 800 ms x (image area / 288x144) (splash ~810 ms, mascot ~130 ms).
- Setup → Diagnostics → "Pause between glasses updates": 80 / 250 / 500 / 1000 ms, applied live and saved on the phone, to test on hardware whether slower writes stop a freeze. The log records the setting at every start.
- Private builds: per Even docs (Private Testing) they survive backgrounding only briefly and can vanish after the phone locks; lock survival is validated in Beta Testing.

## v0.11.3 — glasses images only on a switch

The mascot no longer follows each answer (thinking / speaking). Images are sent when the page is drawn and on a switch: connect / disconnect, listen / pause, mode, error; mascot at most once per 8 s. Measured in `qa/perf.html` over 2 min of simulated conversation: 0 image writes per minute while listening (6 at startup), text writes unchanged at ~138 per minute. `mascotAnimation: true` restores the old behaviour (QA scenes only).

## v0.11.2 — glasses link discipline (from the first on-device freeze log)

The 0.11.1 log of a freeze showed no main-thread stall: one minute into listening a `textContainerUpgrade` took 3.5 s, a `rebuildPageContainer` was still pending, and the page was gone within 10 s. The slowdown was on the Even bridge / glasses link side, not in Helix's JavaScript.

- **One glasses write at a time.** Text, image and page writes share one queue (text and image writes used to overlap).
- **Back-off.** A write slower than 1.2 s pauses images and slows captions for 30 s; two slow image writes turn pixel art off for the session (`glasses-backoff` in the log).
- **Setup → Diagnostics → "Pixel art on the glasses"** switch (text-only HUD when off; saved on the phone).
- **Log:** glasses write counts and slowest answer per 5 s heartbeat, every page rebuild with its reason, re-push reasons, glasses link status changes (connected / worn / in case), bridge-slow from 1.5 s, and "last alive N s before this launch".

## v0.11.1 — freeze fix and diagnostics that survive a relaunch

- **Freeze with History open during a live session.** Every saved line re-rendered History by cloning the whole archive once per session (quadratic). Measured in `qa/perf.html?per=12&tab=history` (626 short sessions, 2 MB, Chrome 4x CPU throttle): main thread blocked 49.3 s of 60 s with single blocks up to 11.7 s before; 5.6 s of 60 s, longest 0.6 s (startup) after. History now renders at most once a second, only the view on screen, with cached keyed rows; `LocalHistoryStore.getSession / entryCount / sessionIdOfEntry` answer for one session without cloning.
- **Diagnostics persisted through the Even bridge** (`helix.diagnostics.v2`): on iOS the WebView's own localStorage was empty on the next launch, so the previous run left no trace. The log now also records main-thread stalls (>= 1.5 s late 1 s tick while on screen), the last controls tapped (ids only), and Even bridge calls that are slow (>= 3 s) or never return (>= 8 s). Heartbeat every 10 s. The report header carries the app version.
- **Not connected after a reload:** an action without a session now raises a "tap to connect" banner (phone) / prompt (glasses) instead of only failing.

## What's new in v0.11
- Glasses: one BODY box with the view text on the left and, inside the same box on the right (142 px), the current mode (bright) and the view list (LIVE / ANSWER / ASK / CONCEPTS / SUMMARY / CHECKS) with ▶ on the current view and unseen counts (①–⑨, ● for a changed summary). Double-tap turns that list into the menu (Answer, Verify, views, Mode ▶, Pause/Resume, Stop, Close); while not connected the menu offers Connect and Mode.
- Phone: Connect / Listen / Pause / Stop fold away (Controls chip, remembered); the glasses mirror shows the new layout.
- History: one row per session; a session opens to four tabs: Summary (with Generate summary for sessions without one), AI cues (answers with their question, checks, concepts), Transcript, Mindmap.
- Modes: each mode's system prompt is editable in Setup (Save prompt / Reset to built-in).
- New pixel logo (helix strands): `docs/assets/helix-logo-512.png`.

## What's new in v0.10 (modes + vibrant glasses)
**Conversation modes**, switchable live from the phone (mode chips under the controls) or the glasses (double-tap → Mode ▶). A switch applies the mode's presets and keeps the session running.

| Mode | What Helix does |
|---|---|
| Meeting | Decisions, owners, numbers; answers questions others ask; ASK THEM prompts |
| Technical | Precise engineering answers (numbers, assumptions, trade-offs); concepts, claims, look-ups; PROBE prompts (failure modes, limits, test evidence) |
| Interviewer | You run the interview: your own questions get an **answer key** on the glasses (§ ANSWER KEY: strong answer / probe / red flag); PROBE follow-ups; candidate claims to verify; summary of evidence. Only job-relevant evidence, never protected characteristics |
| Partner | Personal talks: CHECK IN prompts (listening, gentle questions), what matters to them in the summary; no fact-checks, concepts, web look-ups or auto-answers |
| Negotiation | Terms, offers and concessions on the table; questions that uncover interests; position changes flagged |
| Learning | Concepts (up to 5 per pass), study-note summary, clarifying questions |
| Social | Light follow-ups, quick look-ups, no claim checks or auto-answers |
| Quiet | Captions and a running summary only; ask when you want help |

**Glasses HUD redesign** (simulator-verified, 576×288, 16 green levels):
- Pixel-art images: Hex the owl-bot in the header shows idle / listening / thinking / speaking / error; a mode badge on the right; a splash (owl + HELIX wordmark + mode) while not connected. Images are 8-bit greyscale PNGs sent only when they change (~6 per minute in the perf harness; mascot at most every 2.5 s). Image containers are opaque, so the splash lives on its own page.
- Brightness hierarchy: bright title, dim right-aligned status, rounded 2 px body card, mid-bright caption.
- Glyphs verified on the G2 font: circled numbers ①–⑤ for prompts, § for answer keys, ♥ ★ ■ □ ▁–█ and more available.
- If the host rejects images 3 times, the HUD falls back to text-only with a mode tag (e.g. "· TECH").
- v0.10.1 phone: "On your glasses" is open by default and draws the same display as the glasses (mascot, mode badge, splash, bright title + dim status, rounded card, caption); collapsing it is remembered.

## What's new in v0.9.1 (iOS: long meetings + lock screen)
- History chunks: a session is stored in chunks of 100 entries; a live save rewrites only the last chunk. 90-minute meeting benchmark (simulated 12 lines/min + answers, 3 s save batches): v0.9.0 wrote 469 KB/min by minute 90 (20.8 MB total) because each save rewrote the whole growing session; v0.9.1 stays under ~80 KB/min (5.2 MB total). v0.9.0 single-shard sessions are read as is and split on their next save.
- iOS page-kill detection: a 30 s heartbeat (status, minutes, DOM size; no transcript) tells a normal close apart from iOS terminating the backgrounded WKWebView. Setup → Diagnostics shows "Last run: ended unexpectedly · … after N min in the background" when that happened.
- After such a reload the glasses still offer the interrupted session (as in v0.8): a ring click resumes it with the keys saved on the phone.

## What's new in v0.9 (battery + background)
Measured with `apps/g2-plugin/qa/perf.html` (production bootstrap, simulated G2 + realtime STT, 2 MB archive, Chrome 4x CPU throttle, 60 s live session):

| | v0.8 | v0.9 |
|---|---|---|
| Main thread busy | 34.4% | 15.8% |
| History written | 60.8 MB/min (whole archive per utterance) | 0.1 MB/min (per-session shards, 3 s batches) |
| Layouts / style recalcs | 35 / 67 per s | 7 / 16 per s |
| Glasses BLE writes | 3.8 per s | 2.1 per s |

- History storage v2: one key per session + small index; migration from v1 runs in the background on first launch.
- Animations stop when idle (transform-only equalizer, mascot plays briefly on state change, viewport-sized scanline layer).
- Phone renders are batched to one per frame and skipped while hidden; glasses clock shows minutes; caption writes every 500 ms.
- Background/lock: history is flushed when the page hides or freezes; on return the glasses page is redrawn, the mic re-armed and a stale realtime socket replaced. Setup → Diagnostics keeps a copyable lifecycle log (no keys or transcripts).

## v0.8 notes

## What's new in v0.8
- **Glasses-first HUD:** header · body · rolling caption that flows across sentences. Views: Live, Answer, Ask them, Concepts, Claims, Summary, Checks.
- **Ring/temple gestures:** single press = context action (verify highlighted claim/concept, ask highlighted question, next page); double press = native list **Menu** (scroll to move, press to select); long press = push-to-talk; swipe = views/pages.
- **Three question kinds:** questions others ask you get a direct answer ("THEY ASKED"); questions you could ask them appear as prompts ("ASK THEM"); info needs hidden in statements get a lookup/proposal. Your own questions are not auto-answered (uses the Even app's per-frame speaker role).
- **Verify on glasses** for claims and concepts, with sourced verdicts mirrored to Checks on the phone.
- **Phone ↔ glasses sync:** "On your glasses" mirror strip; the phone follows ring navigation, and phone tab taps move the glasses view.
- **History as sessions** (summary, key facts, people, concepts; clean transcripts), **Knowledge** tab (Omi · Obsidian · Helix with transfers and a knowledge map; Obsidian Markdown with Mermaid diagrams; export to Omi via its developer API), **People** tab.
- **Background/resume:** the glasses page is redrawn and the mic re-armed when you return to Helix; after an Android cold start you get a "tap to resume" prompt instead of a blank app.

## v0.7 notes

## What's new in v0.7
- **Models:** current OpenAI lineup (GPT-6.1 Terra default, GPT-6 Luna, GPT-6.1 Sol, GPT-6 Astra) plus legacy GPT-4.1/4o, or a custom ID. Selections save immediately and survive sessions. Reasoning models send `reasoning.effort` (`none` for Terra/Luna).
- **Transcription:** OpenAI Realtime `gpt-live-transcribe` streams audio while you speak (default, lowest latency). `gpt-transcribe`, whisper-1 and gpt-4o-mini-transcribe remain; whisper-1 and gpt-4o*-transcribe shut down 2027-02-26.
- **Timing and cost:** each answer shows speech→text, first word, end-to-end and cost from provider `usage` at list prices (checked 2026-11-07, `model-catalog.ts`). The header totals session cost. Unpublished prices show "price n/a", never a guess.
- **Grounding:** time-sensitive asks (lead times, prices, availability) use OpenAI web search with clickable citations. Local memory uses BM25 with stemming and reports "N matches of M searched".
- **Copilot lane** (phone only, default model GPT-6 Luna): rolling summary, Concepts tab (e.g. CDTF), conflict detection, suggested questions across the whole conversation, and implicit asks found in statements (e.g. "Jetson lead time is long" → web lookup; "16 GB RAM + 1 TB SSD" → proposed answer). Verify any answer, bullet or point on demand.
- **Rehearsal:** play scripted interview, hardware-planning or stand-up conversations through the live pipeline (Setup → Rehearsal). Live harness: `scripts/live-rehearsal.mjs` (see [docs/REHEARSAL.md](docs/REHEARSAL.md)).
- **UI:** pixel-art redesign with tabs: Answers / Concepts / Summary / Q&A / Checks / Setup / History.

## v0.6 notes

Conversation intelligence for Even Realities G2. The plugin runs inside the Even Realities phone app. Helix orchestration, question detection, conversation history and note selection run on the phone; the phone connects directly to selected cloud AI providers. **No Helix server, gateway, WSS address, proxy or cloud function is required.** This is not offline AI.

## v0.6 usage notes (historical)

Open **API keys & setup**, enter your OpenAI key, select **OpenAI Whisper** and **OpenAI Responses**, then Connect and Start listening. One OpenAI key supports transcription and answers. Single press asks for help with recent context; double press asks using the whole captured conversation. The phone also has separate local/global buttons. A new request replaces old answer work. Hold/release remains push-to-talk; start/pause/disconnect are on the phone and system exit remains available.

The glasses are blank when idle, with a full-width 576 × 288 text area while responding, automatic page advancement, and automatic hiding after the final page. Optional automatic explanations and sourced corrections appear temporarily only when the display is idle. Transcripts, source details and diagnostics stay on the phone. Long answers are paged instead of cut off with an ellipsis.

Local context focuses on the last six sentences and relevant earlier background. Global context uses the current session's captured transcript, stored independently from the last 50 phone feed items. Ordinary typed follow-ups retain bounded chat history. The session transcript has an explicit 96,000 UTF-8-byte limit: Helix reports when a new session is needed instead of silently discarding the beginning. Automatic/proactive responses consider both recent focus and global background.

Every answer request also has an aggregate model budget: serialized request UTF-8 bytes plus 600 output tokens and 1,024 framing tokens must fit 128,000 for GPT-4o mini or 1,047,576 for GPT-4.1 mini. This conservative byte bound is not an exact tokenizer. Oldest manual question/answer exchanges are omitted first if needed; the current transcript request, custom instructions and included local transcript memories remain intact. If those mandatory inputs alone exceed the budget, Helix reports an actionable limit before sending an answer request. Shorten the custom prompt, disable local memory, choose a larger supported model and reconnect, or start a new session. Provider context-overflow errors receive the same safe guidance without exposing upstream details. The captured transcript is never silently trimmed to fit. Responses explicitly disables automatic truncation.

The SDK preserves model IDs supplied through its freeform configuration. Verified budgets cover GPT-4o/mini (128,000) and GPT-4.1/mini/nano (1,047,576), with their documented dated snapshots. Other IDs use a provisional 4,096-token budget including the same reserves; this is a local policy, not a claim about their actual capacity or tokenizer. Small requests remain usable; oversized ones explain the provisional limit before dispatch. Helix never substitutes a different model, and provider context-overflow guidance remains the fallback for unverified models. The phone retains its existing two mini-model choices. Window sizes: [GPT-4o mini](https://developers.openai.com/api/docs/models/gpt-4o-mini), [GPT-4o](https://developers.openai.com/api/docs/models/gpt-4o), [GPT-4.1 mini](https://developers.openai.com/api/docs/models/gpt-4.1-mini), [GPT-4.1](https://developers.openai.com/api/docs/models/gpt-4.1), [GPT-4.1 nano](https://developers.openai.com/api/docs/models/gpt-4.1-nano).

Whisper (`whisper-1`) and GPT transcription (`gpt-4o-mini-transcribe`) are separate choices. Deepgram and Soniox have their own selectable transcription/key fields. GPT answer choices are Responses or Chat Completions with GPT-4.1 mini or GPT-4o mini. Conversation modes, response strategy and system prompt are configurable.

History saves completed Helix transcripts and answers on this phone. Enter an Omi Developer API key and explicitly import conversations in History; answering never calls Omi. Search English or Chinese, open original passages, and follow answer source chips. Local memory starts ON and uses bounded lexical retrieval of original transcript passages, with recorded speaker/session/source attribution and current context taking priority. It may miss paraphrases. Web fact checking starts OFF; enabling it sends candidate speech claims directly to OpenAI web search and incurs provider charges. Corrections require executed search and clickable citations. Turning it OFF aborts pending checks and suppresses late results. See the [memory and import guide](docs/MEMORY_GUIDE.md).

Automatic term explanations start ON and use the selected answer model and runtime key, with provider charges. Cards are labeled AI-generated and not web-verified; expand, open the original transcript, or dismiss on the phone. The native tap-then-hold contextual menu offers Explain term, Local answer, Global answer, Dismiss cue, and Pause / resume. The phone Shortcuts panel exposes the same actions. QuickList writing is unsupported by the inspected SDK; no fallback service is implemented and the destination choice remains pending.

Keys are memory-only by default. Explicit **save on phone** uses ordinary Even App plugin local storage, not a documented encrypted credential vault. Never embed keys in source, environment build variables, the manifest or `.ehpk`. Only each matching provider receives its key. Automatic notes without Omi are session-only, not durable storage.
