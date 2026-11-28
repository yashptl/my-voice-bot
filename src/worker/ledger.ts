import type { RestingReason } from "../protocol/events";
import type { Log } from "./conversation-state";
import type { Env } from "./env";
import { readOutage } from "./outage-flag";
import { visitorKey } from "./visitor";

/** What the day's shared ceilings count: model turns, mic seconds sent to Deepgram Flux, characters sent to MiniMax speech. */
export type LedgerUnit = "turns" | "voice_seconds" | "tts_chars";
/** The units voice reserves ahead of use, giving back what it did not use. */
export type VoiceUnit = Exclude<LedgerUnit, "turns">;

/** Each unit's daily ceiling when its var is missing; wrangler.jsonc sets the same values. */
export const DEFAULT_CEILINGS: Readonly<Record<LedgerUnit, number>> = { turns: 400, voice_seconds: 1800, tts_chars: 60_000 };
/** Model turns per visitor (client IP) per day when DAILY_TURNS_PER_IP is missing. */
export const DEFAULT_TURNS_PER_IP = 60;
/** Mic seconds per visitor (client IP) per day when DAILY_VOICE_SECONDS_PER_IP is missing. */
export const DEFAULT_VOICE_SECONDS_PER_IP = 300;

const CEILING_VARS = {
  turns: "DAILY_TURNS",
  voice_seconds: "DAILY_VOICE_SECONDS",
  tts_chars: "DAILY_TTS_CHARS",
} as const satisfies Record<LedgerUnit, keyof Env>;
type CountVar = (typeof CEILING_VARS)[LedgerUnit] | "DAILY_TURNS_PER_IP" | "DAILY_VOICE_SECONDS_PER_IP";

/** Mic audio is reserved from `voice_seconds` this many seconds at a time (voice-loop.ts). */
export const AUDIO_BLOCK_SECONDS = 15;
/** The most one voice reply speaks; reserved from `tts_chars` as each voice turn starts. The rest shows as text. */
export const MAX_SPOKEN_CHARS = 500;
/** What one reservation of each voice unit takes: voice rests for the day once either no longer fits. */
const RESERVATION: Readonly<Record<VoiceUnit, number>> = { voice_seconds: AUDIO_BLOCK_SECONDS, tts_chars: MAX_SPOKEN_CHARS };

/** Daily counts are kept a week (today and the 6 days before), for the review page. */
export const DAILY_RETENTION_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC calendar date, `YYYY-MM-DD`: days roll over at UTC midnight. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Adds `n` to the day's count unless that would pass `ceiling`. One statement, so it is atomic
 * however many visitors spend at once: the insert (a new day) and the update both carry the
 * ceiling check. A refused spend changes nothing and returns no row.
 */
const SPEND = `
INSERT INTO daily (day, unit, used) SELECT ?1, ?2, ?3 WHERE ?3 <= ?4
ON CONFLICT (day, unit) DO UPDATE SET used = used + excluded.used WHERE used + excluded.used <= ?4
RETURNING used`;

/** Only that day's row, which a refund never creates or takes below 0. */
const REFUND = "UPDATE daily SET used = MAX(0, used - ?3) WHERE day = ?1 AND unit = ?2";

/** SPEND for one visitor's count (turns, or seconds under a key that includes the unit): `?4` at a time, up to `?3`. */
const SPEND_VISITOR = `
INSERT INTO daily_ip (day, ip_hash, used) SELECT ?1, ?2, ?4 WHERE ?4 <= ?3
ON CONFLICT (day, ip_hash) DO UPDATE SET used = used + ?4 WHERE used + ?4 <= ?3
RETURNING used`;

const REFUND_VISITOR = "UPDATE daily_ip SET used = MAX(0, used - ?3) WHERE day = ?1 AND ip_hash = ?2";

type Spent = { ok: true; used: number } | { ok: false };

/** Spends `n` of `day`'s `ceiling` for `unit`: the new count, or `ok: false` when it would pass the ceiling. */
export async function spend(db: D1Database, unit: string, n: number, ceiling: number, day: string): Promise<Spent> {
  const row = await db.prepare(SPEND).bind(day, unit, n, ceiling).first<{ used: number }>();
  return row ? { ok: true, used: row.used } : { ok: false };
}

/**
 * Gives `n` of `unit` back to `day`. The caller passes the day it spent from, so a refund that runs
 * after UTC midnight cannot credit the new day.
 */
export async function refund(db: D1Database, unit: string, n: number, day: string): Promise<void> {
  await db.prepare(REFUND).bind(day, unit, n).run();
}

/** `day`'s count for `unit` so far; 0 when nothing was spent. */
export async function used(db: D1Database, unit: string, day: string): Promise<number> {
  const row = await db.prepare("SELECT used FROM daily WHERE day = ?1 AND unit = ?2").bind(day, unit).first<{ used: number }>();
  return row?.used ?? 0;
}

/** Spends `n` (one model turn, by default) of the visitor's (`key`, from visitorKey) count for `day`, up to `ceiling`. */
export async function spendVisitor(db: D1Database, key: string, ceiling: number, day: string, n = 1): Promise<Spent> {
  const row = await db.prepare(SPEND_VISITOR).bind(day, key, ceiling, n).first<{ used: number }>();
  return row ? { ok: true, used: row.used } : { ok: false };
}

export async function refundVisitor(db: D1Database, key: string, day: string, n = 1): Promise<void> {
  await db.prepare(REFUND_VISITOR).bind(day, key, n).run();
}

/** The visitor's count under `key` for `day` so far; 0 when nothing was spent. */
async function usedVisitor(db: D1Database, key: string, day: string): Promise<number> {
  const row = await db.prepare("SELECT used FROM daily_ip WHERE day = ?1 AND ip_hash = ?2").bind(day, key).first<{ used: number }>();
  return row?.used ?? 0;
}

/** Deletes the counts of days that began more than DAILY_RETENTION_DAYS ago; returns how many rows went. */
export async function pruneDays(db: D1Database, now: number): Promise<number> {
  const cutoff = utcDay(now - DAILY_RETENTION_DAYS * DAY_MS);
  return (await db.prepare("DELETE FROM daily WHERE day <= ?1").bind(cutoff).run()).meta.changes;
}

/** Deletes the per-visitor counts of every day that is over (UTC); returns how many rows went. */
export async function pruneVisitors(db: D1Database, now: number): Promise<number> {
  return (await db.prepare("DELETE FROM daily_ip WHERE day < ?1").bind(utcDay(now)).run()).meta.changes;
}

/** `unit`'s daily ceiling, from its var (see wholeVar). */
export function ceiling(env: Env, unit: LedgerUnit, log: Log): number {
  return wholeVar(env, CEILING_VARS[unit], DEFAULT_CEILINGS[unit], log);
}

/** Model turns per visitor per day, from DAILY_TURNS_PER_IP (see wholeVar). */
export function turnsPerIp(env: Env, log: Log): number {
  return wholeVar(env, "DAILY_TURNS_PER_IP", DEFAULT_TURNS_PER_IP, log);
}

/** Mic seconds per visitor per day, from DAILY_VOICE_SECONDS_PER_IP (see wholeVar). */
export function voiceSecondsPerIp(env: Env, log: Log): number {
  return wholeVar(env, "DAILY_VOICE_SECONDS_PER_IP", DEFAULT_VOICE_SECONDS_PER_IP, log);
}

/**
 * A count var as a whole number, given as a string or a JSON number. Missing: `fallback`. Set to anything else: 0, which pauses what
 * it counts, and an error in the log, so a typo fails closed instead of quietly meaning the default.
 */
function wholeVar(env: Env, name: CountVar, fallback: number, log: Log): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = String(raw).trim(); // wrangler.jsonc may hold a JSON number
  if (/^\d+$/.test(value)) return Number(value);
  log("error", `${name} is not a whole number; counting it as 0 (paused) until it is fixed`);
  return 0;
}

export type TurnSpend = "ok" | RestingReason;

/**
 * Spends `turns` model turns (one, by default; a long message counts as more) today (UTC): that many
 * of the visitor's (DAILY_TURNS_PER_IP, keyed by visitorKey) and of everyone's (DAILY_TURNS). The two run concurrently, so a turn waits one D1 round trip.
 * If either is refused or fails, the other is given back, so a refused turn costs nothing.
 *
 * "ceiling": everyone's day is used (also when the visitor's is too). "visitor": only the visitor's
 * is. "outage": a spend failed, or IP_HASH_KEY is missing, and neither was refused: an unchecked
 * turn could pass a ceiling, so it fails closed.
 */
export async function spendTurn(env: Env, ip: string, log: Log, turns = 1): Promise<TurnSpend> {
  return spendTurnOn(env, ip, utcDay(Date.now()), log, turns);
}

/** spendTurn for a given `day`, so a caller that may give the spend back refunds the day it spent from. */
async function spendTurnOn(env: Env, ip: string, day: string, log: Log, turns: number): Promise<TurnSpend> {
  const key = keyFor(env, day, ip);
  const [visitor, everyone] = await Promise.all([
    outcome(
      key.then((k) => spendVisitor(env.DB, k, turnsPerIp(env, log), day, turns)),
      log,
    ),
    outcome(spend(env.DB, "turns", turns, ceiling(env, "turns", log), day), log),
  ]);
  if (visitor === "ok" && everyone === "ok") return "ok";
  await Promise.all([
    visitor === "ok" && quietly(key.then((k) => refundVisitor(env.DB, k, day, turns)), log),
    everyone === "ok" && quietly(refund(env.DB, "turns", turns, day), log),
  ]);
  if (everyone === "refused") return "ceiling";
  return visitor === "refused" ? "visitor" : "outage";
}

/**
 * The gate every turn passes: spendTurn and the outage flag, read concurrently so the flag adds no
 * round trip. A turn refused for a ceiling or a visitor cap says so, flag or not. Otherwise a set
 * flag, or a flag read that fails, is "outage", and the spend just made is given back, so a refused
 * turn costs nothing. `skipOutage` ignores the flag: the canary's conversation is how the owner
 * learns the provider is back. `turns` is what the message counts as (turnsFor), 1 by default.
 */
export async function admitTurn(env: Env, ip: string, log: Log, o: { skipOutage?: boolean; turns?: number } = {}): Promise<TurnSpend> {
  const day = utcDay(Date.now());
  const turns = o.turns ?? 1;
  const [spent, outage] = await Promise.all([
    spendTurnOn(env, ip, day, log, turns),
    o.skipOutage ? false : attempt(async () => (await readOutage(env.DB)) !== null, log),
  ]);
  if (spent !== "ok" || outage === false) return spent;
  await Promise.all([
    quietly(keyFor(env, day, ip).then((k) => refundVisitor(env.DB, k, day, turns)), log),
    quietly(refund(env.DB, "turns", turns, day), log),
  ]);
  return "outage";
}

async function keyFor(env: Env, day: string, ip: string, unit?: string): Promise<string> {
  const secret = env.IP_HASH_KEY?.trim();
  if (!secret) throw new Error("IP_HASH_KEY is not set");
  return visitorKey(secret, day, ip, unit);
}

/**
 * Takes `n` seconds of mic audio ahead of use from everyone's `voice_seconds` and from the visitor's
 * own (DAILY_VOICE_SECONDS_PER_IP, a daily_ip row keyed with the unit), concurrently. The day it came
 * from, for `releaseAudio`; null when either is refused or fails (fails closed), the other given back.
 */
export async function reserveAudio(env: Env, ip: string, n: number, log: Log): Promise<string | null> {
  const day = utcDay(Date.now());
  const key = keyFor(env, day, ip, "voice_seconds");
  const [visitor, everyone] = await Promise.all([
    outcome(
      key.then((k) => spendVisitor(env.DB, k, voiceSecondsPerIp(env, log), day, n)),
      log,
    ),
    outcome(spend(env.DB, "voice_seconds", n, ceiling(env, "voice_seconds", log), day), log),
  ]);
  if (visitor === "ok" && everyone === "ok") return day;
  await Promise.all([
    visitor === "ok" && quietly(key.then((k) => refundVisitor(env.DB, k, day, n)), log),
    everyone === "ok" && quietly(refund(env.DB, "voice_seconds", n, day), log),
  ]);
  return null;
}

/** Gives back `n` seconds of what `reserveAudio` took on `day`, to both. A failure is logged: the reservation then stands. */
export async function releaseAudio(env: Env, ip: string, n: number, day: string, log: Log): Promise<void> {
  await Promise.all([
    quietly(keyFor(env, day, ip, "voice_seconds").then((k) => refundVisitor(env.DB, k, day, n)), log),
    quietly(refund(env.DB, "voice_seconds", n, day), log),
  ]);
}

/**
 * Takes `n` of today's (UTC) `unit` ahead of use. The day it came from, for `release`; null when it
 * would pass the ceiling, and when the database fails (fails closed).
 */
export async function reserve(env: Env, unit: VoiceUnit, n: number, log: Log): Promise<string | null> {
  const day = utcDay(Date.now());
  return (await outcome(spend(env.DB, unit, n, ceiling(env, unit, log), day), log)) === "ok" ? day : null;
}

/** Gives back `n` of what `reserve` took on `day`. A failure is logged: the reservation then stands. */
export function release(env: Env, unit: VoiceUnit, n: number, day: string, log: Log): Promise<void> {
  return quietly(refund(env.DB, unit, n, day), log);
}

/**
 * Why the assistant rests for this visitor right now (UTC day), or null when they can ask. Reads
 * everyone's turns, the visitor's own and the outage flag concurrently. "ceiling" wins over
 * "visitor", and both over "outage" (the flag is set, a read failed, or IP_HASH_KEY is missing), so a
 * read that fails closed still says what it knows.
 */
export async function restingReason(env: Env, ip: string, log: Log): Promise<RestingReason | null> {
  const day = utcDay(Date.now());
  const [everyone, visitor, outage] = await Promise.all([
    attempt(async () => (await used(env.DB, "turns", day)) >= ceiling(env, "turns", log), log),
    attempt(async () => (await usedVisitor(env.DB, await keyFor(env, day, ip), day)) >= turnsPerIp(env, log), log),
    attempt(async () => (await readOutage(env.DB)) !== null, log),
  ]);
  if (everyone === true) return "ceiling";
  if (visitor === true) return "visitor";
  return everyone === "failed" || visitor === "failed" || outage !== false ? "outage" : null;
}

/** The read's answer, or "failed" (logged) when it throws. */
async function attempt(read: () => Promise<boolean>, log: Log): Promise<boolean | "failed"> {
  try {
    return await read();
  } catch (err) {
    logFailure(log, err);
    return "failed";
  }
}

/**
 * Whether `unit` has less than one reservation (a 15 s audio block, or one reply's 500 characters)
 * left today (UTC). True when the database fails.
 */
export async function voiceUnitResting(env: Env, unit: VoiceUnit, log: Log): Promise<boolean> {
  try {
    return (await used(env.DB, unit, utcDay(Date.now()))) + RESERVATION[unit] > ceiling(env, unit, log);
  } catch (err) {
    logFailure(log, err);
    return true;
  }
}

/**
 * The first of `voice_seconds` and `tts_chars` with less than one reservation left today (UTC) for
 * everyone, or null when neither. Null too when the read fails (logged), so a database failure is
 * never reported as a used-up day.
 */
export async function voiceUsedUp(env: Env, log: Log): Promise<VoiceUnit | null> {
  try {
    const day = utcDay(Date.now());
    const [seconds, chars] = await Promise.all([used(env.DB, "voice_seconds", day), used(env.DB, "tts_chars", day)]);
    if (seconds + RESERVATION.voice_seconds > ceiling(env, "voice_seconds", log)) return "voice_seconds";
    return chars + RESERVATION.tts_chars > ceiling(env, "tts_chars", log) ? "tts_chars" : null;
  } catch (err) {
    logFailure(log, err);
    return null;
  }
}

/** Whether the visitor has less than one audio block of today's (UTC) own seconds left. True when the database fails or IP_HASH_KEY is missing. */
async function visitorVoiceResting(env: Env, ip: string, log: Log): Promise<boolean> {
  try {
    const day = utcDay(Date.now());
    const spent = await usedVisitor(env.DB, await keyFor(env, day, ip, "voice_seconds"), day);
    return spent + AUDIO_BLOCK_SECONDS > voiceSecondsPerIp(env, log);
  } catch (err) {
    logFailure(log, err);
    return true;
  }
}

/**
 * Whether voice rests for a Deepgram refusal (the `voice_outage` flag: a refused key or used-up
 * credit) until the hourly check clears it. True when the read fails.
 */
export async function voiceOutage(env: Env, log: Log): Promise<boolean> {
  return (await attempt(async () => (await readOutage(env.DB, "voice_outage")) !== null, log)) !== false;
}

/**
 * Whether voice rests for this visitor: its next audio block or its next reply's speech would pass
 * a ceiling today, everyone's or the visitor's, or Deepgram refused the key or credit (voiceOutage).
 */
export async function voiceRestingToday(env: Env, ip: string, log: Log): Promise<boolean> {
  const resting = await Promise.all([
    voiceUnitResting(env, "voice_seconds", log),
    voiceUnitResting(env, "tts_chars", log),
    visitorVoiceResting(env, ip, log),
    voiceOutage(env, log),
  ]);
  return resting.some(Boolean);
}

/** "ok", "refused" (it would pass the ceiling), or "failed" (logged). */
async function outcome(spent: Promise<Spent>, log: Log): Promise<"ok" | "refused" | "failed"> {
  try {
    return (await spent).ok ? "ok" : "refused";
  } catch (err) {
    logFailure(log, err);
    return "failed";
  }
}

/** A refund whose failure is logged, never thrown: the spend then stands, which is the safe direction. */
async function quietly(refunding: Promise<void>, log: Log): Promise<void> {
  try {
    await refunding;
  } catch (err) {
    logFailure(log, err);
  }
}

function logFailure(log: Log, err: unknown): void {
  log("error", `ledger failed: ${err instanceof Error ? err.message : String(err)}`);
}
