import { SttError, type SttErrorKind, type SttEvent, type SttEventType, type SttPort, type SttSession } from "../ports/stt";
import { UpgradeRefused, type Connect, type SocketLike } from "../ports/websocket";
import { MIC_FORMAT } from "../protocol/audio";

/** Deepgram's own Flux endpoint and its English model (docs/research/vendor-apis.md). */
export const FLUX_URL = "wss://api.deepgram.com/v2/listen";
export const FLUX_MODEL = "flux-general-en";

const EVENTS: Record<string, SttEventType> = {
  Update: "update",
  StartOfTurn: "start",
  EagerEndOfTurn: "eager",
  TurnResumed: "resumed",
  EndOfTurn: "end",
};

const INERT: SttSession = { send() {}, close() {} };

const asMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Frame = { event?: unknown; transcript?: unknown; turn_index?: unknown; type?: unknown; code?: unknown; description?: unknown };

function parseFrame(data: unknown): Frame | null {
  if (typeof data !== "string") return null;
  try {
    const value: unknown = JSON.parse(data);
    return value !== null && typeof value === "object" ? (value as Frame) : null;
  } catch {
    return null;
  }
}

/** A turn frame (a `TurnInfo`, recognised by its `event`), or null for any other shape. */
function toSttEvent(f: Frame): SttEvent | null {
  const type = typeof f.event === "string" ? EVENTS[f.event] : undefined;
  if (!type) return null;
  if (f.transcript !== undefined && typeof f.transcript !== "string") return null;
  return {
    type,
    transcript: f.transcript ?? "",
    turnIndex: typeof f.turn_index === "number" ? f.turn_index : 0,
  };
}

/** What a refused upgrade's status means: 401 and 403 a refused key, 402 no credit left. */
function kindOf(status: number): SttErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "unavailable";
  return "bad_request";
}

/** Why the connection failed, as an SttError: a refused upgrade by its status, anything else `network`. */
function openFailure(e: unknown): SttError {
  if (e instanceof UpgradeRefused) {
    return new SttError(kindOf(e.status), `Deepgram refused the Flux connection: ${e.message}`, { status: e.status, cause: e });
  }
  return new SttError("network", `Flux connection failed: ${asMessage(e)}`, { cause: e });
}

/**
 * Deepgram Flux on Deepgram's own API (English, linear16 at 16 kHz), opened with `connect` (a fetch
 * with an Upgrade header in the Worker; on Workers Free one of the invocation's 50 external
 * subrequests). Every request carries `mip_opt_out=true`, which keeps it out of Deepgram's Model
 * Improvement Program (docs/decisions/0002-data-handling.md).
 *
 * Failing to connect goes to `onError` as an SttError (a refused upgrade classified by its HTTP
 * status: 401/403 `auth`, 402 `quota`, 429 `rate_limit`, 5xx `unavailable`); `open()` then resolves
 * to a session that ignores everything. `onClose` fires only when Flux closes the socket, not after
 * `close()`, which sends `CloseStream` first. Flux fatal-error frames (`type: "Error"`) also go to
 * `onError`; other non-turn frames (Connected, Warning, ConfigureSuccess) are ignored.
 *
 * Each keyterm is its own `keyterm` parameter (a multi-word term joined with "+"), as Deepgram asks.
 */
export function createFluxStt(o: {
  apiKey: string;
  connect: Connect;
  /** Default FLUX_URL. */
  url?: string;
  /** Default "0.7". */
  eotThreshold?: string;
  /** Default "0.5"; enables EagerEndOfTurn and TurnResumed. */
  eagerEotThreshold?: string;
  /** Default "5000". */
  eotTimeoutMs?: string;
}): SttPort {
  return {
    id: "flux",
    async open(cb): Promise<SttSession> {
      const query = new URLSearchParams({
        model: FLUX_MODEL,
        encoding: "linear16",
        sample_rate: String(MIC_FORMAT.sampleRate),
        eot_threshold: o.eotThreshold ?? "0.7",
        eager_eot_threshold: o.eagerEotThreshold ?? "0.5",
        eot_timeout_ms: o.eotTimeoutMs ?? "5000",
        mip_opt_out: "true",
      });
      for (const term of cb.keyterms) query.append("keyterm", term);

      let ws: SocketLike;
      try {
        ws = await o.connect(`${o.url ?? FLUX_URL}?${query}`, { Authorization: `Token ${o.apiKey}` });
      } catch (e) {
        cb.onError(openFailure(e));
        return INERT;
      }

      let closed = false;
      ws.addEventListener("message", (e: { data?: unknown }) => {
        if (closed) return;
        const f = parseFrame(e?.data);
        if (!f) return;
        if (f.type === "Error") {
          cb.onError(new Error(`Flux error ${String(f.code ?? "unknown")}: ${String(f.description ?? "").slice(0, 200)}`));
          return;
        }
        const event = toSttEvent(f);
        if (event) cb.onEvent(event);
      });
      ws.addEventListener("close", () => {
        if (closed) return;
        closed = true;
        cb.onClose();
      });
      ws.addEventListener("error", (e: { message?: string }) => {
        if (!closed) cb.onError(new Error(`Flux socket error${e?.message ? `: ${e.message}` : ""}`));
      });

      return {
        send(frame) {
          if (closed) return;
          try {
            ws.send(frame);
          } catch {
            // The socket is closing; its close event reports it.
          }
        },
        close() {
          if (closed) return;
          closed = true;
          try {
            ws.send(JSON.stringify({ type: "CloseStream" }));
          } catch {
            // Already closing.
          }
          try {
            ws.close(1000, "done");
          } catch {
            // Already closed.
          }
        },
      };
    },
  };
}
