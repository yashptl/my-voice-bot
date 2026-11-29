import { describe, expect, it } from "vitest";
import { LlmError, type LlmErrorKind } from "../ports/llm";
import { SttError, type SttErrorKind } from "../ports/stt";
import { OUTAGE_ERRORS, sttFailure, turnFailure, VOICE_OUTAGE_ERRORS } from "./turn-failure";

describe("turnFailure", () => {
  it.each([
    ["total", "llm_timeout_total"],
    ["idle", "llm_timeout_idle"],
  ] as const)("a %s deadline is a timeout", (deadline, record) => {
    const f = turnFailure(new LlmError("timeout", "too slow", { deadline }));
    expect(f).toMatchObject({ record, code: "timeout" });
    expect(f.reason).toBeUndefined();
  });

  it.each([
    ["auth", "llm_auth"],
    ["quota", "llm_quota"],
  ] as const)("%s will not fix itself, so the assistant rests for an outage", (kind, record) => {
    expect(turnFailure(new LlmError(kind, "no"))).toMatchObject({
      record,
      code: "resting",
      reason: "outage",
      message: "The assistant is resting for now. Messages is the best way to reach Yash.",
    });
  });

  it.each<LlmErrorKind>(["rate_limit", "overloaded", "bad_request", "empty", "network", "unknown"])(
    "%s is an ordinary provider failure",
    (kind) => {
      const f = turnFailure(new LlmError(kind, "no"));
      expect(f).toMatchObject({
        record: `llm_${kind}`,
        code: "provider",
        message: "The assistant could not finish that answer. Please try again.",
      });
      expect(f.reason).toBeUndefined();
    },
  );

  it("a timeout without a deadline is still a timeout", () => {
    expect(turnFailure(new LlmError("timeout", "x"))).toMatchObject({ record: "llm_timeout", code: "timeout" });
  });

  it("anything that is not an LlmError is llm_failed", () => {
    expect(turnFailure(new Error("boom"))).toMatchObject({ record: "llm_failed", code: "provider" });
  });

  it("the log line holds kind, status and provider code, never the provider's text", () => {
    const line = turnFailure(new LlmError("quota", "secret provider text", { status: 429, code: 2056 })).logLine;
    expect(line).toContain("quota");
    expect(line).toContain("429");
    expect(line).toContain("2056");
    expect(line).not.toContain("secret provider text");
  });

  it("OUTAGE_ERRORS names the records that rest the assistant", () => {
    expect([...OUTAGE_ERRORS].sort()).toEqual(["llm_auth", "llm_quota"]);
  });
});

describe("sttFailure", () => {
  it.each([
    ["auth", "stt_auth"],
    ["quota", "stt_quota"],
  ] as const)("Deepgram's %s refusal will not fix itself, so it rests voice", (kind, failure) => {
    expect(sttFailure(new SttError(kind, "no"))).toBe(failure);
    expect(VOICE_OUTAGE_ERRORS.has(failure)).toBe(true);
  });

  it.each<SttErrorKind>(["rate_limit", "unavailable", "bad_request", "network"])("%s is an ordinary speech failure", (kind) => {
    expect(sttFailure(new SttError(kind, "no"))).toBe("stt_failed");
  });

  it("anything that is not an SttError is stt_failed", () => {
    expect(sttFailure(new Error("boom"))).toBe("stt_failed");
  });

  it("VOICE_OUTAGE_ERRORS names the speech failures that rest voice, apart from the model's", () => {
    expect([...VOICE_OUTAGE_ERRORS].sort()).toEqual(["stt_auth", "stt_quota"]);
    expect([...VOICE_OUTAGE_ERRORS].some((e) => OUTAGE_ERRORS.has(e))).toBe(false);
  });
});
