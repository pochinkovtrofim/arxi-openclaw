import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { CronManagementEntitlement } from "../gateway/cron-creator-authority-grant.types.js";
import { resetAgentRunRegistryForTest } from "../infra/agent-run-registry.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import "./test-helpers/fast-bash-tools.js";
import "./test-helpers/fast-coding-tools.js";
import type { HookContext } from "./agent-tools.before-tool-call.types.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { createOpenClawCodingToolsInternal } from "./agent-tools.js";
import { buildCliMcpGrantContext } from "./cli-runner/mcp-grant-context.js";
import type { RunCliAgentParams } from "./cli-runner/types.js";
import {
  createCronCreatorAuthorityCapability,
  readFailureRepairHookContext,
  runWithCronCreatorAuthorityCapability,
} from "./cron-creator-authority-context.js";
import { createAdmittedHostCapabilityTestFixture } from "./harness/host-capability.test-support.js";
import type { AnyAgentTool } from "./tools/common.js";
import {
  REPAIR_SESSION_KEY,
  withFailureRepairTurn,
} from "./tools/cron-tool.failure-repair.test-support.js";

vi.mock("./agent-tools.finalize.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-tools.finalize.js")>();
  return { ...actual, finalizeAgentTools: vi.fn(actual.finalizeAgentTools) };
});

const jobId = "failing-job";
const jobTools = Object.freeze(["ro_device_browser"]);
const repairInput: InputProvenance = { kind: "internal_system", sourceTool: "cron_failure_repair" };

/** Each turn a plugin tool must tell apart; only the first two hold the scheduler's grant. */
const turns = [
  {
    name: "the scheduler's repair turn",
    granted: true,
    input: repairInput,
    toolsAllow: jobTools,
    expected: { failureRepairJobId: jobId, failureRepairToolsAllow: jobTools },
  },
  {
    name: "the repair turn of an unrestricted job",
    granted: true,
    input: repairInput,
    toolsAllow: "all",
    expected: { failureRepairJobId: jobId, failureRepairToolsAllow: "all" },
  },
  {
    name: "the repair turn of a job gone before it started",
    granted: true,
    input: repairInput,
    expected: { failureRepairJobId: jobId },
  },
  { name: "a repair provenance without the grant", granted: false, input: repairInput },
  {
    name: "another host system event",
    granted: false,
    input: { kind: "internal_system", sourceTool: "exec" } satisfies InputProvenance,
  },
  { name: "a child run inside the repair", granted: true, input: repairInput, child: true },
] as const;
type Turn = (typeof turns)[number];

/** Runs `build` in `turn`'s scope with the run id its tools are built for. */
async function inTurn<T>(turn: Turn, runId: string, build: (toolRunId: string) => T | Promise<T>) {
  return await withFailureRepairTurn(
    {
      runId,
      jobId,
      granted: turn.granted,
      ...("toolsAllow" in turn ? { toolsAllow: turn.toolsAllow } : {}),
    },
    async () => build("child" in turn ? `${runId}-child` : runId),
  );
}

const expected = (turn: Turn) => ("expected" in turn ? turn.expected : {});
const repairFields = (context: object | undefined) => ({
  ...(context && "failureRepairJobId" in context
    ? { failureRepairJobId: context.failureRepairJobId }
    : {}),
  ...(context && "failureRepairToolsAllow" in context
    ? { failureRepairToolsAllow: context.failureRepairToolsAllow }
    : {}),
});

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetAgentRunRegistryForTest();
});

describe("the failure-repair marker on tool hook contexts", () => {
  it.each(turns)("reads the repair job and its tools only for $name", async (turn) => {
    const runId = `read-${turns.indexOf(turn)}`;
    expect(await inTurn(turn, runId, readFailureRepairHookContext)).toEqual(expected(turn));
  });

  it.each([{ source: "operator" }, { source: "channel-owner" }] as const)(
    "reads nothing under a $source management grant",
    async (entitlement) => {
      const runId = `other-grant-${entitlement.source}`;
      const capability = createCronCreatorAuthorityCapability(runId, { kind: "unknown" }, {
        ...entitlement,
        ...({ jobId, toolsAllow: "all" } as object),
      } as CronManagementEntitlement)!;
      expect(
        await runWithCronCreatorAuthorityCapability(capability, async () =>
          readFailureRepairHookContext(runId),
        ),
      ).toEqual({});
    },
  );

  it("is gone once the repair turn settles", async () => {
    const runId = "settled-repair";
    await inTurn(turns[0], runId, () => undefined);
    expect(readFailureRepairHookContext(runId)).toEqual({});
  });

  it.each(turns)("reaches embedded and Codex-assembled tools only on $name", async (turn) => {
    const runId = `embedded-${turns.indexOf(turn)}`;
    const finalize = vi.mocked(finalizeAgentTools);
    finalize.mockClear();
    await inTurn(turn, runId, (toolRunId) =>
      createOpenClawCodingToolsInternal({
        sessionKey: REPAIR_SESSION_KEY,
        agentId: "main",
        runId: toolRunId,
        senderIsOwner: false,
        trigger: "event",
        inputProvenance: turn.input,
        config: {},
      }),
    );
    const hookContext = finalize.mock.calls.at(-1)?.[0].hookContext;
    expect(hookContext?.inputProvenance).toEqual(turn.input);
    expect(repairFields(hookContext)).toEqual(expected(turn));
  });

  it("lists the same tools to the repair turn as to any other system turn", async () => {
    const listing = (turn: Turn) =>
      inTurn(turn, `listing-${turns.indexOf(turn)}`, (toolRunId) =>
        createOpenClawCodingToolsInternal({
          sessionKey: REPAIR_SESSION_KEY,
          agentId: "main",
          runId: toolRunId,
          senderIsOwner: false,
          trigger: "event",
          inputProvenance: turn.input,
          config: {},
        }).map(({ name, description, parameters }) => ({ name, description, parameters })),
      );
    // A changed listing would rotate a Codex thread or pin a Claude Code process to the repair.
    expect(await listing(turns[0])).toEqual(await listing(turns[3]));
  });

  it.each(turns)("reaches Codex dynamic tool calls only on $name", async (turn) => {
    const runId = `codex-${turns.indexOf(turn)}`;
    const host = await inTurn(turn, runId, (toolRunId) =>
      createAdmittedHostCapabilityTestFixture({
        runId: toolRunId,
        agentId: "main",
        sessionId: "repair-session",
        sessionKey: REPAIR_SESSION_KEY,
        trigger: "event",
        inputProvenance: turn.input,
      }),
    );
    try {
      let seen: HookContext | undefined;
      const probe: AnyAgentTool = {
        name: "ro_probe",
        label: "Probe",
        description: "probe",
        parameters: Type.Object({}),
        prepareBeforeToolCallParams: (params, execution) => {
          seen = execution.hookContext as HookContext;
          return params;
        },
        execute: async () => ({ content: [], details: {} }),
      };
      // The app-server calls back outside the run's scope; the host bound its facts at start.
      const [bound] = host.hostCapabilities.bindToolSurface([probe]);
      await bound?.execute("call-1", {});
      expect(seen?.inputProvenance).toEqual(turn.input);
      expect(repairFields(seen)).toEqual(expected(turn));
    } finally {
      host.closeHost();
      host.closeAdmission();
    }
  });

  it.each(turns)("reaches Claude Code loopback calls only on $name", async (turn) => {
    const runId = `cli-${turns.indexOf(turn)}`;
    const context = await inTurn(turn, runId, (toolRunId) =>
      buildCliMcpGrantContext({
        run: {
          runId: toolRunId,
          sessionKey: REPAIR_SESSION_KEY,
          workspaceDir: "/workspace",
          trigger: "event",
          inputProvenance: turn.input,
        } as RunCliAgentParams,
        config: {},
        requireExplicitMessageTarget: false,
        agentId: "main",
        modelProvider: "claude-cli",
        modelId: "claude-opus",
      }),
    );
    expect(repairFields(context)).toEqual(expected(turn));
  });
});
