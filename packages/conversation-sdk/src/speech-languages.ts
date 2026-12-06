/**
 * v0.16.1 spoken languages for speech recognition.
 *
 * A session has a list of spoken languages (possibly empty: "no hint"). The list is stored as tags such as
 * "en", "zh-CN", "yue"; each provider gets the form it documents:
 * - OpenAI `gpt-live-transcribe` (realtime): the `languages` array. Only code forms OpenAI documents are sent:
 *   ISO 639-1 ("en"), the listed ISO 639-3 codes ("yue") and the regional Chinese codes ("zh-cn", "zh-tw",
 *   "zh-hk"). Bare "zh" is not documented as accepted and is never sent.
 * - OpenAI uploads (whisper-1, gpt-4o-mini-transcribe): one ISO 639-1 `language` when exactly one language
 *   is selected, otherwise none (the model detects it per request).
 * - Deepgram: `language=multi` unless English is the only language. Soniox: `language_hints`.
 */

export interface SpeechLanguageInfo {
  /** Stored tag. */
  readonly tag: string;
  /** Name in Setup. */
  readonly label: string;
  /** Name inside the transcription prompt. */
  readonly spoken: string;
  /** Code for the realtime `languages` array. */
  readonly realtime: string;
  /** ISO 639-1 code for upload `language` and Soniox hints; absent when there is none. */
  readonly short?: string;
  /** Offered in the Setup list (a tag kept from an older setting may be valid without being listed). */
  readonly listed: boolean;
}

const language = (tag: string, label: string, extra: Partial<SpeechLanguageInfo> = {}): SpeechLanguageInfo =>
  ({ tag, label, spoken: label, realtime: tag.toLowerCase(), short: tag, listed: true, ...extra });

export const SPEECH_LANGUAGES: readonly SpeechLanguageInfo[] = [
  language("en", "English"),
  language("zh-CN", "Chinese (Mandarin, Simplified)", { spoken: "Mandarin Chinese", short: "zh" }),
  language("zh-TW", "Chinese (Mandarin, Traditional)", { spoken: "Mandarin Chinese (Traditional characters)", short: "zh" }),
  language("yue", "Cantonese", { short: undefined }),
  language("zh-HK", "Chinese (Hong Kong)", { spoken: "Chinese as spoken in Hong Kong", short: "zh", listed: false }),
  language("ja", "Japanese"), language("ko", "Korean"), language("es", "Spanish"), language("fr", "French"),
  language("de", "German"), language("pt", "Portuguese"), language("it", "Italian"), language("ru", "Russian"),
  language("hi", "Hindi"), language("ar", "Arabic"), language("vi", "Vietnamese"), language("th", "Thai"),
  language("id", "Indonesian"), language("nl", "Dutch"), language("tr", "Turkish"),
];
const BY_TAG = new Map(SPEECH_LANGUAGES.map(item => [item.tag.toLowerCase(), item]));
/** At most this many languages are stored and sent. */
export const MAX_SPEECH_LANGUAGES = 6;

/**
 * Canonical tag for a language as typed, saved by an older version, or reported by the browser
 * ("en-US" -> "en", "zh" / "zh_Hans" / "cmn" -> "zh-CN", "zh-Hant" -> "zh-TW"). Undefined for "auto", a
 * blank, or anything that is not a two-letter language or one of the documented longer codes.
 */
export function normalizeSpeechLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toLowerCase().replace(/_/gu, "-");
  if (!raw || raw === "auto" || raw.length > 32) return undefined;
  const [primary = "", ...rest] = raw.split("-");
  if (primary === "yue") return "yue";
  if (primary === "cmn") return rest.includes("hant") || rest.includes("tw") ? "zh-TW" : "zh-CN";
  if (primary === "zh") {
    if (rest.includes("hk") || rest.includes("mo")) return "zh-HK";
    if (rest.includes("tw") || rest.includes("hant")) return "zh-TW";
    return "zh-CN";
  }
  if (primary === "eng") return "en";
  if (primary === "spa") return "es";
  return /^[a-z]{2}$/u.test(primary) ? primary : undefined;
}

/** A list of canonical tags from an array or a comma-separated string: valid, unique, at most MAX_SPEECH_LANGUAGES. */
export function cleanSpeechLanguages(value: unknown): string[] {
  const items: unknown[] = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const result: string[] = [];
  for (const item of items) {
    const tag = normalizeSpeechLanguage(item);
    if (tag && !result.includes(tag)) result.push(tag);
    if (result.length >= MAX_SPEECH_LANGUAGES) break;
  }
  return result;
}

/** The languages of a legacy session `locale`: none for "auto" or a missing locale, else the one language. */
export function speechLanguagesFromLocale(locale: string | undefined): string[] {
  return cleanSpeechLanguages(locale === undefined ? [] : [locale]);
}

export function speechLanguageInfo(tag: string): SpeechLanguageInfo | undefined { return BY_TAG.get(tag.toLowerCase()); }
export function speechLanguageLabel(tag: string): string { return speechLanguageInfo(tag)?.label ?? tag; }

/** Codes for the realtime `languages` array (documented forms only; never bare "zh"). Empty: send no list. */
export function realtimeLanguageCodes(languages: readonly string[] | undefined): string[] {
  const codes: string[] = [];
  for (const tag of cleanSpeechLanguages(languages ?? [])) {
    const code = speechLanguageInfo(tag)?.realtime ?? tag.toLowerCase();
    if (code !== "zh" && !codes.includes(code)) codes.push(code);
  }
  return codes;
}

/** ISO 639-1 code for an upload `language` field: only when exactly one language is selected and it has one. */
export function uploadLanguageCode(languages: readonly string[] | undefined): string | undefined {
  const tags = cleanSpeechLanguages(languages ?? []);
  if (tags.length !== 1) return undefined;
  const info = speechLanguageInfo(tags[0]!);
  return info ? info.short : tags[0];
}

/** Soniox `language_hints`: the ISO 639-1 code of each selected language that has one. */
export function sonioxLanguageHints(languages: readonly string[] | undefined): string[] {
  const hints: string[] = [];
  for (const tag of cleanSpeechLanguages(languages ?? [])) {
    const info = speechLanguageInfo(tag), code = info ? info.short : tag;
    if (code && !hints.includes(code)) hints.push(code);
  }
  return hints;
}

/** Deepgram nova-3: multilingual code-switching unless English is the only language (the request as it always was). */
export function deepgramLanguage(languages: readonly string[] | undefined): "multi" | undefined {
  const tags = cleanSpeechLanguages(languages ?? []);
  return tags.length === 1 && tags[0] === "en" ? undefined : "multi";
}

/** Longest transcription prompt sent. The provider rejects an over-long prompt and does not state the limit; 200 is what earlier versions sent. */
export const TRANSCRIPTION_PROMPT_MAX = 200;
const list = (names: readonly string[]): string => names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;

/**
 * The transcription `prompt`: a short description of the recording and its language mix (the documented
 * purpose of the field), not a piece of the transcript. Earlier versions sent the last 200 characters of
 * the transcript once, when the socket opened: empty at the start of a session, stale afterwards, and in
 * whichever language was spoken last.
 */
export function transcriptionPrompt(languages: readonly string[] | undefined): string {
  const names = cleanSpeechLanguages(languages ?? []).map(tag => speechLanguageInfo(tag)?.spoken ?? tag);
  const setting = "Live conversation heard through smart-glasses microphones.";
  const mix = names.length === 0 ? "Speakers may switch languages, sometimes within one sentence. Write each language as spoken; do not translate."
    : names.length === 1 ? `The speakers talk in ${names[0]!}.`
    : `Speakers mix ${list(names)}, sometimes within one sentence. Write each language as spoken; do not translate.`;
  const full = `${setting} ${mix}`;
  return full.length <= TRANSCRIPTION_PROMPT_MAX ? full : mix.slice(0, TRANSCRIPTION_PROMPT_MAX);
}

/** Bounds for the realtime `keywords` list. The provider states no limit; these keep the request small. */
export const MAX_TRANSCRIPTION_KEYWORDS = 40, MAX_KEYWORD_LENGTH = 40;
const SECRET_LIKE = /\b(?:sk|rk|pk|ek)-[A-Za-z0-9_-]{8,}|\bBearer\s|[A-Za-z0-9_-]{24,}|:\/\/|@|\d{6,}/u;

/**
 * Literal terms for the recogniser (names, product names, acronyms), from material already on the phone.
 * Sources are given most important first. Each term is trimmed, 2-40 characters, at most four words, never
 * a URL, an address, a long number or anything shaped like a key; duplicates (case-insensitive) are dropped
 * and the list stops at 40.
 */
export function buildTranscriptionKeywords(...sources: readonly (Iterable<string | undefined> | undefined)[]): string[] {
  const seen = new Set<string>(), result: string[] = [];
  for (const source of sources) {
    for (const value of source ?? []) {
      if (result.length >= MAX_TRANSCRIPTION_KEYWORDS) return result;
      if (typeof value !== "string") continue;
      const term = value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
      if (term.length < 2 || term.length > MAX_KEYWORD_LENGTH || term.split(" ").length > 4) continue;
      if (SECRET_LIKE.test(term) || !/[\p{L}]/u.test(term)) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key); result.push(term);
    }
  }
  return result;
}

/** Setup "Accuracy": how long the realtime model may wait before it writes words. */
export const TRANSCRIPTION_ACCURACIES = ["fast", "balanced", "accurate"] as const;
export type TranscriptionAccuracy = typeof TRANSCRIPTION_ACCURACIES[number];
export const DEFAULT_TRANSCRIPTION_ACCURACY: TranscriptionAccuracy = "fast";
export type TranscriptionDelay = "minimal" | "low" | "medium" | "high" | "xhigh";
/** The realtime `delay` value per accuracy choice. "fast" is what every earlier version sent. */
export function transcriptionDelay(accuracy: TranscriptionAccuracy | undefined): TranscriptionDelay {
  return accuracy === "accurate" ? "high" : accuracy === "balanced" ? "medium" : "low";
}
export function cleanTranscriptionAccuracy(value: unknown): TranscriptionAccuracy {
  return TRANSCRIPTION_ACCURACIES.includes(value as TranscriptionAccuracy) ? value as TranscriptionAccuracy : DEFAULT_TRANSCRIPTION_ACCURACY;
}

/** Realtime input noise reduction: far-field microphones (glasses in a room), close-talking ones, or none. */
export const TRANSCRIPTION_NOISE_REDUCTIONS = ["far_field", "near_field", "off"] as const;
export type TranscriptionNoiseReduction = typeof TRANSCRIPTION_NOISE_REDUCTIONS[number];
export const DEFAULT_TRANSCRIPTION_NOISE_REDUCTION: TranscriptionNoiseReduction = "far_field";
export function cleanTranscriptionNoiseReduction(value: unknown): TranscriptionNoiseReduction {
  return TRANSCRIPTION_NOISE_REDUCTIONS.includes(value as TranscriptionNoiseReduction) ? value as TranscriptionNoiseReduction : DEFAULT_TRANSCRIPTION_NOISE_REDUCTION;
}

/** Live speech-recognition settings of a session (DirectConversationOptions.transcription). */
export interface TranscriptionSettings {
  /** Spoken languages as tags; empty or absent sends no language hint. */
  readonly languages?: readonly string[];
  readonly accuracy?: TranscriptionAccuracy;
  readonly noiseReduction?: TranscriptionNoiseReduction;
  /** Literal terms (see buildTranscriptionKeywords). Realtime transcription only. */
  readonly keywords?: readonly string[];
}
