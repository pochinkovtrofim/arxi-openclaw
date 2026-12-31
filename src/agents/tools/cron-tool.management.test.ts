import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { AgentRuntimeIdentity } from "../../gateway/agent-runtime-identity-token.js";
import {
  getCronManagementAuthority,
  withCronManagementGrant,
} from "../../gateway/cron-creator-authority-grant.js";
import { consumeCronNextCheckProposal } from "../../infra/agent-run-registry.automation.js";
import * as runRegistry from "../../infra/agent-run-registry.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { createTestAdmittedRunContext } from "../admitted-run-context.test-support.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../cron-creator-authority-context.js";
import type { AnyAgentTool } from "./common.js";
import { createCronTool } from "./cron-tool.js";
import { withCronManagementCaller } from "./cron-tool.management.test-support.js";
import type { CronToolOptions } from "./cron-tool.types.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import * as gatewayModule from "./gateway.js";

const jobId = "existing-job";
const configRevision = "sha256:stored-job";
const getCall = ["cron.get", { id: jobId }];
function updateCalls(patch: Record<string, unknown>, readsCurrent = false) {
  return [
    ...(readsCurrent ? [getCall] : []),
    [
      "cron.update",
      { id: jobId, patch, ...(readsCurrent ? { expectedConfigRevision: configRevision } : {}) },
    ],
  ];
}

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

async function withAdminTool(
  origin: "unknown" | "channel-owner",
  payload: Record<string, unknown> | undefined,
  run: (tool: ReturnType<typeof createCronTool>, calls: Array<[string, unknown]>) => Promise<void>,
  storedJob?: Record<string, unknown>,
  creatorOptions: Pick<
    CronToolOptions,
    "config" | "creatorToolAllowlist" | "creatorToolAllowlistCaptureRef"
  > = {},
) {
  const runId = "admin-management-tool-run";
  return withCronManagementCaller(
    runId,
    async (identity) => {
      const calls: Array<[method: string, params: unknown]> = [];
      const resolveCreatorToolAuthority = vi.fn(async () => {
        throw new Error("Admin management must not recapture the creator's tool authority");
      });
      async function callGatewayTool<T>(method: string, _options: unknown, params: unknown) {
        const caller = getGatewayToolCallerIdentity();
        expect(caller?.cronCreatorAuthorityGrant).toBeUndefined();
        expect(caller?.cronManagementGrant).toBeDefined();
        return withCronManagementGrant(caller!.cronManagementGrant!, identity, method, async () => {
          getCronManagementAuthority(identity)!();
          calls.push([method, params]);
          return (
            method === "cron.get"
              ? { id: jobId, configRevision, payload, ...storedJob }
              : { id: jobId }
          ) as T;
        });
      }
      const options = {
        ...creatorOptions,
        runId,
        agentSessionKey: identity.sessionKey,
        resolveCreatorToolAuthority,
      };
      using _ = vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(callGatewayTool);
      await run(createCronTool(options), calls);
      expect(resolveCreatorToolAuthority).not.toHaveBeenCalled();
    },
    origin,
  );
}

it("does not reassign an automation to main for an unrepresentable agent ID", async () => {
  await withAdminTool("unknown", undefined, async (tool, calls) => {
    await expect(
      tool.execute("update", { action: "update", jobId, job: { agentId: "客服" } }),
    ).rejects.toThrow("agentId");
    expect(calls).toEqual([]);
  });
});

const command = { kind: "command", argv: ["printf", "proof"] };
it.each([
  { origin: "channel-owner", input: { ...command, timeoutSeconds: 30 }, stored: undefined },
  { origin: "unknown", input: { timeoutSeconds: null }, stored: command },
] as const)("edits commands ($origin)", async ({ origin, input, stored }) => {
  await withAdminTool(origin, stored, async (tool, calls) => {
    await expect(
      tool.execute("update", { action: "update", jobId, job: { payload: input } }),
    ).resolves.toMatchObject({ details: { id: jobId } });
    const patch = { payload: stored ? { kind: "command", timeoutSeconds: null } : input };
    expect(calls).toEqual(updateCalls(patch, Boolean(stored)));
  });
});

const MANAGEMENT_ONLY_REFUSAL =
  "This turn can only list, get, update, run, remove, or bind automations. Use the Automations page for other actions.";
const COMMAND_EDIT_REFUSAL =
  "OpenClaw did not change this automation. Changing command or on-exit automations needs a Control UI administrator or the configured channel owner. Ask one of them in chat, or use the Automations page.";

async function withUngrantedTool(
  storedPayload: Record<string, unknown> | undefined,
  run: (tool: AnyAgentTool, calls: Array<[string, unknown]>) => Promise<void>,
) {
  const calls: Array<[method: string, params: unknown]> = [];
  using _ = vi
    .spyOn(gatewayModule, "callGatewayTool")
    .mockImplementation(async <T>(method: string, _options: unknown, params: unknown) => {
      expect(getGatewayToolCallerIdentity()?.cronManagementGrant).toBeUndefined();
      calls.push([method, params]);
      return (
        method === "cron.get"
          ? { id: jobId, configRevision, payload: storedPayload }
          : { id: jobId }
      ) as T;
    });
  await run(createCronTool({ agentSessionKey: "agent:main:main" }), calls);
}

describe("refuses full-definition calls the turn's authority does not cover", () => {
  const onExit = { kind: "on-exit", command: "make", cwd: "/repo" };
  it.each([
    [
      "add a command payload",
      {
        action: "add",
        job: { name: "cmd", schedule: { kind: "every", everyMs: 60_000 }, payload: command },
      },
      "automation command payloads cannot be created or edited through the agent automations tool; use the CLI or Gateway API.",
    ],
    [
      "add an on-exit schedule",
      {
        action: "add",
        job: {
          name: "exit",
          schedule: onExit,
          payload: { kind: "agentTurn", message: "report" },
        },
      },
      "automation on-exit schedules cannot be created or edited through the agent automations tool; use the CLI or Gateway API.",
    ],
    [
      "update to a command payload",
      { action: "update", jobId, job: { payload: command } },
      COMMAND_EDIT_REFUSAL,
    ],
    [
      "update to an on-exit schedule",
      { action: "update", jobId, job: { schedule: onExit } },
      COMMAND_EDIT_REFUSAL,
    ],
  ])("without a grant: %s", async (_label, args, message) => {
    await withUngrantedTool(undefined, async (tool, calls) => {
      await expect(tool.execute("ungranted", args)).rejects.toMatchObject({ message });
      expect(calls).toEqual([]);
    });
  });

  it("without a grant: edit a stored command job without naming its kind", async () => {
    await withUngrantedTool(command, async (tool, calls) => {
      await expect(
        tool.execute("ungranted", {
          action: "update",
          jobId,
          job: { payload: { timeoutSeconds: 30 } },
        }),
      ).rejects.toMatchObject({ message: COMMAND_EDIT_REFUSAL });
      expect(calls).toEqual([getCall]);
    });
  });

  it.each([
    ["plan", { names: ["Brief"], slots: [{ slotId: "brief", name: "Brief" }] }],
    [
      "add",
      {
        job: {
          name: "Brief",
          declarationKey: "brief",
          owner: { agentId: "main", sessionKey: "agent:main:main" },
          schedule: { kind: "every", everyMs: 60_000 },
          payload: { kind: "systemEvent", text: "brief" },
        },
        contextMessages: 2,
        position: 1,
        planId: "plan",
        slotId: "brief",
      },
    ],
    ["wake", { text: "wake up", mode: "now", sessionKey: "agent:main:main" }],
    ["status", {}],
    ["runs", { jobId, runId: "run-1" }],
    ["scratch_get", { jobId, maxChars: 100 }],
    ["scratch_set", { jobId, content: "notes", expectedRevision: 0 }],
    ["record_result", { jobId, outcome: "success" }],
    ["next_check", { in: "15m" }],
  ])("on a management-only turn: %s", async (action, fields) => {
    await withAdminTool("unknown", undefined, async (tool, calls) => {
      await expect(tool.execute(action, { action, ...fields })).rejects.toMatchObject({
        message: MANAGEMENT_ONLY_REFUSAL,
      });
      expect(calls).toEqual([]);
    });
  });
});

it("permits explicit on-exit edits through admitted management", async () => {
  await withAdminTool("unknown", undefined, async (tool, calls) => {
    const patch = { schedule: { kind: "on-exit", command: "make", cwd: "/repo" } };
    await tool.execute("on-exit-update", { action: "update", jobId, job: patch });
    expect(calls).toEqual(updateCalls(patch));
  });
});

const completeCapture = { value: { version: 1, source: "final-executable-surface" } } as const;
const execTools: NonNullable<CronToolOptions["creatorToolAllowlist"]> = [
  { name: "exec", execOrigin: "openclaw" },
];
it.each<
  [
    string,
    CronToolOptions["creatorToolAllowlist"],
    CronToolOptions["creatorToolAllowlistCaptureRef"],
    string | undefined,
  ]
>([
  ["complete exec authority", execTools, completeCapture, undefined],
  ["no exec authority", ["read"], completeCapture, "Gateway exec authority"],
  [
    "incomplete executable surface",
    execTools,
    {},
    "did not capture the complete model-callable tool surface",
  ],
])("checks the manager's own stream exec authority: %s", async (_label, tools, capture, error) => {
  const config = { tools: { exec: { host: "gateway", mode: "full" } } } as const;
  setRuntimeConfigSnapshot(config);
  await withAdminTool(
    "unknown",
    undefined,
    async (tool, calls) => {
      const activation = tool.execute("stream-enable", {
        action: "update",
        jobId,
        job: { enabled: true },
      });
      if (error) {
        await expect(activation).rejects.toThrow(error);
        expect(calls).toEqual([getCall]);
      } else {
        await expect(activation).resolves.toMatchObject({ details: { id: jobId } });
        expect(calls).toEqual(updateCalls({ enabled: true }, true));
      }
    },
    {
      enabled: false,
      schedule: { kind: "stream", command: ["node", "events.mjs"] },
      state: {},
    },
    { config, creatorToolAllowlist: tools, creatorToolAllowlistCaptureRef: capture },
  );
});

it("limits management authority to its admitted actions", async () => {
  await withAdminTool(
    "unknown",
    undefined,
    async (tool, calls) => {
      for (const includeDisabled of [false, true]) {
        const result = await tool.execute("manager-inventory", {
          action: "list",
          includeDisabled,
        });
        expect(result.details).toMatchObject({
          scope: "gateway",
          includeDisabled,
          inventoryHint: expect.stringContaining("Absence does not prove deletion"),
        });
      }
      expect((await tool.execute("manager-get", { action: "get", jobId })).details).toMatchObject({
        id: jobId,
      });
      expect(calls).toEqual([
        ["cron.list", { includeDisabled: false, compact: true }],
        ["cron.list", { includeDisabled: true, compact: true }],
        ["cron.get", { id: jobId }],
      ]);
    },
    undefined,
  );
});

describe("cron next_check action", () => {
  const RUN_ID = "paced-run";
  const JOB_ID = "paced-job";
  let runClaimId: string | undefined;

  afterEach(() => {
    runRegistry.releaseAgentRunContext(RUN_ID, runClaimId);
    runRegistry.clearAgentRunContext(RUN_ID);
    runClaimId = undefined;
  });

  function nextCheck(scopedJobId: string | null = JOB_ID, delay = "15m") {
    const opts = scopedJobId ? { selfRemoveOnlyJobId: scopedJobId, runId: RUN_ID } : undefined;
    const tool = createCronTool(opts);
    return tool.execute("call-next-check", { action: "next_check", in: delay });
  }

  function registerRun(nextCheckEnabled: boolean) {
    runClaimId = runRegistry.claimAgentRunContext(
      RUN_ID,
      {
        sessionKey: `agent:main:cron:${JOB_ID}`,
        cronRunsByJobId: new Map([[JOB_ID, { nextCheckEnabled, assertCurrent: () => {} }]]),
      },
      { trackOwner: true, ownsContext: true },
    );
  }

  it("rejects a proposal when the current job does not admit next_check", async () => {
    registerRun(false);

    await expect(nextCheck()).rejects.toThrow(
      "cron next_check requires pacing or a one-shot session continuation",
    );
  });

  it("rejects next_check outside a current cron run", async () => {
    await expect(nextCheck(null)).rejects.toThrow(
      "cron next_check is only available to the currently running job",
    );
  });

  it("keeps proposals isolated when a shared run context adds another job", async () => {
    registerRun(true);
    await nextCheck();

    runRegistry.claimAgentRunContext(RUN_ID, {
      cronRunsByJobId: new Map([["next-job", { nextCheckEnabled: true, assertCurrent: () => {} }]]),
    });
    await nextCheck("next-job", "30m");

    expect(consumeCronNextCheckProposal(RUN_ID, JOB_ID)).toBe(15 * 60_000);
    expect(consumeCronNextCheckProposal(RUN_ID, "next-job")).toBe(30 * 60_000);
  });
});

async function withRepairTool(
  run: (
    tool: ReturnType<typeof createCronTool>,
    calls: Array<[string, unknown]>,
    bindings: Map<string, unknown>,
  ) => Promise<void>,
  payload: Record<string, unknown> = {
    kind: "agentTurn",
    message: "scan",
    toolsAllow: ["browser"],
  },
) {
  const runId = "failure-repair-tool-run";
  const { operationalRunInstance } = createTestAdmittedRunContext(runId);
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  const capability = createCronCreatorAuthorityCapability(
    runId,
    { kind: "unknown" },
    { source: "failure-repair", jobId },
  )!;
  const identity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: "agent:main:telegram:direct:owner",
    operationalRunInstance,
    delegatedAuthority: { ...authority, kind: "local" },
  };
  const calls: Array<[method: string, params: unknown]> = [];
  const bindings = new Map<string, unknown>();
  try {
    await runWithCronCreatorAuthorityCapability(capability, () =>
      withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, async () => {
        const tool = createCronTool({
          runId,
          agentSessionKey: identity.sessionKey,
          // The repair turn's own final tool surface, as the runner captures it.
          creatorToolAllowlist: [
            "browser",
            "read",
            "automations",
            {
              name: "google_workspace__sheets_append",
              aliasName: "sheets_append",
              mcp: {
                serverName: "google_workspace",
                operation: "tool",
                toolName: "sheets_append",
              },
            },
          ],
          creatorToolAllowlistCaptureRef: {
            value: { version: 1, source: "final-executable-surface" },
          },
        });
        using _ = vi
          .spyOn(gatewayModule, "callGatewayTool")
          .mockImplementation(async <T>(method: string, _options: unknown, params: unknown) => {
            const caller = getGatewayToolCallerIdentity();
            expect(caller?.cronManagementGrant).toBeDefined();
            bindings.set(method, caller?.cronMcpToolBindings);
            return await withCronManagementGrant(
              caller!.cronManagementGrant!,
              identity,
              method,
              async () => {
                calls.push([method, params]);
                return (
                  method === "cron.get" ? { id: jobId, configRevision, payload } : { id: jobId }
                ) as T;
              },
            );
          });
        await run(tool, calls, bindings);
      }),
    );
  } finally {
    releaseAgentRunDelegatedAuthority(authority);
  }
}

describe("failure-repair automation access", () => {
  it("gives the failing job tools this conversation has, by canonical name", async () => {
    await withRepairTool(async (tool, calls, bindings) => {
      await tool.execute("repair-update", {
        action: "update",
        jobId,
        job: { payload: { toolsAllow: ["browser", "sheets_append", "read"] } },
      });
      expect(calls).toEqual([
        ["cron.get", { id: jobId }],
        [
          "cron.update",
          {
            id: jobId,
            expectedConfigRevision: configRevision,
            patch: {
              payload: {
                kind: "agentTurn",
                toolsAllow: ["browser", "google_workspace__sheets_append", "read"],
              },
            },
          },
        ],
      ]);
      // The update carries the lent MCP tool's identity, so its scheduled runs can bind it.
      expect(bindings.get("cron.update")).toEqual([
        {
          name: "google_workspace__sheets_append",
          serverName: "google_workspace",
          operation: "tool",
          toolName: "sheets_append",
        },
      ]);
    });
  });

  it("refuses tools the conversation lacks and the automation control plane", async () => {
    await withRepairTool(async (tool, calls) => {
      await expect(
        tool.execute("repair-exec", {
          action: "update",
          jobId,
          job: { payload: { toolsAllow: ["browser", "exec"] } },
        }),
      ).rejects.toThrow(/Not available in this conversation.*: exec\./u);
      await expect(
        tool.execute("repair-automations", {
          action: "update",
          jobId,
          job: { payload: { toolsAllow: ["browser", "automations"] } },
        }),
      ).rejects.toThrow(/cannot get them: automations\./u);
      expect(calls.map(([method]) => method)).toEqual(["cron.get", "cron.get"]);
    });
  });

  it("can pause or run only its own job and change nothing else", async () => {
    await withRepairTool(async (tool, calls) => {
      await tool.execute("repair-pause", { action: "update", jobId, job: { enabled: false } });
      await tool.execute("repair-run", { action: "run", jobId, runMode: "force" });
      await expect(
        tool.execute("repair-other", { action: "get", jobId: "another-job" }),
      ).rejects.toThrow(`only get, update, or run automation ${jobId}`);
      await expect(tool.execute("repair-remove", { action: "remove", jobId })).rejects.toThrow(
        `only get, update, or run automation ${jobId}`,
      );
      await expect(
        tool.execute("repair-schedule", {
          action: "update",
          jobId,
          job: { schedule: { kind: "every", everyMs: 60_000 } },
        }),
      ).rejects.toThrow("A repair can change only payload.toolsAllow, or set enabled:false.");
      expect(calls).toEqual([
        ["cron.update", { id: jobId, patch: { enabled: false } }],
        ["cron.run", expect.objectContaining({ id: jobId, mode: "force" })],
      ]);
    });
  });
});
