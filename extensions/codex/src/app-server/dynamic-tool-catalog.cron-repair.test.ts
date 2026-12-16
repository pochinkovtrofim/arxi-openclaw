import { expect, it } from "vitest";
import { bindCronManagementGrant } from "../../../../src/agents/cron-creator-authority-context.js";
import {
  REPAIR_SESSION_KEY,
  withFailureRepairTurn,
} from "../../../../src/agents/tools/cron-tool.failure-repair.test-support.js";
import { createCronTool } from "../../../../src/agents/tools/cron-tool.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../../src/config/runtime-snapshot.js";
import { createCodexDynamicToolSpecs, projectCodexDynamicTools } from "./dynamic-tool-catalog.js";
import type { JsonValue } from "./protocol.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";

it("keeps the Codex tool catalog of a repair turn, so its thread is not rotated", async () => {
  setRuntimeConfigSnapshot({});
  const catalog = (granted: boolean) => {
    const runId = `codex-catalog-${granted}`;
    return withFailureRepairTurn({ runId, jobId: "failing-job", granted }, async () => {
      expect(bindCronManagementGrant(runId)?.repairJobId).toBe(granted ? "failing-job" : undefined);
      const tool = createCronTool({ runId, agentSessionKey: REPAIR_SESSION_KEY });
      const specs = createCodexDynamicToolSpecs({
        entries: projectCodexDynamicTools([tool]).tools,
        loading: "searchable",
      });
      return codexDynamicToolsFingerprint(specs as unknown as JsonValue[]);
    });
  };
  try {
    expect(await catalog(true)).toBe(await catalog(false));
  } finally {
    clearRuntimeConfigSnapshot();
  }
});
