import { AsyncLocalStorage } from "node:async_hooks";
import {
  embeddedAgentLog,
  type EmbeddedRunAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createRunPrepStageReporter, withPrepStages } from "openclaw/plugin-sdk/diagnostic-runtime";
import { createStageTimingTracker, formatStageTimings } from "openclaw/plugin-sdk/time-runtime";
import { isCodexAppServerProfilerEnabled } from "./profiler-flag.js";

/**
 * Records startup before the native turn owns inference and tool execution.
 * `runtimeLoadStartedAt` is when the harness began loading the app-server runtime for
 * this attempt: the clock starts there and that load is the first stage.
 */
export function createCodexAttemptPreparationTiming(
  params: Pick<
    EmbeddedRunAttemptParamsV2,
    "runId" | "sessionId" | "sessionKey" | "config" | "abortSignal"
  >,
  runtimeLoadStartedAt?: number,
) {
  let trackerStartedAt = runtimeLoadStartedAt;
  const tracker = createStageTimingTracker(() => {
    const at = trackerStartedAt ?? Date.now();
    trackerStartedAt = undefined;
    return at;
  });
  if (runtimeLoadStartedAt !== undefined) {
    tracker.mark("runtime-load");
  }
  const stageIdentity = {
    runId: params.runId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  };
  // The work trace gets the same contiguous stages the slow-start log prints:
  // run preparation up to the native turn, then the native turn/start request.
  // Both reporters are created inside the harness run's scope, so their spans
  // hang off the run's span rather than the command's attempt trace.
  const reportPreparationStages = createRunPrepStageReporter({
    tracker,
    ...stageIdentity,
    finalStage: "native-turn-handoff",
  });
  // Codex notifications arrive outside the run's scope; what they time still hangs off its span.
  const inRunScope = AsyncLocalStorage.snapshot();
  const profilerEnabled = isCodexAppServerProfilerEnabled(params.config);
  const totalWarnMs = profilerEnabled ? 1_000 : 10_000;
  const stageWarnMs = profilerEnabled ? 500 : 5_000;
  const log = (stage: string, outcome: "completed" | "error" | "ready") => {
    const summary = tracker.snapshot();
    const lastStage = summary.stages.at(-1);
    const slowTotal = outcome !== "completed" && summary.totalMs >= totalWarnMs;
    const slowStage = outcome !== "ready" && (lastStage?.durationMs ?? 0) >= stageWarnMs;
    if (!slowTotal && !slowStage) {
      return;
    }
    embeddedAgentLog.warn(
      `codex app-server preparation timings runId=${params.runId} sessionId=${params.sessionId} stage=${stage} outcome=${outcome} totalMs=${summary.totalMs} stages=${formatStageTimings(summary.stages)}`,
      {
        runId: params.runId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        stage,
        outcome,
        totalMs: summary.totalMs,
        stages: summary.stages,
      },
    );
  };
  return {
    /**
     * Times one checkpoint. With `steps`, work inside it (prompt hooks, MCP catalogs)
     * also reports its own measured stages, so a trace names the step the first model
     * request waited for. As in the CLI runner,
     * work that outlives preparation (an MCP re-resolution) leaves the scope with
     * `outsidePrepStages`; a step recorded after the hand-off is never reported.
     */
    async measure<T>(
      stage: string,
      run: () => Promise<T> | T,
      options: { steps?: boolean } = {},
    ): Promise<T> {
      let outcome: "completed" | "error" = "error";
      try {
        const result = await (options.steps ? withPrepStages(tracker, run) : run());
        outcome = "completed";
        return result;
      } catch (error) {
        // Every measured stage runs before `ready()` hands the turn to the native provider.
        if (
          !params.abortSignal?.aborted &&
          error instanceof Error &&
          Object.isExtensible(error) &&
          !("providerStarted" in error)
        ) {
          Object.assign(error, { providerStarted: false });
        }
        throw error;
      } finally {
        tracker.mark(stage);
        // Emit completed slow stages immediately: a later stalled stage must
        // not erase the work already spent before the native turn starts.
        log(stage, outcome);
      }
    },
    /**
     * Times one step inside the stage being measured; it reports as its own stage
     * and the enclosing stage keeps its whole duration.
     */
    measureStep<T>(stage: string, run: () => Promise<T>): Promise<T> {
      return tracker.measure(stage, run);
    },
    ready() {
      reportPreparationStages();
      log("native-turn-handoff", "ready");
    },
    /**
     * Times the run's tail once the native turn completed: finalizing its result, the
     * turn cleanup, then releasing the attempt's tools and leases. `done` reports the
     * stages, so the seconds between the last model response and the run's end show.
     */
    turnSettle() {
      const settleTracker = createStageTimingTracker();
      const done = createRunPrepStageReporter({
        tracker: settleTracker,
        ...stageIdentity,
        finalStage: "native-turn-release",
      });
      return {
        mark: (stage: "native-turn-finalize" | "native-turn-cleanup") => settleTracker.mark(stage),
        done,
      };
    },
    /** Times a compaction Codex started inside this answer; the caller names how it ended. */
    timeCompaction: () =>
      inRunScope(() =>
        createRunPrepStageReporter({ tracker: createStageTimingTracker(), ...stageIdentity }),
      ),
    /**
     * Times the native turn/start request, which runs from the model call's
     * start to the point the native runtime has accepted the turn. The first
     * request reports its own stage; a retry would only stretch it.
     */
    timeNativeTurnStart<T>(start: () => Promise<T>): () => Promise<T> {
      const turnStartTracker = createStageTimingTracker();
      const reportTurnStart = createRunPrepStageReporter({
        tracker: turnStartTracker,
        ...stageIdentity,
        finalStage: "native-turn-start",
      });
      return async () => {
        try {
          return await start();
        } finally {
          reportTurnStart();
        }
      };
    },
  };
}
