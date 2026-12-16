import { vi } from "vitest";
import type { AgentRuntimeIdentity } from "../../gateway/agent-runtime-identity-token.js";
import { withCronManagementGrant } from "../../gateway/cron-creator-authority-grant.js";
import type { CronFailureRepairToolsAllow } from "../../gateway/cron-creator-authority-grant.types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import type { AdmittedRunContext } from "../admitted-run-context.js";
import { createTestAdmittedRunContext } from "../admitted-run-context.test-support.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../cron-creator-authority-context.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import * as gatewayModule from "./gateway.js";

export const REPAIR_SESSION_KEY = "agent:main:telegram:direct:owner";

/**
 * Runs as the scheduler's repair turn for `jobId` on its exact run and caller; without
 * `granted`, the same host system turn holds no repair grant.
 */
export async function withFailureRepairTurn<T>(
  params: {
    runId: string;
    jobId: string;
    granted: boolean;
    toolsAllow?: CronFailureRepairToolsAllow;
  },
  run: (turn: {
    identity: AgentRuntimeIdentity;
    admittedRunContext: AdmittedRunContext;
  }) => Promise<T>,
): Promise<T> {
  const admittedRunContext = createTestAdmittedRunContext(params.runId);
  const { operationalRunInstance } = admittedRunContext;
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  const identity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: REPAIR_SESSION_KEY,
    operationalRunInstance,
    delegatedAuthority: { ...authority, kind: "local" },
  };
  const asCaller = () =>
    withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, () =>
      run({ identity, admittedRunContext }),
    );
  try {
    if (!params.granted) {
      return await asCaller();
    }
    const capability = createCronCreatorAuthorityCapability(
      params.runId,
      { kind: "unknown" },
      {
        source: "failure-repair",
        jobId: params.jobId,
        ...(params.toolsAllow ? { toolsAllow: params.toolsAllow } : {}),
      },
    )!;
    return await runWithCronCreatorAuthorityCapability(capability, asCaller);
  } finally {
    releaseAgentRunDelegatedAuthority(authority);
  }
}

/** Gateway calls the automations tool makes, each redeemed through its management grant. */
export function recordGrantedGatewayCalls(identity: AgentRuntimeIdentity, jobId: string) {
  const calls: Array<[method: string, params: unknown]> = [];
  const spy = vi
    .spyOn(gatewayModule, "callGatewayTool")
    .mockImplementation(async <T>(method: string, _options: unknown, params: unknown) => {
      const grant = getGatewayToolCallerIdentity()?.cronManagementGrant;
      if (!grant) {
        throw new Error(`${method} was called without a management grant`);
      }
      return await withCronManagementGrant(grant, identity, method, async () => {
        calls.push([method, params]);
        return { id: jobId } as T;
      });
    });
  return { calls, [Symbol.dispose]: () => spy.mockRestore() };
}
