import { afterEach, describe, expect, it } from "vitest";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type { PluginHookBeforeToolCallResult } from "../plugins/types.js";
import {
  resetPluginApprovalDenialTally,
  resolveBeforeToolCallApprovalOutcome,
} from "./agent-tools.before-tool-call.approval.js";

function makeApprovalHookResult(
  overrides: Partial<NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>> = {},
): PluginHookBeforeToolCallResult {
  return {
    requireApproval: {
      pluginId: "test-plugin",
      title: "Sensitive operation",
      description: "Requires approval",
      ...overrides,
    },
  };
}

describe("before-tool-call approval denial circuit breaker", () => {
  afterEach(() => {
    resetPluginApprovalDenialTally();
    setEmbeddedMode(false);
    setEmbeddedPluginApprovalBroker(null);
  });

  it("appends CIRCUIT BREAKER guidance starting at 3 consecutive denials and resets on allow", async () => {
    const broker = new EmbeddedPluginApprovalBroker((event) => {
      if (event.event !== "plugin.approval.requested") {
        return;
      }
      queueMicrotask(() => {
        const nextDecision = plannedDecisions.shift() ?? "deny";
        broker.resolve(event.payload.id, nextDecision);
      });
    });
    setEmbeddedMode(true);
    setEmbeddedPluginApprovalBroker(broker);
    const plannedDecisions: Array<"deny" | "allow-once"> = [
      "deny",
      "deny",
      "deny",
      "allow-once",
      "deny",
    ];
    const call = () =>
      resolveBeforeToolCallApprovalOutcome({
        result: makeApprovalHookResult(),
        toolName: "exec",
        ctx: { toolName: "exec", sessionKey: "agent:main:breaker-1" },
        baseParams: { cmd: "rm -rf build" },
      });

    const first = await call();
    expect(first).toMatchObject({ blocked: true });
    expect(first && "reason" in first ? first.reason : "").not.toContain("CIRCUIT BREAKER:");

    const second = await call();
    expect(second).toMatchObject({ blocked: true });
    expect(second && "reason" in second ? second.reason : "").not.toContain("CIRCUIT BREAKER:");

    const third = await call();
    expect(third).toMatchObject({ blocked: true });
    const thirdReason = third && "reason" in third ? third.reason : "";
    expect(thirdReason).toContain("CIRCUIT BREAKER: 3 consecutive approval requests were denied");

    // Approval resets the tally for the session.
    const allowed = await call();
    expect(allowed).toMatchObject({ blocked: false });

    const afterReset = await call();
    expect(afterReset).toMatchObject({ blocked: true });
    expect(afterReset && "reason" in afterReset ? afterReset.reason : "").not.toContain(
      "CIRCUIT BREAKER:",
    );
  });

  it("evicts oldest session tallies when bounded LRU exceeds 256 sessions", async () => {
    const denyFor = (sessionKey: string) =>
      resolveBeforeToolCallApprovalOutcome({
        result: makeApprovalHookResult(),
        approvalMode: "deny",
        toolName: "exec",
        ctx: { toolName: "exec", sessionKey },
        baseParams: {},
      });

    // Two denials on session-0 leave it one away from tripping.
    await denyFor("session-0");
    await denyFor("session-0");

    // Fill 256 newer sessions so session-0 is evicted from the 256-entry LRU.
    for (let i = 1; i <= 256; i += 1) {
      await denyFor(`session-${i}`);
    }

    const afterEviction = await denyFor("session-0");
    expect(
      afterEviction && "reason" in afterEviction ? afterEviction.reason : "",
    ).not.toContain("CIRCUIT BREAKER:");
  });

  it("does not count approval timeouts toward the consecutive denial breaker", async () => {
    const broker = new EmbeddedPluginApprovalBroker(() => {});
    setEmbeddedMode(true);
    setEmbeddedPluginApprovalBroker(broker);
    for (let i = 0; i < 3; i += 1) {
      const outcome = await resolveBeforeToolCallApprovalOutcome({
        result: makeApprovalHookResult({ timeoutMs: 1 }),
        toolName: "exec",
        ctx: { toolName: "exec", sessionKey: "agent:main:timeout-not-denial" },
        baseParams: { cmd: "sleep 1" },
      });
      expect(outcome).toMatchObject({ blocked: true, reason: "Approval timed out" });
    }
  });
});
