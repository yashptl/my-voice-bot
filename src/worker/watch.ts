import type { SttPort } from "../ports/stt";
import { raiseAlert, reportOutage } from "./alerts";
import { runCanary, type CanaryResult } from "./canary";
import { missingConfig } from "./config";
import type { Env } from "./env";
import { clearOutage, readOutage } from "./outage-flag";
import { buildStt } from "./providers";

/** A canary slower than this, end to end, raises the `slow` alert. */
export const SLOW_MS = 10_000;

const log = (level: "info" | "warn" | "error", line: string) => console[level](line);

/** Failures that asking again cannot change: config the owner must fix, or the owner's own switch. */
const isFinal = (r: CanaryResult) => r.reason === "not configured" || r.reason === "assistant is off";

/**
 * The hourly check: runs the canary, logs its outcome (never answer text) and acts on it. A failure
 * is run once more straight away, so one bad answer is not an outage: two in a row set the outage
 * flag and email the owner (`reportOutage`, one email per outage), and a pass clears the flag. A
 * first failure that the second run passes, or that it cannot repeat because the assistant is then
 * resting or off, raises `answer_failed`. A missing config raises
 * `misconfigured` and an assistant that is off on purpose logs only, each after a single run with the
 * flag untouched; a canary skipped as resting leaves the flag as it was. With voice on but
 * DEEPGRAM_API_KEY missing, `misconfigured` names it too (text still answers). Then recheckVoice.
 */
export async function watch(env: Env): Promise<void> {
  const missing = missingConfig(env);
  let r = await runCanary(env);
  let first: CanaryResult | null = null;
  if (!r.ok && !isFinal(r)) {
    console.error(`canary failed: ${r.reason}`);
    first = r;
    r = await runCanary(env);
  }
  /** The first run's failure, when the second run could not confirm or repeat it. */
  const droppedFirst = () => (first ? raiseAlert(env, "answer_failed", `canary failed once: ${first.reason ?? "unknown"}`, log) : undefined);
  if (r.skipped === "resting") {
    console.info("canary skipped: resting");
    await raiseAlert(env, "resting", "the day's shared turns are used up", log);
    await droppedFirst();
  } else if (r.ok) {
    console.info(`canary ok in ${r.ms} ms`);
    await clearOutage(env.DB).then(
      (wasSet) => wasSet && console.info("outage cleared"),
      (err: unknown) => console.error(`outage flag not cleared: ${err instanceof Error ? err.message : String(err)}`),
    );
    await droppedFirst();
    if (r.ms > SLOW_MS) await raiseAlert(env, "slow", `took ${r.ms} ms, over ${SLOW_MS} ms`, log);
  } else {
    console.error(`canary failed: ${r.reason}`);
    if (r.reason === "not configured") {
      await raiseAlert(env, "misconfigured", `missing: ${[...missing.required, ...missing.voice].join(", ")}`, log);
    } else if (r.reason === "assistant is off") {
      await droppedFirst();
    } else {
      await reportOutage(env, r.reason ?? "unknown", log);
    }
  }
  if (r.reason !== "not configured" && missing.voice.length > 0) {
    await raiseAlert(env, "misconfigured", `missing: ${missing.voice.join(", ")} (voice is off; text still answers)`, log);
  }
  await recheckVoice(env);
}

/**
 * While voice rests for a Deepgram refusal (the `voice_outage` flag: a refused key or used-up
 * credit), opens one Flux session, sends it no audio and closes it. Accepted: the flag clears and
 * voice is back. Refused: voice keeps resting; its one email went out when the flag was set. Nothing
 * is opened while the flag is clear.
 */
export async function recheckVoice(env: Env): Promise<void> {
  let flag: Awaited<ReturnType<typeof readOutage>>;
  try {
    flag = await readOutage(env.DB, "voice_outage");
  } catch (err) {
    console.error(`voice outage flag not read: ${message(err)}`);
    return;
  }
  if (!flag) return;
  const failure = await opens(buildStt(env));
  if (failure) {
    console.error(`voice outage stays: ${failure.message}`);
    return;
  }
  await clearOutage(env.DB, "voice_outage").then(
    () => console.info("voice outage cleared: Deepgram accepted a session"),
    (err: unknown) => console.error(`voice outage flag not cleared: ${message(err)}`),
  );
}

/** Opens one session of `stt` and closes it at once: the failure, or null when it opened. */
async function opens(stt: SttPort): Promise<Error | null> {
  let failure: Error | null = null;
  const session = await stt.open({ keyterms: [], onEvent() {}, onError: (e) => void (failure ??= e), onClose() {} });
  session.close();
  return failure;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
