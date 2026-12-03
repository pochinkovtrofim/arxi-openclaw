import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetGeneratedMediaTaskActivityForTests } from "../../media-generation-activity.test-support.js";
import {
  textAssistant,
  expectComplete,
  emptyAssistant,
  resolveTerminal,
  resolveTerminalText,
} from "./terminal-resolution.test-support.js";

vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

describe("terminal auth resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGeneratedMediaTaskActivityForTests();
  });

  it("reports the successful profile privately for command maintenance", async () => {
    const authProfileId = "openai:selected";
    const text = "The turn completed.";
    const onSuccessfulAuthProfile = vi.fn();
    const resolved = await resolveTerminal({
      assistant: textAssistant(text),
      attemptOverrides: { assistantTexts: [text] },
      payloadsWithToolMedia: [{ text }],
      authProfileId,
      runParams: { authProfileStateMode: "read-only", onSuccessfulAuthProfile },
    });

    expectComplete(resolved);
    expect(onSuccessfulAuthProfile).toHaveBeenCalledExactlyOnceWith(authProfileId);
    expect(resolved.result.meta.agentMeta).not.toHaveProperty("authProfileId");
  });

  it.each([
    ["auth", "Couldn't sign in to openai. Your saved login looks expired or no longer works."],
    ["auth_permanent", "openai isn't accepting your saved login."],
  ] as const)("surfaces provider recovery guidance for %s", async (reason, expected) => {
    const text = await resolveTerminalText({
      assistantProfileFailureReason: reason,
      retryState: { emptyResponseAttempts: 1 },
    });
    expect(text).toContain(expected);
    expect(text).toContain("openclaw configure");
  });

  it("does not replace timeout suppression with auth guidance", async () => {
    await expect(
      resolveTerminalText({
        assistant: emptyAssistant({ stopReason: "aborted" }),
        attemptOverrides: {
          terminal: { kind: "timeout", phase: "prompt", source: "external" },
          currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
        },
        assistantProfileFailureReason: "auth",
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps the side-effect warning ahead of auth guidance", async () => {
    const text = await resolveTerminalText({
      assistant: emptyAssistant({ stopReason: "error" }),
      attemptOverrides: {
        replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
        currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      },
      assistantProfileFailureReason: "auth",
      replayState: { hadPotentialSideEffects: true, replayInvalid: true },
    });
    expect(text).toContain("some tool actions may have already been executed");
    expect(text).not.toContain("Couldn't sign in");
  });

  it.each([
    {
      name: "subscription limit, private",
      code: "subscription_limit",
      status: 429,
      safe: false,
      sessionKey: "agent:main:external:x",
      silent: true,
    },
    {
      name: "subscription limit, group",
      code: "subscription_limit",
      status: 429,
      safe: false,
      sessionKey: "agent:main:arxi:group:g:topic:1",
      silent: false,
    },
    {
      name: "rate limit, nothing done",
      code: undefined,
      status: 429,
      safe: true,
      sessionKey: "agent:main:external:x",
      silent: true,
    },
    {
      name: "rate limit, side effects",
      code: undefined,
      status: 429,
      safe: false,
      sessionKey: "agent:main:external:x",
      silent: false,
    },
    {
      name: "overload, nothing done",
      code: undefined,
      status: 503,
      safe: true,
      sessionKey: "agent:main:external:x",
      silent: false,
    },
  ])("answers a provider refusal only where the host does: $name", async (testCase) => {
    const resetAtMs = 1_770_000_000_000;
    const replay = { hadPotentialSideEffects: !testCase.safe, replaySafe: testCase.safe };
    const resolved = await resolveTerminal({
      assistant: emptyAssistant({ stopReason: "error" }),
      attemptOverrides: {
        terminal: {
          kind: "failed",
          source: "prompt",
          error: Object.assign(new Error("Provider refused the request."), {
            status: testCase.status,
            ...(testCase.code ? { code: testCase.code, resetAtMs } : {}),
          }),
        },
        replayMetadata: replay,
        currentAttemptReplayMetadata: replay,
      },
      replayState: { hadPotentialSideEffects: !testCase.safe, replayInvalid: !testCase.safe },
      runParams: { sessionKey: testCase.sessionKey },
    });
    expectComplete(resolved);
    const { error, suppressErrorNotice } = resolved.result.meta;
    expect(error).toMatchObject({
      httpStatus: testCase.status,
      ...(testCase.code ? { code: testCase.code, resetAtMs } : {}),
    });
    expect(error?.replaySafe === true).toBe(testCase.safe);
    expect(suppressErrorNotice === true).toBe(testCase.silent);
    const texts = (resolved.result.payloads ?? []).map((payload) => payload.text ?? "");
    // Only a plain provider failure after tools ran keeps the verify warning.
    expect(texts.join("").includes("verify before retrying")).toBe(
      !testCase.code && !testCase.safe && !testCase.silent,
    );
    expect(texts.some((text) => text.trim())).toBe(!testCase.silent);
  });

  it("still reports an incomplete turn when auth failure bookkeeping rejects", async () => {
    const maybeMarkAuthProfileFailure = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error("injected auth store write failure"));
    const resolved = await resolveTerminal({
      assistant: emptyAssistant({ stopReason: "length" }),
      attemptOverrides: {
        currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      },
      authProfileId: "openai:default",
      assistantProfileFailureReason: "unknown",
      maybeMarkAuthProfileFailure,
    });

    expectComplete(resolved);
    expect(resolved.result.payloads?.[0]).toMatchObject({ isError: true });
    expect(resolved.result.meta.error?.kind).toBe("incomplete_turn");
    expect(resolved.result.meta.livenessState).toBe("abandoned");
    expect(maybeMarkAuthProfileFailure).toHaveBeenCalledWith({
      profileId: "openai:default",
      reason: "unknown",
      modelId: "gpt-5.6-luna",
    });
  });
});
