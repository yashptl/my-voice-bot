/**
 * STT probe: one live Deepgram Flux session through the production adapter (`createFluxStt`, so the
 * same URL, query and `mip_opt_out=true` the Worker sends), fed a recorded test question in real
 * time, 80 ms frames of 16 kHz linear16. Prints the frame types Flux sent, the final transcript and
 * timings, then waits without sending audio to see whether and when Deepgram closes an idle session.
 *
 *   npm run probe:stt -- [--file playground/fixtures/q1.wav] [--idle 20]
 *
 * `--idle 0` skips the idle wait. Without DEEPGRAM_API_KEY (in .dev.vars or the environment) it prints
 * a note and exits 0. It never prints the key. Exit 1 when no EndOfTurn arrived.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { connectNode } from "../src/adapters/connect";
import { FLUX_MODEL, createFluxStt } from "../src/adapters/flux-stt";
import type { SttEvent } from "../src/ports/stt";
import type { Connect } from "../src/ports/websocket";
import { MIC_FORMAT, MIC_FRAME_BYTES } from "../src/protocol/audio";
import { loadDevVars } from "./lib/env";
import { wavToPcm } from "./lib/wav";

const FRAME_MS = 80;
/** Silence after the speech, so Flux can hear the turn end (its eot_timeout_ms is 5 s at most). */
const TRAILING_SILENCE_MS = 6000;
const END_OF_TURN_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Seen = { ms: number; what: string };
type Close = { ms: number; code: number | undefined; reason: string };

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      file: { type: "string", default: resolve(import.meta.dirname, "../playground/fixtures/q1.wav") },
      idle: { type: "string", default: "20" },
    },
  });
  const apiKey = loadDevVars().DEEPGRAM_API_KEY;
  if (!apiKey) {
    console.log("DEEPGRAM_API_KEY not set; skipped");
    return 0;
  }
  const idleS = Number(values.idle);
  if (!Number.isFinite(idleS) || idleS < 0) throw new Error("--idle must be a number of seconds, 0 or more");

  const { pcm, format } = wavToPcm(new Uint8Array(readFileSync(values.file)));
  if (format.sampleRate !== MIC_FORMAT.sampleRate || format.channels !== 1) {
    throw new Error(`${values.file} is ${format.sampleRate} Hz, ${format.channels} ch; Flux gets ${MIC_FORMAT.sampleRate} Hz mono`);
  }

  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  const seen: Seen[] = [];
  /** How the socket closed; set from its close event. */
  const socketState: { closed: Close | null } = { closed: null };

  // A tap on the socket: what Flux sent (type and event names only) and how it closed.
  const tapped: Connect = async (url, headers) => {
    const socket = await connectNode(url, headers);
    seen.push({ ms: ms(), what: "connected (upgrade accepted)" });
    socket.addEventListener("message", (e: { data?: unknown }) => {
      if (typeof e.data !== "string") return void seen.push({ ms: ms(), what: "binary frame" });
      try {
        const f = JSON.parse(e.data) as { type?: string; event?: string; code?: string; description?: string; trigger?: string };
        const detail = f.event ? `:${f.event}${f.trigger ? ` (trigger ${f.trigger})` : ""}` : f.code ? ` ${f.code}: ${f.description ?? ""}` : "";
        seen.push({ ms: ms(), what: `${f.type ?? "?"}${detail}` });
      } catch {
        seen.push({ ms: ms(), what: "non-JSON text" });
      }
    });
    socket.addEventListener("close", (e: { code?: number; reason?: unknown }) => {
      socketState.closed = { ms: ms(), code: e.code, reason: String(e.reason ?? "") };
    });
    return socket;
  };

  const events: SttEvent[] = [];
  const errors: string[] = [];
  const stt = createFluxStt({ apiKey, connect: tapped });
  const session = await stt.open({
    keyterms: ["Yash"],
    onEvent: (e) => events.push(e),
    onError: (e) => errors.push(e.message),
    onClose: () => {},
  });
  const connectMs = ms();
  if (errors.length > 0) {
    console.log(`Flux did not open after ${connectMs} ms: ${errors.join("; ")}`);
    return 1;
  }

  // The speech, then silence, both in real time.
  const frames = Math.ceil(pcm.byteLength / MIC_FRAME_BYTES);
  for (let i = 0; i < frames; i++) {
    const frame = new Uint8Array(MIC_FRAME_BYTES);
    frame.set(pcm.subarray(i * MIC_FRAME_BYTES, (i + 1) * MIC_FRAME_BYTES));
    session.send(frame.buffer);
    await sleep(FRAME_MS);
  }
  const speechEndMs = ms(); // the recording's last frame
  for (let sent = 0; sent < TRAILING_SILENCE_MS && !events.some((e) => e.type === "end"); sent += FRAME_MS) {
    session.send(new ArrayBuffer(MIC_FRAME_BYTES));
    await sleep(FRAME_MS);
  }
  const lastAudioMs = ms();
  for (let waited = 0; waited < END_OF_TURN_WAIT_MS && !events.some((e) => e.type === "end"); waited += 100) await sleep(100);
  const end = events.find((e) => e.type === "end");

  // Idle: no audio at all, to see whether Deepgram closes the session and when.
  if (idleS > 0) {
    for (let waited = 0; waited < idleS * 1000 && !socketState.closed; waited += 100) await sleep(100);
  }
  const idleClose = socketState.closed;
  session.close();
  await sleep(500);

  // Consecutive repeats (Update every ~0.25 s) are counted, not listed.
  const runs: { what: string; count: number; firstMs: number }[] = [];
  for (const s of seen) {
    const last = runs.at(-1);
    if (last?.what === s.what) last.count++;
    else runs.push({ what: s.what, count: 1, firstMs: s.ms });
  }
  const audioS = (pcm.byteLength / (MIC_FORMAT.sampleRate * 2)).toFixed(1);
  console.log(`STT probe: ${FLUX_MODEL}, ${values.file.replace(`${process.cwd()}/`, "")} (${audioS} s of speech), mip_opt_out=true`);
  console.log(`connect: ${connectMs} ms`);
  console.log("frames from Flux, in order (count, first seen):");
  for (const r of runs) console.log(`  ${r.what}${r.count > 1 ? ` x${r.count}` : ""}  @${r.firstMs} ms`);
  if (errors.length > 0) console.log(`adapter errors: ${errors.join("; ")}`);
  console.log(`SttEvent types: ${[...new Set(events.map((e) => e.type))].join(", ") || "none"}`);
  console.log(`final transcript: ${end ? JSON.stringify(end.transcript) : "none (no EndOfTurn)"}`);
  if (end) {
    const endMs = seen.find((s) => s.what.startsWith("TurnInfo:EndOfTurn"))?.ms ?? 0;
    console.log(`EndOfTurn ${endMs - speechEndMs} ms after the recording's last frame`);
  }
  if (idleS > 0) {
    console.log(
      idleClose
        ? `idle: Deepgram closed the session ${((idleClose.ms - lastAudioMs) / 1000).toFixed(1)} s after the last audio (code ${idleClose.code ?? "?"}${idleClose.reason ? `, reason ${JSON.stringify(idleClose.reason)}` : ""})`
        : `idle: still open ${idleS} s after the last audio; closed with CloseStream`,
    );
  }
  return end ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`stt probe failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
