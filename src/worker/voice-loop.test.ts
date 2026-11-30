import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeLlm } from "../adapters/fake-llm";
import { createFakeStt } from "../adapters/fake-stt";
import { createFakeTts } from "../adapters/fake-tts";
import { buildStable, promptHash } from "../core/prompt";
import { PRESSED_ANSWER } from "../core/rules";
import type { Bundle } from "../knowledge/types";
import { LlmError, type LlmPort } from "../ports/llm";
import { SttError } from "../ports/stt";
import type { TtsPort } from "../ports/tts";
import { decodeAudioFrame, VOICE_FORMAT } from "../protocol/audio";
import type { ServerEvent } from "../protocol/events";
import type { TurnRecord } from "../protocol/turn-record";
import { ConversationState } from "./conversation-state";
import type { Gap } from "./gap-log";
import type { TurnSpend, VoiceUnit } from "./ledger";
import { MAX_ANSWERS_PER_SOCKET, MAX_STT_SESSIONS, VoiceLoop, type VoiceLedger } from "./voice-loop";

const bundle: Bundle = {
  version: "0123456789ab",
  hash: "0123456789ab".padEnd(64, "0"),
  text: "## role:magenta — Magenta Connect · Full Stack Developer · Aug 2025 - now\nYash builds AI agents for field teams.\n",
  refs: ["doc:profile", "doc:resume", "role:magenta"],
  titles: { "role:magenta": "Magenta Connect · Full Stack Developer" },
  keyterms: ["Yash", "Magenta Connect"],
  tokenEstimate: 30,
};

const S0 = "Yash works at Magenta Connect.";
const S1 = "Yash built an AI agent for field teams.";
const S2 = "Want to hear more?";
const META = '<meta>{"refs":["role:magenta"],"coverage":"direct"}</meta>';
const REPLY = `${S0} ${S1} ${S2}\n${META}`;
const PROSE = `${S0} ${S1} ${S2}`;
const QUESTION = "Where does Yash work?";
const BYTES_PER_CHAR = 60 * 48; // fake TTS: 60 ms of 24 kHz s16le per character

type Out = ServerEvent | { type: "audio"; sentenceId: number; bytes: number };

function setup(
  o: {
    reply?: string;
    tokenMs?: number;
    maxTurns?: number;
    llm?: LlmPort;
    tts?: TtsPort;
    maxSeconds?: number;
    prices?: { input: number; cachedInput: number; output: number } | null;
    ledger?: VoiceLedger;
    audioReserved?: { day: string; seconds: number };
    expiresAt?: number;
    idleCloseMs?: number;
  } = {},
) {
  const out: Out[] = [];
  const logs: string[] = [];
  const signals: AbortSignal[] = [];
  const closes: { code: number; reason: string }[] = [];
  const logged: TurnRecord[] = [];
  const gaps: Gap[] = [];
  const voiceFailures: string[] = [];
  const stt = createFakeStt();
  const llm =
    o.llm ??
    createFakeLlm({
      reply: (_req, signal) => {
        if (signal) signals.push(signal);
        return o.reply ?? REPLY;
      },
      tokenMs: o.tokenMs ?? 0,
    });
  const state = new ConversationState({
    storage: { get: async () => undefined, put: async () => {} },
    now: () => Date.now(),
    maxTurns: o.maxTurns,
    maxAudioSeconds: o.maxSeconds,
  });
  const ttsCalls: string[] = [];
  const inner = o.tts ?? createFakeTts();
  const tts: TtsPort = {
    id: inner.id,
    format: inner.format,
    async open(cb) {
      const s = await inner.open(cb);
      return {
        speak: (id, text) => (ttsCalls.push(`speak ${id}`), s.speak(id, text)),
        finish: () => (ttsCalls.push("finish"), s.finish()),
        cancel: () => (ttsCalls.push("cancel"), s.cancel()),
      };
    },
  };
  const loop = new VoiceLoop({
    conversationId: "conv-1",
    stt,
    llm,
    tts,
    bundle,
    send(e) {
      if (e instanceof ArrayBuffer) {
        const { sentenceId, pcm } = decodeAudioFrame(e);
        out.push({ type: "audio", sentenceId, bytes: pcm.byteLength });
      } else {
        out.push(structuredClone(e));
      }
    },
    now: () => Date.now(),
    state,
    prices: o.prices,
    ledger: o.ledger,
    audioReserved: o.audioReserved,
    expiresAt: o.expiresAt,
    idleCloseMs: o.idleCloseMs,
    closeSocket: (code, reason) => void closes.push({ code, reason }),
    log: (level, line) => void logs.push(`${level}: ${line}`),
    onRecord: (r) => void logged.push(structuredClone(r)),
    onGap: (g) => void gaps.push(structuredClone(g)),
    onVoiceFailure: (reason) => void voiceFailures.push(reason),
  });
  return { out, signals, closes, stt, loop, state, ttsCalls, logs, logged, gaps, voiceFailures };
}

type H = ReturnType<typeof setup>;

const DAY = "2026-11-08";

/**
 * The day's ceilings as the loop sees them: every call is recorded, and answers "ok" (spends) or
 * DAY (reservations) unless the test passes its own answer.
 */
function fakeLedger(
  o: { spendTurn?: () => Promise<TurnSpend>; reserve?: (unit: VoiceUnit, n: number) => Promise<string | null> } = {},
) {
  const calls: string[] = [];
  const released: [VoiceUnit, number, string][] = [];
  const ledger: VoiceLedger = {
    spendTurn: () => (calls.push("spendTurn"), o.spendTurn?.() ?? Promise.resolve("ok")),
    reserve: (unit, n) => (calls.push(`reserve ${unit} ${n}`), o.reserve?.(unit, n) ?? Promise.resolve(DAY)),
    release: (unit, n, day) => void released.push([unit, n, day]),
  };
  return { ledger, calls, released };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Sends `n` mic frames 80 ms apart, as the browser does. */
async function talk(h: H, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(80);
  }
}

const kinds = (out: Out[]) =>
  out.map((e) => {
    switch (e.type) {
      case "state":
        return `state:${e.state}`;
      case "sentence":
        return `sentence:${e.id}`;
      case "audio":
        return `audio:${e.sentenceId}`;
      case "transcript":
        return `transcript:${e.final ? "final" : "partial"}`;
      case "error":
        return `error:${e.code}`;
      default:
        return e.type;
    }
  });

const of = <T extends Out["type"]>(out: Out[], type: T) => out.filter((e): e is Extract<Out, { type: T }> => e.type === type);
const records = (out: Out[]): TurnRecord[] => of(out, "turn.end").map((e) => e.record);

async function ask(h: H, text: string, turnIndex = 0): Promise<void> {
  h.stt.emit({ type: "end", transcript: text, turnIndex });
  await vi.advanceTimersByTimeAsync(0);
}

/** Advances fake time until `pred` holds (fails after 10 s of fake time). */
async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !pred(); i++) await vi.advanceTimersByTimeAsync(10);
  expect(pred()).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("VoiceLoop transcripts", () => {
  it("cuts a 5,000-character final transcript to 4,000 before the model sees it, and counts one turn", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, "a".repeat(5000));
    await until(() => h.loop.history.length === 2);
    expect(h.loop.history[0]?.text).toBe("a".repeat(4000));
    expect(h.state.turnsStarted).toBe(1);
  });
});

describe("VoiceLoop start", () => {
  it("opens STT with the bundle's keyterms, then sends ready and listening", async () => {
    const h = setup();
    await h.loop.start();
    expect(h.stt.keyterms).toEqual(bundle.keyterms);
    expect(h.out).toEqual([
      { type: "ready", protocol: 2, mode: "voice", audio: VOICE_FORMAT },
      { type: "state", state: "listening" },
    ]);
  });

  it("buffers mic frames that arrive before STT is open, then forwards them unchanged", async () => {
    const h = setup();
    const a = new ArrayBuffer(2560);
    const b = new ArrayBuffer(2560);
    const started = h.loop.start();
    h.loop.onAudio(a);
    await started;
    h.loop.onAudio(b);
    expect(h.stt.frames).toHaveLength(2);
    expect(h.stt.frames[0]).toBe(a);
    expect(h.stt.frames[1]).toBe(b);
  });

  it("when Flux closes an idle socket, reopens it on the next frame and keeps the conversation", async () => {
    const h = setup();
    await h.loop.start();
    expect(h.stt.opens).toBe(1);
    h.stt.drop(); // Flux closes after ~5 s without audio
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.stt.opens).toBe(1); // nothing reopens until the visitor talks again
    const frame = new ArrayBuffer(2560);
    h.loop.onAudio(frame);
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.stt.opens).toBe(2);
    expect(h.stt.frames).toHaveLength(2);
    expect(h.stt.frames[0]).toBe(frame);
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "turn.end")).toHaveLength(1);
    expect(kinds(h.out).filter((k) => k === "ready" || k.startsWith("error"))).toEqual(["ready"]);
    expect(h.closes).toEqual([]);
  });

  it("ignores events from a Flux session that has been replaced", async () => {
    const h = setup();
    await h.loop.start();
    const stale = h.stt.current;
    h.stt.drop();
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    stale?.onEvent({ type: "end", transcript: "ghost", turnIndex: 0 });
    stale?.onClose();
    expect(of(h.out, "transcript")).toEqual([]);
    expect(h.stt.opens).toBe(2);
  });

  it("failing to open STT ends the conversation with a provider error and no ready", async () => {
    const h = setup();
    h.stt.failOpens = new Error("Flux WebSocket upgrade failed: HTTP 429");
    await h.loop.start();
    expect(kinds(h.out)).toEqual(["error:provider"]);
    expect(h.closes).toEqual([{ code: 1011, reason: "speech recognition failed" }]);
    expect(h.logs).toEqual([expect.stringMatching(/^error: stt failed: .*HTTP 429/)]);
  });

  it("failing to reopen STT ends the conversation too", async () => {
    const h = setup();
    await h.loop.start();
    h.stt.drop();
    h.stt.failOpens = new Error("Flux WebSocket upgrade failed: HTTP 429");
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    expect(kinds(h.out).slice(-1)).toEqual(["error:provider"]);
    expect(h.closes).toHaveLength(1);
  });

  it("a Flux error on an open session (e.g. Deepgram's idle close) only drops the session", async () => {
    const h = setup();
    await h.loop.start();
    h.stt.fail(new Error("Flux error INACTIVE_CLIENT: The client did not receive a websocket Ping message in the last 60 seconds"));
    h.stt.drop();
    expect(h.stt.closed).toBe(true);
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.stt.opens).toBe(2);
    expect(h.stt.frames).toHaveLength(1);
    expect(kinds(h.out)).toEqual(["ready", "state:listening", "stt", "stt"]);
    expect(h.closes).toEqual([]);
    // Deepgram's routine idle close, so info that says so, not an error.
    expect(h.logs).toEqual([expect.stringMatching(/^info: stt session 1 closed by Deepgram after/)]);
  });

  describe("logging Deepgram's idle close", () => {
    // The error frame Deepgram sent in `npm run probe:stt`, about 60 s after the last audio (flux-stt.ts formats it).
    const IDLE = "Flux error INACTIVE_CLIENT: The client did not receive a websocket Ping message in the last 60 seconds";

    it("says Deepgram closed it after so long without audio, at info, when no audio was ever sent", async () => {
      const h = setup();
      await h.loop.start();
      await vi.advanceTimersByTimeAsync(60_150);
      h.stt.fail(new Error(IDLE));
      expect(h.logs).toEqual([
        "info: stt session 1 closed by Deepgram after 60.1 s without audio (its idle close); it reopens on the next audio frame",
      ]);
    });

    it("counts the time without audio from the last frame when there was one", async () => {
      const h = setup();
      await h.loop.start();
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(3000);
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(60_200);
      h.stt.fail(new Error(IDLE));
      expect(h.logs).toEqual([expect.stringMatching(/^info: stt session 1 closed by Deepgram after 60\.2 s without audio \(its/)]);
      // The client still gets the raw numbers.
      expect(of(h.out, "stt")).toEqual([{ type: "stt", status: "closed", session: 1, openForMs: 63_200, idleMs: 60_200 }]);
    });

    it("still warns about any other Flux error on an open session", async () => {
      const h = setup();
      await h.loop.start();
      await vi.advanceTimersByTimeAsync(1200);
      h.stt.fail(new Error("Flux error INTERNAL: something broke"));
      expect(h.logs).toEqual([
        "warn: stt session 1 ended (Flux error INTERNAL: something broke) after 1200 ms, with no audio sent; " +
          "it reopens on the next audio frame",
      ]);
    });
  });

  it("tells the client when Flux closes the session and when a new one opens, for G6", async () => {
    const h = setup();
    await h.loop.start();
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(3000);
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(5200);
    h.stt.drop(); // Flux gave up 5.2 s after the last frame, 8.2 s after it opened
    expect(of(h.out, "stt")).toEqual([{ type: "stt", status: "closed", session: 1, openForMs: 8200, idleMs: 5200 }]);
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    expect(of(h.out, "stt").at(-1)).toEqual({ type: "stt", status: "reopened", session: 2 });
    // The routine idle close is info, not an error.
    expect(h.logs).toEqual([expect.stringMatching(/^info: stt session 1 ended \(closed\)/)]);
  });

  it("reports idleMs null when the closed session never got audio", async () => {
    const h = setup();
    await h.loop.start();
    await vi.advanceTimersByTimeAsync(5000);
    h.stt.drop();
    expect(of(h.out, "stt")).toEqual([{ type: "stt", status: "closed", session: 1, openForMs: 5000, idleMs: null }]);
  });

  it(`opens at most ${MAX_STT_SESSIONS} Deepgram sessions per socket: the last one closing closes normally with reconnect at once, not an error`, async () => {
    expect(MAX_STT_SESSIONS).toBe(5);
    const h = setup();
    await h.loop.start();
    for (let i = 1; i < MAX_STT_SESSIONS; i++) {
      h.stt.drop();
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(h.stt.opens).toBe(5);
    expect(h.closes).toEqual([]);
    h.stt.drop(); // no frame needed: the next talk would need a sixth
    expect(h.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
    expect(h.stt.opens).toBe(5);
    expect(of(h.out, "error")).toEqual([]);
    expect(kinds(h.out).slice(-2)).toEqual(["stt", "state:listening"]);
    expect(of(h.out, "stt").at(-1)).toMatchObject({ status: "closed", session: 5 });
    expect(h.logs.filter((l) => l.includes("stt session 4 "))).toEqual([expect.stringMatching(/; it reopens on the next audio frame$/)]);
    expect(h.logs.filter((l) => l.includes("stt session 5 "))).toEqual([expect.stringMatching(/; the socket reconnects$/)]);
    expect(h.voiceFailures).toEqual([]);
    // A frame that raced the close opens nothing.
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.stt.opens).toBe(5);
    expect(h.closes).toHaveLength(1);
  });

  it("when the last session closes during an answer, lets it finish, then says listening and closes with reconnect", async () => {
    const h = setup({ tokenMs: 20 });
    await h.loop.start();
    for (let i = 1; i < MAX_STT_SESSIONS; i++) {
      h.stt.drop();
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(0);
    }
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(40);
    h.stt.drop();
    expect(h.closes).toEqual([]);
    h.loop.onAudio(new ArrayBuffer(2560)); // would open a 6th
    await vi.advanceTimersByTimeAsync(0);
    expect(h.stt.opens).toBe(5);
    expect(h.closes).toEqual([]);
    await vi.runAllTimersAsync();
    expect(records(h.out)).toHaveLength(1);
    expect(records(h.out)[0]?.interrupted).toBe(false);
    // Nothing is sent after the close, so listening came before it.
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "state:listening"]);
    expect(h.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
    expect(h.stt.opens).toBe(5);
  });
});

describe("VoiceLoop turn", () => {
  it("answers an end-of-turn in order: thinking, turn.start, sentences with audio, meta, turn.end, listening", async () => {
    const h = setup();
    await h.loop.start();
    h.stt.emit({ type: "start", transcript: "Where", turnIndex: 0 });
    h.stt.emit({ type: "update", transcript: "Where does", turnIndex: 0 });
    h.stt.emit({ type: "eager", transcript: QUESTION, turnIndex: 0 });
    await vi.advanceTimersByTimeAsync(120);
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();

    const k = kinds(h.out);
    const at = (s: string) => k.indexOf(s);
    expect(k.slice(2, 5)).toEqual(["transcript:partial", "transcript:partial", "transcript:final"]);
    expect(of(h.out, "transcript").map((t) => t.text)).toEqual(["Where", "Where does", QUESTION]);
    expect(at("state:thinking")).toBeGreaterThan(at("transcript:final"));
    expect(at("turn.start")).toBe(at("state:thinking") + 1);
    expect(at("sentence:0")).toBeGreaterThan(at("turn.start"));
    expect(at("audio:0")).toBeGreaterThan(at("sentence:0"));
    expect(at("state:speaking")).toBe(at("audio:0") - 1);
    expect(at("audio:1")).toBeGreaterThan(at("audio:0"));
    expect(at("audio:2")).toBeGreaterThan(at("audio:1"));
    expect(at("meta")).toBeGreaterThan(at("sentence:2"));
    expect(at("turn.end")).toBeGreaterThan(k.lastIndexOf("audio:2"));
    expect(k.slice(-2)).toEqual(["turn.end", "state:listening"]);

    const turnId = of(h.out, "turn.start")[0]?.turnId;
    expect(of(h.out, "turn.start")[0]).toEqual({ type: "turn.start", turnId, question: QUESTION });
    expect(of(h.out, "sentence")).toEqual([
      { type: "sentence", turnId, id: 0, text: S0 },
      { type: "sentence", turnId, id: 1, text: S1 },
      { type: "sentence", turnId, id: 2, text: S2 },
    ]);
    expect(of(h.out, "meta")[0]).toEqual({
      type: "meta",
      turnId,
      data: { refs: ["role:magenta"], show: null, contact: false, coverage: "direct" },
      sources: [{ ref: "role:magenta", title: "Magenta Connect · Full Stack Developer" }],
    });
    const bytes = (id: number) =>
      of(h.out, "audio")
        .filter((a) => a.sentenceId === id)
        .reduce((n, a) => n + a.bytes, 0);
    expect([bytes(0), bytes(1), bytes(2)]).toEqual([S0, S1, S2].map((s) => s.length * BYTES_PER_CHAR));

    expect(h.loop.history).toEqual([
      { role: "user", text: QUESTION },
      { role: "assistant", text: PROSE },
    ]);
  });

  it("records the turn: marks, hashes, tokens, characters spoken and audio heard", async () => {
    const h = setup({ tokenMs: 5 });
    await h.loop.start();
    for (let i = 0; i < 25; i++) {
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(80);
    }
    h.stt.emit({ type: "eager", transcript: QUESTION, turnIndex: 0 });
    await vi.advanceTimersByTimeAsync(200);
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();

    const [record] = records(h.out);
    const turnId = of(h.out, "turn.start")[0]?.turnId;
    expect(record).toMatchObject({
      turnId,
      conversationId: "conv-1",
      mode: "voice",
      protocol: 2,
      model: "fake",
      promptHash: await promptHash(buildStable(bundle)),
      knowledgeHash: bundle.hash,
      ttsChars: S0.length + S1.length + S2.length,
      audioInSeconds: 2,
      droppedFrames: 0,
      coverage: "direct",
      dataLine: "ok",
      interrupted: false,
      error: null,
    });
    expect(record?.tokens.output).toBeGreaterThan(0);
    expect(record?.tokens.input).toBeGreaterThan(0);
    const m = record?.marks ?? {};
    expect(m.received).toBe(0);
    expect(m.endOfTurn).toBe(0);
    expect(m.eagerEndOfTurn).toBe(-200);
    for (const mark of ["firstReasoning", "firstAnswerToken", "firstSentence", "firstAudio", "done"] as const) {
      expect(m[mark], mark).toBeGreaterThanOrEqual(0);
    }
    expect(m.firstAnswerToken).toBeLessThan(m.firstSentence ?? -1);
    expect(m.firstSentence).toBeLessThan(m.firstAudio ?? -1);
  });

  it("sends a partial transcript only when its text changes (Flux repeats Update every ~0.25 s)", async () => {
    const h = setup();
    await h.loop.start();
    for (const text of ["", "", "Where", "Where", "Where does", "Where does"]) {
      h.stt.emit({ type: "update", transcript: text, turnIndex: 0 });
    }
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    h.stt.emit({ type: "update", transcript: "", turnIndex: 1 });
    h.stt.emit({ type: "start", transcript: "Where", turnIndex: 1 });
    expect(of(h.out, "transcript").map((t) => `${t.turnIndex}:${t.final ? "final" : "partial"}:${t.text}`)).toEqual([
      "0:partial:Where",
      "0:partial:Where does",
      `0:final:${QUESTION}`,
      "1:partial:Where",
    ]);
  });

  it("drops the eager mark when Flux resumes the turn", async () => {
    const h = setup();
    await h.loop.start();
    h.stt.emit({ type: "eager", transcript: "Where does", turnIndex: 0 });
    h.stt.emit({ type: "resumed", transcript: "Where does", turnIndex: 0 });
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(records(h.out)[0]?.marks.eagerEndOfTurn).toBeUndefined();
  });

  it("ignores an end-of-turn with no words", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, "   ");
    await vi.runAllTimersAsync();
    expect(kinds(h.out)).toEqual(["ready", "state:listening", "transcript:final"]);
    expect(h.loop.history).toEqual([]);
  });

  it("records client marks that arrive while the turn runs", async () => {
    const h = setup({ tokenMs: 20 });
    await h.loop.start();
    await ask(h, QUESTION);
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    await vi.advanceTimersByTimeAsync(30);
    h.loop.onMessage({ type: "mark", turnId, mark: "clientTurnEnd", at: 123 });
    h.loop.onMessage({ type: "mark", turnId: "someone-else", mark: "clientFirstAudioPlayed", at: 456 });
    await vi.runAllTimersAsync();
    const marks = records(h.out)[0]?.marks ?? {};
    expect(marks.clientTurnEnd).toBe(30);
    expect(marks.clientFirstAudioPlayed).toBeUndefined();
  });

  it("turns an LLM failure into a provider error and keeps listening for the next turn", async () => {
    let calls = 0;
    const flaky: LlmPort = {
      id: "flaky",
      model: "flaky-model",
      async *stream(req, signal) {
        // Overloaded twice: the first question's call and its one retry.
        if (calls++ < 2) throw new LlmError("overloaded", "busy", { status: 529 });
        yield* createFakeLlm({ reply: () => REPLY }).stream(req, signal);
      },
    };
    const h = setup({ llm: flaky });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(kinds(h.out).slice(-4)).toEqual(["turn.start", "error:provider", "turn.end", "state:listening"]);
    expect(records(h.out)[0]).toMatchObject({ error: "llm_overloaded", interrupted: false });
    expect(h.closes).toEqual([]);

    await ask(h, "And before that?", 1);
    await vi.runAllTimersAsync();
    expect(records(h.out)[1]).toMatchObject({ error: null });
    expect(h.loop.history.map((t) => t.text)).toEqual([QUESTION, "", "And before that?", PROSE]);
  });

  it("keeps the captions going when speech fails, with one provider error", async () => {
    const brokenTts: TtsPort = {
      id: "broken",
      format: VOICE_FORMAT,
      open: async () => {
        throw new Error("MiniMax TTS failed (status 1004): auth");
      },
    };
    const h = setup({ tts: brokenTts });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "error")).toEqual([{ type: "error", code: "provider", message: expect.any(String) }]);
    expect(of(h.out, "sentence")).toHaveLength(3);
    expect(of(h.out, "audio")).toHaveLength(0);
    expect(records(h.out)[0]).toMatchObject({ error: "tts_failed", interrupted: false });
    expect(h.loop.history[1]?.text).toBe(PROSE);
  });

  it("passes earlier turns to the LLM as history", async () => {
    const seen: string[][] = [];
    const llm = createFakeLlm({
      reply: (req) => {
        seen.push(req.turns.map((t) => `${t.role}:${t.text.includes("visitor_message") ? "<wrapped>" : t.text}`));
        return REPLY;
      },
    });
    const h = setup({ llm });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    await ask(h, "What else?", 1);
    await vi.runAllTimersAsync();
    expect(seen).toEqual([["user:<wrapped>"], ["user:<wrapped>", `assistant:${PROSE}`, "user:<wrapped>"]]);
  });

  it("stores and echoes the question sanitized", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, "Where\u200B does Yash\u202E work?");
    await vi.runAllTimersAsync();
    expect(of(h.out, "turn.start")[0]?.question).toBe("Where does Yash work?");
    expect(h.loop.history[0]).toEqual({ role: "user", text: "Where does Yash work?" });
  });
});

describe("VoiceLoop interrupt", () => {
  // Fast tokens and a long reply: when sentence 0's audio arrives, sentence 1 is already queued in
  // TTS and the LLM is still streaming, so the interrupt has later audio and a live stream to stop.
  const LONG = [
    S0,
    S1,
    S2,
    "Yash also designed hierarchical RBAC with action-level permissions.",
    "Yash shipped a dynamic form engine for field sales reporting.",
    "Yash moved the platform to Module Federation micro-frontends.",
  ].join(" ");

  async function interruptAfterFirstAudio(lastHeardSentenceId: number | null) {
    const h = setup({ tokenMs: 5, reply: `${LONG}\n${META}` });
    await h.loop.start();
    await ask(h, QUESTION);
    await until(() => kinds(h.out).includes("audio:0"));
    expect(kinds(h.out)).toContain("sentence:1"); // handed to TTS, not yet synthesized
    expect(kinds(h.out)).not.toContain("audio:1");
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    const cut = h.out.length;
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId });
    await vi.runAllTimersAsync();
    return { h, after: h.out.slice(cut) };
  }

  it("stops later audio, aborts the LLM and keeps only the heard sentences", async () => {
    const { h, after } = await interruptAfterFirstAudio(0);
    expect(of(after, "audio")).toEqual([]);
    expect(h.signals).toHaveLength(1);
    expect(h.signals[0]?.aborted).toBe(true);
    expect(of(h.out, "meta")).toEqual([]); // the stream never reached its data line
    expect(of(h.out, "sentence").some((s) => s.id === 5)).toBe(false);
    expect(kinds(after)).toEqual(["turn.end", "state:listening"]);
    expect(h.ttsCalls.filter((c) => c === "cancel")).toHaveLength(1); // stops synthesis (and billing) too
    expect(h.ttsCalls).not.toContain("finish");
    expect(records(h.out)[0]).toMatchObject({ interrupted: true, error: null, dataLine: null });
    expect(h.loop.history).toEqual([
      { role: "user", text: QUESTION },
      { role: "assistant", text: S0 },
    ]);
  });

  it("keeps no assistant text when nothing was heard", async () => {
    const { h } = await interruptAfterFirstAudio(null);
    expect(h.loop.history).toEqual([
      { role: "user", text: QUESTION },
      { role: "assistant", text: "" },
    ]);
  });

  it("trims history and marks the record when the interrupt arrives after turn.end (audio still playing)", async () => {
    // The usual case with real TTS, which synthesizes faster than real time.
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    const [ended] = records(h.out);
    const cut = h.out.length;
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 1 });
    expect(h.loop.history[1]).toEqual({ role: "assistant", text: `${S0} ${S1}` });
    expect(h.out.slice(cut)).toEqual([
      { type: "turn.interrupted", turnId, lastHeardSentenceId: 1, record: { ...ended, interrupted: true } },
    ]);
    // A repeat or a later interrupt for the same turn cannot widen it again, and sends nothing.
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 2 });
    expect(h.loop.history[1]?.text).toBe(`${S0} ${S1}`);
    expect(h.out.slice(cut)).toHaveLength(1);
  });

  it("marks the ended turn interrupted even when the last sentence had started (history kept whole)", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 2 });
    expect(h.loop.history[1]?.text).toBe(PROSE);
    expect(of(h.out, "turn.interrupted")).toMatchObject([{ turnId, lastHeardSentenceId: 2, record: { interrupted: true } }]);
  });

  it("ignores an interrupt for a turn that is not the latest", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    const first = of(h.out, "turn.start")[0]?.turnId ?? "";
    await ask(h, "What else?", 1);
    await vi.runAllTimersAsync();
    h.loop.onMessage({ type: "interrupt", turnId: first, lastHeardSentenceId: null });
    expect(h.loop.history.map((t) => t.text)).toEqual([QUESTION, PROSE, "What else?", PROSE]);
  });

  it("a second end-of-turn interrupts the running turn, then answers the new one", async () => {
    const h = setup({ tokenMs: 50 });
    await h.loop.start();
    await ask(h, QUESTION);
    await until(() => kinds(h.out).includes("audio:0"));
    const cut = h.out.length;
    await ask(h, "And at Amazon?", 1);
    await vi.runAllTimersAsync();

    const [first, second] = of(h.out, "turn.start").map((t) => t.turnId);
    expect(first).not.toBe(second);
    expect(h.signals[0]?.aborted).toBe(true);
    const after = kinds(h.out.slice(cut));
    expect(after.slice(0, 3)).toEqual(["transcript:final", "turn.end", "state:listening"]);
    expect(after.slice(3, 5)).toEqual(["state:thinking", "turn.start"]);
    // No audio from the first turn after the second began: every frame after it belongs to the new reply.
    const audioAfter = of(h.out.slice(h.out.findIndex((e) => e.type === "turn.start" && e.turnId === second)), "audio");
    expect(audioAfter.reduce((n, a) => n + a.bytes, 0)).toBe((S0.length + S1.length + S2.length) * BYTES_PER_CHAR);
    expect(records(h.out).map((r) => r.interrupted)).toEqual([true, false]);
    expect(h.loop.history.map((t) => t.text)).toEqual([QUESTION, "", "And at Amazon?", PROSE]);
  });
});

describe("VoiceLoop failed answers", () => {
  it("a rejected key rests the assistant for an outage and records llm_auth", async () => {
    const rejected: LlmPort = {
      id: "rejected",
      model: "rejected-model",
      // eslint-disable-next-line require-yield
      async *stream() {
        throw new LlmError("auth", "bad key", { status: 401 });
      },
    };
    const h = setup({ llm: rejected });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "error")).toEqual([expect.objectContaining({ code: "resting", reason: "outage" })]);
    expect(records(h.out)).toMatchObject([{ error: "llm_auth", interrupted: false }]);
    // The record is written first, then the conversation ends like a refused turn: the socket and mic do not stay open.
    expect(kinds(h.out).slice(-2)).toEqual(["error:resting", "turn.end"]);
    expect(h.closes).toEqual([{ code: 1008, reason: "resting" }]);
  });
});

describe("VoiceLoop deadlines", () => {
  const never = () => new Promise<never>(() => {});
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** The turn ended with an error of this code and this record error, and the loop is listening again. */
  function expectTimedOut(h: H, error: string, code = "provider") {
    expect(kinds(h.out).slice(-3)).toEqual([`error:${code}`, "turn.end", "state:listening"]);
    expect(records(h.out)).toMatchObject([{ error, interrupted: false }]);
    expect(h.closes).toEqual([]);
  }

  it("gives up on an LLM that sends nothing for 10 s, even one that ignores its abort signal", async () => {
    const signals: AbortSignal[] = [];
    const stalled: LlmPort = {
      id: "stalled",
      model: "stalled",
      // eslint-disable-next-line require-yield
      async *stream(_req, signal) {
        if (signal) signals.push(signal);
        await never();
      },
    };
    const h = setup({ llm: stalled });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(of(h.out, "turn.end")).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expectTimedOut(h, "llm_timeout_idle", "timeout");
    expect(signals[0]?.aborted).toBe(true); // the provider request is cancelled too
    expect(h.logs).toContainEqual(expect.stringMatching(/^error: llm failed: timeout/));
  });

  it("gives up on an LLM still streaming after 30 s, though chunks keep coming", async () => {
    const trickle: LlmPort = {
      id: "trickle",
      model: "trickle",
      async *stream() {
        for (;;) {
          await sleep(5_000);
          yield { t: "text", text: "Yash " };
        }
      },
    };
    const h = setup({ llm: trickle });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(29_900);
    expect(of(h.out, "turn.end")).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expectTimedOut(h, "llm_timeout_total", "timeout");
  });

  it("keeps the captions when speech does not open within 5 s, and cancels it if it opens later", async () => {
    let lateCancelled = false;
    const slow: TtsPort = {
      id: "slow",
      format: VOICE_FORMAT,
      open: async () => {
        await sleep(60_000);
        return { speak() {}, finish: async () => {}, cancel: () => void (lateCancelled = true) };
      },
    };
    const h = setup({ tts: slow });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(of(h.out, "turn.end")).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(of(h.out, "sentence")).toHaveLength(3);
    expectTimedOut(h, "tts_timeout");
    await vi.runAllTimersAsync();
    expect(lateCancelled).toBe(true);
    expect(of(h.out, "audio")).toEqual([]);
  });

  it("gives up on a TTS finish that does not resolve within 15 s, and cancels the speech", async () => {
    const inner = createFakeTts();
    const stuck: TtsPort = {
      id: "stuck",
      format: VOICE_FORMAT,
      async open(cb) {
        const s = await inner.open(cb);
        return { speak: (id, text) => s.speak(id, text), finish: never, cancel: () => s.cancel() };
      },
    };
    const h = setup({ tts: stuck });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(14_900);
    expect(of(h.out, "turn.end")).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expectTimedOut(h, "tts_timeout");
    expect(h.ttsCalls.slice(-2)).toEqual(["finish", "cancel"]);
  });

  it("lets an interrupt end a turn whose LLM is stalled at once, without waiting for the deadline", async () => {
    const stalled: LlmPort = {
      id: "stalled",
      model: "stalled",
      // eslint-disable-next-line require-yield
      async *stream() {
        await never();
      },
    };
    const h = setup({ llm: stalled });
    await h.loop.start();
    await ask(h, QUESTION);
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: null });
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "state:listening"]);
    await vi.runAllTimersAsync();
    expect(of(h.out, "error")).toEqual([]);
    expect(records(h.out)).toMatchObject([{ interrupted: true, error: null }]);
  });
});

describe("VoiceLoop limits", () => {
  it("refuses a turn past maxTurns with a limit error and ends the conversation", async () => {
    const h = setup({ maxTurns: 1 });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    await ask(h, "One more?", 1);
    await vi.runAllTimersAsync();
    expect(of(h.out, "turn.start")).toHaveLength(1);
    expect(kinds(h.out).slice(-1)).toEqual(["error:limit"]);
    expect(h.closes).toHaveLength(1);
    expect(h.stt.closed).toBe(true);
  });

  it("defaults maxTurns to 30 (spread over sockets: see conversation-state.test.ts)", () => {
    expect(setup().state.turnsLeft).toBe(30);
  });

  it("drops frames sent faster than real time, with one protocol error, and counts them in the record", async () => {
    const h = setup();
    await h.loop.start();
    for (let i = 0; i < 80; i++) h.loop.onAudio(new ArrayBuffer(2560)); // 6.4 s at once
    expect(h.stt.frames).toHaveLength(62); // 5 s ahead of real time is the most allowed
    expect(of(h.out, "error")).toEqual([{ type: "error", code: "protocol", message: expect.any(String) }]);
    expect(h.closes).toEqual([]);
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    await ask(h, "And before that?", 1);
    await vi.runAllTimersAsync();
    expect(records(h.out).map((r) => r.droppedFrames)).toEqual([18, 0]);
  });

  it("ends the conversation when the audio limit is reached", async () => {
    const h = setup({ maxSeconds: 1 });
    await h.loop.start();
    for (let i = 0; i < 14; i++) {
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(h.stt.frames).toHaveLength(12); // 12 × 80 ms = 0.96 s; the 13th would cross 1 s
    expect(of(h.out, "error").map((e) => e.code)).toEqual(["limit"]);
    expect(h.closes).toHaveLength(1);
    expect(h.stt.closed).toBe(true);
  });

  it("close() aborts the running turn and sends nothing more", async () => {
    const h = setup({ tokenMs: 50 });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(60);
    const cut = h.out.length;
    h.loop.close();
    await vi.runAllTimersAsync();
    expect(h.out.slice(cut)).toEqual([]);
    expect(h.signals[0]?.aborted).toBe(true);
    expect(h.stt.closed).toBe(true);
    h.loop.onAudio(new ArrayBuffer(2560));
    h.stt.emit({ type: "end", transcript: "late", turnIndex: 1 });
    expect(h.out.slice(cut)).toEqual([]);
  });
});

describe("VoiceLoop answers per socket", () => {
  /** Asks `n` questions, numbered from `from`, each answered to the end. */
  async function answer(h: H, n: number, from = 0): Promise<void> {
    for (let i = from; i < from + n; i++) {
      await ask(h, `Question ${i}?`, i);
      await vi.runAllTimersAsync();
    }
  }

  it(`closes normally with reconnect once the ${MAX_ANSWERS_PER_SOCKET}th answer has finished`, async () => {
    expect(MAX_ANSWERS_PER_SOCKET).toBe(15);
    const h = setup();
    await h.loop.start();
    await answer(h, 14);
    expect(h.closes).toEqual([]);
    await answer(h, 1, 14);
    expect(records(h.out)).toHaveLength(15);
    expect(records(h.out).every((r) => !r.interrupted && r.error === null)).toBe(true);
    // Whole, then listening (the next turn goes to the new socket), then closed: no error.
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "state:listening"]);
    expect(of(h.out, "error")).toEqual([]);
    expect(h.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
    expect(h.stt.closed).toBe(true);
    expect(h.state.turnsLeft).toBe(15); // a new socket continues the conversation
    expect(h.logs).toContain("info: closing the voice socket with reconnect: 15 of 15 answers, 1 of 5 speech recognition sessions");
  });

  it("never cuts the last answer short: a question asked during it is not started", async () => {
    const h = setup({ tokenMs: 20 });
    await h.loop.start();
    await answer(h, 14);
    await ask(h, "Question 14?", 14);
    await vi.advanceTimersByTimeAsync(30); // the 15th is streaming
    await ask(h, "One more?", 15);
    await vi.runAllTimersAsync();
    expect(of(h.out, "turn.start")).toHaveLength(15);
    expect(records(h.out).at(-1)?.interrupted).toBe(false);
    expect(h.state.turnsStarted).toBe(15);
    expect(h.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
  });

  it("closes with reconnect as soon as the visitor interrupts the last answer", async () => {
    const h = setup({ tokenMs: 20 });
    await h.loop.start();
    await answer(h, 14);
    await ask(h, "Question 14?", 14);
    await vi.advanceTimersByTimeAsync(30);
    const turnId = of(h.out, "turn.start").at(-1)?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: null });
    expect(records(h.out).at(-1)?.interrupted).toBe(true);
    expect(h.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
  });

  it("the answer a new question cuts short does not close the socket; it closes after the new one", async () => {
    const h = setup({ tokenMs: 20 });
    await h.loop.start();
    await answer(h, 13);
    await ask(h, "Question 13?", 13);
    await vi.advanceTimersByTimeAsync(30);
    await ask(h, "Question 14?", 14); // cuts the 14th short and starts the 15th
    expect(h.closes).toEqual([]);
    await vi.runAllTimersAsync();
    expect(records(h.out).map((r) => r.interrupted).slice(-2)).toEqual([true, false]);
    expect(h.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
  });

  it("says listening right before the reconnect close, but not before the turn-limit close", async () => {
    const afterLastAnswer = (h: H) => kinds(h.out).slice(kinds(h.out).lastIndexOf("turn.end") + 1);
    const reconnecting = setup();
    await reconnecting.loop.start();
    await answer(reconnecting, 15);
    expect(afterLastAnswer(reconnecting)).toEqual(["state:listening"]);
    expect(reconnecting.closes).toEqual([{ code: 1000, reason: "reconnect" }]);
    const limited = setup({ maxTurns: 15 });
    await limited.loop.start();
    await answer(limited, 15);
    expect(afterLastAnswer(limited)).toEqual(["error:limit"]);
    expect(limited.closes).toEqual([{ code: 1008, reason: "turn limit" }]);
  });

  it("closes with the turn limit instead when the conversation has no questions left", async () => {
    const h = setup({ maxTurns: 15 });
    await h.loop.start();
    await answer(h, 15);
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "error:limit"]);
    expect(h.closes).toEqual([{ code: 1008, reason: "turn limit" }]);
  });

  it("voice resting wins over reconnect when both are due", async () => {
    let speechReservations = 0;
    const { ledger } = fakeLedger({
      reserve: async (unit) => (unit === "tts_chars" && ++speechReservations === 15 ? null : DAY),
    });
    const h = setup({ ledger, audioReserved: { day: DAY, seconds: 15 } });
    await h.loop.start();
    await answer(h, 15);
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "error:voice_resting"]);
    expect(h.closes).toEqual([{ code: 1008, reason: "voice resting" }]);
  });

  it("an outage on the last answer ends the conversation as resting, as on any answer", async () => {
    let calls = 0;
    const inner = createFakeLlm({ reply: () => REPLY, tokenMs: 0 });
    const llm: LlmPort = {
      id: inner.id,
      model: inner.model,
      stream(req, signal) {
        if (++calls === 15) throw new LlmError("quota", "used up", { status: 402 });
        return inner.stream(req, signal);
      },
    };
    const h = setup({ llm });
    await h.loop.start();
    await answer(h, 15);
    expect(records(h.out).at(-1)?.error).toBe("llm_quota");
    expect(h.closes).toEqual([{ code: 1008, reason: "resting" }]);
  });
});

describe("VoiceLoop Deepgram refusing the key or credit", () => {
  for (const [kind, failure, status] of [
    ["auth", "stt_auth", 401],
    ["quota", "stt_quota", 402],
  ] as const) {
    it(`at start (HTTP ${status}): voice rests, voice_resting and close 1008, and the owner hears ${failure}`, async () => {
      const h = setup();
      h.stt.failOpens = new SttError(kind, `Deepgram refused the Flux connection: HTTP ${status}`, { status });
      await h.loop.start();
      expect(kinds(h.out)).toEqual(["error:voice_resting"]);
      expect(h.closes).toEqual([{ code: 1008, reason: "voice resting" }]);
      expect(h.voiceFailures).toEqual([failure]);
      expect(h.logs).toContain(`error: stt failed: Deepgram refused the Flux connection: HTTP ${status}`);
    });
  }

  it("on a reopen during an answer: the answer finishes, then voice rests, opening nothing more", async () => {
    const h = setup({ tokenMs: 20 });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(30);
    h.stt.drop();
    h.stt.failOpens = new SttError("quota", "Deepgram refused the Flux connection: HTTP 402", { status: 402 });
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    h.loop.onAudio(new ArrayBuffer(2560));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.closes).toEqual([]);
    expect(h.stt.opens).toBe(2);
    await vi.runAllTimersAsync();
    expect(records(h.out)).toMatchObject([{ interrupted: false, error: null }]);
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "error:voice_resting"]);
    expect(h.closes).toEqual([{ code: 1008, reason: "voice resting" }]);
    expect(h.voiceFailures).toEqual(["stt_quota"]);
  });

  it("a rate limit or an outage at Deepgram stays an ordinary failure the visitor can retry", async () => {
    const h = setup();
    h.stt.failOpens = new SttError("rate_limit", "Deepgram refused the Flux connection: HTTP 429", { status: 429 });
    await h.loop.start();
    expect(kinds(h.out)).toEqual(["error:provider"]);
    expect(h.closes).toEqual([{ code: 1011, reason: "speech recognition failed" }]);
    expect(h.voiceFailures).toEqual(["stt_failed"]);
  });
});

describe("VoiceLoop onRecord (the turn log)", () => {
  it("gets each turn's record as turn.end sends it", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    await ask(h, "And before that?", 1);
    await vi.runAllTimersAsync();
    expect(h.logged).toEqual(records(h.out));
    expect(h.logged).toHaveLength(2);
  });

  it("gets the updated record after a late interrupt, once", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 0 });
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 1 });
    const [ended] = records(h.out);
    expect(h.logged).toEqual([ended, { ...ended, interrupted: true }]);
  });

  it("gets a record marked interrupted when the socket closes mid-answer, though nothing more is sent", async () => {
    const h = setup({ tokenMs: 50 });
    await h.loop.start();
    await ask(h, QUESTION);
    await until(() => kinds(h.out).includes("sentence:0"));
    h.loop.close();
    await vi.runAllTimersAsync();
    expect(of(h.out, "turn.end")).toEqual([]);
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    expect(h.logged).toEqual([expect.objectContaining({ turnId, mode: "voice", interrupted: true, grounding: null })]);
    h.loop.close();
    expect(h.logged).toHaveLength(1);
  });

  it("keeps the question and the sentences already sent in history when the socket closes mid-answer, as text does", async () => {
    const h = setup({ tokenMs: 50 });
    await h.loop.start();
    await ask(h, QUESTION);
    await until(() => kinds(h.out).includes("sentence:0"));
    h.loop.close();
    await vi.runAllTimersAsync();
    const sent = of(h.out, "sentence").map((e) => e.text);
    expect(sent.length).toBeGreaterThan(0);
    expect(h.loop.history).toEqual([
      { role: "user", text: QUESTION },
      { role: "assistant", text: sent.join(" ") },
    ]);
  });

  it("gets nothing for a turn interrupted while its spend was pending (no model call)", async () => {
    const spends: ((spent: TurnSpend) => void)[] = [];
    const { ledger } = fakeLedger({ spendTurn: () => new Promise<TurnSpend>((resolve) => void spends.push(resolve)) });
    const h = setup({ ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    const first = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId: first, lastHeardSentenceId: null });
    spends[0]?.("ok");
    await vi.runAllTimersAsync();
    expect(h.signals).toEqual([]); // the model was never called
    expect(records(h.out)).toMatchObject([{ turnId: first, interrupted: true }]); // the client still gets turn.end
    expect(h.logged).toEqual([]);

    // The same when a second end-of-turn interrupts it: only the answered turn is logged.
    await ask(h, "And at Amazon?", 1);
    await ask(h, "And before that?", 2);
    const [, second, third] = of(h.out, "turn.start").map((t) => t.turnId);
    spends[1]?.("ok");
    spends[2]?.("ok");
    await vi.runAllTimersAsync();
    expect(h.signals).toHaveLength(1);
    expect(records(h.out).map((r) => r.turnId)).toEqual([first, second, third]);
    expect(h.logged).toEqual([expect.objectContaining({ turnId: third, interrupted: false })]);
  });

  it("gets nothing for a turn the day's ceiling refused (no model call)", async () => {
    const h = setup({ ledger: fakeLedger({ spendTurn: async () => "ceiling" }).ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(h.logged).toEqual([]);
  });
});

describe("VoiceLoop parity with text", () => {
  it("records cost from the profile's prices, the gate summary and the grounding check", async () => {
    const h = setup({ prices: { input: 1, cachedInput: 0.1, output: 2 } });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    const [record] = records(h.out);
    expect(record?.gate).toEqual({ dropped: 0, reasons: [], flags: [] });
    expect(record?.grounding).toEqual({ checked: expect.any(Number), unsupported: [], uncited: [] });
    const t = record?.tokens;
    expect(record?.costUsd).toBeCloseTo(((t?.input ?? 0) * 1 + (t?.output ?? 0) * 2) / 1e6, 12);
  });

  it("records no cost without prices (the demo)", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(records(h.out)[0]?.costUsd).toBeNull();
  });

  it("never captions or speaks a sentence the gate dropped, and counts it in the record", async () => {
    const h = setup({ reply: `${S0} Write to yash@example.com any time. ${S2}\n${META}` });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "sentence").map((s) => [s.id, s.text])).toEqual([
      [0, S0],
      [1, S2],
    ]);
    expect(h.ttsCalls.filter((c) => c.startsWith("speak"))).toEqual(["speak 0", "speak 1"]);
    expect(JSON.stringify(h.out)).not.toContain("yash@example.com");
    expect(records(h.out)[0]?.gate).toEqual({ dropped: 1, reasons: ["url", "email"], flags: [] });
    expect(h.loop.history[1]).toEqual({ role: "assistant", text: `${S0} ${S2}` });
  });

  it("records a pressed answer without a data line as missing, but still offers Messages", async () => {
    // Seen in Yash's first voice session: the pressed-gap line, then nothing. The rules fix its fields.
    const h = setup({ reply: "That isn't in what I know about Yash's work, so I won't guess. Yash can answer that directly." });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "meta")).toMatchObject([{ data: { contact: true, coverage: "none" } }]);
    expect(records(h.out)[0]).toMatchObject({ dataLine: "missing", coverage: "none" });
  });

  it("records any other reply without a data line as missing, and sends no meta", async () => {
    const h = setup({ reply: `${S0} ${S1}` });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "meta")).toEqual([]);
    expect(records(h.out)[0]).toMatchObject({ dataLine: "missing", coverage: null });
  });

  it("neither captions nor speaks a bare <refs> list, sends its known refs as sources, and records it invalid", async () => {
    const h = setup({ reply: `${S0} ${S1}\n<refs>role:magenta, role:amazon</refs>` });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "sentence").map((s) => s.text)).toEqual([S0, S1]);
    expect(h.ttsCalls.filter((c) => c.startsWith("speak"))).toEqual(["speak 0", "speak 1"]);
    expect(JSON.stringify(h.out)).not.toContain("<refs>");
    const turnId = of(h.out, "turn.start")[0]?.turnId;
    expect(of(h.out, "meta")).toEqual([]);
    expect(of(h.out, "sources")).toEqual([
      { type: "sources", turnId, sources: [{ ref: "role:magenta", title: "Magenta Connect · Full Stack Developer" }] },
    ]);
    expect(records(h.out)[0]).toMatchObject({ dataLine: "invalid", coverage: null });
  });

  it("keeps the gate's drops and no grounding when the turn is interrupted before it finishes", async () => {
    const h = setup({ tokenMs: 50, reply: `Write to yash@example.com any time. ${S0} ${S1} ${S2}\n${META}` });
    await h.loop.start();
    await ask(h, QUESTION);
    await until(() => kinds(h.out).includes("sentence:0"));
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 0 });
    await vi.runAllTimersAsync();
    expect(records(h.out)[0]).toMatchObject({ interrupted: true, grounding: null, gate: { dropped: 1, reasons: ["url", "email"] } });
  });

  it("spends one of the day's turns before each answer", async () => {
    const l = fakeLedger();
    const h = setup({ ledger: l.ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    await ask(h, "And before that?", 1);
    await vi.runAllTimersAsync();
    expect(l.calls.filter((c) => c === "spendTurn")).toHaveLength(2);
    expect(records(h.out)).toHaveLength(2);
  });

  it("when the day's turns are spent: a resting error, no LLM call, and the conversation ends", async () => {
    const h = setup({ ledger: fakeLedger({ spendTurn: async () => "ceiling" }).ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(h.signals).toEqual([]); // the LLM was never called
    expect(of(h.out, "error")).toEqual([{ type: "error", code: "resting", reason: "ceiling", message: expect.any(String) }]);
    expect(of(h.out, "turn.end")).toEqual([]);
    expect(of(h.out, "sentence")).toEqual([]);
    expect(h.closes).toEqual([{ code: 1008, reason: "resting" }]);
    expect(h.stt.closed).toBe(true);
    expect(h.ttsCalls).toContain("cancel");
  });

  it("treats a failing spend as an outage (fails closed)", async () => {
    const h = setup({ ledger: fakeLedger({ spendTurn: async () => Promise.reject(new Error("ledger down")) }).ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(h.signals).toEqual([]);
    expect(of(h.out, "error").map((e) => [e.code, e.reason])).toEqual([["resting", "outage"]]);
    expect(h.closes).toEqual([{ code: 1008, reason: "resting" }]);
  });
});

describe("VoiceLoop idle close", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("closes a socket that has had no audio for the idle limit, and says why", async () => {
    const h = setup({ idleCloseMs: 120_000 });
    await h.loop.start();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(h.closes).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.closes).toEqual([{ code: 1000, reason: "idle" }]);
    expect(h.logs.some((l) => l.includes("without audio"))).toBe(true);
  });

  it("stays open while mic frames keep arriving", async () => {
    const h = setup({ idleCloseMs: 120_000 });
    await h.loop.start();
    for (let s = 0; s < 300; s += 10) {
      h.loop.onAudio(new ArrayBuffer(2560));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(h.closes).toEqual([]);
  });

  it("never closes when no idle limit is set", async () => {
    const h = setup();
    await h.loop.start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(h.closes).toEqual([]);
  });
});

describe("VoiceLoop spends (turn order)", () => {
  it("counts the conversation's turn at once, then spends the turn and reserves its speech concurrently", async () => {
    const spend = deferred<TurnSpend>();
    const speech = deferred<string | null>();
    const l = fakeLedger({ spendTurn: () => spend.promise, reserve: () => speech.promise });
    const h = setup({ ledger: l.ledger });
    await h.loop.start();
    h.stt.emit({ type: "end", transcript: QUESTION, turnIndex: 0 });
    expect(h.state.turnsStarted).toBe(1); // counted before any await, so a text turn cannot take it too
    await vi.advanceTimersByTimeAsync(0);
    expect(l.calls).toEqual(["spendTurn", "reserve tts_chars 500"]); // both asked before either answered
    expect(h.signals).toEqual([]);
    spend.resolve("ok");
    speech.resolve(DAY);
    await vi.runAllTimersAsync();
    expect(h.signals).toHaveLength(1);
    expect(records(h.out)).toHaveLength(1);
  });

  for (const spent of ["ceiling", "visitor", "outage"] as const) {
    it(`refused as ${spent}: a resting error carrying that reason, no model call, the turn undone and its speech given back`, async () => {
      const l = fakeLedger({ spendTurn: async () => spent });
      const h = setup({ ledger: l.ledger });
      await h.loop.start();
      await ask(h, QUESTION);
      await vi.runAllTimersAsync();
      expect(h.signals).toEqual([]);
      expect(of(h.out, "error")).toEqual([{ type: "error", code: "resting", reason: spent, message: expect.any(String) }]);
      expect(of(h.out, "turn.end")).toEqual([]);
      expect(h.state.turnsStarted).toBe(0);
      expect(l.released).toEqual([["tts_chars", 500, DAY]]);
      expect(h.closes).toEqual([{ code: 1008, reason: "resting" }]);
      expect(h.loop.history).toEqual([]);
      expect(h.logged).toEqual([]);
    });
  }

  it("gives back the whole speech reservation of a turn interrupted while it was being spent", async () => {
    const spend = deferred<TurnSpend>();
    const l = fakeLedger({ spendTurn: () => spend.promise });
    const h = setup({ ledger: l.ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: null });
    spend.resolve("ok");
    await vi.runAllTimersAsync();
    expect(h.signals).toEqual([]);
    expect(l.released).toEqual([["tts_chars", 500, DAY]]);
  });
});

describe("VoiceLoop spoken characters", () => {
  // No commas: the splitter may cut a long first sentence at one, for a faster first caption.
  const LONG = [1, 2, 3, 4, 5].map((n) => `Yash shipped feature number ${n} for the field sales teams at Magenta Connect and it is still in daily use.`);
  const TAIL = "Want more?";
  const length = LONG[0]?.length ?? 0;

  it("speaks a reply only up to 500 characters; the rest is captioned with spoken false and never reaches TTS", async () => {
    expect([4 * length <= 500, 5 * length > 500]).toEqual([true, true]);
    const l = fakeLedger();
    const h = setup({ reply: `${[...LONG, TAIL].join(" ")}\n${META}`, ledger: l.ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    const turnId = of(h.out, "turn.start")[0]?.turnId;
    expect(of(h.out, "sentence")).toEqual([
      ...LONG.slice(0, 4).map((text, id) => ({ type: "sentence", turnId, id, text })),
      { type: "sentence", turnId, id: 4, text: LONG[4], spoken: false },
      // Short enough to fit, but speech stops at the first sentence that does not: no gap in what is heard.
      { type: "sentence", turnId, id: 5, text: TAIL, spoken: false },
    ]);
    expect(h.ttsCalls.filter((c) => c.startsWith("speak"))).toEqual(["speak 0", "speak 1", "speak 2", "speak 3"]);
    expect(new Set(of(h.out, "audio").map((a) => a.sentenceId))).toEqual(new Set([0, 1, 2, 3]));
    expect(records(h.out)[0]?.ttsChars).toBe(4 * length);
    expect(l.released).toEqual([["tts_chars", 500 - 4 * length, DAY]]);
    expect(h.loop.history[1]?.text).toBe([...LONG, TAIL].join(" "));
  });

  it("caps each reply at 500 spoken characters without a ledger too", async () => {
    const h = setup({ reply: `${LONG.join(" ")}\n${META}` });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(records(h.out)[0]?.ttsChars).toBe(4 * length);
  });

  it("when the day's characters are refused: the whole reply is captioned unspoken, then voice_resting and close 1008", async () => {
    const l = fakeLedger({ reserve: async () => null });
    const h = setup({ ledger: l.ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(of(h.out, "sentence").map((e) => e.spoken)).toEqual([false, false, false]);
    expect(h.ttsCalls.filter((c) => c.startsWith("speak"))).toEqual([]);
    expect(of(h.out, "audio")).toEqual([]);
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "error:voice_resting"]);
    expect(records(h.out)[0]).toMatchObject({ ttsChars: 0, error: null });
    expect(h.closes).toEqual([{ code: 1008, reason: "voice resting" }]);
    expect(h.loop.history[1]?.text).toBe(PROSE);
    expect(l.released).toEqual([]);
  });

  it("gives back what an interrupted reply did not speak", async () => {
    const l = fakeLedger();
    const h = setup({ tokenMs: 50, ledger: l.ledger });
    await h.loop.start();
    await ask(h, QUESTION);
    await until(() => kinds(h.out).includes("sentence:0"));
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    h.loop.onMessage({ type: "interrupt", turnId, lastHeardSentenceId: 0 });
    await vi.runAllTimersAsync();
    expect(l.released).toEqual([["tts_chars", 500 - (records(h.out)[0]?.ttsChars ?? 0), DAY]]);
  });
});

describe("VoiceLoop audio reservation", () => {
  it("reserves the next 15 s block in the background once less than 5 s is left, so audio never waits on it", async () => {
    const block = deferred<string | null>();
    const l = fakeLedger({ reserve: () => block.promise });
    const h = setup({ ledger: l.ledger, audioReserved: { day: DAY, seconds: 15 } });
    await h.loop.start();
    await talk(h, 125); // 10 s: 5 s of the reservation left
    expect(l.calls).toEqual([]);
    await talk(h, 1); // less than 5 s left
    expect(l.calls).toEqual(["reserve voice_seconds 15"]);
    await talk(h, 61); // 14.96 s while the block is on its way: every frame goes through, one request only
    expect(h.stt.frames).toHaveLength(187);
    expect(l.calls).toHaveLength(1);
    block.resolve(DAY);
    await vi.advanceTimersByTimeAsync(0);
    await talk(h, 100); // 22.96 s, inside the second block, with more than 5 s of it left
    expect(h.stt.frames).toHaveLength(287);
    expect(l.calls).toHaveLength(1);
    await talk(h, 26); // 25.04 s: less than 5 s left again
    expect(l.calls).toEqual(["reserve voice_seconds 15", "reserve voice_seconds 15"]);
  });

  it("drops audio past the reservation while the next block is still on its way, and counts it", async () => {
    const l = fakeLedger({ reserve: (unit) => (unit === "voice_seconds" ? new Promise<string | null>(() => {}) : Promise.resolve(DAY)) });
    const h = setup({ ledger: l.ledger, audioReserved: { day: DAY, seconds: 15 } });
    await h.loop.start();
    await talk(h, 190);
    expect(h.stt.frames).toHaveLength(187); // 14.96 s; the next frame would pass 15 s
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(records(h.out)[0]?.droppedFrames).toBe(3);
  });

  it("when the next block is refused and no answer is running: voice_resting and close 1008 at once", async () => {
    const l = fakeLedger({ reserve: async () => null });
    const h = setup({ ledger: l.ledger, audioReserved: { day: DAY, seconds: 15 } });
    await h.loop.start();
    await talk(h, 126);
    expect(of(h.out, "error")).toEqual([{ type: "error", code: "voice_resting", message: expect.any(String) }]);
    expect(h.closes).toEqual([{ code: 1008, reason: "voice resting" }]);
    expect(l.released).toEqual([["voice_seconds", 4, DAY]]); // 15 - 10.08 s, whole seconds only
  });

  it("when the next block is refused during an answer: the answer finishes, then voice_resting and close 1008", async () => {
    const l = fakeLedger({ reserve: async (unit) => (unit === "voice_seconds" ? null : DAY) });
    const h = setup({ tokenMs: 20, ledger: l.ledger, audioReserved: { day: DAY, seconds: 5 } });
    await h.loop.start();
    await ask(h, QUESTION);
    h.loop.onAudio(new ArrayBuffer(2560)); // less than 5 s left: the block is asked for, and refused
    await vi.advanceTimersByTimeAsync(0);
    expect(h.closes).toEqual([]);
    await vi.runAllTimersAsync();
    expect(kinds(h.out).slice(-2)).toEqual(["turn.end", "error:voice_resting"]);
    expect(records(h.out)[0]?.error).toBeNull();
    expect(h.closes).toEqual([{ code: 1008, reason: "voice resting" }]);
  });

  it("gives back the unused reservation on close, to the day each block came from", async () => {
    const l = fakeLedger({ reserve: async () => "2026-11-09" }); // the second block lands after midnight
    const h = setup({ ledger: l.ledger, audioReserved: { day: DAY, seconds: 15 } });
    await h.loop.start();
    await talk(h, 136); // 10.88 s of 30
    h.loop.close();
    expect(l.released).toEqual([
      ["voice_seconds", 15, "2026-11-09"],
      ["voice_seconds", 4, DAY],
    ]);
    h.loop.close();
    expect(l.released).toHaveLength(2);
  });

  it("gives back a block that lands after the socket closed", async () => {
    const block = deferred<string | null>();
    const l = fakeLedger({ reserve: () => block.promise });
    const h = setup({ ledger: l.ledger, audioReserved: { day: DAY, seconds: 5 } });
    await h.loop.start();
    await talk(h, 1);
    h.loop.close();
    block.resolve(DAY);
    await vi.advanceTimersByTimeAsync(0);
    expect(l.released).toEqual([
      ["voice_seconds", 4, DAY],
      ["voice_seconds", 15, DAY],
    ]);
  });
});

describe("VoiceLoop socket lifetime", () => {
  it("closes the socket when the session expires, even mid-answer", async () => {
    const h = setup({ tokenMs: 50, expiresAt: Date.now() + 60_000 });
    await h.loop.start();
    await vi.advanceTimersByTimeAsync(59_900);
    await ask(h, QUESTION);
    expect(h.closes).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.closes).toEqual([{ code: 1000, reason: "session expired" }]);
    expect(h.signals[0]?.aborted).toBe(true);
  });

  it("refuses a binary frame that is empty or not whole 80 ms frames as protocol, and never sends it to STT", async () => {
    const h = setup();
    await h.loop.start();
    for (const bytes of [0, 1, 2559, 2561, 5119]) h.loop.onAudio(new ArrayBuffer(bytes));
    h.loop.onAudio(new ArrayBuffer(5120)); // two whole frames
    expect(h.stt.frames.map((f) => f.byteLength)).toEqual([5120]);
    expect(of(h.out, "error").map((e) => e.code)).toEqual(["protocol", "protocol", "protocol", "protocol", "protocol"]);
    expect(h.closes).toEqual([]);
  });

  it("is not kept open by empty frames, odd frames, or marks and interrupts for turns that are not its own", async () => {
    const h = setup({ idleCloseMs: 120_000 });
    await h.loop.start();
    for (let s = 0; s < 130 && h.closes.length === 0; s += 10) {
      h.loop.onAudio(new ArrayBuffer(0));
      h.loop.onAudio(new ArrayBuffer(100));
      h.loop.onMessage({ type: "mark", turnId: "made-up", mark: "clientFirstAudioPlayed", at: 1 });
      h.loop.onMessage({ type: "interrupt", turnId: "made-up", lastHeardSentenceId: null });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(h.closes).toEqual([{ code: 1000, reason: "idle" }]);
    expect(h.stt.frames).toEqual([]);
  });

  it("counts marks and interrupts for the current or last turn as activity", async () => {
    const h = setup({ idleCloseMs: 120_000 });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(1_000);
    const turnId = of(h.out, "turn.start")[0]?.turnId ?? "";
    for (let s = 0; s < 300; s += 60) {
      h.loop.onMessage({ type: "mark", turnId, mark: "clientFirstAudioPlayed", at: 1 });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(h.closes).toEqual([]);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(h.closes).toEqual([{ code: 1000, reason: "idle" }]);
  });
});

describe("VoiceLoop robustness", () => {
  it("ends a turn whose run throws: internal error, the record with its error, listening again, and the idle close still fires", async () => {
    const inner = createFakeTts();
    const tts: TtsPort = {
      id: inner.id,
      format: inner.format,
      async open(cb) {
        const s = await inner.open(cb);
        return {
          speak: (id, text) => s.speak(id, text),
          finish: () => {
            throw new Error("finish exploded");
          },
          cancel: () => s.cancel(),
        };
      },
    };
    const h = setup({ tts, idleCloseMs: 120_000 });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(kinds(h.out).slice(-3)).toEqual(["error:internal", "turn.end", "state:listening"]);
    expect(records(h.out)[0]).toMatchObject({ error: "internal", interrupted: false });
    expect(h.logged).toEqual(records(h.out));
    expect(h.logs).toContain("error: turn failed: finish exploded");
    expect(h.loop.history[1]?.text).toBe(PROSE);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.closes).toEqual([{ code: 1000, reason: "idle" }]);
  });
});

describe("VoiceLoop onGap (the gap log)", () => {
  it("is not called when the knowledge answered directly", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(h.gaps).toEqual([]);
  });

  it("gets the final transcript and refs of an adjacent answer", async () => {
    const h = setup({ reply: `${S0}\n<meta>{"refs":["role:magenta"],"coverage":"adjacent"}</meta>` });
    await h.loop.start();
    await ask(h, "Does Yash know Rust?");
    await vi.runAllTimersAsync();
    expect(h.gaps).toEqual([{ mode: "voice", coverage: "adjacent", refs: ["role:magenta"], question: "Does Yash know Rust?" }]);
  });

  it("gets a pressed answer whose data line the rules filled in, and nothing when the data line is missing", async () => {
    const pressed = setup({ reply: PRESSED_ANSWER });
    await pressed.loop.start();
    await ask(pressed, QUESTION);
    await vi.runAllTimersAsync();
    expect(pressed.gaps).toEqual([{ mode: "voice", coverage: "none", refs: [], question: QUESTION }]);
    const missing = setup({ reply: `${S0} ${S1}` });
    await missing.loop.start();
    await ask(missing, QUESTION);
    await vi.runAllTimersAsync();
    expect(missing.gaps).toEqual([]);
  });
});

describe("VoiceLoop onVoiceFailure (the owner's alert)", () => {
  it("is called with stt_failed when speech recognition fails", async () => {
    const h = setup();
    h.stt.failOpens = new Error("Flux WebSocket upgrade failed: HTTP 429");
    await h.loop.start();
    expect(h.voiceFailures).toEqual(["stt_failed"]);
  });

  it("is called once with tts_failed when speech fails, however many sentences follow", async () => {
    const brokenTts: TtsPort = {
      id: "broken",
      format: VOICE_FORMAT,
      open: async () => {
        throw new Error("speech failed");
      },
    };
    const h = setup({ tts: brokenTts });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(h.voiceFailures).toEqual(["tts_failed"]);
  });

  it("is called once with tts_timeout when speech does not open in time", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const slow: TtsPort = {
      id: "slow",
      format: VOICE_FORMAT,
      open: async () => {
        await sleep(60_000);
        return { speak() {}, finish: async () => {}, cancel() {} };
      },
    };
    const h = setup({ tts: slow });
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(h.voiceFailures).toEqual(["tts_timeout"]);
  });

  it("is not called when nothing failed", async () => {
    const h = setup();
    await h.loop.start();
    await ask(h, QUESTION);
    await vi.runAllTimersAsync();
    expect(h.voiceFailures).toEqual([]);
  });
});
