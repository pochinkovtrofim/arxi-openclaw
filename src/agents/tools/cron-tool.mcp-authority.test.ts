import { expect, it, vi } from "vitest";
import type { CronCreatorAuthorityGrant } from "../../gateway/cron-creator-authority-grant.types.js";
import type { CronCreatorToolAllowlistEntry } from "./cron-tool.js";
import {
  callGatewayMock,
  createTestCronTool,
  executeCron,
  installCronToolTestFixture,
  readGatewayCall,
} from "./cron-tool.test-support.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

installCronToolTestFixture();

function reminderAgentTurnJob() {
  return {
    name: "reminder",
    schedule: { at: new Date(123).toISOString() },
    payload: { kind: "agentTurn" as const, message: "hello" },
  };
}

function resolvedCreatorAuthority(
  tools: readonly CronCreatorToolAllowlistEntry[],
  grant: CronCreatorAuthorityGrant = { runId: "run-test", token: "grant-test" },
) {
  return {
    tools,
    provenance: { version: 1 as const, source: "final-executable-surface" as const },
    grant,
  };
}

it("stores the owner wildcard on default agentTurn adds without MCP-bound creator tools", async () => {
  await executeCron(
    { action: "add", job: reminderAgentTurnJob() },
    {
      agentSessionKey: "agent:main:telegram:group:restricted-room",
      creatorToolAllowlist: ["read", "cron"],
    },
  );

  expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: ["*"] } });
});

it("lazily snapshots configured MCP authority for a default agentTurn add", async () => {
  const identities: unknown[] = [];
  callGatewayMock.mockImplementation(async () => {
    identities.push(getGatewayToolCallerIdentity());
    return { ok: true };
  });
  const resolveCreatorToolAuthority = vi.fn(async () =>
    resolvedCreatorAuthority([
      "read",
      "cron",
      {
        name: "configured__lookup",
        pluginId: "bundle-mcp",
        mcp: { serverName: "configured", operation: "tool", toolName: "lookup" },
      },
    ]),
  );

  await executeCron(
    { action: "add", job: reminderAgentTurnJob() },
    {
      agentSessionKey: "agent:main:main",
      creatorToolAllowlist: ["read", "cron"],
      resolveCreatorToolAuthority,
    },
  );

  expect(resolveCreatorToolAuthority).toHaveBeenCalledOnce();
  expect(readGatewayCall().params).toMatchObject({
    payload: {
      toolsAllow: ["read", "automations", "configured__lookup"],
      toolsAllowIsDefault: true,
    },
  });
  expect(identities).toEqual([
    expect.objectContaining({
      cronToolsAllowCapture: "final-executable-surface",
      cronMcpToolBindings: [
        {
          name: "configured__lookup",
          serverName: "configured",
          operation: "tool",
          toolName: "lookup",
        },
      ],
    }),
  ]);
});

it("does not attach a large MCP catalog to reads and signs only the concrete add cap", async () => {
  const identities: unknown[] = [];
  callGatewayMock.mockImplementation(async () => {
    identities.push(getGatewayToolCallerIdentity());
    return { ok: true };
  });
  const configuredTools: CronCreatorToolAllowlistEntry[] = Array.from(
    { length: 300 },
    (_, index) => ({
      name: `configured__tool_${index}`,
      pluginId: "bundle-mcp",
      mcp: { serverName: "configured", operation: "tool", toolName: `tool_${index}` },
    }),
  );
  const tool = createTestCronTool({
    agentSessionKey: "agent:main:main",
    creatorToolAllowlist: ["cron", ...configuredTools],
    creatorToolAllowlistCaptureRef: {
      value: { version: 1, source: "final-executable-surface" },
    },
  });

  await tool.execute("call-large-catalog-status", { action: "status" });
  await tool.execute("call-large-catalog-add", {
    action: "add",
    job: {
      ...reminderAgentTurnJob(),
      payload: {
        kind: "agentTurn",
        message: "check one resource",
        toolsAllow: ["configured__tool_299"],
      },
    },
  });

  // The caller context keeps unset keys as undefined; a read carries no capture or catalog.
  expect(identities[0]).toMatchObject({
    cronToolsAllowCapture: undefined,
    cronMcpToolBindings: undefined,
  });
  expect(identities[1]).toMatchObject({
    cronToolsAllowCapture: "final-executable-surface",
    cronMcpToolBindings: [
      {
        name: "configured__tool_299",
        serverName: "configured",
        operation: "tool",
        toolName: "tool_299",
      },
    ],
  });
});
