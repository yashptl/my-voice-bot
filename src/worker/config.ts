import type { AssistantMode } from "../protocol/events";
import type { Env } from "./env";

/** Demo mode (scripted replies, silent speech) is on only by explicit choice: ASSISTANT_DEMO is "1". */
export function demoMode(env: Env): boolean {
  return env.ASSISTANT_DEMO === "1";
}

const set = (value: string | undefined) => (value?.trim() ?? "") !== "";

/** Voice can listen: DEEPGRAM_API_KEY is set (speech-to-text has no demo stand-in). */
export function voiceConfigured(env: Env): boolean {
  return set(env.DEEPGRAM_API_KEY);
}

/** The mode visitors get: ASSISTANT_MODE, except "text" while it is "voice" and voice is not configured. */
export function servedMode(env: Env): AssistantMode {
  return env.ASSISTANT_MODE === "voice" && !voiceConfigured(env) ? "text" : env.ASSISTANT_MODE;
}

/**
 * The names (never the values) of config that is missing. Required: without it the assistant cannot
 * serve visitors; MINIMAX_API_KEY only when not in demo mode. Voice: without it voice is off and the
 * assistant answers in text; listed only while ASSISTANT_MODE is "voice". Optional: without it
 * something operational is off (alert emails).
 */
export function missingConfig(env: Env): { required: string[]; voice: string[]; optional: string[] } {
  const required = [
    ["TURNSTILE_SECRET", set(env.TURNSTILE_SECRET)],
    ["IP_HASH_KEY", set(env.IP_HASH_KEY)],
    ["MINIMAX_API_KEY", set(env.MINIMAX_API_KEY) || demoMode(env)],
  ] as const;
  return {
    required: required.filter(([, ok]) => !ok).map(([name]) => name),
    voice: env.ASSISTANT_MODE === "voice" && !voiceConfigured(env) ? ["DEEPGRAM_API_KEY"] : [],
    optional: set(env.ALERT_TO) ? [] : ["ALERT_TO"],
  };
}
