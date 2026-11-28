import type { ResolvedCliBackend } from "../cli-backends.js";
import { formatToolNotAllowedInAutomation } from "../scheduled-tool-policy.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

/** Match provider-native names against the canonical tool hook and policy ids. */
export function normalizeCliToolName(toolName: string): string {
  return normalizeToolPolicyName(
    toolName.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2"),
  );
}

/** Keeps only explicit runtime caps for backend-owned exact translation. */
export function resolveCliRuntimeToolsAllow(toolsAllow?: string[]): string[] | undefined {
  if (toolsAllow === undefined) {
    return undefined;
  }
  return toolsAllow.some((toolName) => normalizeToolPolicyName(toolName) === "*")
    ? undefined
    : toolsAllow;
}

/**
 * Whether a native call may run under the run's exact selection. A completion keeps the
 * ordinary native list for a stable prefix, but its requester cap is enforced per MCP
 * call, so a native tool that confers a capability is refused there.
 */
export function isCliNativeToolCallable(
  run: Pick<RunCliAgentParams, "cliToolAvailability" | "trustedInternalHandoff">,
  toolName: string,
  backend: Pick<ResolvedCliBackend, "projectNativeToolAuthority">,
): boolean {
  if (!run.cliToolAvailability) {
    return true;
  }
  return (
    run.cliToolAvailability.native.includes(toolName) &&
    !(run.trustedInternalHandoff && backend.projectNativeToolAuthority?.([toolName]).length)
  );
}

/**
 * A run listing its uncapped surface calls only its scheduled cap's tools plus the
 * backend's capability-free natives; returns the model-readable refusal otherwise.
 */
export function refuseOutsideExecutionCap(
  run: Pick<RunCliAgentParams, "executionToolsAllow" | "cliToolAvailability">,
  backend: Pick<ResolvedCliBackend, "capabilityFreeNativeTools">,
  toolName: string,
): string | undefined {
  if (run.executionToolsAllow === undefined) {
    return undefined;
  }
  const openClawToolName = stripOpenClawMcpToolPrefix(toolName);
  const callable =
    openClawToolName !== toolName
      ? run.cliToolAvailability?.openClaw.includes(openClawToolName)
      : backend.capabilityFreeNativeTools?.includes(toolName) &&
        run.cliToolAvailability?.native.includes(toolName);
  return callable ? undefined : formatToolNotAllowedInAutomation(openClawToolName);
}
