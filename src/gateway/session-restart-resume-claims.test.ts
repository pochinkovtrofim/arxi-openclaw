import { describe, expect, it, vi } from "vitest";
import type { SessionEventOutcome } from "../auto-reply/reply/session-event-contract.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createAgentAdmissionController } from "./agent-turn/agent-admission-controller.js";
import { createAgentDedupeLifecycle } from "./agent-turn/agent-dedupe-lifecycle.js";
import { createAgentTurnIo } from "./agent-turn/io.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import {
  awaitRestartResumeAnswered,
  recordRestartResumeClaim,
} from "./session-restart-resume-claims.js";

const SESSION_KEY = "agent:main:main";

function completedOutcome(overrides: Partial<SessionEventOutcome> = {}): SessionEventOutcome {
  return {
    status: "completed",
    executionStarted: true,
    delivered: true,
    ...overrides,
  };
}

describe("session restart-resume redelivery claims", () => {
  it("waits for an in-flight resumed run and deduplicates the redelivered turn on success", async () => {
    const context = createDirectChatContext({ getRuntimeConfig: () => ({}) });
    const respond = vi.fn();
    const deferred = createDeferredCore<SessionEventOutcome>();
    recordRestartResumeClaim(context, SESSION_KEY, "external:turn-1", deferred.promise);

    const common = {
      runId: "external:turn-1",
      agentDedupeKeys: ["external:turn-1"],
      context,
      io: createAgentTurnIo(respond),
    };
    const controller = createAgentAdmissionController({
      ...common,
      dedupeLifecycle: createAgentDedupeLifecycle({
        ...common,
        cfg: {},
        request: { message: "continue", idempotencyKey: common.runId },
        suppressVisibleSessionEffects: false,
      }),
      getRequestedSessionKey: () => SESSION_KEY,
      getResolvedSessionKey: () => SESSION_KEY,
      getResolvedSessionId: () => "session-1",
      getSessionEntry: () => ({ sessionId: "session-1", updatedAt: 1 }),
      setSessionEntry: vi.fn(),
      getResolvedSessionAgentId: () => "main",
      getAgentId: () => "main",
      getSessionPersisted: () => true,
      getSupersededSessionId: () => undefined,
      setAdmittedSessionId: vi.fn(),
    });

    let settled = false;
    const acquiring = controller.acquire("scope-1").then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    deferred.resolve(completedOutcome());
    await acquiring;

    expect(controller.hasOutcome()).toBe(true);
    expect(controller.getAdmission()).toBeUndefined();
    expect(controller.respondToOutcome()).toBe(true);
    expect(respond).toHaveBeenCalledWith(
      true,
      { runId: "external:turn-1", status: "ok" },
      undefined,
      expect.objectContaining({ cached: true, runId: "external:turn-1" }),
    );
  });

  it("allows redelivery to proceed when restart recovery fails without delivering", async () => {
    const context = createDirectChatContext({ getRuntimeConfig: () => ({}) });
    recordRestartResumeClaim(
      context,
      SESSION_KEY,
      "external:turn-failed",
      Promise.resolve({
        status: "failed",
        executionStarted: true,
        delivered: false,
        error: "provider error",
      }),
    );

    await expect(
      awaitRestartResumeAnswered(context, SESSION_KEY, "external:turn-failed"),
    ).resolves.toBe(false);
    // Subsequent checks also return false because the failed claim was evicted.
    await expect(
      awaitRestartResumeAnswered(context, SESSION_KEY, "external:turn-failed"),
    ).resolves.toBe(false);
  });

  it("does not block a different runId on the same session", async () => {
    const context = createDirectChatContext({ getRuntimeConfig: () => ({}) });
    const neverSettled = createDeferredCore<SessionEventOutcome>();
    recordRestartResumeClaim(context, SESSION_KEY, "external:turn-old", neverSettled.promise);

    await expect(
      awaitRestartResumeAnswered(context, SESSION_KEY, "external:turn-new"),
    ).resolves.toBe(false);
  });
});
