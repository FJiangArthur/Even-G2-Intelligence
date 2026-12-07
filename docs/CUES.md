# Live cues

Design and operations note for live cues (v0.17): what a cue is, when Helix shows one, how the pipeline works, and how to measure it against a reference record.

Status: the cue lane, the glasses pop-up scheduler and the replay evaluator exist and pass their unit tests. Live cues were written against Helix 0.13.2 and ported onto 0.16.1 for v0.17; the port was verified by tests only, with no provider key and no glasses. **The evaluator has not been run against a live model yet.** It needs a provider key, and so far only its dry run (a deterministic fake provider) has been exercised. No number about cue timing or quality exists until someone runs it with a key, and nothing here has been checked on G2 hardware (see [Device-only gates](#device-only-gates)).

## What a cue is

A cue is one finished, self-contained finding about something that was just said. It brings a fact that nobody in the conversation stated to bear on the speech: a correction, a calculation, sourced evidence, a precondition, a definition. The wearer reads it in about two seconds while still listening.

A cue is never advice, never a question, never a suggested reply, and never a restatement of what the speaker said.

Each cue has a title and a body:

- **Title**: the finding itself, not a topic. "Tower is 330 m, not 500 m", never "About the tower". No final period. The prompt asks for at most 8 words and 45 characters in English, or 20 characters in Chinese; code cuts anything over 60 Latin or 28 CJK characters at a word boundary (`CUE_LIMITS.title`, `titleCjk`).
- **Body**: one or two sentences. First the fact, with a named source when it is a number or a public claim; then how it bears on what was said. At most 300 Latin or 180 CJK characters, both in the prompt and as the hard cap (`CUE_LIMITS.body`, `bodyCjk`); a longer body is cut and ends in "…".

The contract is `CopilotCue` in `packages/conversation-sdk/src/copilot-types.ts`. Besides the text, a cue carries its `trigger` (the spoken words, verbatim, at most 400 characters), `transcriptId`, `speaker`, `spokenAt`, `latencyMs`, `grounded` (`web` or `model`), `sources` (at most five), `priority`, `model` and `promptVersion`.

### The eight types

Listed in display priority order, highest first. The examples are invented.

| Type | Tag (phone, History, woken HUD) | When | Speech | Cue |
|---|---|---|---|---|
| `correct` | FIX | A spoken fact, figure or name is wrong | "Sound travels about a kilometer a second in air." | **About 343 m/s in air, not 1 km/s** · Sound moves at roughly 343 m/s in air at 20 °C; about 1.5 km/s is its speed in water. The spoken figure is three times too high. |
| `math` | MATH | Arithmetic on spoken numbers; a lead time becomes a date | "Twelve seats at 49 a month, so call it 5,000 a year." | **12 × 49 × 12 = 7,056 a year** · Twelve seats at 49 a month is 588 a month, or 7,056 over a year, about 2,000 more than the 5,000 quoted. |
| `counter` | COUNTER | Sourced evidence undercuts or qualifies a claim | "Everyone knows we only use ten percent of our brains." | **Imaging shows the whole brain in use** · Brain imaging finds activity across virtually all regions over a day, and neurologists treat the ten-percent figure as a myth. The claim does not hold. |
| `answer` | ANSWER | A factual question was asked aloud and nobody answered | "What's the boiling point of nitrogen again?" | **Nitrogen boils at −196 °C (77 K)** · Liquid nitrogen boils at about −195.8 °C at normal pressure. That is the number asked for. |
| `background` | CONTEXT | A product, part, standard, place or event was just named | "We could run it over LoRa." | **LoRa: long range, very low data rate** · LoRa is a sub-GHz radio modulation that reaches kilometers on little power, at data rates from about 0.3 to 50 kbit/s. Enough for sensor readings, not for audio or video. |
| `caveat` | CAVEAT | A plan or technical claim has a precondition, limit or pitfall | "We'll just store the timestamps as local time." | **Local time repeats when clocks go back** · With daylight saving, one local hour occurs twice each autumn, so local timestamps can be ambiguous and sort wrongly. Storing UTC avoids it. |
| `support` | EVIDENCE | Sourced evidence backs or quantifies a claim | "Handwashing really does cut down on stomach bugs." | **CDC: handwashing cuts diarrhoea 23–40%** · The US CDC reports that handwashing education lowers the number of people who get sick with diarrhoea by about 23–40%. That is consistent with the claim. |
| `define` | TERM | Jargon or an acronym the argument depends on | "The p99 is what's killing us." | **p99 = the slowest 1% of requests** · p99 latency is the response time that 99% of requests beat, so it describes the worst 1%. Here it means the tail, not the average, is the problem. |

## When Helix cues, and when it stays silent

Silence is the default. Most passes over new speech return nothing.

A cue is wanted only when all of these hold: the trigger is a complete statement or question; it is about the public, technical or factual world; the cue adds a fact, number, source, mechanism or precondition the speakers did not say; and that fact could change what is said or decided next. Strong signals are a speaker hedging on a checkable fact ("I think it's about…"), a number with a unit, lead times and prices, "A or B" comparisons, and speakers disagreeing about a fact.

Helix stays silent on: greetings and small talk; backchannel and fillers; opinions, taste and judgement calls; personal anecdotes; scheduling and logistics; named private individuals and colleagues; the speakers' own private systems and figures; forecasts; topics explicitly deferred; rhetorical questions; repeated statements; everyday idioms; and garbled or cut-off fragments.

The full rules are the detect prompt, `cueInstructions()` in `packages/conversation-sdk/src/cues.ts`. Each conversation mode can add a focus (`cues` in `modes.ts`), for example specs and lead times in Technical mode.

## Pipeline

```text
final transcript line
  -> speech gate (local, free)          cues.ts  isCueFiller / speechGate
  -> detect pass (copilot JSON request) copilot.ts run / applyCues
       needsWeb = false -> cue emitted, grounded "model"
       needsWeb = true  -> web-grounded write (one search request)   cues.ts writeCue
                           cue emitted only with real citations, grounded "web"
  -> onCue(cue) -> phone Cues list and glasses pop-up scheduler      glasses-hud.ts
```

**1. Speech gate.** Every final transcript line goes to `ConversationCopilot.submit()`. The gate (`isCueFiller` in `cues.ts`; the transport's own `isBackchannel`, which decides what counts as a monologue, is a different and narrower list) holds back only speech that cannot carry a cue: a line with no letters or digits; a line made only of fillers ("Yeah, right, got it", "对对对"); or a bare fragment of one or two words (at most three CJK characters) that has no digit, no number word, no question mark and no named thing (a capitalised, all-caps or Latin-script term inside CJK speech). Any line with a digit, a question mark or a number word, and any short complete statement, passes: the model, not the gate, decides whether it deserves a cue. Held-back speech is flushed once eight lines pile up or the oldest is 30 s old (`CUE_TIMING.gateFlushLines`, `gateFlushMs`), so the summary still stays current.

**2. Detect pass.** Once a substantive line arrives, a pass starts 1.2 s after the latest line (so fragments of one sentence arrive together), at most 4 s after the first substantive line, and at least 3 s after the previous pass. The cue candidates are one section of the same JSON request that produces the summary, concepts and claims; there is no separate detect call. The model returns up to three candidates, each with a type, a verbatim `trigger`, a draft title and body, `needsWeb`, a search `query` and `confident`.

Every candidate is validated in code, because model output is untrusted. The trigger must quote recent speech, and the cue is attributed to the line that best contains it. A card with a question mark, an advice opener, second-person address or talk about transcription or search is dropped. At most two cues attach to one line, and only of different types. Repeated triggers and titles are dropped. An `answer` cue is dropped when the answer lane already started an automatic answer for the same line. The trigger must be found in the speech this pass read as new (`newSpeech`), not in the earlier conversation it was given for context: a card about a sentence an earlier pass already analysed is dropped (v0.17 fix; before it, a late card could attach to a line up to 50 lines back).

**Language.** A cue is written in the language of the sentence it responds to, not the language of the session or of the surrounding talk (0.16.1 sessions can be mixed-language). The detect prompt says so, and for a web-grounded write the code decides: `cueLanguage()` in `cues.ts` reads the dominant script of the trigger line and passes it to the write as the language to use. Speech-recognition spellings are treated as hints, as in the rest of the copilot (`SPEECH_RECOGNITION_RULE`), and a card never mentions the transcript, the recognition or the search.

**Monologue.** When the transport marks a line as part of a monologue (one speaker going on for a while in a mode that is not Interviewer or Candidate; `monologue()` in `direct-transport.ts`), the answer lane does not answer the questions in it, because they are the speaker's own. The cue lane follows: such a line gets no `answer` cue and no proposal. Factual cues about it (a wrong figure, a sum, a definition) are still allowed.

**3. Web-grounded write.** A candidate that does not need the web is emitted at once, marked `grounded: "model"`. A candidate that needs a current or sourced fact goes to a write queue: at most six wait, ranked by type priority then recency, and two requests run at a time. The write is one search-backed request (OpenAI `web_search`, or the configured provider's own search). The cue is emitted only if a search really ran and citations came back: no source, no cue. A candidate that could not start within 20 s of being spoken, or would arrive more than 60 s after, is dropped silently. With web grounding off or no search available, a web candidate is shown only when the model wrote a draft and marked itself confident. Source confirmation (`confirmCueSources`): a source is kept when the model cited it through a real citation annotation, or when a URL in the write's `used` list matches a page the search actually returned. A URL the search did not return is never accepted, at most five sources are kept, and a write with none is dropped even though the search was paid for.

Which model searches is resolved in one place, `resolveCueSearch` in `cues.ts`: the chosen cue model if it can search; otherwise the provider's search-capable model; otherwise OpenAI web search when an OpenAI key is present; otherwise nothing, and cues come from model knowledge only. Setup shows the outcome of the same resolution (see Settings).

With live cues on, the older lanes stand down so one moment gets one response:

- **Implicit-ask lookups** are not requested; cues supersede them.
- **The automatic web fact check** (`WebFactChecker`, the "Short claims are checked as you talk" switch) is not fed while cues are on, and a check in flight is cancelled; `correct`, `counter` and `support` cues cover claims. With cues off it runs exactly as before. Manual verification (tap or menu) is unaffected.
- **A question addressed to the wearer** gets exactly one of three things. A factual question the answer lane detected gets the automatic answer, and its `answer` cue is dropped. A factual question the answer lane did not answer gets an `answer` cue. A question that asks for the wearer's opinion, decision or commitment gets a proposal ("propose an answer": a reply the wearer could give), shown like a lookup result. The copilot schema allows only `propose` asks while cues are on, and code drops a proposal when the line is the wearer's own, is part of a monologue, already has an automatic answer, an `answer` cue or an earlier proposal, or is more than 60 s old; at most one proposal is started per pass. An `answer` cue for a line that already got a proposal is dropped too.

**4. Ranked, paced display.** The plugin stores each cue for the phone's Cues list and offers it to the pop-up scheduler in `apps/g2-plugin/src/glasses-hud.ts`. There is one scheduler and one policy for everything that pops up on the hidden display and is not an answer: live cues, verdicts, conflicts, to-do confirmations, proposals, the suggested line or question, and (with live cues off) concepts and lookups.

- **Form.** The hidden display is the 0.16 page: one text container over the canvas, content only, centred. A cue pops up as its finding, its explanation and one `Src:` line, with no type tag. The tags in the table above are used on the phone, in History and in the LIVE view of the woken HUD.
- **Rank.** On one scale: `correct` 8, `math` and a contradicted check 7, `counter` and a conflict 6, `answer` and other verdicts 5, `background` and a to-do confirmation 4, `caveat`, a proposal and the suggested line 3, `support` 2, `define`, a concept and a lookup 1. Waiting pop-ups are ordered by rank, then by the most recent words; at most six wait.
- **Age.** A cue is never shown more than 60 s after its words were spoken. Other pop-ups are dropped after 45 s of waiting.
- **Pace.** At most six pop-ups start per minute. 4 s of quiet separates pop-ups unless the next has rank 7 or more. A pop-up of higher rank may replace one that has been on screen at least 3 s. No pop-up starts while the wearer is speaking (their live transcript changed within 2 s, or they are holding to talk; needs speaker tags). An answer always takes the display first, and the pop-up it interrupted comes back afterwards if it is still fresh.
- **Line to say.** A suggested line keeps its 0.14 rules: one at a time, at most one every 20 s, on screen at least 10 s, tap to mark it said. Only a pop-up of rank 7 or more may interrupt it, and it comes back afterwards. Lower-ranked cues wait until it is done.
- **Superseded.** With live cues on, concepts and lookups do not pop up (they stay in their views and on the phone). Proposals do.

The 4 s gap, the per-minute cap, the ranking and the hold while the wearer speaks apply with live cues off as well; that is a change from 0.16.1, where pop-ups followed each other without a pause.

**Settings.** Setup has a Live cues switch (`copilotCues`, default on) and a cue model (`cueModel`, default the answer model) in `apps/g2-plugin/src/config.ts`. In the SDK, `CopilotSettings.cues` is off unless the host sets it, so direct SDK users keep the old behaviour. The cue model picker marks every model that cannot search the web with "· no web search" (from the provider registry and model catalog, `cueModelCanSearch`), and a note under it says who will search and write sourced cues for the current provider, keys and switches: the chosen model, a substitute ("X cannot search the web here: sourced cues are searched and written by Y instead"), or nobody, in which case it warns that cues come from model knowledge only, without sources (`cueGrounding`).

**Provenance and cost.** Every cue records its model and `promptVersion` (`CUE_PROMPT_VERSION`). Usage records arrive through `onUsage`: kind `copilot` for a detect pass, kind `lookup` for a web write.

**History.** Each delivered cue is saved with its session as a history entry of kind `cue` (`cueHistoryEntry` in `local-history.ts`, written by the plugin controller next to the fact-check entries): title and body as the text, up to five sources, and metadata `cueType`, `trigger`, `triggerSpeaker`, `grounded`, `model`, `promptVersion`, `spokenAt`, `latencyMs` and `transcriptId`. Fields are length-capped, so one entry stays under about 2.5 kB and counts against the usual 5 MiB archive limit like any other entry. The History session view lists them under "Live cues" in the AI cues tab, with trigger, source links, time, grounding, model, latency and prompt version. A session whose only content is a cue counts as having content, so History clean-up does not propose it as empty or as having little speech. Saved cues are never retrieved as knowledge for a later answer (retrieval weight 0), and Markdown export writes them as `> Helix cue: …` lines. No migration is needed: archives written before v0.17 load unchanged and simply have no cue entries. The reverse does not hold: a build older than v0.17 does not know the `cue` kind, so an archive or export that contains cues should not be loaded into an older build.

## Turn boundaries

The first version of live cues (on 0.13.2) carried an `UtteranceCoalescer` that joined transcript lines split mid-sentence, because the client's voice-activity detector (300 ms of silence, or 6 s of audio) forced a commit on the realtime transcription buffer. That is not in v0.17, and `CopilotCue` has no `transcriptIds`.

- With **realtime transcription** (the default), 0.14 moved turn boundaries into the transport: a client commit with reason `vad` is ignored (`commitAudio` in `direct-transport.ts`), and a turn ends at a 550 to 1100 ms pause, at a finished sentence followed by a short pause, or after 25 s. The split the coalescer repaired no longer happens there. `test/v17-cues-integration.test.ts` pins this: a `vad` commit does not commit the realtime buffer.
- With **uploaded (chunked) transcription**, each client commit is still one upload, so a sentence can still arrive as two lines after a 300 ms pause or at the 6 s mark. Nothing joins them. A cue is attributed to the one line that best contains its trigger, and the detect pass waits 1.2 s after the latest line so that fragments usually arrive in the same pass. This is a known limit of the uploaded profiles, not something v0.17 fixes.

## Measuring it: the replay evaluator

`scripts/cue-replay.mjs` replays a gold record through the real `ConversationCopilot` and scores when Helix cued and what it showed against the reference cues. Scoring lives in `scripts/lib/cue-eval.mjs`.

### Gold record format

```json
{
  "durationSeconds": 100,
  "utterances": [{ "t": 9, "text": "..." }],
  "cues": [{ "t": 11, "title": "...", "body": "...", "type": "...", "triggerUtteranceIndex": 0, "needsWeb": true }]
}
```

`t` is seconds from the start. `triggerUtteranceIndex` is the utterance the reference cue reacted to. `type` is the analyst's own label; the evaluator maps it loosely to the eight types for information only and never uses it for matching. Two invented examples are in `scripts/fixtures/`.

### Running it

```bash
npm run build -w @helix/conversation-sdk

# Dry run: fake provider, no key, no network. Proves the pipeline, says nothing about quality.
node scripts/cue-replay.mjs scripts/fixtures/gold-mini-en.json --dry-run

# A cheap three-minute slice against the live provider.
export OPENAI_API_KEY=...        # environment only; never an argument
node scripts/cue-replay.mjs /path/to/gold.json --from 0 --to 180 --max-cost 1

# A full run with the model judge.
node scripts/cue-replay.mjs /path/to/gold.json --judge --max-cost 15

# Unit tests of the scoring and the replay pipeline (invented fixtures).
node --test scripts/lib/
```

Useful flags: `--speed` (default 4), `--mode`, `--model` (detect), `--cue-model` (web writes; defaults to the answer model, as in the app), `--cues-only` (other copilot sections off, cheaper), `--no-web`, `--match-window`, `--silence-window`, `--judge-model`, `--out`. Run `--help` for all of them. `--provider <id>` selects a non-OpenAI provider from the SDK registry and reads its key from `<CREDENTIAL>_API_KEY`.

`--max-cost` (default 5 USD) stops the replay when the SDK's usage records exceed it; the partial report is still written and the exit code is 1. Calls on a model with no published price are counted as unpriced and are not in the total, so the guard cannot see them. For a rough budget before a live run: the dry run sends the real prompts and counts their tokens, and one ten-minute slice of a dense record came to about 85 detect passes and 450,000 input tokens (approximate: pass counts shift with speed and provider latency). Web writes add the search fee and the cue model's tokens.

### Reading the report

Each run writes `report.md` and `report.json` to `artifacts/cue-replay/<timestamp>/` and prints a one-screen summary.

| Metric | Meaning | Good |
|---|---|---|
| Cues per minute | Ours and the reference, overall and per five-minute window | Close to the reference; far above means noise |
| Moment precision | Share of our cues whose trigger is within ±2 utterances of a reference cue's trigger | High |
| Moment recall | Share of reference cues matched; each is matched at most once, closest first | High |
| Silence precision | Share of our cues that did *not* land where the reference stayed silent for ±5 utterances. The count of cues in quiet stretches is listed beside it | High share, low count |
| Cues on short / backchannel lines | Our cues triggered by a filler or a few-word line with no figure | 0 |
| Lag | Trigger to cue, as p50 / p90 / max, in transcript seconds and in real milliseconds | Low; see the next section |
| Pipeline | Detect passes, web writes started, and how many writes produced a cue | Yield shows how often "no source, no cue" fires |
| Types, grounding | Type mix; share written from the web; share with sources | Web cues without sources should be 0 |
| Style | Title and body length and sentence count against the targets; questions and advice openers | All clean |
| Duplicate titles | Cues with the same or nearly the same title | 0 |
| Cost | Calls, tokens and USD from the usage records | |

Moment matching compares *where* cues land, not what they say. Two cues on the same utterance can state different facts. `--judge` covers that: for every matched pair and a sample of unmatched cues it asks a model whether ours delivers the same finding as the reference, how specific, sourced and tied to the speech it is (0 to 2 each), whether it was worth showing, and which rules it breaks (advice, question, restating, a topic instead of a finding, and so on). The judge is a model grading a model. Use it to find the cues worth reading, then read them in the timeline.

The timeline in `report.md` lists every utterance that triggered a cue on either side, with the reference title beside ours, the match marker, and our lag.

### What the replay distorts

The lane uses real timers, so the replay runs in scaled real time and divides the lane's timers (settle, cooldown, gate flush) by `--speed`. Provider calls cannot be sped up. This has three effects at any speed above 1:

- **Lag.** A 3 s provider call is 12 transcript seconds at 4x. Lag in transcript seconds overstates live lag; lag in real milliseconds understates it. Live lag lies between.
- **Lost web cues.** Speech arrives faster than the two web writers can work, and the 20 s and 60 s staleness limits are wall-clock constants the replay cannot scale. Web cues are dropped that a live session would show, so recall and the web share are lower bounds.
- **Attribution.** Each pass sees more speech than it would live, which can shift which utterance a cue is tied to.

Use the default speed to iterate on prompts and on *where* cues land. Re-run a slice with `--speed 1` before quoting a lag or a web-cue count.

The replay also differs from the app in what it leaves out:

- It measures cues **emitted by the SDK**, not pop-ups shown. The glasses scheduler then ranks, paces and expires them, so the wearer sees at most this many.
- There is no answer lane and no monologue guard, so `answer` cues that the app would drop in favour of an automatic answer, or because the line is part of a monologue, are counted.
- Gold records have no speaker labels. Every line is submitted as one speaker, so nothing speaker-dependent is tested.
- Utterances arrive as the reference product segmented them, not as Helix's own speech recognition would.
- A `--from` slice starts cold: the lane has not seen the earlier conversation.

## Privacy of gold records

A gold record is someone's real conversation. Treat it as private.

- Keep gold files outside the repository and pass the path on the command line. Never commit one, and never copy its text into fixtures, tests, prompts, docs or issue reports. Fixtures must be invented and say so.
- Reports quote the conversation and the reference cues. They are written to `artifacts/`, which is gitignored; inside the repository the script refuses any other `--out`. Each report says so in its first lines. Do not paste report excerpts into pull requests.
- A live run sends the conversation text to the selected provider, as the app itself would. With `--judge`, the reference cues go to the provider too.
- The console summary contains no conversation text. Cue titles are printed while replaying; `--quiet` suppresses them.
- The API key is read from the environment only, rejected as an argument, and scrubbed from everything written.

## Device-only gates

A good replay report is not hardware acceptance. These can only be judged with G2 glasses on a face, in a real conversation, and are recorded separately:

- **Readability.** Whether a title and body can be read at a glance on the lens while listening: line breaks, page count, contrast in daylight.
- **Mixed-language sessions.** Whether cues come out in the language of the sentence they respond to when speakers switch language mid-conversation.
- **Pacing.** Whether the pop-up rate, the quiet gap, replacement by a more important cue and the hold while the wearer speaks feel right, or distract.
- **Timing against real speech.** Lag from the spoken words to the pop-up with real speech recognition and network latency, and whether a cue still refers to the current topic when it appears.
- **Real turn segmentation.** Whether the transport's turn boundaries give the cue lane whole sentences with real speech, and how often a cue is lost or misattributed with an uploaded transcription profile, where lines can still split.
- **Speaker roles.** Whether lines are attributed to the wearer or the other party correctly, and whether cues behave sensibly when they are not.
- **Answers, proposals, lines to say and cues together.** Whether an automatic answer, a proposal, a suggested line and a cue about the same moment compete for the display, whether the rank given to the suggested line (3) is right in an interview, and whether a live model actually keeps opinion questions (proposal) and factual questions (answer cue) apart as the prompt asks.
