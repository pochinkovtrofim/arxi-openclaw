import { isDeepStrictEqual } from "node:util";
import { ToolInputError } from "../agents/tool-input-error.js";
import { isAutomationChecks, parseAutomationResult } from "../cron/automation-result.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { consumeCronNextCheckProposal as consumeCronNextCheckProposalWithTrigger } from "./agent-run-cron-proposals.js";
import {
  getAgentRunContext,
  getAgentRunContextOwnership,
  hasAgentRunContextExecutionOwner,
  getAgentRunLifecycleGeneration,
  listAgentRunsForSession,
  validateAgentRunDelegatedAuthority,
} from "./agent-run-registry.js";
import type { AgentRunContext, AutomationResult } from "./agent-run-registry.types.js";

export const CRON_RUN_ENDED_ERROR = "cron run has ended; inspect the result in its run record";

export function readAutomationCreationPlans(
  runId: string | undefined,
): NonNullable<AgentRunContext["automationCreationPlans"]> | undefined {
  const context = runId ? getAgentRunContext(runId) : undefined;
  if (!context) {
    return undefined;
  }
  context.automationCreationPlans ??= { pending: new Map() };
  return context.automationCreationPlans;
}

export function isEndedCronRun(sessionKey: string): boolean {
  return (
    isCronRunSessionKey(sessionKey) &&
    !listAgentRunsForSession({ sessionKey, anySessionId: true }).some(
      (run) =>
        getAgentRunContext(run.runId)?.cronRunsByJobId?.size &&
        hasAgentRunContextExecutionOwner(run.runId),
    )
  );
}

export function cronRunAcceptance(
  sessionKey: string,
  producer: (() => void) | undefined,
): (() => void) | undefined {
  const assertAccepted = () => {
    producer?.();
    if (isEndedCronRun(sessionKey)) {
      throw new Error(CRON_RUN_ENDED_ERROR);
    }
  };
  assertAccepted();
  return assertAccepted;
}

export function readAutomationDisplayState(
  runId: string | undefined,
): "ordinary" | "checking" | "quiet" {
  const invocations = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  if (!invocations?.size) {
    return "ordinary";
  }
  for (const invocation of invocations.values()) {
    if (invocation.result?.outcome === "no_change") {
      return "quiet";
    }
  }
  return "checking";
}

export function hasMeaningfulAutomationResult(runId: string | undefined): boolean {
  const invocations = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  return [...(invocations?.values() ?? [])].some(
    (invocation) => invocation.result !== undefined && invocation.result.outcome !== "no_change",
  );
}

// One implementation of the paced-run proposal rules (next_check vs a managed Flow obligation).
export { recordCronNextCheckProposal } from "./agent-run-cron-proposals.js";

export function createAutomationRunGuard(runId: string, jobId: string): () => void {
  const context = getAgentRunContext(runId);
  const run = context?.cronRunsByJobId?.get(jobId);
  const owners = getAgentRunContextOwnership(runId);
  const claims = new Set(owners?.claimIds);
  const delegatedAuthority = context?.delegatedAuthority;
  return () => {
    if (
      !context ||
      !run?.assertCurrent ||
      run.closed ||
      getAgentRunContext(runId) !== context ||
      context.cronRunsByJobId?.get(jobId) !== run ||
      context.lifecycleGeneration !== getAgentRunLifecycleGeneration() ||
      (owners &&
        (getAgentRunContextOwnership(runId) !== owners ||
          owners.clearRequested ||
          ![...claims].some((claim) => owners.claimIds.has(claim)))) ||
      (delegatedAuthority && !validateAgentRunDelegatedAuthority(delegatedAuthority))
    ) {
      throw new Error("Automation invocation is no longer active");
    }
    run.assertCurrent();
  };
}

export function createAutomationResultRecorder(
  runId: string,
  jobId: string,
): (result: unknown, checks?: unknown) => AutomationResult {
  const run = getAgentRunContext(runId)?.cronRunsByJobId?.get(jobId);
  const assertCurrent = createAutomationRunGuard(runId, jobId);
  return (result, checks) => {
    assertCurrent();
    if (!run) {
      throw new Error("record_result is only available to the currently running automation");
    }
    const normalized = parseAutomationResult(result);
    if (checks !== undefined && !isAutomationChecks(checks)) {
      throw new ToolInputError(
        "Use a unique id and either requestRepair or verified for each check.",
      );
    }
    if (run.result) {
      if (isDeepStrictEqual(normalized, run.result) && isDeepStrictEqual(checks, run.checks)) {
        return run.result;
      }
      throw new Error("record_result already accepted for this automation run");
    }
    if (!normalized) {
      throw new ToolInputError(
        "Set outcome to no_change, progress, done, blocked, or needs_attention. Include a trimmed summary of 1–2000 characters unless outcome is no_change.",
      );
    }
    run.result = normalized;
    run.checks = checks;
    return normalized;
  };
}

export function consumeCronNextCheckProposal(runId: string, jobId: string): number | undefined {
  return consumeCronNextCheckProposalWithTrigger(runId, jobId)?.delayMs;
}
