import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionResponse } from "../protocol/chat";
import type { ServerEvent } from "../protocol/events";
import { encodeSse } from "../protocol/sse";
import type { TurnRecord } from "../protocol/turn-record";
import { encodeAudioFrame, VOICE_FORMAT } from "../protocol/audio";
import { PROTOCOL_VERSION } from "../protocol/version";
import { SPEECH_OUTPUT_FAILED } from "../protocol/voice";
import { AssistantSession, type AssistantSnapshot } from "./assistant-session";
import { DISCLOSURE } from "./disclosure";
import { startMic, type Mic } from "./mic";
import { FakeAudioContext, FakeWebSocket } from "./testing";

vi.mock("./mic", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mic")>()),
  startMic: vi.fn(async () => ({ stop: vi.fn(), setMuted: vi.fn(), readLevels: vi.fn((out: Float32Array) => out.fill(0.5)) })),
}));

const BASE = "https://yashos.dev/assistant";
const RECORD = { turnId: "t1", interrupted: false, error: null, coverage: "direct" } as unknown as TurnRecord;

const SENTENCES: ServerEvent[] = [
  { type: "turn.start", turnId: "t1", question: "Where does Yash work now?" },
  { type: "sentence", turnId: "t1", id: 0, text: "Yash works at Magenta Connect — in Ahmedabad." },
  { type: "sentence", turnId: "t1", id: 1, text: "Joined in Aug 2025." },
  {
    type: "meta",
    turnId: "t1",
    data: { refs: ["role:magenta"], show: "role:magenta", contact: true, coverage: "adjacent" },
    sources: [{ ref: "role:magenta", title: "Magenta Connect" }],
  },
  { type: "turn.end", turnId: "t1", record: RECORD },
];

/** The stream cut into pieces of 1 to 7 bytes, so cuts land inside lines and multi-byte characters. */
function oddChunks(events: ServerEvent[]): Uint8Array[] {
  const bytes = new TextEncoder().encode(events.map(encodeSse).join(""));
  const chunks: Uint8Array[] = [];
  for (let at = 0, size = 1; at < bytes.length; at += size, size = (size % 7) + 1) chunks.push(bytes.slice(at, at + size));
  return chunks;
}

function stream(events: ServerEvent[], o: { hang?: boolean } = {}) {
  const state = { cancelled: false };
  const chunks = oddChunks(events);
  let next = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[next++];
        if (chunk) controller.enqueue(chunk);
        else if (o.hang) return new Promise<void>(() => {});
        else controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const response = () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  return { response, state };
}

const refusal = (status: number, error: string, extra: object = {}) => () => Response.json({ error, ...extra }, { status });

let t: number;
let tokens: number;
let sessionTemplate: Partial<SessionResponse>;
let chats: (() => Response)[];
let chatCalls: { token: string; message: string }[];
let sessionCalls: number;
let sessionOff: boolean;
let sockets: FakeWebSocket[];
let contexts: FakeAudioContext[];

const fakeFetch = vi.fn<typeof fetch>(async (input, init) => {
  const url = String(input);
  if (url.endsWith("/session")) {
    sessionCalls++;
    if (sessionOff) return Response.json({ error: "off" }, { status: 503 });
    return Response.json({
      token: `c1.s${++tokens}`,
      protocol: PROTOCOL_VERSION,
      mode: "text",
      expiresAt: t + 600_000,
      resting: null,
      ...sessionTemplate,
    });
  }
  const headers = new Headers(init?.headers);
  chatCalls.push({ token: headers.get("authorization")!.slice(7), message: JSON.parse(String(init?.body)).message });
  const next = chats.shift();
  if (!next) throw new Error("no chat response queued");
  return next();
});

function make() {
  return new AssistantSession({
    baseUrl: BASE,
    workletUrl: "/assets/capture-worklet.js",
    turnstileToken: async () => "XXXX.DUMMY.TOKEN.XXXX",
    fetch: fakeFetch,
    now: () => t,
    createWebSocket: (url, protocols) => {
      const ws = new FakeWebSocket(url, protocols);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(cond()).toBe(true);
};

beforeEach(() => {
  t = 1_000_000;
  tokens = 0;
  sessionTemplate = {};
  chats = [];
  chatCalls = [];
  sessionCalls = 0;
  sessionOff = false;
  sockets = [];
  contexts = [];
  fakeFetch.mockClear();
  vi.stubGlobal(
    "AudioContext",
    class extends FakeAudioContext {
      constructor() {
        super();
        contexts.push(this);
      }
    },
  );
  vi.stubGlobal("WebSocket", FakeWebSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("DISCLOSURE", () => {
  it("is the agreed text", () => {
    expect(DISCLOSURE).toBe(
      "You're talking to an AI assistant, not Yash. Your messages go to MiniMax, which writes the answers and the voice and may use them to improve its services, to Cloudflare, which runs the assistant, and in voice mode to Deepgram, which turns speech into text without keeping it. Conversations are deleted after 30 days, and Yash may read the questions the assistant couldn't fully answer. Please don't share personal details here.",
    );
  });
});

describe("start", () => {
  it("starts idle, then mints the session and is ready", async () => {
    const s = make();
    expect(s.snapshot).toMatchObject({ status: "idle", mode: "off", busy: false, limitReached: false, notice: null, messages: [] });
    const starting = s.start();
    expect(s.snapshot.status).toBe("starting");
    await starting;
    expect(s.snapshot).toMatchObject({ status: "ready", mode: "text" });
  });

  it("mints once however often it is called", async () => {
    const s = make();
    await Promise.all([s.start(), s.start()]);
    await s.start();
    expect(sessionCalls).toBe(1);
  });

  it("reports off and resting", async () => {
    sessionTemplate = { mode: "off" };
    const off = make();
    await off.start();
    expect(off.snapshot).toMatchObject({ status: "off", mode: "off" });

    sessionTemplate = { resting: "ceiling" };
    const resting = make();
    await resting.start();
    expect(resting.snapshot).toMatchObject({ status: "resting", resting: "ceiling" });
  });

  it("carries the resting reason only while resting", async () => {
    const s = make();
    await s.start();
    expect(s.snapshot).toMatchObject({ status: "ready", resting: null });
    sessionTemplate = { resting: "visitor" };
    const rested = make();
    await rested.start();
    expect(rested.snapshot).toMatchObject({ status: "resting", resting: "visitor" });
    rested.reset();
    expect(rested.snapshot).toMatchObject({ status: "idle", resting: null });
  });

  it("asks /session again when resting or off, and takes the new state", async () => {
    sessionTemplate = { resting: "outage" };
    const s = make();
    await s.start();
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "outage" });
    await s.start();
    expect(sessionCalls).toBe(2);
    sessionTemplate = { resting: null };
    await s.start();
    expect(sessionCalls).toBe(3);
    expect(s.snapshot).toMatchObject({ status: "ready", resting: null });
    await s.start(); // ready: the cached session
    expect(sessionCalls).toBe(3);

    sessionTemplate = { mode: "off" };
    const off = make();
    await off.start();
    sessionTemplate = {};
    await off.start();
    expect(sessionCalls).toBe(5);
    expect(off.snapshot.status).toBe("ready");
  });

  it("keeps the messages when start() finds the assistant ready again, and says the conversation was renewed", async () => {
    chats.push(stream(SENTENCES).response);
    const s = make();
    await s.ask("Where does Yash work now?");
    chats.push(refusal(503, "resting"));
    await s.ask("again");
    expect(s.snapshot.status).toBe("resting");
    const before = s.snapshot.messages;
    await s.start();
    expect(s.snapshot).toMatchObject({ status: "ready", resting: null });
    expect(s.snapshot.messages).toBe(before);
    expect(s.snapshot.notice).toMatch(/renewed/i);
  });

  it("reports off for a 503 off on the first session, not error", async () => {
    sessionOff = true;
    const s = make();
    await s.start();
    expect(s.snapshot).toMatchObject({ status: "off", resting: null });
  });

  it("reports off when a renewal discovers it, and withdraws the question", async () => {
    const s = make();
    await s.start();
    t += 590_000;
    sessionOff = true;
    await s.ask("hi");
    expect(s.snapshot).toMatchObject({ status: "off", mode: "off", messages: [] });
    expect(chatCalls).toEqual([]);
  });

  it("reports outdated for another protocol, from a first session or a renewal, until reset", async () => {
    sessionTemplate = { protocol: PROTOCOL_VERSION + 1 };
    const first = make();
    await first.start();
    expect(first.snapshot.status).toBe("outdated");
    await first.start();
    expect(sessionCalls).toBe(1);
    await first.ask("hi");
    expect(first.snapshot.messages).toEqual([]);
    first.reset();
    expect(first.snapshot.status).toBe("idle");

    sessionTemplate = {};
    const s = make();
    await s.start();
    t += 590_000;
    sessionTemplate = { protocol: PROTOCOL_VERSION + 1 };
    await s.ask("hi");
    expect(s.snapshot.status).toBe("outdated");
    expect(s.snapshot.messages).toEqual([]);
    expect(chatCalls).toEqual([]);
  });

  it("reports an error with a notice when the session cannot be minted, and can be retried", async () => {
    const s = new AssistantSession({
      baseUrl: BASE,
      turnstileToken: async () => {
        throw new Error("widget failed");
      },
      fetch: fakeFetch,
    });
    await s.start();
    expect(s.snapshot.status).toBe("error");
    expect(s.snapshot.notice).toContain("widget failed");
  });

  it("does not ask when the assistant is off or resting", async () => {
    sessionTemplate = { resting: "ceiling" };
    const s = make();
    await s.start();
    await s.ask("hello");
    expect(s.snapshot.messages).toEqual([]);
    expect(chatCalls).toEqual([]);
  });
});

describe("ask", () => {
  it("streams one answer into a visitor message and an assistant message", async () => {
    chats.push(stream(SENTENCES).response);
    const s = make();
    const seen: AssistantSnapshot[] = [];
    s.subscribe(() => seen.push(s.snapshot));
    await s.ask("  Where does Yash work now?  ");

    expect(chatCalls).toEqual([{ token: "c1.s1", message: "Where does Yash work now?" }]);
    const [visitor, assistant] = s.snapshot.messages;
    expect(visitor).toMatchObject({ role: "visitor", text: "Where does Yash work now?", sentences: [], pending: false });
    expect(assistant).toMatchObject({
      role: "assistant",
      text: "Yash works at Magenta Connect — in Ahmedabad. Joined in Aug 2025.",
      sentences: [
        { id: 0, text: "Yash works at Magenta Connect — in Ahmedabad." },
        { id: 1, text: "Joined in Aug 2025." },
      ],
      pending: false,
      sources: [{ ref: "role:magenta", title: "Magenta Connect" }],
      contact: true,
      show: "role:magenta",
      coverage: "adjacent",
      record: RECORD,
      error: null,
      stopped: false,
    });
    expect(s.snapshot.busy).toBe(false);
    expect(s.snapshot.status).toBe("ready");

    // It streamed: pending with one sentence, then two, then done; busy throughout.
    const streaming = seen.filter((x) => x.busy);
    expect(streaming.some((x) => x.messages[1]?.pending && x.messages[1].sentences.length === 1)).toBe(true);
  });

  it("mints the session lazily on the first ask", async () => {
    chats.push(stream(SENTENCES).response);
    const s = make();
    await s.ask("hi");
    expect(sessionCalls).toBe(1);
    expect(s.snapshot.status).toBe("ready");
  });

  it("takes sources alone (a reply without a valid data line)", async () => {
    chats.push(
      stream([
        { type: "sentence", turnId: "t1", id: 0, text: "Hello." },
        { type: "sources", turnId: "t1", sources: [{ ref: "a:b", title: "A B" }] },
        { type: "turn.end", turnId: "t1", record: RECORD },
      ]).response,
    );
    const s = make();
    await s.ask("hi");
    expect(s.snapshot.messages[1]).toMatchObject({ sources: [{ ref: "a:b", title: "A B" }], contact: false, show: null, coverage: null });
  });

  it("puts a stream error event on the message and keeps what was shown", async () => {
    chats.push(
      stream([
        { type: "sentence", turnId: "t1", id: 0, text: "Partly." },
        { type: "error", code: "provider", message: "model failed" },
        { type: "turn.end", turnId: "t1", record: RECORD },
      ]).response,
    );
    const s = make();
    await s.ask("hi");
    expect(s.snapshot.messages[1]).toMatchObject({ text: "Partly.", error: "provider", pending: false });
    expect(s.snapshot.limitReached).toBe(false);
  });

  it("treats limit and resting error events like the HTTP codes", async () => {
    chats.push(stream([{ type: "error", code: "limit", message: "" }]).response);
    const a = make();
    await a.ask("hi");
    expect(a.snapshot.limitReached).toBe(true);

    chats.push(stream([{ type: "error", code: "resting", message: "", reason: "visitor" }]).response);
    const b = make();
    await b.ask("hi");
    expect(b.snapshot).toMatchObject({ status: "resting", resting: "visitor" });
    expect(b.snapshot.messages[1]?.error).toBe("resting");
  });

  it("reads a resting reason this client does not know as an outage", async () => {
    chats.push(stream([{ type: "error", code: "resting", message: "", reason: "maintenance" as "outage" }]).response);
    const s = make();
    await s.ask("hi");
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "outage" });
  });

  it("marks a text answer whose record says the model failed, when no error event came", async () => {
    chats.push(stream([{ type: "turn.end", turnId: "t1", record: { ...RECORD, error: "llm_overloaded" } }]).response);
    const s = make();
    await s.ask("hi");
    expect(s.snapshot.messages[1]).toMatchObject({ error: "provider", pending: false });
  });

  it("marks a stream that ends early as a dropped connection", async () => {
    chats.push(stream([{ type: "sentence", turnId: "t1", id: 0, text: "Half an" }]).response);
    const s = make();
    await s.ask("hi");
    expect(s.snapshot.messages[1]).toMatchObject({ text: "Half an", pending: false, error: "connection" });
  });

  it("marks a failed connection as connection", async () => {
    chats.push(() => {
      throw new TypeError("network down");
    });
    const s = make();
    await s.ask("hi");
    expect(s.snapshot.messages[1]).toMatchObject({ pending: false, error: "connection" });
    expect(s.snapshot.busy).toBe(false);
  });

  it.each([
    ["busy", 409],
    ["rate_limited", 429],
    ["bad_request", 400],
    ["something_else", 500],
  ] as const)("puts HTTP error %s on that message only", async (error, status) => {
    chats.push(refusal(status, error));
    const s = make();
    await s.start();
    await s.ask("hi");
    expect(s.snapshot.messages[1]).toMatchObject({ pending: false, error: error === "something_else" ? "unknown" : error });
    expect(s.snapshot).toMatchObject({ status: "ready", limitReached: false, busy: false });
  });

  it("sets limitReached on HTTP limit, and refuses further questions", async () => {
    chats.push(refusal(429, "limit"));
    const s = make();
    await s.ask("hi");
    expect(s.snapshot.limitReached).toBe(true);
    expect(s.snapshot.messages[1]?.error).toBe("limit");
    await s.ask("again");
    expect(chatCalls).toHaveLength(1);
  });

  it("sets status resting, with its reason, on HTTP resting", async () => {
    chats.push(refusal(503, "resting", { reason: "visitor" }));
    const s = make();
    await s.ask("hi");
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "visitor" });
    expect(s.snapshot.messages[1]?.error).toBe("resting");
  });

  it("takes resting without a reason as an outage", async () => {
    chats.push(refusal(503, "resting"));
    const s = make();
    await s.ask("hi");
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "outage" });
  });

  it("withdraws the question when the new session turns out to be resting", async () => {
    const s = make();
    await s.start();
    t += 590_000; // inside the renewal margin
    sessionTemplate = { resting: "ceiling" };
    await s.ask("hi");
    expect(s.snapshot.status).toBe("resting");
    expect(s.snapshot.messages).toEqual([]);
    expect(chatCalls).toEqual([]);
  });

  it("does nothing when asked while an answer is streaming", async () => {
    const first = stream([SENTENCES[1]!], { hang: true });
    chats.push(first.response);
    const s = make();
    const running = s.ask("one");
    await until(() => s.snapshot.messages[1]?.sentences.length === 1);
    await s.ask("two"); // resolves at once, changes nothing
    expect(s.snapshot.messages).toHaveLength(2);
    expect(chatCalls).toHaveLength(1);
    s.stop();
    await running;
  });

  it("ignores an empty question", async () => {
    const s = make();
    await s.ask("   ");
    expect(s.snapshot.messages).toEqual([]);
    expect(sessionCalls).toBe(0);
  });
});

describe("stop", () => {
  it("aborts the stream, keeps what was shown and marks the message stopped", async () => {
    const hanging = stream([SENTENCES[1]!], { hang: true });
    chats.push(hanging.response);
    const s = make();
    const running = s.ask("hi");
    await until(() => s.snapshot.messages[1]?.sentences.length === 1);
    s.stop();
    await running;
    expect(s.snapshot.messages[1]).toMatchObject({
      text: "Yash works at Magenta Connect — in Ahmedabad.",
      pending: false,
      stopped: true,
      error: null,
    });
    expect(s.snapshot.busy).toBe(false);
    expect(hanging.state.cancelled).toBe(true);
    // And the conversation goes on.
    chats.push(stream(SENTENCES).response);
    await s.ask("again");
    expect(s.snapshot.messages).toHaveLength(4);
  });

  it("changes nothing when there is nothing to stop", async () => {
    const s = make();
    const before = s.snapshot;
    s.stop();
    expect(s.snapshot).toBe(before);
  });
});

describe("session renewal", () => {
  it("re-mints before an ask when under 60 s remain, and says so after an earlier answer", async () => {
    chats.push(stream(SENTENCES).response, stream(SENTENCES).response);
    const s = make();
    await s.ask("one");
    expect(s.snapshot.notice).toBeNull();
    t += 600_000 - 59_000;
    await s.ask("two");
    expect(sessionCalls).toBe(2);
    expect(chatCalls.map((c) => c.token)).toEqual(["c1.s1", "c1.s2"]);
    expect(s.snapshot.notice).toMatch(/renewed/);
    expect(s.snapshot.messages).toHaveLength(4); // the UI keeps its messages
  });

  it("does not re-mint with 60 s or more left, and says nothing when nothing was said before", async () => {
    chats.push(stream(SENTENCES).response, stream(SENTENCES).response);
    const s = make();
    await s.start();
    t += 600_000 - 61_000;
    await s.ask("one");
    expect(sessionCalls).toBe(1);

    t += 5_000;
    const fresh = make();
    await fresh.start();
    t += 600_000 - 30_000; // expiring, but no answer yet: a silent re-mint
    chats.push(stream(SENTENCES).response);
    await fresh.ask("two");
    expect(fresh.snapshot.notice).toBeNull();
  });

  it("clears the notice on the next ask", async () => {
    chats.push(stream(SENTENCES).response, stream(SENTENCES).response, stream(SENTENCES).response);
    const s = make();
    await s.ask("one");
    t += 590_000;
    await s.ask("two");
    expect(s.snapshot.notice).not.toBeNull();
    await s.ask("three");
    expect(s.snapshot.notice).toBeNull();
  });

  it("re-mints once on a 401 auth and retries the ask once", async () => {
    chats.push(refusal(401, "auth"), stream(SENTENCES).response);
    const s = make();
    await s.start();
    await s.ask("hi");
    expect(sessionCalls).toBe(2);
    expect(chatCalls).toEqual([
      { token: "c1.s1", message: "hi" },
      { token: "c1.s2", message: "hi" },
    ]);
    expect(s.snapshot.messages).toHaveLength(2);
    expect(s.snapshot.messages[1]).toMatchObject({ error: null, pending: false });
  });

  it("gives up after one retry", async () => {
    chats.push(refusal(401, "auth"), refusal(401, "auth"), stream(SENTENCES).response);
    const s = make();
    await s.ask("hi");
    expect(chatCalls).toHaveLength(2);
    expect(s.snapshot.messages[1]?.error).toBe("auth");
  });

  it("does not retry an answer that already started", async () => {
    chats.push(stream([{ type: "sentence", turnId: "t1", id: 0, text: "Hi." }]).response, stream(SENTENCES).response);
    const s = make();
    await s.ask("hi");
    expect(chatCalls).toHaveLength(1);
  });
});

describe("snapshot", () => {
  it("is the same object until something changes, and never mutated", async () => {
    chats.push(stream(SENTENCES).response);
    const s = make();
    const listener = vi.fn();
    const off = s.subscribe(listener);
    const first = s.snapshot;
    expect(s.snapshot).toBe(first);
    s.stop();
    s.stopVoice();
    s.interrupt();
    expect(s.snapshot).toBe(first);
    expect(listener).not.toHaveBeenCalled();

    await s.ask("hi");
    const after = s.snapshot;
    expect(after).not.toBe(first);
    expect(first.messages).toEqual([]);
    expect(listener).toHaveBeenCalled();
    const calls = listener.mock.calls.length;
    await s.start(); // already ready: nothing changes
    expect(s.snapshot).toBe(after);
    expect(listener).toHaveBeenCalledTimes(calls);

    off();
    chats.push(stream(SENTENCES).response);
    await s.ask("again");
    expect(listener).toHaveBeenCalledTimes(calls);
  });

  it("keeps earlier message objects when a later one changes", async () => {
    chats.push(stream(SENTENCES).response);
    const s = make();
    const pending = s.ask("hi");
    await until(() => s.snapshot.messages.length === 2);
    const visitor = s.snapshot.messages[0];
    await pending;
    expect(s.snapshot.messages[0]).toBe(visitor);
  });
});

describe("reset and dispose", () => {
  it("reset forgets the conversation and the session", async () => {
    chats.push(stream(SENTENCES).response);
    const s = make();
    await s.ask("hi");
    s.reset();
    expect(s.snapshot).toMatchObject({ status: "idle", messages: [], limitReached: false, notice: null });
    await s.start();
    expect(sessionCalls).toBe(2);
  });

  it("dispose aborts the answer and stops notifying", async () => {
    const hanging = stream([SENTENCES[1]!], { hang: true });
    chats.push(hanging.response);
    const s = make();
    const running = s.ask("hi");
    await until(() => s.snapshot.messages[1]?.sentences.length === 1);
    const listener = vi.fn();
    s.subscribe(listener);
    s.dispose();
    await running;
    expect(listener).not.toHaveBeenCalled();
    expect(hanging.state.cancelled).toBe(true);
  });
});

describe("a stale mint", () => {
  function gated() {
    const gates: ((token: string) => void)[] = [];
    const s = new AssistantSession({
      baseUrl: BASE,
      turnstileToken: () => new Promise<string>((resolve) => gates.push(resolve)),
      fetch: fakeFetch,
      now: () => t,
    });
    return { s, gates };
  }

  it("does not clear the current mint, so no second token is needed", async () => {
    const { s, gates } = gated();
    const old = s.start();
    s.reset();
    const current = s.start();
    expect(gates).toHaveLength(2);
    gates[0]!("a");
    await old;
    const third = s.start(); // the current mint is still in flight: joins it
    expect(gates).toHaveLength(2);
    gates[1]!("b");
    await Promise.all([current, third]);
    expect(sessionCalls).toBe(2);
    expect(s.snapshot.status).toBe("ready");
  });

  it("does not set the session after a reset", async () => {
    const { s, gates } = gated();
    const old = s.start();
    s.reset();
    gates[0]!("a");
    await old;
    expect(s.snapshot.status).toBe("idle");
    const next = s.start();
    expect(gates).toHaveLength(2); // the stale result was not kept as the session
    gates[1]!("b");
    await next;
    expect(s.snapshot.status).toBe("ready");
  });
});

describe("voice", () => {
  const READY = { type: "ready", protocol: PROTOCOL_VERSION, mode: "voice", audio: VOICE_FORMAT };

  async function voiceReady() {
    sessionTemplate = { mode: "voice" };
    const s = make();
    await s.start();
    const starting = s.startVoice();
    await until(() => sockets.length === 1);
    const ws = sockets[0]!;
    ws.open();
    await starting;
    ws.receive(READY);
    return { s, ws };
  }

  it("connects, goes live, and follows the server's state", async () => {
    const { s, ws } = await voiceReady();
    expect(ws.url).toBe("wss://yashos.dev/assistant/voice");
    await until(() => vi.mocked(startMic).mock.calls.length > 0);
    expect(s.snapshot.voice.state).toBe("listening");
    ws.receive({ type: "state", state: "thinking" });
    expect(s.snapshot.voice.state).toBe("thinking");
    ws.receive({ type: "state", state: "speaking" });
    expect(s.snapshot.voice.state).toBe("speaking");
    ws.receive({ type: "state", state: "listening" });
    expect(s.snapshot.voice.state).toBe("listening");
  });

  it("shows the transcript as it forms, and a turn as a visitor and an assistant message", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "transcript", turnIndex: 0, text: "where does", final: false });
    expect(s.snapshot.voice.transcript).toBe("where does");
    ws.receive({ type: "transcript", turnIndex: 0, text: "where does Yash work", final: true });
    ws.receive({ type: "turn.start", turnId: "t1", question: "where does Yash work" });
    expect(s.snapshot.voice.transcript).toBe("");
    expect(s.snapshot.busy).toBe(true);
    expect(s.snapshot.messages).toMatchObject([
      { role: "visitor", text: "where does Yash work" },
      { role: "assistant", pending: true },
    ]);

    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "At Magenta Connect." });
    ws.receive({ type: "sentence", turnId: "t1", id: 1, text: "It is shown only.", spoken: false });
    ws.receive({ type: "meta", turnId: "t1", data: { refs: [], show: null, contact: false, coverage: "direct" }, sources: [] });
    ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
    expect(s.snapshot.messages[1]).toMatchObject({
      text: "At Magenta Connect. It is shown only.",
      sentences: [{ id: 0, text: "At Magenta Connect." }, { id: 1, text: "It is shown only.", spoken: false }],
      coverage: "direct",
      pending: false,
    });
    expect(s.snapshot.messages[1]?.sentences[0]).not.toHaveProperty("spoken");
    expect(s.snapshot.busy).toBe(false);
  });

  it("marks an interrupted turn stopped", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    ws.receive({ type: "state", state: "speaking" });
    s.interrupt();
    expect(ws.sentJson).toContainEqual({ type: "interrupt", turnId: "t1", lastHeardSentenceId: null });
    ws.receive({ type: "turn.end", turnId: "t1", record: { ...RECORD, interrupted: true } });
    expect(s.snapshot.messages[1]).toMatchObject({ text: "One.", stopped: true, pending: false });
  });

  it("on voice_resting turns voice off, sets mode to text and says so", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "error", code: "voice_resting", message: "" });
    expect(s.snapshot).toMatchObject({ mode: "text", voice: { state: "off", transcript: "" } });
    expect(s.snapshot.notice).toMatch(/voice is resting/i);
    expect(ws.closedWith).not.toBeNull();
    // Answers continue as text.
    chats.push(stream(SENTENCES).response);
    await s.ask("and now?");
    expect(s.snapshot.messages.at(-1)).toMatchObject({ role: "assistant", error: null, pending: false });
    await s.startVoice();
    expect(sockets).toHaveLength(1); // voice cannot be started again
  });

  it("a non-fatal voice error mid-turn becomes a notice and the answer carries on", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    ws.receive({ type: "error", code: "provider", message: "Speech failed; the answer continues as text." });
    expect(s.snapshot.notice).toBe("Speech failed; the answer continues as text.");
    expect(s.snapshot.messages[1]).toMatchObject({ error: null, pending: true });
    ws.receive({ type: "sentence", turnId: "t1", id: 1, text: "Two." });
    ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
    expect(s.snapshot.messages[1]).toMatchObject({ text: "One. Two.", error: null, pending: false });
    expect(s.snapshot.voice.state).not.toBe("off");
  });

  it.each(["protocol", "rate_limited", "busy"] as const)("treats %s as a notice too", async (code) => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "error", code, message: "Heads up." });
    expect(s.snapshot.notice).toBe("Heads up.");
    expect(s.snapshot.messages[1]).toMatchObject({ error: null, pending: true });
  });

  it.each(["auth", "internal"] as const)("ends the answer in progress on %s", async (code) => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    ws.receive({ type: "error", code, message: "" });
    ws.receive({ type: "sentence", turnId: "t1", id: 1, text: "Two." });
    expect(s.snapshot.messages[1]).toMatchObject({ text: "One.", error: code, pending: false });
  });

  it("a limit outside a turn ends the conversation", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "error", code: "limit", message: "" });
    expect(s.snapshot.limitReached).toBe(true);
    expect(s.snapshot.notice).toMatch(/conversation is done/i);
    expect(s.snapshot.notice).not.toMatch(/start voice again/i);
  });

  it("resting outside a turn sets status resting", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "error", code: "resting", message: "", reason: "ceiling" });
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "ceiling" });
  });

  it("resting in a voice turn puts the reason on the status and the code on the answer", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "error", code: "resting", message: "", reason: "visitor" });
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "visitor" });
    expect(s.snapshot.messages[1]).toMatchObject({ error: "resting", pending: false });
  });

  it("reads a voice resting reason this client does not know as an outage", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "error", code: "resting", message: "", reason: "maintenance" });
    expect(s.snapshot).toMatchObject({ status: "resting", resting: "outage" });
    expect(s.snapshot.messages[1]).toMatchObject({ error: "resting", pending: false });
  });

  it("a voice answer whose model times out ends with error timeout", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    ws.receive({ type: "error", code: "timeout", message: "" });
    ws.receive({ type: "turn.end", turnId: "t1", record: { ...RECORD, error: "llm_timeout_first_token" } });
    expect(s.snapshot.messages[1]).toMatchObject({ text: "One.", error: "timeout", pending: false });
    expect(s.snapshot.busy).toBe(false);
  });

  it("a voice answer whose record says the model failed ends with error provider", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "error", code: "provider", message: "The model failed." });
    ws.receive({ type: "turn.end", turnId: "t1", record: { ...RECORD, error: "llm_overloaded" } });
    expect(s.snapshot.messages[1]).toMatchObject({ error: "provider", pending: false });
  });

  it("a voice answer whose only error is a speech failure keeps its sentences and has no error", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    ws.receive({ type: "error", code: "provider", message: "Speech failed; the answer continues as text." });
    ws.receive({ type: "sentence", turnId: "t1", id: 1, text: "Two." });
    ws.receive({ type: "turn.end", turnId: "t1", record: { ...RECORD, error: "tts_failed" } });
    expect(s.snapshot.messages[1]).toMatchObject({ text: "One. Two.", error: null, pending: false });
  });

  it("a ready event with another protocol shuts voice down and the session is outdated", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ ...READY, protocol: PROTOCOL_VERSION + 1 });
    expect(ws.closedWith?.code).toBe(1000);
    expect(s.snapshot).toMatchObject({ status: "outdated", voice: { state: "off" } });
    await s.startVoice();
    expect(sockets).toHaveLength(1);
  });

  it("a limit in a turn ends the answer and the conversation", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "error", code: "limit", message: "" });
    expect(s.snapshot.limitReached).toBe(true);
    expect(s.snapshot.messages[1]).toMatchObject({ error: "limit", pending: false });
  });

  it("stopVoice closes the socket and keeps the messages", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    s.stopVoice();
    expect(ws.closedWith).toEqual({ code: 1000, reason: "client closed" });
    expect(s.snapshot.voice.state).toBe("off");
    expect(s.snapshot.busy).toBe(false);
    expect(s.snapshot.messages[1]).toMatchObject({ text: "One.", pending: false, stopped: true });
  });

  it("says so when the socket drops, and marks an unfinished answer", async () => {
    const { s, ws } = await voiceReady();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.serverClose(1006);
    expect(s.snapshot.voice.state).toBe("off");
    expect(s.snapshot.notice).toMatch(/voice/i);
    expect(s.snapshot.messages[1]).toMatchObject({ pending: false, error: "connection" });
    expect(s.snapshot.mode).toBe("voice");
  });

  it("says so when the upgrade is refused (a socket that never opened)", async () => {
    sessionTemplate = { mode: "voice" };
    const s = make();
    await s.start();
    const starting = s.startVoice();
    await until(() => sockets.length === 1);
    sockets[0]!.serverClose(1006);
    await starting;
    expect(s.snapshot.voice).toMatchObject({ state: "off", ended: "connect" });
    expect(s.snapshot.notice).toMatch(/couldn't connect/i);
  });

  it("turns voice off with a notice when the microphone is refused", async () => {
    vi.mocked(startMic).mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    const { s } = await voiceReady();
    await until(() => s.snapshot.voice.state === "off");
    expect(s.snapshot.notice).toMatch(/microphone/i);
    expect(s.snapshot.voice.ended).toBe("mic_blocked");
  });

  it("treats a missing worklet URL as a mic failure, not a blocked mic, and leaves text alone", async () => {
    vi.mocked(startMic).mockClear();
    sessionTemplate = { mode: "voice" };
    const s = new AssistantSession({
      baseUrl: BASE,
      turnstileToken: async () => "XXXX.DUMMY.TOKEN.XXXX",
      fetch: fakeFetch,
      now: () => t,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await s.start();
    const starting = s.startVoice();
    await until(() => sockets.length === 1);
    sockets[0]!.open();
    await starting;
    await until(() => s.snapshot.voice.state === "off");
    expect(s.snapshot.notice).toMatch(/microphone/i);
    expect(s.snapshot.voice.ended).toBe("mic");
    expect(startMic).not.toHaveBeenCalled();
  });

  it("does not start voice in text mode", async () => {
    const s = make();
    await s.start();
    await s.startVoice();
    expect(sockets).toHaveLength(0);
    expect(s.snapshot.voice.state).toBe("off");
  });
});

describe("the voice view", () => {
  const READY = { type: "ready", protocol: PROTOCOL_VERSION, mode: "voice", audio: VOICE_FORMAT };
  /** One 10 ms audio chunk for `sentenceId`. */
  const audio = (sentenceId: number) => encodeAudioFrame(sentenceId, new Uint8Array(480));

  async function voiceReady() {
    sessionTemplate = { mode: "voice" };
    const s = make();
    await s.start();
    const starting = s.startVoice();
    await until(() => sockets.length === 1);
    const ws = sockets[0]!;
    ws.open();
    await starting;
    ws.receive(READY);
    return { s, ws };
  }

  /** A turn whose first sentence's audio is playing (fake timers from here on). */
  async function speaking() {
    const { s, ws } = await voiceReady();
    vi.useFakeTimers();
    ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
    ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
    ws.receive({ type: "sentence", turnId: "t1", id: 1, text: "Two." });
    ws.receive({ type: "state", state: "speaking" });
    ws.receive(audio(0));
    ws.receive(audio(1));
    vi.advanceTimersByTime(85); // sentence 0 started at 80 ms, sentence 1 starts at 90 ms
    return { s, ws, answer: () => s.snapshot.messages[1]! };
  }

  const lastMic = async () => (await vi.mocked(startMic).mock.results.at(-1)!.value) as Mic;

  it("starts with voice off and nothing playing", () => {
    expect(make().snapshot.voice).toEqual({ state: "off", transcript: "", mic: "off", followUp: false, playing: null, ended: null });
  });

  describe("playing", () => {
    it("names the answer and the sentence whose audio is playing", async () => {
      const { s, answer } = await speaking();
      expect(s.snapshot.voice.playing).toEqual({ messageId: answer().id, sentenceId: 0 });
      vi.advanceTimersByTime(10);
      expect(s.snapshot.voice.playing).toEqual({ messageId: answer().id, sentenceId: 1 });
    });

    it("clears when the speaker drains", async () => {
      const { s } = await speaking();
      contexts[0]!.sources[0]!.end();
      contexts[0]!.sources[1]!.end();
      expect(s.snapshot.voice.playing).toBeNull();
    });

    it.each(["interrupt", "stopVoice", "turn"] as const)("clears on %s", async (end) => {
      const { s, ws } = await speaking();
      if (end === "turn") ws.receive({ type: "turn.start", turnId: "t2", question: "q2" });
      else s[end]();
      expect(s.snapshot.voice.playing).toBeNull();
    });

    it("maps a later turn's sentence ids, which restart, to that turn's answer", async () => {
      const { s, ws } = await speaking();
      ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
      ws.receive({ type: "turn.start", turnId: "t2", question: "q2" });
      ws.receive(audio(0));
      vi.advanceTimersByTime(80);
      expect(s.snapshot.voice.playing).toEqual({ messageId: s.snapshot.messages[3]!.id, sentenceId: 0 });
    });
  });

  describe("heardThrough", () => {
    it("is absent on an answer that was not cut off", async () => {
      const { ws, answer } = await speaking();
      ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
      expect(answer()).not.toHaveProperty("heardThrough");
    });

    it("is the last sentence that started when the visitor interrupts", async () => {
      const { s, answer } = await speaking();
      s.interrupt();
      expect(answer()).toMatchObject({ heardThrough: 0, stopped: true });
    });

    it("is null when the answer was cut off before any sentence started", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
      ws.receive({ type: "state", state: "thinking" });
      s.interrupt();
      expect(s.snapshot.messages[1]).toMatchObject({ heardThrough: null, stopped: true });
    });

    it("is set by talk() over a reply still playing after its turn ended, and turn.interrupted overrides it", async () => {
      const { s, ws, answer } = await speaking();
      ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
      ws.receive({ type: "state", state: "listening" });
      await s.talk();
      expect(ws.sentJson).toContainEqual({ type: "interrupt", turnId: "t1", lastHeardSentenceId: 0 });
      expect(answer().heardThrough).toBe(0);
      ws.receive({ type: "turn.interrupted", turnId: "t1", lastHeardSentenceId: 1, record: { ...RECORD, interrupted: true } });
      expect(answer()).toMatchObject({ heardThrough: 1, stopped: true });
    });
  });

  describe("mic and followUp", () => {
    it("follow the mic: live on talk, muted while the reply plays, then the listening window, then off", async () => {
      const { s, ws } = await voiceReady();
      await until(() => s.snapshot.voice.mic === "live");
      expect(s.snapshot.voice.followUp).toBe(false);
      vi.useFakeTimers();
      ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
      ws.receive({ type: "state", state: "speaking" });
      ws.receive(audio(0));
      expect(s.snapshot.voice.mic).toBe("muted");
      ws.receive({ type: "state", state: "listening" });
      contexts[0]!.sources[0]!.end();
      vi.advanceTimersByTime(150);
      expect(s.snapshot.voice).toMatchObject({ mic: "live", followUp: true });
      vi.advanceTimersByTime(8000);
      expect(s.snapshot.voice).toMatchObject({ mic: "off", followUp: false });
    });
  });

  describe("talk", () => {
    it("interrupts a reply that is playing and goes live again", async () => {
      const { s, ws } = await speaking();
      const calls = vi.mocked(startMic).mock.calls.length;
      await s.talk();
      expect(ws.sentJson).toContainEqual({ type: "interrupt", turnId: "t1", lastHeardSentenceId: 0 });
      expect(vi.mocked(startMic).mock.calls.length).toBe(calls + 1);
      expect(s.snapshot.voice).toMatchObject({ mic: "live", playing: null });
    });

    it("reopens voice on the same session after the server's idle close, inside the click", async () => {
      const { s } = await voiceReady();
      sockets[0]!.serverClose(1000, "idle");
      expect(s.snapshot.voice).toMatchObject({ state: "off", ended: "idle" });
      expect(contexts[0]?.closed).toBe(true);
      const talking = s.talk();
      expect(contexts).toHaveLength(2); // created before the first await
      expect(s.snapshot.voice).toMatchObject({ state: "connecting", ended: null });
      await until(() => sockets.length === 2);
      expect(sockets[1]!.protocols).toEqual(sockets[0]!.protocols);
      sockets[1]!.open();
      await talking;
      expect(s.snapshot.voice).toMatchObject({ state: "listening", mic: "live", ended: null });
      expect(sessionCalls).toBe(1);
    });

    it("reopens voice when pressed while the server's close is still in flight", async () => {
      const { s } = await voiceReady();
      await until(() => s.snapshot.voice.mic === "live");
      sockets[0]!.readyState = FakeWebSocket.CLOSING; // the close event has not fired yet
      const talking = s.talk();
      expect(contexts).toHaveLength(2); // still inside the click
      await until(() => sockets.length === 2);
      sockets[1]!.open();
      await talking;
      sockets[0]!.serverClose(1000, "idle"); // the old socket's close, late, changes nothing
      expect(s.snapshot.voice).toMatchObject({ state: "listening", mic: "live", ended: null });
      expect(s.snapshot.notice).toBeNull();
    });

    it("starts voice when it was never started", async () => {
      sessionTemplate = { mode: "voice" };
      const s = make();
      await s.start();
      const talking = s.talk();
      await until(() => sockets.length === 1);
      sockets[0]!.open();
      await talking;
      expect(s.snapshot.voice).toMatchObject({ state: "listening", mic: "live" });
    });

    it("while voice is connecting, resolves once that connection's mic is up", async () => {
      sessionTemplate = { mode: "voice" };
      const s = make();
      await s.start();
      void s.startVoice();
      await until(() => sockets.length === 1);
      let done = false;
      const talking = s.talk().then(() => (done = true));
      await new Promise((r) => setTimeout(r, 0));
      expect(done).toBe(false);
      sockets[0]!.open();
      await talking;
      expect(sockets).toHaveLength(1);
      expect(s.snapshot.voice.mic).toBe("live");
    });

    it("never rejects: a mic that cannot start ends voice and says why", async () => {
      const { s } = await voiceReady();
      vi.mocked(startMic).mockRejectedValueOnce(new DOMException("none", "NotFoundError"));
      await expect(s.talk()).resolves.toBeUndefined();
      expect(s.snapshot.voice).toMatchObject({ state: "off", ended: "mic_missing" });
      expect(s.snapshot.notice).toMatch(/microphone/i);
    });

    it("does nothing in text mode", async () => {
      const s = make();
      await s.start();
      await s.talk();
      expect(sockets).toHaveLength(0);
      expect(contexts).toHaveLength(0);
    });
  });

  describe("pauseTalking", () => {
    it("mutes the mic until the turn starts, then turns it off, with no listening window after the answer", async () => {
      const { s, ws } = await voiceReady();
      await until(() => s.snapshot.voice.mic === "live");
      vi.useFakeTimers();
      s.pauseTalking();
      expect(s.snapshot.voice.mic).toBe("muted");
      expect((await lastMic()).setMuted).toHaveBeenLastCalledWith(true);
      ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
      expect(s.snapshot.voice.mic).toBe("off");
      ws.receive({ type: "state", state: "speaking" });
      ws.receive(audio(0));
      ws.receive({ type: "state", state: "listening" });
      contexts[0]!.sources[0]!.end();
      vi.advanceTimersByTime(60_000);
      expect(s.snapshot.voice).toMatchObject({ mic: "off", followUp: false });
    });

    it("turns the mic off after 6 s when nothing was said", async () => {
      const { s } = await voiceReady();
      await until(() => s.snapshot.voice.mic === "live");
      vi.useFakeTimers();
      s.pauseTalking();
      vi.advanceTimersByTime(6000);
      expect(s.snapshot.voice.mic).toBe("off");
      expect(s.snapshot.voice.state).toBe("listening"); // the socket stays open
    });

    it("let go while voice is connecting, applies once the mic goes live", async () => {
      sessionTemplate = { mode: "voice" };
      const s = make();
      await s.start();
      const talking = s.talk();
      await until(() => sockets.length === 1);
      s.pauseTalking();
      sockets[0]!.open();
      await talking;
      expect(s.snapshot.voice.mic).toBe("muted");
    });
  });

  describe("ended", () => {
    it.each([
      [1000, "idle", "idle"],
      [1011, "speech recognition failed", "listening"],
      [1008, "turn limit", "limit"],
      [1008, "audio limit", "limit"],
      [1000, "session expired", "dropped"],
      [4000, "replaced by a newer connection", "dropped"],
      [1000, "conversation deleted", "dropped"],
      [1011, "start failed", "dropped"],
      [1006, "", "dropped"],
    ] as const)("reads the close %i %j as %s, with the notice as before", async (code, reason, ended) => {
      const { s, ws } = await voiceReady();
      ws.serverClose(code, reason);
      expect(s.snapshot.voice).toMatchObject({ state: "off", ended });
      expect(s.snapshot.notice).toBe("Voice disconnected. You can keep typing, or start voice again.");
    });

    it("stays null across the server's reconnect close: a new socket on the same session takes over unnoticed", async () => {
      const { s, ws } = await speaking();
      ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
      ws.receive({ type: "state", state: "listening" });
      const snapshots: AssistantSnapshot[] = [];
      s.subscribe(() => snapshots.push(s.snapshot));
      ws.serverClose(1000, "reconnect");
      for (let i = 0; i < 20; i++) await Promise.resolve(); // the session, then the new socket
      expect(sockets).toHaveLength(2);
      expect(sockets[1]!.protocols).toEqual(sockets[0]!.protocols); // the same session token
      expect(sessionCalls).toBe(1);
      sockets[1]!.open();
      sockets[1]!.receive(READY);
      sockets[1]!.receive({ type: "state", state: "listening" });
      for (const snap of [...snapshots, s.snapshot]) {
        expect(snap.voice).toMatchObject({ state: "listening", ended: null, playing: { sentenceId: 0 } });
      }
      expect(s.snapshot.notice).toBeNull();
      const calls = vi.mocked(startMic).mock.calls.length;
      await s.talk();
      expect(vi.mocked(startMic).mock.calls.length).toBe(calls + 1);
      expect(s.snapshot.voice).toMatchObject({ state: "listening", mic: "live", ended: null });
      const frame = new ArrayBuffer(8);
      vi.mocked(startMic).mock.calls.at(-1)![0].onFrame(frame);
      expect(sockets[1]!.sent).toContain(frame);
    });

    it("is reconnect when the new socket fails, with its own notice, and talk() continues on the same session", async () => {
      const { s, ws } = await voiceReady();
      ws.serverClose(1000, "reconnect");
      await until(() => sockets.length === 2);
      sockets[1]!.serverClose(1006, "");
      expect(s.snapshot.voice).toMatchObject({ state: "off", ended: "reconnect" });
      expect(s.snapshot.notice).toBe("Voice paused. Talk again to keep going; the conversation continues.");
      expect(s.snapshot.limitReached).toBe(false);
      const talking = s.talk();
      expect(s.snapshot.voice).toMatchObject({ state: "connecting", ended: null });
      await until(() => sockets.length === 3);
      expect(sockets[2]!.protocols).toEqual(sockets[0]!.protocols); // the same session token
      sockets[2]!.open();
      await talking;
      expect(s.snapshot.voice).toMatchObject({ state: "listening", mic: "live", ended: null });
      expect(sessionCalls).toBe(1);
    });

    it("lets the last answer play out when the limit close follows it, then is limit; Stop meanwhile marks what was heard first", async () => {
      const { s, ws, answer } = await speaking();
      ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
      ws.receive({ type: "error", code: "limit", message: "This conversation has reached its question limit." });
      ws.serverClose(1008, "turn limit");
      expect(s.snapshot.limitReached).toBe(true);
      expect(s.snapshot.voice).toMatchObject({ ended: null, mic: "off", playing: { sentenceId: 0 } });
      s.interrupt();
      expect(answer()).toMatchObject({ heardThrough: 0 }); // after turn.end: heard through 0, not stopped
      expect(s.snapshot.voice).toMatchObject({ state: "off", ended: "limit", playing: null });
    });

    it("is limit after a limit error and its close", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ type: "error", code: "limit", message: "This conversation has reached its question limit." });
      ws.serverClose(1008, "turn limit");
      expect(s.snapshot.voice.ended).toBe("limit");
      expect(s.snapshot.limitReached).toBe(true);
    });

    it("is resting on voice_resting", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ type: "error", code: "voice_resting", message: "" });
      expect(s.snapshot.voice.ended).toBe("resting");
    });

    it("is connect when connect throws", async () => {
      const { s } = await voiceReady();
      s.stopVoice();
      expect(s.snapshot.voice.ended).toBeNull(); // the visitor ended it
      t += 600_000; // the session expired, and the assistant is now off
      sessionOff = true;
      await s.startVoice();
      expect(s.snapshot.voice).toMatchObject({ state: "off", ended: "connect" });
    });

    it.each([
      ["NotAllowedError", "mic_blocked"],
      ["SecurityError", "mic_blocked"],
      ["NotFoundError", "mic_missing"],
      ["OverconstrainedError", "mic_missing"],
      ["NotReadableError", "mic"],
    ])("reads a mic %s as %s", async (name, ended) => {
      vi.mocked(startMic).mockRejectedValueOnce(new DOMException("", name));
      const { s } = await voiceReady();
      await until(() => s.snapshot.voice.state === "off");
      expect(s.snapshot.voice.ended).toBe(ended);
    });

    it("is cleared by startVoice", async () => {
      const { s } = await voiceReady();
      sockets[0]!.serverClose(1006);
      expect(s.snapshot.voice.ended).toBe("dropped");
      void s.startVoice();
      expect(s.snapshot.voice.ended).toBeNull();
    });

    it("stays null when the protocol is outdated (status says so)", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ ...READY, protocol: PROTOCOL_VERSION + 1 });
      expect(s.snapshot).toMatchObject({ status: "outdated", voice: { state: "off", ended: null } });
    });
  });

  describe("speechFailed", () => {
    it("is false on every new message", async () => {
      chats.push(stream(SENTENCES).response);
      const s = make();
      await s.ask("hi");
      expect(s.snapshot.messages.map((m) => m.speechFailed)).toEqual([false, false]);
    });

    it("marks the voice answer whose speech failed, keeps the notice, and the answer carries on", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
      ws.receive({ type: "sentence", turnId: "t1", id: 0, text: "One." });
      ws.receive({ type: "error", code: "provider", message: SPEECH_OUTPUT_FAILED });
      expect(s.snapshot.messages[1]).toMatchObject({ speechFailed: true, error: null, pending: true });
      expect(s.snapshot.notice).toBe(SPEECH_OUTPUT_FAILED);
    });

    it("marks the latest voice answer when the failure arrives just after turn.end", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
      ws.receive({ type: "turn.end", turnId: "t1", record: RECORD });
      ws.receive({ type: "error", code: "provider", message: SPEECH_OUTPUT_FAILED });
      expect(s.snapshot.messages[1]?.speechFailed).toBe(true);
    });

    it("leaves other provider errors alone", async () => {
      const { s, ws } = await voiceReady();
      ws.receive({ type: "turn.start", turnId: "t1", question: "q" });
      ws.receive({ type: "error", code: "provider", message: "Speech recognition stopped. Please reconnect." });
      expect(s.snapshot.messages[1]?.speechFailed).toBe(false);
    });
  });

  describe("setSpeakerMuted", () => {
    it("mutes the speaker, set before voice starts, and keeps it across a reconnect", async () => {
      sessionTemplate = { mode: "voice" };
      const s = make();
      s.setSpeakerMuted(true);
      const { ws } = await (async () => {
        await s.start();
        const starting = s.startVoice();
        await until(() => sockets.length === 1);
        sockets[0]!.open();
        await starting;
        sockets[0]!.receive(READY);
        return { ws: sockets[0]! };
      })();
      expect(contexts[0]!.gains[0]!.gain.value).toBe(0);
      ws.serverClose(1000, "idle");
      const talking = s.talk();
      await until(() => sockets.length === 2);
      sockets[1]!.open();
      await talking;
      sockets[1]!.receive(READY);
      expect(contexts[1]!.gains[0]!.gain.value).toBe(0);
      s.setSpeakerMuted(false);
      expect(contexts[1]!.gains[0]!.gain.value).toBe(1);
    });
  });

  describe("readLevels", () => {
    it("reads zeros and null with voice off, and the mic while it is live", async () => {
      const out = new Float32Array(5).fill(1);
      const idle = make();
      expect(idle.readLevels(out)).toBeNull();
      expect([...out]).toEqual([0, 0, 0, 0, 0]);
      const { s } = await voiceReady();
      await until(() => s.snapshot.voice.mic === "live");
      expect(s.readLevels(out)).toBe("mic");
      expect([...out]).toEqual([0.5, 0.5, 0.5, 0.5, 0.5]);
    });

    it("reads the voice while the reply plays", async () => {
      const { s } = await speaking();
      const out = new Float32Array(5);
      expect(s.readLevels(out)).toBe("voice");
    });
  });
});
