import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { fakeClock, startExecution, admission, takes, events, prewarm } = vi.hoisted(() => {
  const clock = { tick: (_ms: number) => {} };
  const order: string[] = [];
  return {
    events: order,
    // Never settles: the turn must not wait for the native catalog to start.
    prewarm: vi.fn((_config: unknown) => {
      order.push("prewarm");
      return new Promise<void>(() => {});
    }),
    fakeClock: clock,
    startExecution: vi.fn(async (_params: unknown) => {}),
    admission: { outcome: false },
    /** Each mocked step takes a distinct, known time on the fake clock. */
    takes: <T>(ms: number, value: T) => {
      return async () => {
        clock.tick(ms);
        return value;
      };
    },
  };
});

vi.mock("./agent-dedupe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-dedupe.js")>()),
  replayAgentTurnIfCached: () => false,
}));
vi.mock("./agent-steer.js", () => ({ replaySteeredAgentTurn: () => false }));
vi.mock("./agent-dedupe-lifecycle.js", () => ({
  createAgentDedupeLifecycle: () => ({
    reserve: vi.fn(),
    bindSessionTarget: vi.fn(),
    clearUnaccepted: vi.fn(),
    assertReservationCurrent: vi.fn(),
    markAccepted: vi.fn(),
    ownedReservationKeys: vi.fn(),
    handlePreparationFailure: () => (error: unknown) => {
      throw error;
    },
  }),
}));
vi.mock("./agent-request-routing.js", () => ({
  prepareAgentRequestRouting: takes(10, {
    requestedSessionKey: "agent:main:main",
    agentId: "main",
  }),
}));
vi.mock("../../config/sessions/session-actor-storage-acquisition.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../config/sessions/session-actor-storage-acquisition.js")
  >()),
  acquireSessionActorStorage: takes(20, { actor: { release: async () => {} } }),
}));
vi.mock("../../config/sessions/session-actor-storage-binding.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../config/sessions/session-actor-storage-binding.js")
  >()),
  runWithSessionActorStorage: (_storage: unknown, run: () => Promise<void>) => run(),
}));
vi.mock("./agent-content-phase.js", () => ({
  prepareAgentContentPhase: async () => {
    // Voice transcription runs here and sizes its threads by the idle vCPUs.
    expect(events).toEqual([]);
    events.push("content");
    fakeClock.tick(30);
    return {
      agentId: "main",
      requestedSessionKey: "agent:main:main",
      offloadedRefs: [],
      message: "",
      effectiveTranscriptInputText: "",
    };
  },
}));
vi.mock("../server-methods/agent-reset-phase.js", () => ({
  runAgentResetPhase: takes(5, {
    requestedSessionKey: "agent:main:main",
    effectiveTranscriptInputText: "",
    message: "",
  }),
}));
vi.mock("../server-methods/agent-session-prepare.js", () => ({
  prepareAgentSession: takes(40, {
    cfg: {},
    canonicalKey: "agent:main:main",
    canonicalSessionAgentId: "main",
    sessionId: "s1",
    freshChild: true,
  }),
}));
vi.mock("../server-methods/agent-session-patch.js", () => ({ buildAgentSessionPatch: vi.fn() }));
vi.mock("../operator-role-policy.js", () => ({ authorizeGatewaySessionCreation: () => undefined }));
vi.mock("../session-sharing.js", () => ({
  authorizeResolvedSessionMutationAsync: async () => undefined,
}));
vi.mock("../skill-library-session.js", () => ({
  prepareSkillLibrarySessionCreation: async () => undefined,
}));
vi.mock("../session-creation-provenance.js", () => ({
  resolveAgentRunSessionCreation: () => undefined,
}));
vi.mock("../server-methods/agent-cron-continuation.js", () => ({
  createCronContinuationController: () => ({
    releaseWithRecovery: async () => {},
    setClaim: vi.fn(),
  }),
}));
vi.mock("./agent-admission-controller.js", () => ({
  createAgentAdmissionController: () => ({
    release: vi.fn(),
    assertAllowed: vi.fn(),
    acquire: takes(50, undefined),
    respondToOutcome: () => admission.outcome,
    hasOutcome: () => false,
    // An abort already registered: the turn reuses it, so this trace keeps
    // only the steps under test.
    getAdmittedRunAbort: () => ({}),
    setAdmittedRunAbort: vi.fn(),
  }),
}));
vi.mock("./agent-session-persist.js", () => ({
  persistAgentSessionPhase: async (params: { onStep?: (step: string) => void }) => {
    fakeClock.tick(40);
    params.onStep?.("session_store_commit");
    fakeClock.tick(20);
    return { resolvedSessionId: "s1" };
  },
}));
vi.mock("./agent-delivery-phase.js", () => ({
  resolveAgentDeliveryPhase: takes(70, { activeSessionAgentId: "main" }),
}));
vi.mock("./agent-run-admission-phase.js", () => ({
  prepareAgentRunDispatch: takes(80, { userTurn: {} }),
}));
vi.mock("./agent-run-execution-phase.js", () => ({ startAgentRunExecution: startExecution }));
vi.mock("../../agents/main-session-recovery/main-session-recovery-store.js", () => ({
  releaseMainSessionRecoveryOwner: async () => undefined,
}));
vi.mock("../../agents/main-session-recovery/main-session-recovery-owner-release.js", () => ({
  scheduleMainSessionRecoveryPendingTarget: vi.fn(),
}));

vi.mock("../../agents/prepared-model-catalog.js", () => ({
  prewarmDefaultNativeModelCatalog: prewarm,
}));

import { createAgentTurnService } from "./agent-turn-service.js";

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000, toFake: ["Date"] });
  fakeClock.tick = (ms) => vi.advanceTimersByTime(ms);
  admission.outcome = false;
  startExecution.mockClear();
  prewarm.mockClear();
  events.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

const turnConfig = { agents: {} };

function start() {
  const service = createAgentTurnService({
    context: {
      trackExecution: (run: () => Promise<void>) => run(),
      logGateway: { warn: vi.fn() },
    },
    isWebchatConnect: () => false,
  } as never);
  return service.startTurn({
    preflight: {
      request: {},
      cfg: turnConfig,
      runId: "run-1",
      normalizedSpawned: {},
      agentDedupeKeys: [],
    },
    principal: null,
    io: { emitAcceptance: vi.fn() },
    rpcReceivedAt: 1_000,
    receiptSteps: [{ step: "frame_admission", at: 1_000 }],
  } as never);
}

it("hands the moment each Gateway step finished to the run, in order", async () => {
  await start();
  await vi.waitFor(() => expect(startExecution).toHaveBeenCalledOnce());
  const params = startExecution.mock.calls[0]?.[0] as {
    rpcReceivedAt: number;
    rpcCheckpoints: Array<{ stage: string; at: number }>;
  };
  expect(params.rpcReceivedAt).toBe(1_000);
  // The handler's own work closes when the turn starts.
  expect(params.rpcCheckpoints[0]?.stage).toBe("gateway_preflight");
  expect(params.rpcCheckpoints[0]?.at).toBeGreaterThanOrEqual(1_000);
  expect(params.rpcCheckpoints[0]?.at).toBeLessThanOrEqual(1_010);
  expect(params.rpcCheckpoints.slice(1).map(({ stage, at }) => [stage, at])).toEqual([
    ["gateway_routing", 1_010],
    ["gateway_storage", 1_030],
    ["gateway_content", 1_060],
    // The reset phase (5) and session preparation (40) both end before this one.
    ["gateway_session", 1_105],
    ["gateway_admission", 1_155],
    ["gateway_session_write", 1_215],
    ["gateway_delivery", 1_285],
    ["gateway_dispatch", 1_365],
  ]);
});

it("carries the session write's step moments with its checkpoint, and no other", async () => {
  await start();
  await vi.waitFor(() => expect(startExecution).toHaveBeenCalledOnce());
  const params = startExecution.mock.calls[0]?.[0] as {
    rpcCheckpoints: Array<{
      stage: string;
      at: number;
      steps?: Array<{ step: string; at: number }>;
    }>;
  };
  const prompted = params.rpcCheckpoints[0]?.at;
  expect(
    params.rpcCheckpoints.filter((checkpoint) => checkpoint.steps).map((c) => [c.stage, c.steps]),
  ).toEqual([
    // The frame's steps before the handler, then the request preflight up to the turn.
    [
      "gateway_preflight",
      [
        { step: "frame_admission", at: 1_000 },
        { step: "request_preflight", at: prompted },
      ],
    ],
    [
      "gateway_session_write",
      [
        { step: "skill_library_selection", at: 1_155 },
        { step: "session_store_commit", at: 1_195 },
      ],
    ],
  ]);
});

it("starts the native model catalog after the content phase and runs without waiting for it", async () => {
  await start();
  // The prewarm never settles here, yet the run starts: model selection joins it later.
  await vi.waitFor(() => expect(startExecution).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(prewarm).toHaveBeenCalledWith(turnConfig));
  expect(events).toEqual(["content", "prewarm"]);
});
