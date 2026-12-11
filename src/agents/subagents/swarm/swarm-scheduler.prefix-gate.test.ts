import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../../../shared/deferred.js";
import * as swarm from "./swarm-scheduler.js";

describe("swarm prefix cache warmup gate", () => {
  const owners: object[] = [];

  afterEach(async () => {
    for (const owner of owners.splice(0)) {
      await swarm.closeSwarmScheduler(owner);
    }
    vi.useRealTimers();
  });

  it("holds same-prefix siblings until notifySwarmRunResponseStarted fires (including aliased runId)", async () => {
    const lifecycleOwner = {};
    owners.push(lifecycleOwner);
    const groupId = "prefix-gate-notify";
    const prefixCacheKey = JSON.stringify(["anthropic", "claude-sonnet-4-6", "main"]);
    const started: string[] = [];
    const leaderGate = createDeferredCore();

    for (const runId of ["leader", "sibling-1", "sibling-2"]) {
      expect(
        swarm.reserveSwarmRun({ groupId, runId, maxConcurrent: 4, activeRunIds: [] }),
      ).toBe(true);
      swarm.activateSwarmRun({
        groupId,
        runId,
        lifecycleOwner,
        prefixCacheKey,
        start: async () => {
          started.push(runId);
          if (runId === "leader") {
            await leaderGate.promise;
          }
        },
        onStartFailure: () => true,
      });
    }

    await nextTurn();
    await nextTurn();
    expect(started).toEqual(["leader"]);

    swarm.aliasSwarmRunId("leader", "gateway-leader-run");
    swarm.notifySwarmRunResponseStarted("gateway-leader-run");

    await nextTurn();
    await nextTurn();
    expect(started).toEqual(["leader", "sibling-1", "sibling-2"]);

    leaderGate.resolve();
    await nextTurn();
    expect(swarm.releaseSwarmRun("leader")).toBe(true);
    expect(swarm.releaseSwarmRun("sibling-1")).toBe(true);
    expect(swarm.releaseSwarmRun("sibling-2")).toBe(true);
  });

  it("unblocks waiting siblings when the prefix gate timeout expires", async () => {
    vi.useFakeTimers();
    const lifecycleOwner = {};
    owners.push(lifecycleOwner);
    const groupId = "prefix-gate-timeout";
    const prefixCacheKey = JSON.stringify(["openai", "gpt-5", "main"]);
    const started: string[] = [];
    const leaderGate = createDeferredCore();

    for (const runId of ["leader", "follower"]) {
      swarm.reserveSwarmRun({ groupId, runId, maxConcurrent: 2, activeRunIds: [] });
      swarm.activateSwarmRun({
        groupId,
        runId,
        lifecycleOwner,
        prefixCacheKey,
        prefixGateMaxWaitMs: 250,
        start: async () => {
          started.push(runId);
          if (runId === "leader") {
            await leaderGate.promise;
          }
        },
        onStartFailure: () => true,
      });
    }

    await vi.advanceTimersByTimeAsync(10);
    expect(started).toEqual(["leader"]);

    await vi.advanceTimersByTimeAsync(250);
    expect(started).toEqual(["leader", "follower"]);

    leaderGate.resolve();
    swarm.releaseSwarmRun("leader");
    swarm.releaseSwarmRun("follower");
  });

  it("promotes the next sibling as leader if the leader fails before streaming, and unblocks on release", async () => {
    const lifecycleOwner = {};
    owners.push(lifecycleOwner);
    const groupId = "prefix-gate-failure";
    const prefixCacheKey = JSON.stringify(["anthropic", "claude-sonnet-4-6", "main"]);
    const started: string[] = [];
    const secondGate = createDeferredCore();

    for (const runId of ["run-1", "run-2", "run-3"]) {
      swarm.reserveSwarmRun({ groupId, runId, maxConcurrent: 4, activeRunIds: [] });
      swarm.activateSwarmRun({
        groupId,
        runId,
        lifecycleOwner,
        prefixCacheKey,
        start: async () => {
          started.push(runId);
          if (runId === "run-1") {
            throw new Error("leader startup failure");
          }
          if (runId === "run-2") {
            await secondGate.promise;
          }
        },
        onStartFailure: () => true,
      });
    }

    await nextTurn();
    await nextTurn();
    await nextTurn();
    // run-1 failed before streaming, so run-2 takes over as leader while run-3 stays gated.
    expect(started).toEqual(["run-1", "run-2"]);

    // Completing/releasing run-2 cleanly unblocks run-3 without waiting for the 15s timer.
    secondGate.resolve();
    await nextTurn();
    expect(swarm.releaseSwarmRun("run-2")).toBe(true);
    await nextTurn();
    await nextTurn();
    expect(started).toEqual(["run-1", "run-2", "run-3"]);
    expect(swarm.releaseSwarmRun("run-3")).toBe(true);
  });

  it("runs siblings immediately in parallel when prefixCacheKey is omitted", async () => {
    const lifecycleOwner = {};
    owners.push(lifecycleOwner);
    const groupId = "prefix-gate-none";
    const started: string[] = [];

    for (const runId of ["run-a", "run-b", "run-c"]) {
      swarm.reserveSwarmRun({ groupId, runId, maxConcurrent: 3, activeRunIds: [] });
      swarm.activateSwarmRun({
        groupId,
        runId,
        lifecycleOwner,
        start: async () => {
          started.push(runId);
        },
        onStartFailure: () => true,
      });
    }

    await nextTurn();
    await nextTurn();
    expect(started).toEqual(["run-a", "run-b", "run-c"]);
    for (const runId of started) {
      expect(swarm.releaseSwarmRun(runId)).toBe(true);
    }
  });
});
