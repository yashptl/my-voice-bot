import WebSocket from "ws";
import { UpgradeRefused, type Connect, type SocketLike } from "../ports/websocket";

const HANDSHAKE_TIMEOUT_MS = 10_000;

const refused = (url: string, status: number, body = "") =>
  new UpgradeRefused(status, `WebSocket upgrade to ${new URL(url).host} failed: HTTP ${status}${body ? ` ${body}` : ""}`);

/**
 * Workers: an outbound WebSocket is a `fetch` with `Upgrade: websocket` (https URL), then `accept()`.
 * `binaryType` is set before `accept()` because it defaults to "blob" from compat date 2026-03-17.
 * On Workers Free each call is one of the invocation's 50 external subrequests. An upgrade with no
 * answer within HANDSHAKE_TIMEOUT_MS is aborted (a network error); the timer is cleared once it
 * answers, so it never touches the open socket.
 */
export const connectWorker: Connect = async (url, headers) => {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`WebSocket upgrade to ${new URL(url).host} timed out after ${HANDSHAKE_TIMEOUT_MS} ms`)),
    HANDSHAKE_TIMEOUT_MS,
  );
  let resp: Response;
  try {
    resp = await fetch(url.replace(/^ws(s?):/, "http$1:"), { headers: { Upgrade: "websocket", ...headers }, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  const ws = resp.webSocket;
  if (!ws) throw refused(url, resp.status, (await resp.text().catch(() => "")).slice(0, 200));
  ws.binaryType = "arraybuffer";
  ws.accept();
  return ws;
};

type EventType = "message" | "close" | "error";

/**
 * `ws` parses a frame that arrived together with the upgrade response before the caller's `await`
 * resumes, so that first frame (MiniMax's `connected_success`) would reach no listener. Events are
 * held until a macrotask after open, then replayed in order to the listeners attached by then; this
 * matches browsers and Workers, which dispatch socket events as tasks.
 */
function holdEarlyEvents(ws: WebSocket): { socket: SocketLike; release(): void } {
  const fns: Record<EventType, ((e: unknown) => void)[]> = { message: [], close: [], error: [] };
  let held: [EventType, unknown][] | null = [];
  const dispatch = (type: EventType, e: unknown) => {
    for (const fn of fns[type]) fn(e);
  };
  for (const type of ["message", "close", "error"] as const) {
    ws.addEventListener(type, (e: unknown) => (held ? held.push([type, e]) : dispatch(type, e)));
  }
  return {
    socket: {
      send: (data) => ws.send(data),
      close: (code, reason) => ws.close(code, reason),
      addEventListener: (type, fn) => void fns[type].push(fn),
    },
    release() {
      const early = held ?? [];
      held = null;
      for (const [type, e] of early) dispatch(type, e);
    },
  };
}

/** Node (probes): the `ws` package, which can send upgrade headers. Throws in the Worker build (browser stub). */
export const connectNode: Connect = (url, headers) =>
  new Promise<SocketLike>((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
    ws.binaryType = "arraybuffer";
    const { socket, release } = holdEarlyEvents(ws);
    ws.once("open", () => {
      resolve(socket);
      setTimeout(release, 0);
    });
    // With a listener, ws leaves the refused request to us: reject with its status, then drop it.
    ws.once("unexpected-response", (req, res) => {
      reject(refused(url, res.statusCode ?? 0));
      req.destroy();
    });
    ws.once("error", reject);
  });
