import assert from "node:assert/strict";
import type { OpenClawPluginService } from "openclaw/plugin-sdk/core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect, it, vi } from "vitest";
import plugin from "../index.js";
import { markMemoryIndexingLive, retainMemoryIndexingAgents } from "./memory/lifecycle.js";

// mock-isolation: Index preparation waits for storage admission after service startup.
const manager = vi.hoisted(() => vi.fn());
vi.mock("./runtime-provider.js", () => ({
  createMemoryRuntime: () => ({ getMemorySearchManager: manager }),
}));

it("keeps retired dreaming work out of startup and never waits on the index it restores", async () => {
  const config = {
    agents: { entries: { main: {}, other: {} } },
    plugins: { slots: { memory: "memory-core" } },
  };
  const services: string[] = [];
  let index: OpenClawPluginService | undefined;
  const api = createTestPluginApi({
    id: "memory-core",
    config,
    registerService(service) {
      services.push(service.id);
      if (service.id === "memory-core-index") {
        assert(service.apiVersion !== 2 && service.apiVersion !== 3);
        index = service;
      }
    },
  });
  const tasks: unknown[] = [];
  api.lifecycle.runInBackgroundContext = (run) => {
    const task = run();
    tasks.push(task);
    return task;
  };
  const ready = createDeferred<void>();
  manager.mockImplementation(async () => {
    await ready.promise;
    return { manager: null };
  });
  retainMemoryIndexingAgents([]);
  try {
    plugin.register(api);
    expect(services.some((name) => name.includes("dreaming"))).toBe(false);
    assert(index);
    markMemoryIndexingLive("main");
    const started = index.start({ config, stateDir: "unused", logger: api.logger });
    expect(started).toBeUndefined();
    await vi.waitFor(() => expect(manager).toHaveBeenCalledOnce());
    expect(manager).toHaveBeenCalledWith({ cfg: config, agentId: "main" });
    expect(tasks).toHaveLength(1);
  } finally {
    ready.resolve();
    await Promise.all(tasks);
    retainMemoryIndexingAgents([]);
  }
});
