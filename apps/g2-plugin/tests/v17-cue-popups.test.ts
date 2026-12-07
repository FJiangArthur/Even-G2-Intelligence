/**
 * v0.17 live cues on the hidden display: one pop-up scheduler for cues, verdicts, conflicts, to-dos,
 * proposals, concepts, lookups and the suggested line. Ranking, age, pacing, hold-while-the-wearer-speaks,
 * and how a cue and a line to say share the display. Invented examples only. Simulator-level tests of the
 * composed frame; nothing here is G2 hardware acceptance.
 */
import { StartUpPageCreateResult, type CreateStartUpPageContainer, type RebuildPageContainer, type TextContainerUpgrade } from "@evenrealities/even_hub_sdk";
import { CUE_TYPES, cuePriority, type CopilotCue, type CopilotSuggestion, type CueType, type GatewayEvent } from "@helix/conversation-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AMBIENT_LINES, AMBIENT_LINE_WIDTH, CUE_GAP_MS, CUE_PER_MINUTE, CUE_REPLACE_AFTER_MS, CUE_TAG, CUE_URGENT_PRIORITY, CUE_WINDOW_MS, GlassesHud,
  HUD_LINE_WIDTH, LIVE_CUE_STALE_MS, SELF_SPEECH_GAP_MS, SUGGESTION_CUE_MS, SUGGESTION_PRIORITY, hudTextWidth,
} from "../src/glasses-hud";
import type { GlassesRenderBridge } from "../src/glasses-renderer";
import { ConversationPresentation } from "../src/presentation";

class PageBridge implements GlassesRenderBridge {
  public readonly creates: CreateStartUpPageContainer[] = [];
  public readonly rebuilds: RebuildPageContainer[] = [];
  public readonly updates: TextContainerUpgrade[] = [];
  public async createStartUpPageContainer(container: CreateStartUpPageContainer) { this.creates.push(container); return StartUpPageCreateResult.success; }
  public async rebuildPageContainer(container: RebuildPageContainer) { this.rebuilds.push(container); return true; }
  public async textContainerUpgrade(container: TextContainerUpgrade) { this.updates.push(container); return true; }
}

type Role = "self" | "other" | "unknown";
const ctx = (label: string, role: Role = "unknown", trigger?: string) => ({
  prompt: { id: "p", version: "1" }, endpoint: { id: "openai-direct", url: "", provider: "openai", model: "m" },
  speaker: { label, role }, latencyMs: { totalMs: 900 }, ...(trigger ? { trigger } : {}),
});
let seq = 0;
const ev = (event: object) => ({ protocolVersion: "2.1", sessionId: "s", occurredAt: "2026-11-19T18:00:00.000Z", eventId: `a${++seq}`, ...event }) as unknown as GatewayEvent;
const question = (id: string, text: string) => ev({ type: "question.detected", questionId: id, text, confidence: 0.9, context: ctx("Other speaker", "other", "question") });
const delta = (answerId: string, questionId: string, text: string) => ev({ type: "answer.delta", answerId, questionId, delta: text, context: ctx("Helix", "unknown", "question") });
const completed = (answerId: string, questionId: string, text: string) => ev({ type: "answer.completed", answerId, questionId, text, context: ctx("Helix", "unknown", "question") });
const at = "2026-11-19T18:00:00.000Z";
const verdict = (id: string, target = "Orin lead time is 12 weeks", summary = "Distributors list 12 to 16 weeks.") =>
  ({ id, target, status: "supported" as const, summary, sources: [], checkedAt: at, requestedBy: "auto" as const });

async function listening(options: ConstructorParameters<typeof GlassesHud>[1] = {}, bridge: GlassesRenderBridge = new PageBridge()) {
  const hud = new GlassesHud(bridge, { tickMs: 0, writeGapMs: 0, ...options });
  const presentation = new ConversationPresentation();
  presentation.subscribe(snapshot => hud.render(snapshot.glasses, snapshot));
  await hud.initialize();
  presentation.setStatus("listening");
  await vi.advanceTimersByTimeAsync(6000); // the mode notice and "● listening" are gone: the steady blank state
  return { bridge, hud, presentation };
}
const blank = (text: string) => text.trim() === "";
/** The pop-up on the hidden display as its non-blank lines, without the centring spaces (the footer line included). */
const pop = (hud: GlassesHud) => hud.frame.body.split("\n").map(line => line.trim()).filter(Boolean);
const footer = (hud: GlassesHud) => { const lines = hud.frame.body.split("\n"); return lines.length >= AMBIENT_LINES ? lines[AMBIENT_LINES - 1]!.trim() : ""; };

const BODY_TEXT = "Distributors list twelve to sixteen weeks for the module, so a June order lands in September.";
/** An invented cue whose trigger line was heard `agoMs` before now. */
const liveCue = (id: string, type: CueType, patch: Partial<CopilotCue> = {}, agoMs = 0): CopilotCue => ({
  id, type, title: `${id} finding`, body: BODY_TEXT, trigger: "we can have the boards in six weeks", spokenAt: Date.now() - agoMs, createdAt: at,
  latencyMs: 1800, grounded: "model", sources: [], priority: cuePriority(type), model: "gpt-6-luna", promptVersion: "cues-v3", ...patch });
const selfPartial = (text: string) => ev({ type: "transcript.partial", transcriptId: "tp", revision: 1, text, context: ctx("You", "self") });
const selfFinal = (id: string, text: string) => ev({ type: "transcript.final", transcriptId: id, text, context: ctx("You", "self") });
const say = (id: string, text: string, patch: Partial<CopilotSuggestion> = {}): CopilotSuggestion =>
  ({ id, question: text, why: "", createdAt: at, kind: "say", ...patch }) as CopilotSuggestion;
/** What pops up over `ms`: the first line of each pop-up ("" = blank), in order of appearance. */
async function watch(hud: GlassesHud, ms: number, step = 250): Promise<string[]> {
  const seen: string[] = [];
  for (let elapsed = 0; elapsed <= ms; elapsed += step) {
    const now = pop(hud)[0] ?? "";
    if (seen.at(-1) !== now) seen.push(now);
    await vi.advanceTimersByTimeAsync(step);
  }
  return seen;
}
const popped = (seen: readonly string[]) => seen.filter(Boolean);
const close = (hud: GlassesHud) => { for (let i = 0; i < 8 && !blank(hud.frame.body); i++) hud.handleGesture("click"); };

afterEach(() => { vi.useRealTimers(); });

describe("v0.17 live cues on the hidden display", () => {
  it("shows a cue as content only: the finding, the explanation and one source line, centred on the full canvas", async () => {
    vi.useFakeTimers();
    const { bridge, hud, presentation } = await listening();
    expect((bridge as PageBridge).rebuilds.at(-1)!.textObject!.map(text => text.containerName)).toEqual(["hud-ambient"]);
    presentation.applyCue(liveCue("q1", "correct", {
      title: "Orin lead time is 12–16 weeks, not 6",
      body: "Parts Weekly lists twelve to sixteen weeks for the Orin module at the three largest distributors as of early November. The six weeks quoted in the meeting applies to developer kits only.",
      grounded: "web", sources: [
        { url: "https://www.parts-weekly.example/2026/11/lead-times?utm=abc", title: "Module lead times, November", site: "Parts Weekly", publishedAt: "2026-11-02" },
        { url: "https://distributor.example/orin", title: "Orin stock" }],
    }));
    const lines = pop(hud);
    expect(lines[0]).toBe("Orin lead time is 12–16 weeks, not 6");
    expect(lines[1]).toMatch(/^Parts Weekly lists twelve/u);
    expect(lines.at(-1)).toBe("Src: Parts Weekly · 2026-11-02 · +1");
    // v0.16 rule: no title, no type tag, no label on the hidden display; a source is named, never shown as a URL.
    expect(hud.frame.body).not.toMatch(/\bFIX\b|https?:|www\.|utm=/u);
    expect([hud.frame.title, hud.frame.status, hud.frame.caption, hud.frame.mode, hud.frame.views].every(blank)).toBe(true);
    expect(footer(hud)).toBe(""); // one page: no marker
    const rows = hud.frame.body.split("\n");
    expect(rows.length).toBeLessThanOrEqual(AMBIENT_LINES);
    for (const line of rows) expect(hudTextWidth(line)).toBeLessThanOrEqual(AMBIENT_LINE_WIDTH);
    close(hud);
    // Without a site name the host stands in; a cue from model knowledge has no source line. Control characters never reach the glasses.
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    presentation.applyCue(liveCue("q2", "support", { title: "Back\u0007ed by\tthe\r\nvendor", grounded: "web", sources: [{ url: "https://docs.vendor.example/a/b?c=d", title: "" }] }));
    expect(pop(hud)[0]).toBe("Back ed by the vendor");
    expect(pop(hud).at(-1)).toBe("Src: docs.vendor.example");
    close(hud);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    presentation.applyCue(liveCue("q3", "math"));
    expect(pop(hud).join(" ")).toBe(`q3 finding ${BODY_TEXT}`);
    // Every type has a tag for the phone, History and the woken HUD.
    expect(Object.keys(CUE_TAG).sort()).toEqual([...CUE_TYPES].sort());
    for (const tag of Object.values(CUE_TAG)) expect(hudTextWidth(`${tag} · `)).toBeLessThan(HUD_LINE_WIDTH.body / 2);
    hud.dispose();
  });

  it("pages a long CJK cue inside the container without losing text", async () => {
    vi.useFakeTimers();
    const title = "奥林模块交期为十二至十六周而不是六周请注意核对供应商报价", body = "分销商目前公布的交期是十二到十六周。".repeat(14);
    const { hud, presentation } = await listening();
    presentation.applyCue(liveCue("q1", "correct", { title, body, sources: [{ url: "https://parts.example/x", title: "交期", site: "元器件周刊", publishedAt: "2026-11-02" }] }));
    const pages = Number(/\/(\d+)/u.exec(footer(hud))?.[1] ?? 1);
    expect(pages).toBeGreaterThan(1);
    let text = "";
    for (let index = 0; index < pages; index++) {
      const rows = hud.frame.body.split("\n");
      expect(rows.length).toBeLessThanOrEqual(AMBIENT_LINES);
      for (const line of rows) expect(hudTextWidth(line)).toBeLessThanOrEqual(AMBIENT_LINE_WIDTH);
      expect(footer(hud)).toBe(index + 1 < pages ? `${index + 1}/${pages} · swipe ↓ more` : `${pages}/${pages}`);
      text += rows.slice(0, AMBIENT_LINES - 1).map(line => line.trim()).join("");
      if (index + 1 < pages) hud.handleGesture("down");
    }
    expect(text).toBe(`${title}${body}Src: 元器件周刊 · 2026-11-02`);
    hud.dispose();
  });

  it("ranks waiting cues by priority, then by the most recently spoken", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.applyCue(liveCue("first", "correct"));
    expect(pop(hud)[0]).toBe("first finding");
    // Arrival order is not display order.
    presentation.applyCue(liveCue("term", "define", {}, 1000));
    presentation.applyCue(liveCue("older-counter", "counter", {}, 9000));
    presentation.applyCue(liveCue("context", "background", {}, 500));
    presentation.applyCue(liveCue("newer-counter", "counter", {}, 2000));
    // A model-supplied priority is honoured (and clamped to the scale).
    presentation.applyCue(liveCue("boosted", "caveat", { priority: 99 }, 4000));
    const seen = popped(await watch(hud, 58_000));
    expect(seen).toEqual(["first finding", "boosted finding", "newer-counter finding", "older-counter finding", "context finding", "term finding"]);
    hud.dispose();
  });

  it("ranks the other pop-ups on the same scale: contradicted checks and conflicts first, to-dos in the middle, concepts last", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.applyCue(liveCue("first", "correct"));
    presentation.applyConcept({ id: "c1", term: "NVMe", explanation: "PCIe storage protocol for SSDs.", createdAt: at, origin: "copilot" });
    presentation.applyNotebook([], [], "TODO + Send quote - Mei, Fri");
    presentation.applyConflict({ id: "x1", earlier: "Budget is $25,000", later: "Budget is $40,000", explanation: "The budget changed.", createdAt: at } as never);
    presentation.applyVerification(verdict("v1"));
    presentation.applyVerification({ ...verdict("v2", "The cap is $25,000", "Finance approved $40,000."), status: "contradicted" });
    presentation.applyCue(liveCue("context", "background"));
    const seen = popped(await watch(hud, 43_000));
    // 7 contradicted check · 6 conflict · 5 verdict · 4 to-do = 4 context cue (same instant: arrival order) · 1 concept (dropped after 45 s of waiting).
    expect(seen).toEqual(["first finding", "Correction: Finance approved $40,000.", "The budget changed.", "True: Orin lead time is 12 weeks", "TODO + Send quote - Mei, Fri", "context finding"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(blank(hud.frame.body)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    hud.dispose();
  });

  it("ages a cue from when its words were spoken, and never shows one older than a minute", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    // Slow to arrive but still fresh: shown.
    presentation.applyCue(liveCue("late", "background", {}, LIVE_CUE_STALE_MS - 10_000));
    expect(pop(hud)[0]).toBe("late finding");
    // Arrives after its minute: never shown.
    presentation.applyCue(liveCue("too-late", "correct", {}, LIVE_CUE_STALE_MS + 1000));
    // Fresh enough on arrival, but its minute ends while the first cue is on screen and the gap runs.
    presentation.applyCue(liveCue("expires-waiting", "define", {}, LIVE_CUE_STALE_MS - 8000));
    expect(popped(await watch(hud, 30_000))).toEqual(["late finding"]);
    expect(blank(hud.frame.body)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // An item that is not a live cue still ages from its arrival (45 s), as before.
    presentation.applyCue(liveCue("blocker", "correct"));
    presentation.applyConcept({ id: "c1", term: "NVMe", explanation: "PCIe storage protocol for SSDs.", createdAt: at, origin: "copilot" });
    expect(popped(await watch(hud, 12_000))).toEqual(["blocker finding", "NVMe — PCIe storage protocol for SSDs."]);
    hud.dispose();
  });

  it("paces pop-ups: a quiet gap after each one unless the next is urgent, and a cap per rolling minute", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    const start = Date.now();
    presentation.applyCue(liveCue("p1", "define"));
    expect(pop(hud)[0]).toBe("p1 finding");
    close(hud);
    presentation.applyCue(liveCue("p2", "counter"));
    expect(cuePriority("counter")).toBeLessThan(CUE_URGENT_PRIORITY);
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS - 200);
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(pop(hud)[0]).toBe("p2 finding");
    close(hud);
    // A correction or a sum does not wait for the gap.
    expect(cuePriority("math")).toBeGreaterThanOrEqual(CUE_URGENT_PRIORITY);
    presentation.applyCue(liveCue("p3", "math"));
    expect(pop(hud)[0]).toBe("p3 finding");
    close(hud);
    for (let index = 4; index <= CUE_PER_MINUTE; index++) {
      await vi.advanceTimersByTimeAsync(1000);
      presentation.applyCue(liveCue(`p${index}`, "correct"));
      expect(pop(hud)[0]).toBe(`p${index} finding`);
      close(hud);
    }
    // The cap is reached: even an urgent cue waits until the first pop-up of the window is a minute old.
    await vi.advanceTimersByTimeAsync(1000);
    presentation.applyCue(liveCue("p7", "correct"));
    presentation.applyCue(liveCue("p8", "define"));
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(start + CUE_WINDOW_MS - Date.now() - 500);
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    expect(pop(hud)[0]).toBe("p7 finding");
    // One slot was freed, not all of them: the next one waits for the second pop-up to leave the window.
    close(hud);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS - 1000);
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pop(hud)[0]).toBe("p8 finding");
    hud.dispose();
  });

  it("lets a more important cue replace a lesser one that has been up for three seconds", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.applyCue(liveCue("low", "define"));
    expect(pop(hud)[0]).toBe("low finding");
    await vi.advanceTimersByTimeAsync(1000);
    presentation.applyCue(liveCue("same", "define"));
    presentation.applyCue(liveCue("high", "counter"));
    expect(pop(hud)[0]).toBe("low finding"); // not yet: the wearer gets time to read a line
    await vi.advanceTimersByTimeAsync(CUE_REPLACE_AFTER_MS - 1200);
    expect(pop(hud)[0]).toBe("low finding");
    await vi.advanceTimersByTimeAsync(400);
    expect(pop(hud)[0]).toBe("high finding");
    // An equal or lower cue never replaces what is on screen; the replaced cue does not come back.
    presentation.applyCue(liveCue("equal", "counter"));
    presentation.applyCue(liveCue("lower", "caveat"));
    await vi.advanceTimersByTimeAsync(CUE_REPLACE_AFTER_MS + 500);
    expect(pop(hud)[0]).toBe("high finding");
    expect(popped(await watch(hud, 50_000))).toEqual(["high finding", "equal finding", "lower finding", "same finding"]);
    hud.dispose();
  });

  it("does not pop a cue while the wearer is speaking; it shows at the next gap if it is still fresh", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.apply(selfPartial("So what I am proposing"));
    presentation.applyCue(liveCue("q1", "correct"));
    expect(blank(hud.frame.body)).toBe(true);
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(700);
      presentation.apply(selfPartial(`So what I am proposing is option ${"B ".repeat(i + 1)}`));
      expect(blank(hud.frame.body)).toBe(true);
    }
    presentation.apply(selfFinal("t1", "So what I am proposing is option B."));
    await vi.advanceTimersByTimeAsync(SELF_SPEECH_GAP_MS - 300);
    expect(blank(hud.frame.body)).toBe(true); // the sentence may continue
    await vi.advanceTimersByTimeAsync(400);
    expect(pop(hud)[0]).toBe("q1 finding");
    close(hud);
    // Someone else talking does not hold a cue back.
    presentation.apply(ev({ type: "transcript.partial", transcriptId: "tp", revision: 2, text: "That works for", context: ctx("Other speaker", "other") }));
    presentation.applyCue(liveCue("q2", "math"));
    expect(pop(hud)[0]).toBe("q2 finding");
    close(hud);
    // Hold-to-talk is the wearer speaking, however long it lasts.
    presentation.setInteraction("[ HOLDING ] RELEASE TO SUBMIT");
    presentation.applyCue(liveCue("q3", "correct"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hud.frame.body).not.toContain("q3 finding");
    presentation.setInteraction("NO NEW AUDIO / HOLD AND SPEAK");
    expect(pop(hud)[0]).toBe("q3 finding");
    close(hud);
    // A wearer who keeps talking past the cue's minute never sees it.
    await vi.advanceTimersByTimeAsync(5000);
    presentation.applyCue(liveCue("q4", "correct", {}, LIVE_CUE_STALE_MS - 5000));
    for (let i = 0; i < 12; i++) {
      presentation.apply(selfPartial(`and another thing ${i}`));
      await vi.advanceTimersByTimeAsync(700);
    }
    presentation.apply(selfFinal("t2", "And another thing."));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(blank(hud.frame.body)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    hud.dispose();
  });

  it("gives an answer the display; the pre-empted cue returns afterwards unless its words got too old", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.applyCue(liveCue("kept", "background"));
    expect(pop(hud)[0]).toBe("kept finding");
    await vi.advanceTimersByTimeAsync(1500);
    presentation.apply(question("q1", "How long is the lead time?"));
    presentation.apply(delta("a1", "q1", "Twelve to sixteen weeks."));
    expect(pop(hud)[0]).toBe("Twelve to sixteen weeks.");
    presentation.applyCue(liveCue("during", "define")); // arrives under the answer: waits behind the pre-empted one
    presentation.apply(completed("a1", "q1", "Twelve to sixteen weeks."));
    await vi.advanceTimersByTimeAsync(7900);
    expect(pop(hud)).toEqual(["Twelve to sixteen weeks."]); // never an answer and a cue on one page
    await vi.advanceTimersByTimeAsync(200);
    expect(pop(hud)[0]).toBe("kept finding");
    expect(popped(await watch(hud, 20_000))).toEqual(["kept finding", "during finding"]);
    // The age rule still applies to a pre-empted cue.
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    presentation.applyCue(liveCue("old", "background", {}, LIVE_CUE_STALE_MS - 6000));
    expect(pop(hud)[0]).toBe("old finding");
    presentation.apply(question("q2", "Who signs it off?"));
    presentation.apply(completed("a2", "q2", "Finance signs it off."));
    expect(pop(hud)).toEqual(["Finance signs it off."]);
    await vi.advanceTimersByTimeAsync(8200);
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(blank(hud.frame.body)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    hud.dispose();
  });

  it("with live cues on, concepts and lookups stay in their views; with them off they pop up as before", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    const lookup = (id: string) => ({ id, kind: "lookup" as const, topic: "Jetson lead time?", trigger: "lead time", status: "done" as const, answer: "12 to 16 weeks.", createdAt: at });
    presentation.setCuesEnabled(true);
    presentation.applyConcept({ id: "c1", term: "NVMe", explanation: "PCIe storage protocol for SSDs.", createdAt: at, origin: "copilot" });
    presentation.applyAsk({ ...lookup("k1"), status: "pending", answer: undefined } as never);
    presentation.applyAsk(lookup("k1"));
    expect(popped(await watch(hud, 60_000))).toEqual([]);
    // Checks, conflicts and to-do changes still pop up beside the cues.
    presentation.applyVerification(verdict("v1"));
    expect(pop(hud)[0]).toBe("True: Orin lead time is 12 weeks");
    close(hud);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    presentation.applyCue(liveCue("q1", "define", { title: "NVMe is the PCIe protocol for SSDs" }));
    expect(pop(hud)[0]).toBe("NVMe is the PCIe protocol for SSDs");
    close(hud);
    // Nothing was lost: the woken HUD lists them.
    hud.handleGesture("double");
    const concepts = hud.menuItems.findIndex(item => item.action === "concepts");
    hud.selectListItem(concepts, hud.menuItems[concepts]!.label);
    expect(hud.frame.body).toContain("NVMe");
    hud.handleGesture("double"); hud.handleGesture("double");
    expect(hud.ambient).toBe(true);
    // Live cues off: the 0.16 behaviour.
    presentation.setCuesEnabled(false);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    presentation.applyConcept({ id: "c2", term: "PCIe", explanation: "Serial expansion bus.", createdAt: at, origin: "copilot" });
    expect(pop(hud)).toEqual(["PCIe — Serial expansion bus."]);
    await vi.advanceTimersByTimeAsync(5000 + CUE_GAP_MS);
    presentation.applyAsk(lookup("k2"));
    expect(pop(hud).join(" ")).toContain("12 to 16 weeks.");
    hud.dispose();
  });

  it("with live cues on, a proposal (a reply to a question put to the wearer) still pops up once it is drafted", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.setCuesEnabled(true);
    const proposal = { id: "p1", kind: "propose" as const, topic: "Which vendor to choose", trigger: "which of the two vendors would you go with", status: "pending" as const, createdAt: at };
    presentation.applyAsk(proposal);
    expect(blank(hud.frame.body)).toBe(true); // nothing while it is being drafted
    presentation.applyAsk({ ...proposal, status: "done", answer: "The second: shorter lead time, small price gap." });
    expect(pop(hud).join(" ")).toContain("The second: shorter lead time");
    hud.dispose();
  });

  it("keeps cues that arrive while the HUD is woken: LIVE lists them with their tag, and the unread ones pop up when it is hidden again", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening({ ambientIdleMs: 10_000 });
    hud.handleGesture("double");
    const summary = hud.menuItems.findIndex(item => item.action === "summary");
    hud.selectListItem(summary, hud.menuItems[summary]!.label);
    expect(hud.frame.title).toBe("SUMMARY");
    presentation.applyCue(liveCue("unread", "counter"));
    presentation.applyCue(liveCue("read", "correct", { body: "Short." }));
    presentation.applyVerification(verdict("v1"));
    expect(hud.frame.title).toBe("SUMMARY"); // nothing pops over the woken HUD
    await vi.advanceTimersByTimeAsync(2000);
    // LIVE: the newest item in full, the older ones as one line each.
    hud.setView("live");
    expect(hud.frame.title).toBe("LIVE");
    const body = hud.frame.body.split("\n");
    expect(body).toContain("· FIX · read finding: Short.");
    expect(body.some(line => line.startsWith("· COUNTER · unread finding"))).toBe(true);
    for (const line of body) expect(hudTextWidth(line)).toBeLessThanOrEqual(HUD_LINE_WIDTH.body);
    // A later cue becomes the LIVE headline and is read there in full.
    presentation.applyCue(liveCue("headline", "math", { body: "Short." }));
    expect(hud.frame.body.split("\n")[0]).toBe("MATH · headline finding: Short.");
    await vi.advanceTimersByTimeAsync(10_500);
    expect(hud.ambient).toBe(true);
    // Hidden again: what was only a one-line entry pops up (by rank); the headline read in LIVE and the verdict do not.
    expect(popped(await watch(hud, 40_000))).toEqual(["read finding", "unread finding"]);
    expect(vi.getTimerCount()).toBe(0);
    // A cue that waited out its minute under the woken HUD is dropped, not shown late.
    hud.handleGesture("double");
    presentation.applyCue(liveCue("stale", "correct", {}, LIVE_CUE_STALE_MS - 4000));
    hud.selectListItem(summary, hud.menuItems[summary]!.label);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(hud.ambient).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(blank(hud.frame.body)).toBe(true);
    hud.dispose();
  });

  it("the always-on display lists cues in LIVE and never pops them up", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening({ display: "always-on" });
    presentation.applyCue(liveCue("q1", "caveat", { body: "Short." }));
    expect(hud.frame.title).toBe("LIVE");
    expect(hud.frame.body).toBe("CAVEAT · q1 finding: Short.");
    await vi.advanceTimersByTimeAsync(70_000);
    expect(hud.frame.body).toBe("CAVEAT · q1 finding: Short.");
    hud.dispose();
  });

  it("falls back to the BODY box on a host that cannot swap pages: the cue is wrapped for the narrower box", async () => {
    vi.useFakeTimers();
    const updates: TextContainerUpgrade[] = [];
    const narrow: GlassesRenderBridge = { createStartUpPageContainer: async () => StartUpPageCreateResult.success, textContainerUpgrade: async container => { updates.push(container); return true; } };
    const { hud, presentation } = await listening({}, narrow);
    presentation.applyCue(liveCue("q1", "correct"));
    expect(pop(hud)[0]).toBe("q1 finding");
    for (const line of hud.frame.body.split("\n")) expect(hudTextWidth(line)).toBeLessThanOrEqual(HUD_LINE_WIDTH.body);
    hud.dispose();
  });
});

describe("v0.17 one policy for cues and the line to say", () => {
  it("a line to say ranks with a proposal: urgent cues go first, minor ones wait behind it, and it is never shown with a cue", async () => {
    vi.useFakeTimers();
    expect(SUGGESTION_PRIORITY).toBeGreaterThan(cuePriority("define"));
    expect(SUGGESTION_PRIORITY).toBeLessThan(cuePriority("background"));
    const { hud, presentation } = await listening();
    presentation.setCuesEnabled(true);
    presentation.setSuggestions([say("l1", "Is planning also a way of leaving the present?")]);
    expect(pop(hud)).toEqual(["Is planning also a way of leaving the present?"]);
    // A definition never takes the display from the line the wearer is about to say.
    presentation.applyCue(liveCue("term", "define"));
    await vi.advanceTimersByTimeAsync(CUE_REPLACE_AFTER_MS + 1000);
    expect(pop(hud)).toEqual(["Is planning also a way of leaving the present?"]);
    // A correction does, once the line has been up long enough to be read.
    presentation.applyCue(liveCue("fix", "correct", { body: "Short." }));
    expect(pop(hud)).toEqual(["fix finding", "Short."]);
    // The line comes back after the correction (it was not read to its end); then the definition.
    const seen = popped(await watch(hud, 40_000));
    expect(seen).toEqual(["fix finding", "Is planning also a way of leaving the present?", "term finding"]);
    hud.dispose();
  });

  it("a non-urgent cue of higher rank waits until the line to say had its reading time", async () => {
    vi.useFakeTimers();
    const { hud, presentation } = await listening();
    presentation.setSuggestions([say("l1", "Could you say more about the second option?")]);
    expect(pop(hud)).toEqual(["Could you say more about the second option?"]);
    presentation.applyCue(liveCue("ctx", "background"));
    expect(cuePriority("background")).toBeLessThan(CUE_URGENT_PRIORITY);
    await vi.advanceTimersByTimeAsync(SUGGESTION_CUE_MS - 500);
    expect(pop(hud)).toEqual(["Could you say more about the second option?"]);
    // The line had its full time; the cue follows after the quiet gap, like any pop-up that is not urgent.
    await vi.advanceTimersByTimeAsync(700);
    expect(blank(hud.frame.body)).toBe(true);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    expect(pop(hud)[0]).toBe("ctx finding");
    hud.dispose();
  });

  it("a tap on a line to say still marks it said; a tap on a cue only closes it and never asks Helix", async () => {
    vi.useFakeTimers();
    const said: string[] = [];
    const { hud, presentation } = await listening({ onSaid: line => said.push(line.text) });
    presentation.setSuggestions([say("l1", "Could you say more about the second option?")]);
    expect(hud.handleGesture("click")).toEqual({ type: "handled" });
    expect(said).toEqual(["Could you say more about the second option?"]);
    await vi.advanceTimersByTimeAsync(CUE_GAP_MS);
    presentation.applyCue(liveCue("q1", "counter", { body: "Short." }));
    expect(pop(hud)[0]).toBe("q1 finding");
    expect(hud.handleGesture("click")).toEqual({ type: "handled" });
    expect(blank(hud.frame.body)).toBe(true);
    expect(said).toHaveLength(1);
    hud.dispose();
  });
});
