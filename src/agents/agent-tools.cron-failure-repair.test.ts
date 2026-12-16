import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { resolveGatewayScopedTools } from "../gateway/tool-resolution.js";
import "./test-helpers/fast-bash-tools.js";
import "./test-helpers/fast-coding-tools.js";
import type { AdmittedRunContext } from "./admitted-run-context.js";
import { createOpenClawCodingToolsInternal } from "./agent-tools.js";
import type { AnyAgentTool } from "./tools/common.js";
import {
  recordGrantedGatewayCalls,
  REPAIR_SESSION_KEY,
  withFailureRepairTurn,
} from "./tools/cron-tool.failure-repair.test-support.js";
import * as gatewayModule from "./tools/gateway.js";

const jobId = "failing-job";
const repair = { kind: "internal_system", sourceTool: "cron_failure_repair" } as const;
const runners = ["embedded", "loopback"] as const;
type Runner = (typeof runners)[number];

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

/** The automations tool as each runner builds it for the scheduler's repair turn. */
async function automationsTool(
  runner: Runner,
  runId: string,
  admittedRunContext: AdmittedRunContext,
): Promise<AnyAgentTool> {
  const turn = {
    sessionKey: REPAIR_SESSION_KEY,
    agentId: "main",
    runId,
    senderIsOwner: false,
    trigger: "event",
    inputProvenance: repair,
  };
  // Embedded runs (PI, Codex app-server) assemble in process; Claude Code reaches the same
  // tools through the CLI loopback MCP.
  const tools =
    runner === "embedded"
      ? createOpenClawCodingToolsInternal({ ...turn, config: {} })
      : (
          await resolveGatewayScopedTools({
            ...turn,
            cfg: {},
            surface: "loopback",
            admittedRunContext,
          })
        ).tools;
  const tool = tools.find(({ name }) => name === "automations");
  if (!tool) {
    throw new Error(`${runner} built no automations tool`);
  }
  return tool;
}

const outcome = (call: Promise<unknown>) =>
  call.then(
    (result) => JSON.stringify(result),
    (error: unknown) => String(error),
  );

it.each(runners)("the %s runner's repair turn manages only its failing job", async (runner) => {
  const runId = `repair-${runner}`;
  await withFailureRepairTurn(
    { runId, jobId, granted: true },
    async ({ identity, admittedRunContext }) => {
      using gateway = recordGrantedGatewayCalls(identity, jobId);
      const tool = await automationsTool(runner, runId, admittedRunContext);
      await tool.execute("pause", { action: "update", jobId, job: { enabled: false } });
      await tool.execute("run", { action: "run", jobId, runMode: "force" });
      for (const [id, args] of [
        ["other", { action: "update", jobId: "another-job", job: { enabled: false } }],
        ["remove", { action: "remove", jobId }],
        ["enable", { action: "update", jobId, job: { enabled: true } }],
      ] as const) {
        expect(await outcome(tool.execute(id, args))).toMatch(
          /only get, update, or run automation failing-job|A repair can change only/u,
        );
      }
      expect(gateway.calls).toEqual([
        ["cron.update", { id: jobId, patch: { enabled: false } }],
        ["cron.run", expect.objectContaining({ id: jobId, mode: "force" })],
      ]);
    },
  );
});

it.each(runners)("the %s runner's system turn without the grant only reads", async (runner) => {
  const runId = `no-repair-${runner}`;
  await withFailureRepairTurn({ runId, jobId, granted: false }, async ({ admittedRunContext }) => {
    using gateway = vi.spyOn(gatewayModule, "callGatewayTool");
    const tool = await automationsTool(runner, runId, admittedRunContext);
    await expect(
      tool.execute("pause", { action: "update", jobId, job: { enabled: false } }),
    ).resolves.toMatchObject({ details: { gated: true } });
    expect(gateway).not.toHaveBeenCalled();
  });
});

it.each(runners)("lists one automations tool to the %s runner, granted or not", async (runner) => {
  const listing = (granted: boolean) =>
    withFailureRepairTurn(
      { runId: `listing-${runner}-${granted}`, jobId, granted },
      async ({ admittedRunContext }) => {
        const tool = await automationsTool(
          runner,
          `listing-${runner}-${granted}`,
          admittedRunContext,
        );
        return { description: tool.description, parameters: tool.parameters };
      },
    );
  // A changed listing would rotate a Codex thread or pin a Claude Code process to the repair.
  expect(await listing(true)).toEqual(await listing(false));
});
