import { describe, expect, it } from "vitest";
import { demoMode, missingConfig, servedMode, voiceConfigured } from "./config";
import type { Env } from "./env";

const env = (over: Partial<Env> = {}) => over as Env;

describe("demoMode", () => {
  it("is on only when ASSISTANT_DEMO is exactly 1", () => {
    expect(demoMode(env({ ASSISTANT_DEMO: "1" }))).toBe(true);
    for (const v of [undefined, "", "0", "true", " 1"]) expect(demoMode(env({ ASSISTANT_DEMO: v }))).toBe(false);
  });
});

describe("missingConfig", () => {
  const full = { ASSISTANT_MODE: "voice", TURNSTILE_SECRET: "t", IP_HASH_KEY: "k", MINIMAX_API_KEY: "m", DEEPGRAM_API_KEY: "d", ALERT_TO: "a@example.test" } as const;

  it("lists required, voice and optional names apart, never values", () => {
    expect(missingConfig(env({ ASSISTANT_MODE: "voice" }))).toEqual({
      required: ["TURNSTILE_SECRET", "IP_HASH_KEY", "MINIMAX_API_KEY"],
      voice: ["DEEPGRAM_API_KEY"],
      optional: ["ALERT_TO"],
    });
    expect(missingConfig(env(full))).toEqual({ required: [], voice: [], optional: [] });
  });

  it("counts a blank value as missing", () => {
    expect(missingConfig(env({ ...full, IP_HASH_KEY: "  ", DEEPGRAM_API_KEY: " ", ALERT_TO: "" }))).toEqual({
      required: ["IP_HASH_KEY"],
      voice: ["DEEPGRAM_API_KEY"],
      optional: ["ALERT_TO"],
    });
  });

  it("does not require MINIMAX_API_KEY in demo mode", () => {
    expect(missingConfig(env({ ...full, MINIMAX_API_KEY: undefined, ASSISTANT_DEMO: "1" })).required).toEqual([]);
  });

  it("does not ask for DEEPGRAM_API_KEY unless voice is on, and never counts it as required", () => {
    for (const mode of ["text", "off"] as const) {
      expect(missingConfig(env({ ...full, ASSISTANT_MODE: mode, DEEPGRAM_API_KEY: undefined })).voice).toEqual([]);
    }
    expect(missingConfig(env({ ...full, DEEPGRAM_API_KEY: undefined })).required).toEqual([]);
  });
});

describe("servedMode", () => {
  it("is ASSISTANT_MODE when voice is configured", () => {
    for (const mode of ["voice", "text", "off"] as const) {
      expect(servedMode(env({ ASSISTANT_MODE: mode, DEEPGRAM_API_KEY: "d" }))).toBe(mode);
    }
  });

  it("serves text instead of voice without DEEPGRAM_API_KEY, so text keeps working", () => {
    expect(voiceConfigured(env({ DEEPGRAM_API_KEY: "  " }))).toBe(false);
    expect(servedMode(env({ ASSISTANT_MODE: "voice" }))).toBe("text");
    expect(servedMode(env({ ASSISTANT_MODE: "off" }))).toBe("off");
  });
});
