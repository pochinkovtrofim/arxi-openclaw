// A warm Owner wake restarts the golden's placeholder Gateway in place on the
// Owner's store; the registry must restore again, as a fresh process does.
import { describe, expect, it, vi } from "vitest";
import "./subagent-registry.persistence.mocks.test-support.js";
// Preserve the fixture's announcement mock before registry consumers.
// oxfmt-ignore
import { activateSubagentPersistenceRegistry, useSubagentPersistenceFixture } from "./subagent-registry.persistence-fixture.test-support.js";
import { callGateway } from "../../../gateway/call.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../../../infra/agent-events.js";
import {
  createSubagentRunRecord,
  type SubagentRunRecordOverrides,
} from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { saveSubagentRegistryToSqlite } from "./subagent-registry-state.fixture.test-support.js";
import {
  createCanonicalSubagentRunFixture,
  writeSubagentSessionEntry,
} from "./subagent-registry.persistence.test-support.js";
import * as registry from "./subagent-registry.test-helpers.js";

vi.mock("../../../gateway/call.js", () => ({
  callGateway: vi.fn(async () => ({ status: "ok", startedAt: 111, endedAt: 222 })),
}));
vi.mock("../../../infra/agent-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../infra/agent-events.js")>();
  return { ...actual, onAgentEvent: vi.fn(actual.onAgentEvent) };
});

function makeRunRecord(overrides: Partial<SubagentRunRecordOverrides>) {
  return createCanonicalSubagentRunFixture(
    createSubagentRunRecord({
      runId: "run",
      childSessionKey: "agent:main:subagent:child",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "restart-recoverable work",
      cleanup: "keep",
      createdAt: Date.now(),
      startedAt: Date.now(),
      ...overrides,
    }),
  );
}

describe("subagent registry after an in-place Gateway restart", () => {
  const fixture = useSubagentPersistenceFixture();
  const activateGatewayRuntime = () => activateSubagentPersistenceRegistry(registry, callGateway);

  it("restores and recovers what a Gateway restarted in place finds in its store", async () => {
    await fixture.allocateStateDir();
    // A golden's placeholder Gateway starts on an empty store and restores nothing.
    await registry.initSubagentRegistry();
    await activateGatewayRuntime();
    await fixture.settle();
    // The Owner's store then holds a child a dead lifecycle left running.
    const now = Date.now();
    const childSessionKey = "agent:main:subagent:warm-restart";
    const runId = "run-warm-restart";
    await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: "main",
      sessionKey: childSessionKey,
      sessionId: "sess-warm-restart",
      updatedAt: now,
      defaultSessionId: "sess-warm-restart",
    });
    const record = makeRunRecord({
      runId,
      childSessionKey,
      generation: 1,
      // Created after this process started, as a child is after a warm wake: only its
      // retired lifecycle, not the process start, marks it interrupted.
      createdAt: now,
      startedAt: now,
      execution: {
        status: "running",
        startedAt: now,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
      },
    });
    saveSubagentRegistryToSqlite(new Map([[runId, record]]));
    expect(subagentRuns.get(runId)).toBeUndefined();

    // The warm wake restarts that same Gateway in place on the Owner's store.
    rotateAgentEventLifecycleGeneration();
    await registry.initSubagentRegistry();
    await activateGatewayRuntime();
    await fixture.settle();
    await registry.testing.sweepOnceForTests();
    await fixture.settle();

    // A child left running by the retired lifecycle is settled or dispatched again, never
    // left running for a requester that waits on it (#190).
    const restored = subagentRuns.get(runId);
    expect(restored).toBeDefined();
    expect(restored?.childSessionKey).toBe(childSessionKey);
    const dispatchedAgent = vi
      .mocked(callGateway)
      .mock.calls.some(([request]) => request.method === "agent");
    expect(dispatchedAgent || restored?.execution.status !== "running").toBe(true);
  });
});
