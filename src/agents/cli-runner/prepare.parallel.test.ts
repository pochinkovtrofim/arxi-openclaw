import { afterEach, beforeEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
} from "../cli-runner.test-helpers.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

beforeEach(() => {
  const backend = buildAnthropicCliBackend();
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        ...backend,
        pluginId: "anthropic",
        runtimeArtifact: undefined,
      },
    ],
  });
  setRuntimeConfigSnapshot({});
  fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
});

afterEach(async () => {
  resetGlobalHookRunner();
  await fixture?.cleanup();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
  clearRuntimeConfigSnapshot();
});

it("loads bootstrap files concurrently with prompt-build hooks", async () => {
  const bootstrapStarted = createDeferredCore();
  const hookFinished = createDeferredCore();
  let bootstrapSawHookPending = false;

  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    resolveBootstrapContextForRun: async () => {
      bootstrapSawHookPending = true;
      bootstrapStarted.resolve();
      return { bootstrapFiles: [], contextFiles: [] };
    },
    getActiveMcpLoopbackRuntime: () => ({
      port: 31783,
      ownerToken: "fixture-owner",
    }),
    mintMcpLoopbackClientGrant: createTestMcpLoopbackClientGrant,
    bindMcpLoopbackClientGrantAdmission: () => true,
    revokeMcpLoopbackClientGrant: () => true,
    revokeMintedMcpLoopbackClientGrant: () => true,
    resolveMcpLoopbackPolicyTools,
    resolveMcpLoopbackScopedTools,
    resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
    prepareClaudeCliSkillsPlugin: async () => ({
      args: [],
      cleanup: async () => {},
    }),
    getCliLiveSessionGeneration: () => undefined,
    loadManifestModelCatalog: () => [],
  });

  // If bootstrap waited for prompt-build hooks, awaiting bootstrapStarted here would deadlock.
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        handler: async () => {
          await bootstrapStarted.promise;
          hookFinished.resolve();
          return { appendContext: "hook-context" };
        },
      },
    ]),
  );

  const prepared = await fixture.prepare({
    provider: "claude-cli",
    model: "claude-opus-5-5",
    prompt: "hello",
  });
  await hookFinished.promise;
  expect(bootstrapSawHookPending).toBe(true);
  expect(prepared.promptContext?.appendContext).toContain("hook-context");
});
