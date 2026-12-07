/** v0.16 fix pass (phone side): base prompt default and its migration, and the language kept behind "Mixed languages". */
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONFIG, LEGACY_DEFAULT_INSTRUCTIONS, loadPersistedConfig, normalizePluginConfig, serializePersistedConfig, speechLanguageSettings, spokenLanguages,
  type SessionFormState,
} from "../src/config";

const form: SessionFormState = { ...DEFAULT_CONFIG, accessToken: "", openaiApiKey: "", deepgramApiKey: "", sonioxApiKey: "", omiApiKey: "", saveApiKeysOnPhone: false };

describe("base prompt (v0.16)", () => {
  it("the default is about facts and names no detected question", () => {
    expect(DEFAULT_CONFIG.instructions).not.toMatch(/uncertain/iu);
    expect(DEFAULT_CONFIG.instructions).not.toMatch(/detected question/iu);
    expect(DEFAULT_CONFIG.instructions).toMatch(/Never invent facts/u);
    expect(DEFAULT_CONFIG.instructions).not.toBe(LEGACY_DEFAULT_INSTRUCTIONS);
    expect(LEGACY_DEFAULT_INSTRUCTIONS).toBe("Answer the detected question directly and concisely. Preserve uncertainty and prefer useful next actions.");
  });
  it("the prompt version is bumped", () => {
    expect(DEFAULT_CONFIG.promptVersion).toBe("2");
    expect(normalizePluginConfig({}).promptVersion).toBe("2");
  });
  it("a saved config with the old default moves to the new default and version", async () => {
    const saved = { ...DEFAULT_CONFIG, instructions: LEGACY_DEFAULT_INSTRUCTIONS, promptVersion: "1" };
    expect(normalizePluginConfig(saved)).toMatchObject({ instructions: DEFAULT_CONFIG.instructions, promptVersion: "2" });
    const store = { getLocalStorage: vi.fn(async () => JSON.stringify(saved)), setLocalStorage: vi.fn(async () => true) };
    await expect(loadPersistedConfig(store)).resolves.toMatchObject({ instructions: DEFAULT_CONFIG.instructions, promptVersion: "2" });
  });
  it("a prompt the user wrote is kept; the built-in version still moves", () => {
    const mine = "Answer like a patent attorney. Preserve uncertainty.";
    expect(normalizePluginConfig({ ...DEFAULT_CONFIG, instructions: mine, promptVersion: "1" })).toMatchObject({ instructions: mine, promptVersion: "2" });
  });
  it("a host's own prompt id and version are kept", () => {
    expect(normalizePluginConfig({ ...DEFAULT_CONFIG, promptId: "direct", promptVersion: "1" })).toMatchObject({ promptId: "direct", promptVersion: "1" });
    expect(normalizePluginConfig({ ...DEFAULT_CONFIG, promptVersion: "4" }).promptVersion).toBe("4");
  });
});

// v0.16.1: the "Mixed languages" switch and the language kept behind it became a list of spoken languages.
describe("what v0.16.0 saved for Mixed languages (replaced by the language list in v0.16.1)", () => {
  it("a list is stored with the locale that mirrors it", () => {
    expect(speechLanguageSettings(["zh-CN", "en"])).toEqual({ locale: "zh-CN", speechLanguages: ["zh-CN", "en"] });
    expect(speechLanguageSettings([])).toEqual({ locale: "auto", speechLanguages: [] });
    expect(speechLanguageSettings([" ko ", "auto", "ko-KR"])).toEqual({ locale: "ko", speechLanguages: ["ko"] });
  });
  it("mixed on with a kept language loads as no hint, exactly what it did; the kept field is not written again", () => {
    const loaded = normalizePluginConfig({ ...DEFAULT_CONFIG, speechLanguages: undefined, locale: "auto", speechLanguage: "zh-CN" });
    expect(loaded.locale).toBe("auto");
    expect(spokenLanguages(loaded)).toEqual([]);
    expect("speechLanguage" in loaded).toBe(false);
    expect("speechLanguage" in JSON.parse(serializePersistedConfig({ ...form, ...loaded }))).toBe(false);
  });
  it("save and load keep the list, an empty one included", () => {
    for (const languages of [["en", "zh-CN", "yue"], [] as string[]]) {
      const saved = JSON.parse(serializePersistedConfig({ ...form, ...speechLanguageSettings(languages) })) as Record<string, unknown>;
      expect(saved.speechLanguages).toEqual(languages);
      expect(spokenLanguages(normalizePluginConfig(saved, ["fr-FR"]))).toEqual(languages); // a saved list is never widened
    }
  });
  it("the list holds language tags only, so it cannot carry a credential", () => {
    const secret = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz012345"].join("-");
    expect(JSON.parse(serializePersistedConfig({ ...form, speechLanguages: [secret, "en"] })).speechLanguages).toEqual(["en"]);
    expect(() => serializePersistedConfig({ ...form, locale: secret })).toThrow("locale looks like a credential");
  });
});
