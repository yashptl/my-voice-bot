import blueprint from "../../docs/design/assistant-blueprint.html?raw";
import { SessionRequestSchema, tokenFromAuthorization, type SessionResponse } from "../protocol/chat";
import { PROTOCOL_VERSION } from "../protocol/version";
import { raiseAlert, reportVoiceUsedUp } from "./alerts";
import { mintToken, parseToken, tokenFromProtocols } from "./auth";
import { demoMode, missingConfig, servedMode } from "./config";
import { readJson } from "./conversation";
import type { Env } from "./env";
import { pruneGaps } from "./gap-log";
import { pruneDays, pruneVisitors, restingReason, voiceRestingToday } from "./ledger";
import { buildProviders, NotConfiguredError } from "./providers";
import { pruneTurns } from "./turn-log";
import { turnstileBroken, verifyTurnstile } from "./turnstile";
import { clientIp } from "./visitor";
import { watch } from "./watch";
import { weeklySummary } from "./weekly";

export { Conversation } from "./conversation";

const SESSION_TTL_MS = 30 * 60_000;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const notAllowed = (allow: string) => json({ error: "method_not_allowed" }, 405, { allow });

const log = (level: "info" | "warn" | "error", line: string) => console[level](line);
const rateLimited = () => json({ error: "rate_limited" }, 429, { "retry-after": "60" });

/**
 * Mints a conversation and its token for a visitor who passed Turnstile. Rate limited per client
 * IP. Without a Turnstile secret, IP_HASH_KEY or (outside demo mode) MINIMAX_API_KEY it refuses
 * everyone rather than skipping a check or serving scripted replies.
 * `resting` says why the assistant rests for this visitor (the day's shared turns used, this visitor's
 * own used, or the ledger unreadable, which fails closed), or null; the client shows the static card. `mode` is "text" instead of "voice" while
 * voice rests (its audio or speech ceiling for the day, this visitor's own audio seconds, or Deepgram refusing the key or
 * credit) or is not configured (no DEEPGRAM_API_KEY), so the client starts in text.
 * Two alerts ride on it, each kept alive with `ctx.waitUntil` so the visitor never waits: `voice_resting`
 * when voice rests (it checks the shared day itself, so a visitor who only used up their own raises
 * nothing), and `visitors_blocked` when Turnstile fails on our side, which the hourly check cannot
 * see because it skips Turnstile. A visitor's own bad or expired token raises nothing.
 */
async function createSession(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (env.ASSISTANT_MODE === "off") return json({ error: "off" }, 503);
  const { success } = await env.RL_SESSION.limit({ key: clientIp(request) });
  if (!success) return rateLimited();
  const body = await readJson(request, SessionRequestSchema);
  if (!body) return json({ error: "bad_request" }, 400);
  const secret = env.TURNSTILE_SECRET?.trim();
  if (!secret) return json({ error: "turnstile_not_configured" }, 503);
  if (missingConfig(env).required.length > 0) return json({ error: "not_configured" }, 503);
  const check = await verifyTurnstile({ token: body.turnstile, secret, ip: request.headers.get("cf-connecting-ip") });
  if (!check.ok) {
    const codes = check.codes.join(", ") || "no codes";
    console.warn(`turnstile refused: ${codes}`);
    if (turnstileBroken(check.codes)) ctx.waitUntil(raiseAlert(env, "visitors_blocked", `turnstile: ${codes}`, log));
    return json({ error: "turnstile_failed" }, 403);
  }

  const { token, conversationId, secretHash } = mintToken();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const served = servedMode(env);
  const [, resting, voiceResting] = await Promise.all([
    secretHash.then((hash) => env.CONVERSATION.get(env.CONVERSATION.idFromName(conversationId)).init(hash, expiresAt)),
    restingReason(env, clientIp(request), log),
    served === "voice" && voiceRestingToday(env, clientIp(request), log),
  ]);
  if (voiceResting) ctx.waitUntil(reportVoiceUsedUp(env, log));
  const mode = voiceResting ? "text" : served;
  const session: SessionResponse = { token, protocol: PROTOCOL_VERSION, mode, expiresAt, resting };
  return json(session);
}

/**
 * Hands the upgrade to the conversation's Durable Object, which checks the secret. Any well-formed
 * token reaches an object (one per id, created on demand), so upgrades are rate limited per client
 * IP first. It reuses RL_SESSION's binding under its own `voice:` key: the same 10 a minute, counted
 * apart from /session, which is plenty for a visitor reconnecting. 503 with the mode served instead
 * while voice is off, or not configured.
 */
async function openVoice(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "upgrade_required" }, 426);
  const mode = servedMode(env);
  if (mode !== "voice") return json({ mode }, 503);
  const parsed = parseToken(tokenFromProtocols(request.headers.get("Sec-WebSocket-Protocol")) ?? "");
  if (!parsed) return json({ error: "unauthorized" }, 401);
  const { success } = await env.RL_SESSION.limit({ key: `voice:${clientIp(request)}` });
  if (!success) return rateLimited();
  return env.CONVERSATION.get(env.CONVERSATION.idFromName(parsed.conversationId)).fetch(request);
}

/**
 * Hands a text question to the conversation's Durable Object, which checks the secret, the body
 * and the limits and streams the answer. Rate limited per client IP first, under its own `chat:`
 * key, for the same reason as openVoice.
 */
async function chat(request: Request, env: Env): Promise<Response> {
  if (env.ASSISTANT_MODE === "off") return json({ error: "off" }, 503);
  const parsed = parseToken(tokenFromAuthorization(request.headers.get("Authorization")) ?? "");
  if (!parsed) return json({ error: "auth" }, 401);
  const { success } = await env.RL_SESSION.limit({ key: `chat:${clientIp(request)}` });
  if (!success) return rateLimited();
  return env.CONVERSATION.get(env.CONVERSATION.idFromName(parsed.conversationId)).fetch(request);
}

/**
 * The design document, one copy in docs/design/, bundled into the Worker as text (Vite's `?raw`) so
 * it needs no second copy among the assets. Public on purpose; the hour of caching keeps a share of
 * the link from reaching the Worker each time.
 */
const blueprintPage = () =>
  new Response(blueprint, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" },
  });

/** Deletes what is past its retention; logs the counts, or why it failed. */
async function prune(db: D1Database, now: number): Promise<void> {
  try {
    const [turns, gaps, days, visitors] = await Promise.all([
      pruneTurns(db, now),
      pruneGaps(db, now),
      pruneDays(db, now),
      pruneVisitors(db, now),
    ]);
    console.info(`retention: deleted ${turns} turns, ${gaps} gaps, ${days} daily counts and ${visitors} visitor counts`);
  } catch (err) {
    console.error(`retention failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Readiness: `missing` lists the names (never values) of required, voice and optional config (see
 * missingConfig), and `ok` is false (503) when anything required or, with ASSISTANT_MODE "voice",
 * anything voice needs is missing (text still answers then; `mode` is the one configured). 500 when
 * the providers cannot be built for another reason, such as an LLM_PROFILE not cleared for visitors.
 */
function health(env: Env): Response {
  const missing = missingConfig(env);
  const base = { protocol: PROTOCOL_VERSION, mode: env.ASSISTANT_MODE, demo: demoMode(env), missing };
  try {
    const providers = buildProviders(env).label;
    const ok = missing.required.length === 0 && missing.voice.length === 0;
    return json({ ok, ...base, providers }, ok ? 200 : 503);
  } catch (err) {
    if (err instanceof NotConfiguredError) return json({ ok: false, ...base }, 503);
    return json({ ok: false, ...base, error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case "/assistant/session":
        return request.method === "POST" ? createSession(request, env, ctx) : notAllowed("POST");
      case "/assistant/chat":
        return request.method === "POST" ? chat(request, env) : notAllowed("POST");
      case "/assistant/voice":
        return request.method === "GET" ? openVoice(request, env) : notAllowed("GET");
      case "/assistant/health":
        return request.method === "GET" ? health(env) : notAllowed("GET");
      case "/assistant/blueprint":
        return request.method === "GET" ? blueprintPage() : notAllowed("GET");
    }
    if (pathname === "/assistant" || pathname.startsWith("/assistant/")) return json({ error: "not_found" }, 404);
    return env.ASSETS.fetch(request);
  },

  /**
   * Hourly (cron in wrangler.jsonc): the canary and its alerts (watch.ts), which log only outcomes,
   * never answer text; and retention, which deletes turn log and gap rows after 30 days, daily
   * counts (the alert claims too) after 7, and per-visitor counts once their UTC day is over. On
   * Mondays from 03:00 UTC it also emails the weekly summary (weekly.ts).
   */
  scheduled(_controller, env, ctx): void {
    ctx.waitUntil(watch(env));
    ctx.waitUntil(weeklySummary(env, log));
    ctx.waitUntil(prune(env.DB, Date.now()));
  },
} satisfies ExportedHandler<Env>;
