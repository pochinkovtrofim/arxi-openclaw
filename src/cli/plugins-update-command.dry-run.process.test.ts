import { afterAll, beforeAll, expect, it } from "vitest";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "../../test/vitest/vitest.timeouts.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { updateExecutorEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";

let original: Awaited<ReturnType<typeof createOpenClawTestState>>;

function childOptions(entrypoint: string, env: NodeJS.ProcessEnv = process.env) {
  const preview = resolveRuntimeWorkerUrl(updateExecutorEntrypoints.pluginPreview);
  return {
    nodeArgs: [
      ...resolveRuntimeWorkerArgv(preview),
      entrypoint,
      original.stateDir,
      original.configPath,
      original.workspaceDir,
      original.root,
    ],
    env: { ...env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined },
  };
}

beforeAll(async () => {
  original = await createOpenClawTestState({
    label: "plugin-update-preview-original",
    applyEnv: false,
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined, NODE_NO_WARNINGS: "1" },
  });
  const child = childOptions("setup", original.env);
  const code = await runManagedCommand({
    bin: process.execPath,
    args: child.nodeArgs,
    env: child.env,
    timeoutMs: DEFAULT_VITEST_TEST_TIMEOUT_MS,
    requireProcessTreeExit: process.platform !== "win32",
  });
  expect(code).toBe(0);
});

afterAll(async () => original?.cleanup());

it.each([
  "CLI startup",
  "hooks CLI startup",
  "cold handler",
  "invalid CLI startup",
  "invalid hooks CLI startup",
  "missing include CLI entry",
  "missing include hooks CLI entry",
])(
  "does not change copied config or state during plugin update preview through %s",
  async (entrypoint) => {
    const result = await runCliProcessChild(childOptions(entrypoint));
    expect(result.code, result.stderr).toBe(0);
    if (entrypoint.startsWith("missing include")) {
      expect(result.stderr).toContain("missing-preview.json");
    } else if (entrypoint.startsWith("invalid")) {
      expect(result.stderr).toContain(
        "Cannot update plugins or hooks while the config is invalid.",
      );
      expect(result.stderr).toContain("openclaw.json");
      expect(result.stderr).toContain("gateway.mode");
      expect(result.stdout + result.stderr).not.toContain("doctor --fix");
    } else {
      expect(result.stdout).toContain("No tracked plugins or hook packs to update.");
    }
  },
);
