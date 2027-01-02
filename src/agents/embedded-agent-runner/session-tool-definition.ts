import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { normalizeTranscriptJsonValue } from "../../config/sessions/transcript-json-normalize.js";
import { retainOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { TOOL_NAME_SEPARATOR } from "../agent-bundle-mcp-names.js";
import { getAgentToolNodeInvocation } from "../agent-tool-metadata.js";
import type { AnyAgentTool } from "../agent-tools.types.js";

export type SessionToolDefinition = Pick<AnyAgentTool, "name" | "description" | "parameters"> & {
  mcpIdentity?: string | null;
};

export function isUnverifiedMcpName(name: string, identity?: string | null): boolean {
  return identity === undefined && name.includes(TOOL_NAME_SEPARATOR);
}

export function isLegacyNodeTool(definition: SessionToolDefinition): boolean {
  return (
    definition.mcpIdentity === undefined &&
    definition.description?.includes(" (node: ") &&
    definition.description.endsWith(")")
  );
}

export function sessionToolMcpIdentity(tool: Pick<AnyAgentTool, "name">): string | null {
  const mcp = getPluginToolMeta(tool)?.mcp;
  const invocation = getAgentToolNodeInvocation(tool);
  if (!mcp && !invocation) {
    return null;
  }
  return JSON.stringify([
    mcp?.serverName ?? null,
    invocation?.nodeId ?? mcp?.node?.id ?? null,
    invocation?.command ?? null,
    mcp?.operation ?? null,
    mcp?.toolName ?? null,
    mcp?.oauthConnectBootstrap === true,
  ]);
}

export function indexSessionTools(tools: readonly AnyAgentTool[]): Map<string, AnyAgentTool> {
  return new Map(tools.map((tool) => [sessionToolMcpIdentity(tool) ?? tool.name, tool]));
}

const publishedToolDefinitions = new WeakMap<object, SessionToolDefinition>();

export function describeSessionToolDefinition(
  tool: Pick<AnyAgentTool, "name" | "description" | "parameters">,
): SessionToolDefinition {
  const { name, description, parameters } = tool;
  const mcpIdentity = sessionToolMcpIdentity(tool);
  const published = getPublishedRuntimeToolInputSchema(parameters);
  const previous = published && publishedToolDefinitions.get(published);
  if (
    previous &&
    previous.name === name &&
    previous.description === description &&
    previous.mcpIdentity === mcpIdentity
  ) {
    return previous;
  }
  const definition = { name, description, parameters, mcpIdentity };
  if (published) {
    retainOwnedTranscriptPayload(parameters);
    normalizeTranscriptJsonValue({ definition }, "");
    publishedToolDefinitions.set(published, definition);
  }
  return definition;
}

function samePlainStableValue(left: unknown, right: unknown, depth: number): boolean | undefined {
  if (left === right) {
    return true;
  }
  if (typeof left === "number" && typeof right === "number") {
    return Number.isNaN(left) && Number.isNaN(right);
  }
  if (
    typeof left === "function" ||
    typeof right === "function" ||
    typeof left === "symbol" ||
    typeof right === "symbol"
  ) {
    return undefined;
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (depth > 64) {
    return undefined;
  }
  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray || rightIsArray) {
    if (
      !leftIsArray ||
      !rightIsArray ||
      Object.getPrototypeOf(left) !== Array.prototype ||
      Object.getPrototypeOf(right) !== Array.prototype
    ) {
      return undefined;
    }
    if (left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      const equal = samePlainStableValue(left[i], right[i], depth + 1);
      if (equal !== true) {
        return equal;
      }
    }
    return true;
  }
  const leftProto = Object.getPrototypeOf(left);
  const rightProto = Object.getPrototypeOf(right);
  if (
    (leftProto !== Object.prototype && leftProto !== null) ||
    (rightProto !== Object.prototype && rightProto !== null)
  ) {
    return undefined;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  let leftCount = 0;
  for (const key in leftRecord) {
    if (!Object.hasOwn(leftRecord, key)) {
      continue;
    }
    leftCount += 1;
    if (!Object.hasOwn(rightRecord, key)) {
      return false;
    }
    const equal = samePlainStableValue(leftRecord[key], rightRecord[key], depth + 1);
    if (equal !== true) {
      return equal;
    }
  }
  let rightCount = 0;
  for (const key in rightRecord) {
    if (Object.hasOwn(rightRecord, key)) {
      rightCount += 1;
      if (rightCount > leftCount) {
        return false;
      }
    }
  }
  return rightCount === leftCount;
}

export function sameToolParameters(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  const direct = samePlainStableValue(left, right, 0);
  if (direct !== undefined) {
    return direct;
  }
  const a = getPublishedRuntimeToolInputSchema(left);
  const b = getPublishedRuntimeToolInputSchema(right);
  return a || b
    ? (a?.canonicalFingerprint ?? sha256StableValue(left).digest) ===
        (b?.canonicalFingerprint ?? sha256StableValue(right).digest)
    : stableStringify(left) === stableStringify(right);
}
