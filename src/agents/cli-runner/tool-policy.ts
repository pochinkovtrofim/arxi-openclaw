import { type ToolGrant, isExactToolGrant } from "../../shared/tool-grant.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { formatToolNotAllowedInAutomation } from "../scheduled-tool-policy.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { normalizeToolPolicyName, readToolAllowlistIntersection } from "../tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

export function normalizeCliToolName(toolName: string): string {
  return normalizeToolPolicyName(
    toolName.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2"),
  );
}

export function resolveCliRuntimeToolsAllow(toolsAllow?: ToolGrant): ToolGrant | undefined {
  if (toolsAllow === undefined || isExactToolGrant(toolsAllow)) {
    return toolsAllow;
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow];
  const unrestricted = restrictions.every((list) =>
    list.some((name) => normalizeToolPolicyName(name) === "*"),
  );
  return unrestricted ? undefined : toolsAllow;
}

/**
 * Whether a native call may run under the run's exact selection. A completion keeps the
 * ordinary native list for a stable prefix, but its requester cap is enforced per MCP
 * call, so a native tool that confers a capability is refused there. A control operation
 * lists the turn's tools for the prompt cache and calls none; its MCP grant refuses too.
 */
export function isCliNativeToolCallable(
  run: Pick<
    RunCliAgentParams,
    "cliToolAvailability" | "controlOperation" | "trustedInternalHandoff" | "toolExecutionAllow"
  >,
  toolName: string,
  backend: Pick<ResolvedCliBackend, "projectNativeToolAuthority">,
): boolean {
  if (run.controlOperation || run.toolExecutionAllow) {
    return false;
  }
  if (!run.cliToolAvailability) {
    return true;
  }
  return (
    run.cliToolAvailability.native.includes(toolName) &&
    !(run.trustedInternalHandoff && backend.projectNativeToolAuthority?.([toolName]).length)
  );
}

const NATIVE_TO_OPENCLAW_MCP_EQUIVALENT: Readonly<Record<string, string>> = {
  Bash: "exec",
  Read: "read",
  Write: "write",
  Edit: "edit",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
};

/**
 * A run listing its uncapped surface calls only its scheduled cap's tools plus the
 * backend's capability-free natives; returns the model-readable refusal otherwise.
 * When a native tool is refused even though its mediated OpenClaw MCP equivalent is
 * allowed by the cap, direct the model to that MCP tool so coding automations run
 * through OpenClaw's own implementation instead of giving up.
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
  const isMcpTool = openClawToolName !== toolName;
  const callable = isMcpTool
    ? run.cliToolAvailability?.openClaw.includes(openClawToolName)
    : backend.capabilityFreeNativeTools?.includes(toolName) &&
      run.cliToolAvailability?.native.includes(toolName);
  if (callable) {
    return undefined;
  }
  if (!isMcpTool) {
    const equivalent = NATIVE_TO_OPENCLAW_MCP_EQUIVALENT[toolName];
    if (equivalent && run.cliToolAvailability?.openClaw.includes(equivalent)) {
      return `Use mcp__openclaw__${equivalent} instead of native ${toolName} in this Automation.`;
    }
  }
  return formatToolNotAllowedInAutomation(openClawToolName);
}
