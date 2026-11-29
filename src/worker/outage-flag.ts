/**
 * The rows of `flags` this module owns (migrations/0007_flags.sql). `outage` rests the whole
 * assistant: the model provider will keep failing until someone acts. `voice_outage` rests only
 * voice: Deepgram refused the key or said the credit is used up (`stt_auth`, `stt_quota`), and text
 * carries on. Each is cleared by the hourly check once its provider answers again (watch.ts).
 */
export type FlagName = "outage" | "voice_outage";

/** The flag, or null when it is not set. Throws when the database fails. */
export async function readOutage(
  db: D1Database,
  name: FlagName = "outage",
): Promise<{ reason: string; setAt: number; alerted: boolean } | null> {
  const row = await db
    .prepare("SELECT reason, set_at, alerted_at FROM flags WHERE name = ?1")
    .bind(name)
    .first<{ reason: string; set_at: number; alerted_at: number | null }>();
  return row ? { reason: row.reason, setAt: row.set_at, alerted: row.alerted_at !== null } : null;
}

/** Records that the owner's email for this outage went out. */
export async function markOutageAlerted(db: D1Database, now: number, name: FlagName = "outage"): Promise<void> {
  await db.prepare("UPDATE flags SET alerted_at = ?2 WHERE name = ?1").bind(name, now).run();
}

/** Sets it; true when it was not already set (the first reason is kept). */
export async function setOutage(db: D1Database, reason: string, now: number, name: FlagName = "outage"): Promise<boolean> {
  const result = await db
    .prepare("INSERT INTO flags (name, reason, set_at) VALUES (?1, ?2, ?3) ON CONFLICT (name) DO NOTHING")
    .bind(name, reason, now)
    .run();
  return result.meta.changes > 0;
}

/** Clears it; true when it was set. */
export async function clearOutage(db: D1Database, name: FlagName = "outage"): Promise<boolean> {
  const result = await db.prepare("DELETE FROM flags WHERE name = ?1").bind(name).run();
  return result.meta.changes > 0;
}
