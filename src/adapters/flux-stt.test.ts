import { describe, expect, it } from "vitest";
import { SttError, type SttEvent } from "../ports/stt";
import { UpgradeRefused, type Connect } from "../ports/websocket";
import { createFakeStt } from "./fake-stt";
import { createFluxStt } from "./flux-stt";

type Listener = (e: unknown) => void;
type EventType = "message" | "close" | "error";

/** The socket a Connect hands back, faked. */
class FakeFluxSocket {
  log: string[] = [];
  sent: unknown[] = [];
  private fns: Record<EventType, Listener[]> = { message: [], close: [], error: [] };

  send(data: unknown): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.log.push(`close ${code ?? ""}`.trim());
  }
  addEventListener(type: EventType, fn: Listener): void {
    this.fns[type].push(fn);
  }
  emit(type: EventType, e: unknown): void {
    for (const fn of this.fns[type]) fn(e);
  }
  push(msg: unknown): void {
    this.emit("message", { data: typeof msg === "string" ? msg : JSON.stringify(msg) });
  }
}

/** A Connect that records each call and opens `socket`, or rejects with `failure`. */
function fakeConnect(o: { socket?: FakeFluxSocket; failure?: Error } = {}) {
  const calls: { url: URL; headers: Record<string, string> }[] = [];
  const connect: Connect = async (url, headers) => {
    calls.push({ url: new URL(url), headers });
    if (o.failure) throw o.failure;
    return o.socket ?? new FakeFluxSocket();
  };
  return { connect, calls };
}

function recorder() {
  const events: SttEvent[] = [];
  const errors: Error[] = [];
  let closes = 0;
  return {
    events,
    errors,
    get closes() {
      return closes;
    },
    opts(keyterms: string[] = []) {
      return {
        keyterms,
        onEvent: (e: SttEvent) => void events.push(e),
        onError: (e: Error) => void errors.push(e),
        onClose: () => void closes++,
      };
    },
  };
}

/** An adapter on a fresh fake socket, opened; returns both. */
async function opened(keyterms: string[] = []) {
  const socket = new FakeFluxSocket();
  const rec = recorder();
  const session = await createFluxStt({ apiKey: "test-key", connect: fakeConnect({ socket }).connect }).open(rec.opts(keyterms));
  return { socket, rec, session };
}

describe("createFluxStt", () => {
  it("opens Deepgram's Flux endpoint with the token header and the planned query parameters", async () => {
    const { connect, calls } = fakeConnect();
    const stt = createFluxStt({ apiKey: "test-key", connect });
    expect(stt.id).toBe("flux");
    await stt.open(recorder().opts(["Yash", "Magenta Connect"]));
    expect(calls).toHaveLength(1);
    const { url, headers } = calls[0] as (typeof calls)[number];
    expect(`${url.origin}${url.pathname}`).toBe("wss://api.deepgram.com/v2/listen");
    expect(headers).toEqual({ Authorization: "Token test-key" });
    expect([...url.searchParams]).toEqual([
      ["model", "flux-general-en"],
      ["encoding", "linear16"],
      ["sample_rate", "16000"],
      ["eot_threshold", "0.7"],
      ["eager_eot_threshold", "0.5"],
      ["eot_timeout_ms", "5000"],
      ["mip_opt_out", "true"],
      ["keyterm", "Yash"],
      ["keyterm", "Magenta Connect"],
    ]);
    // One keyterm parameter per term, a multi-word term joined with "+", never commas.
    expect(url.search).toContain("keyterm=Yash&keyterm=Magenta+Connect");
  });

  it("takes threshold overrides and leaves keyterm out when there are none, keeping mip_opt_out", async () => {
    const { connect, calls } = fakeConnect();
    await createFluxStt({ apiKey: "k", connect, eotThreshold: "0.8", eagerEotThreshold: "0.4", eotTimeoutMs: "3000" }).open(
      recorder().opts([]),
    );
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      model: "flux-general-en",
      encoding: "linear16",
      sample_rate: "16000",
      eot_threshold: "0.8",
      eager_eot_threshold: "0.4",
      eot_timeout_ms: "3000",
      mip_opt_out: "true",
    });
  });

  it("sends audio frames through unchanged", async () => {
    const { socket, session } = await opened();
    const a = new Uint8Array([1, 2, 3, 4]).buffer;
    const b = new ArrayBuffer(2560);
    session.send(a);
    session.send(b);
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent[0]).toBe(a);
    expect(socket.sent[1]).toBe(b);
  });

  it("maps TurnInfo events to SttEvents", async () => {
    const { socket, rec } = await opened();
    const turn = (event: string, transcript: string, turn_index: number) => ({
      type: "TurnInfo",
      request_id: "r",
      sequence_id: 1,
      event,
      turn_index,
      audio_window_start: "0.0",
      audio_window_end: "1.0",
      transcript,
      words: [],
      end_of_turn_confidence: "0.5",
    });
    socket.push(turn("StartOfTurn", "Where", 0));
    socket.push(turn("Update", "Where does", 0));
    socket.push(turn("EagerEndOfTurn", "Where does Yash work?", 0));
    socket.push(turn("TurnResumed", "Where does Yash work", 0));
    socket.push({ ...turn("EndOfTurn", "hi", 0), trigger: "model" });
    socket.push({ ...turn("EndOfTurn", "next", 1), trigger: "timeout" });
    expect(rec.events).toEqual([
      { type: "start", transcript: "Where", turnIndex: 0 },
      { type: "update", transcript: "Where does", turnIndex: 0 },
      { type: "eager", transcript: "Where does Yash work?", turnIndex: 0 },
      { type: "resumed", transcript: "Where does Yash work", turnIndex: 0 },
      { type: "end", transcript: "hi", turnIndex: 0 },
      { type: "end", transcript: "next", turnIndex: 1 },
    ]);
  });

  it("ignores other shapes: Connected, warnings, configure replies, unknown events, bad JSON, binary frames", async () => {
    const { socket, rec } = await opened();
    socket.push({ type: "Connected", request_id: "r", sequence_id: 0 });
    socket.push({ type: "Warning", request_id: "r", sequence_id: 1, code: "X", description: "y" });
    socket.push({ type: "ConfigureSuccess", request_id: "r", sequence_id: 2, thresholds: {}, keyterms: [] });
    socket.push({ type: "TurnInfo", event: "SomethingNew", transcript: "x", turn_index: 0 });
    socket.push({ type: "TurnInfo", event: "EndOfTurn", transcript: 42, turn_index: 0 });
    socket.push("not json");
    socket.push("null");
    socket.emit("message", { data: new ArrayBuffer(8) });
    expect(rec.events).toEqual([]);
    expect(rec.errors).toEqual([]);
  });

  it("tolerates a turn frame without transcript or turn_index", async () => {
    const { socket, rec } = await opened();
    socket.push({ type: "TurnInfo", event: "EndOfTurn" });
    expect(rec.events).toEqual([{ type: "end", transcript: "", turnIndex: 0 }]);
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [402, "quota"],
    [429, "rate_limit"],
    [500, "unavailable"],
    [503, "unavailable"],
    [400, "bad_request"],
  ] as const)("reports a refused upgrade (HTTP %i) as an SttError of kind %s, and returns an inert session", async (status, kind) => {
    const rec = recorder();
    const failure = new UpgradeRefused(status, `WebSocket upgrade to api.deepgram.com failed: HTTP ${status} {"err_code":"X"}`);
    const session = await createFluxStt({ apiKey: "k", connect: fakeConnect({ failure }).connect }).open(rec.opts());
    expect(rec.errors).toHaveLength(1);
    const err = rec.errors[0] as SttError;
    expect(err).toBeInstanceOf(SttError);
    expect([err.kind, err.status]).toEqual([kind, status]);
    expect(err.message).toContain(`HTTP ${status}`);
    expect(() => session.send(new ArrayBuffer(4))).not.toThrow();
    expect(() => session.close()).not.toThrow();
  });

  it("reports a connection that never reached Deepgram as an SttError of kind network", async () => {
    const rec = recorder();
    await createFluxStt({ apiKey: "k", connect: fakeConnect({ failure: new Error("network down") }).connect }).open(rec.opts());
    expect(rec.errors.map((e) => [e instanceof SttError && e.kind, e.message])).toEqual([["network", expect.stringContaining("network down")]]);
  });

  it("never puts the key in an error message", async () => {
    const rec = recorder();
    const failure = new UpgradeRefused(401, "WebSocket upgrade to api.deepgram.com failed: HTTP 401");
    await createFluxStt({ apiKey: "secret-key-value", connect: fakeConnect({ failure }).connect }).open(rec.opts());
    expect(rec.errors[0]?.message).not.toContain("secret-key-value");
  });

  it("reports a Flux fatal error frame through onError", async () => {
    const { socket, rec } = await opened();
    socket.push({ type: "Error", sequence_id: 3, code: "INTERNAL_SERVER_ERROR", description: "boom" });
    expect(rec.errors.map((e) => e.message)).toEqual([expect.stringContaining("INTERNAL_SERVER_ERROR")]);
  });

  it("calls onClose when Flux closes the socket, but not after close()", async () => {
    const { socket, rec } = await opened();
    socket.emit("close", { code: 1011 });
    socket.emit("close", { code: 1011 });
    expect(rec.closes).toBe(1);

    const second = await opened();
    second.session.close();
    second.socket.emit("close", { code: 1000 });
    second.socket.push({ type: "TurnInfo", event: "EndOfTurn", transcript: "late", turn_index: 0 });
    second.session.send(new ArrayBuffer(4));
    expect(second.socket.log).toContain("close 1000");
    expect(second.rec.closes).toBe(0);
    expect(second.rec.events).toEqual([]);
  });

  it("close() sends CloseStream before closing the socket, and nothing after", async () => {
    const { socket, session } = await opened();
    session.close();
    session.close();
    session.send(new ArrayBuffer(4));
    expect(socket.sent).toEqual(['{"type":"CloseStream"}']);
    expect(socket.log).toEqual(["close 1000"]);
  });

  it("reports a socket error event through onError", async () => {
    const { socket, rec } = await opened();
    socket.emit("error", { message: "reset" });
    expect(rec.errors).toHaveLength(1);
  });
});

describe("createFakeStt", () => {
  it("records frames, emits scripted events, and stops both after close", async () => {
    const stt = createFakeStt();
    const rec = recorder();
    const session = await stt.open(rec.opts(["Yash"]));
    expect(stt.keyterms).toEqual(["Yash"]);
    const frame = new ArrayBuffer(2560);
    session.send(frame);
    stt.emit({ type: "end", transcript: "hi", turnIndex: 0 });
    expect(stt.frames).toEqual([frame]);
    expect(rec.events).toEqual([{ type: "end", transcript: "hi", turnIndex: 0 }]);

    session.close();
    expect(stt.closed).toBe(true);
    session.send(frame);
    stt.emit({ type: "end", transcript: "late", turnIndex: 1 });
    expect(stt.frames).toHaveLength(1);
    expect(rec.events).toHaveLength(1);
  });

  it("can close from the provider side, and counts opens", async () => {
    const stt = createFakeStt();
    const rec = recorder();
    await stt.open(rec.opts());
    stt.drop();
    expect(rec.closes).toBe(1);
    expect(stt.closed).toBe(true);
    const session = await stt.open(rec.opts());
    expect(stt.opens).toBe(2);
    session.send(new ArrayBuffer(4));
    expect(stt.frames).toHaveLength(1);
  });

  it("can fail to open, reporting through onError before open() resolves", async () => {
    const stt = createFakeStt();
    const rec = recorder();
    stt.failOpens = new Error("HTTP 429");
    const session = await stt.open(rec.opts());
    expect(rec.errors.map((e) => e.message)).toEqual(["HTTP 429"]);
    session.send(new ArrayBuffer(4));
    expect(stt.frames).toEqual([]);
  });

  it("can fail like a provider would", async () => {
    const stt = createFakeStt();
    const rec = recorder();
    await stt.open(rec.opts());
    stt.fail(new Error("flux went away"));
    expect(rec.errors.map((e) => e.message)).toEqual(["flux went away"]);
  });
});
