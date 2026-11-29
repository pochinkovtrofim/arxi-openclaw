// Verifies full-only runtime capabilities are adopted from the active registry, and only with
// Gateway subagent binding for the ones that need it.
import { beforeEach, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  loadPluginMetadataSnapshot: vi.fn(),
  getActivePluginRegistry: vi.fn(),
  getActivePluginRegistryWorkspaceDir: vi.fn(),
  loadPluginRegistryHandle: vi.fn(),
  adoptRuntimeContextEngineRegistrations: vi.fn((target: unknown) => target),
  adoptRuntimeWidgetPresenterRegistrations: vi.fn((target: unknown) => target),
  adoptRuntimeToolPolicyRegistrations: vi.fn((target: unknown) => target),
  resolveAgentRuntimePluginLoadPlan: vi.fn(),
  resolveAgentRuntimePluginSelections: vi.fn(
    (_config: unknown, selections: readonly unknown[]) => selections,
  ),
  resolveAgentHarnessOwnerPluginIds: vi.fn(() => ["codex"]),
}));

vi.mock("../context-engine/registry.js", () => ({
  adoptRuntimeContextEngineRegistrations: hoisted.adoptRuntimeContextEngineRegistrations,
}));

vi.mock("../plugins/runtime.js", () => ({
  getActivePluginRegistry: hoisted.getActivePluginRegistry,
  getActivePluginRegistryWorkspaceDir: hoisted.getActivePluginRegistryWorkspaceDir,
}));

vi.mock("../plugins/widget-presenters.js", () => ({
  adoptRuntimeWidgetPresenterRegistrations: hoisted.adoptRuntimeWidgetPresenterRegistrations,
}));

vi.mock("../plugins/tool-policy-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tool-policy-runtime.js")>()),
  adoptRuntimeToolPolicyRegistrations: hoisted.adoptRuntimeToolPolicyRegistrations,
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", () => ({
  loadPluginMetadataSnapshot: hoisted.loadPluginMetadataSnapshot,
}));

// mock-isolation: registry planning tests own loaded values and must not execute plugin code.
vi.mock("../plugins/loader.js", () => ({
  loadPluginRegistryHandle: hoisted.loadPluginRegistryHandle,
  loadOpenClawPluginsAsync: async (...args: unknown[]) => hoisted.loadPluginRegistryHandle(...args),
}));

vi.mock("./harness/runtime-plugin-load-plan.js", () => ({
  resolveAgentHarnessOwnerPluginIds: hoisted.resolveAgentHarnessOwnerPluginIds,
  resolveAgentRuntimePluginLoadPlan: hoisted.resolveAgentRuntimePluginLoadPlan,
  resolveAgentRuntimePluginSelections: hoisted.resolveAgentRuntimePluginSelections,
}));

import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { loadAgentRuntimePluginRegistryHandle } from "./runtime-plugins.js";

beforeEach(() => {
  for (const mock of Object.values(hoisted)) {
    mock.mockReset();
  }
  hoisted.loadPluginMetadataSnapshot.mockImplementation((params: { workspaceDir?: string }) => ({
    workspaceDir: params.workspaceDir ?? "/tmp/gateway-workspace",
    index: { installRecords: {}, plugins: [] },
    manifestRegistry: { diagnostics: [], plugins: [] },
    discovery: { candidates: [], diagnostics: [] },
    pluginIds: undefined,
  }));
  hoisted.loadPluginRegistryHandle.mockImplementation(() => createEmptyPluginRegistry());
  hoisted.adoptRuntimeContextEngineRegistrations.mockImplementation((target) => target);
  hoisted.adoptRuntimeWidgetPresenterRegistrations.mockImplementation((target) => target);
  hoisted.adoptRuntimeToolPolicyRegistrations.mockImplementation((target) => target);
  hoisted.resolveAgentRuntimePluginSelections.mockImplementation(
    (_config, selections) => selections,
  );
  hoisted.resolveAgentRuntimePluginLoadPlan.mockImplementation(({ config }) => ({
    config,
    pluginIds: ["codex", "memory-core"],
  }));
});

it.each([false, true])(
  "adopts full-only runtime capabilities with gateway binding=%s",
  (allowGatewaySubagentBinding) => {
    const activeRegistry = createEmptyPluginRegistry();
    const primaryRegistry = createEmptyPluginRegistry();
    const contextEnginesAdopted = { handle: "context-engines" };
    const presentersAdopted = { handle: "presenters" };
    const onPrimaryRegistry = vi.fn();
    hoisted.loadPluginRegistryHandle.mockReturnValue(primaryRegistry);
    hoisted.getActivePluginRegistry.mockReturnValue(activeRegistry);
    hoisted.adoptRuntimeContextEngineRegistrations.mockReturnValue(contextEnginesAdopted);
    hoisted.adoptRuntimeWidgetPresenterRegistrations.mockReturnValue(presentersAdopted);

    expect(
      loadAgentRuntimePluginRegistryHandle(
        { config: {}, workspaceDir: "/tmp/workspace", allowGatewaySubagentBinding },
        onPrimaryRegistry,
      ),
    ).toBe(presentersAdopted);
    if (allowGatewaySubagentBinding) {
      expect(hoisted.adoptRuntimeToolPolicyRegistrations).toHaveBeenCalledWith(
        primaryRegistry,
        activeRegistry,
        {},
      );
    } else {
      expect(hoisted.adoptRuntimeToolPolicyRegistrations).not.toHaveBeenCalled();
    }
    expect(onPrimaryRegistry).toHaveBeenCalledExactlyOnceWith(primaryRegistry);
    expect(hoisted.adoptRuntimeContextEngineRegistrations).toHaveBeenCalledWith(
      primaryRegistry,
      activeRegistry,
    );
    expect(hoisted.adoptRuntimeWidgetPresenterRegistrations).toHaveBeenCalledWith(
      contextEnginesAdopted,
      activeRegistry,
    );
    expect(hoisted.loadPluginRegistryHandle).toHaveBeenCalledWith(
      expect.not.objectContaining({ onlyPluginIds: expect.anything() }),
    );
  },
);
