import { getRuntimeConfig } from "../../config/config.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { restoreCliDaySummaryReplay } from "../cli-runner/day-summary-replay.js";
import {
  dropCliDayPause,
  putCliDayPause,
  readCliDayPauses,
  type CliDayPause,
} from "./cli-day-pause-store.js";
import {
  createSessionMaintenanceFollowup,
  prepareSessionMaintenanceRequest,
  startDetachedSessionMaintenance,
} from "./run.js";

const log = createSubsystemLogger("agents/cli-day-pause");

const MAX_ATTEMPTS = 3;
const STOPPED_RETRY_MS = 10 * 60_000;

/** Runs a due pause's day compaction, then drops the pause or sets its next time. */
export async function condenseCliDayPause(
  sessionKey: string,
  pause: CliDayPause,
  resolveGatewayContext: GatewayContextResolver | undefined,
): Promise<void> {
  // Not once a person's next turn has begun a pause of its own.
  const isCurrent = async (own: CliDayPause) => (await readCliDayPauses()).get(sessionKey) === own;
  if (!(await isCurrent(pause))) {
    return;
  }
  if (pause.attempts >= MAX_ATTEMPTS) {
    log.warn("cli day pause left to the next one: its summary was stopped every time");
    await dropCliDayPause(sessionKey);
    return;
  }
  const started = { ...pause, attempts: pause.attempts + 1 };
  await putCliDayPause(sessionKey, started);
  const cfg = getRuntimeConfig();
  restoreCliDaySummaryReplay({ sessionKey, turn: pause.turn, config: cfg });
  const { run, sessionId } = pause;
  const request = await prepareSessionMaintenanceRequest({
    prepared: { cfg, sessionKey, storePath: pause.storePath, timeoutMs: pause.timeoutMs },
    followupRun: createSessionMaintenanceFollowup({
      run,
      sessionEntry: { sessionId },
      cfg,
      sessionKey,
      provider: run.provider,
      model: run.model,
      auth: run,
    }),
    sessionId,
    lifecycleRevision: pause.lifecycleRevision,
    lifecycleGeneration: getAgentEventLifecycleGeneration(),
    startedAt: Date.now(),
    ...(pause.agentHarnessId ? { agentHarnessId: pause.agentHarnessId } : {}),
    cliDayMemory: true,
  });
  let notDueMs: number | undefined;
  const ended =
    request !== undefined &&
    (await startDetachedSessionMaintenance(resolveGatewayContext, request, {
      kind: "cold_cache_ahead",
      modelInputs: pause.modelInputs,
      notDue: (delayMs) => {
        notDueMs = delayMs;
      },
    }));
  if (!(await isCurrent(started))) {
    return;
  }
  if (notDueMs !== undefined) {
    await putCliDayPause(sessionKey, { ...pause, attempts: 0, dueAtMs: Date.now() + notDueMs });
  } else if (ended) {
    await dropCliDayPause(sessionKey);
  } else {
    await putCliDayPause(sessionKey, { ...started, dueAtMs: Date.now() + STOPPED_RETRY_MS });
  }
}
