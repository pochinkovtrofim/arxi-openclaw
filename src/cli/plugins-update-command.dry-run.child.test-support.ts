import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { enableConsoleCapture } from "../logging/console.js";
import { flushLogger } from "../logging/logger.js";
import { ExitError } from "../runtime.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

function stateBytes(root: string) {
  return Object.fromEntries(
    listDirectoryTreeStrictSync(root)
      .filter(({ dirent }) => dirent.isFile())
      .map(({ relativePath }) => [
        relativePath,
        createHash("sha256")
          .update(fs.readFileSync(path.join(root, relativePath)))
          .digest("hex"),
      ]),
  );
}

const [, , entrypoint, stateDir, configPath, workspace, rootPath] = process.argv;
assert(entrypoint && stateDir && configPath);
if (entrypoint === "setup") {
  assert(workspace && rootPath);
  const { setupCommand } = await import("../commands/setup.js");
  const { cleanupSessionStateForTest } = await import("../test-utils/session-state-cleanup.js");
  try {
    await setupCommand({ workspace });
  } finally {
    await cleanupSessionStateForTest({ stateDir, rootPath });
  }
} else {
  const options = {
    label: "plugin-update-preview",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined, NODE_NO_WARNINGS: "1" },
  };
  await withOpenClawTestState(options, async (copied) => {
    fs.cpSync(stateDir, copied.stateDir, { recursive: true });
    assert.deepEqual(fs.readFileSync(copied.configPath), fs.readFileSync(configPath));
    const invalid = entrypoint.startsWith("invalid");
    const missingInclude = entrypoint.startsWith("missing include");
    const config = JSON.parse(fs.readFileSync(copied.configPath, "utf8"));
    const logPath = copied.statePath("preview.log");
    const logBytes = "existing log must survive preview\n";
    config.logging = { level: "info", file: logPath };
    if (invalid) {
      config.gateway.mode = "invalid-for-preview";
    }
    if (missingInclude) {
      config.$include = "missing-preview.json";
    }
    fs.writeFileSync(copied.configPath, JSON.stringify(config));
    fs.writeFileSync(logPath, logBytes);
    const before = stateBytes(copied.stateDir);
    const inspectionPath = copied.path("health-inspection.sqlite");
    fs.copyFileSync(resolveOpenClawStateSqlitePath(copied.env), inspectionPath);
    const inspection = new DatabaseSync(inspectionPath, { readOnly: true });
    try {
      assert.deepEqual(
        inspection
          .prepare("SELECT config_path FROM config_health_entries")
          .all()
          .map((row) => row.config_path),
        [configPath],
      );
    } finally {
      inspection.close();
    }
    enableConsoleCapture();
    if (entrypoint !== "cold handler") {
      const command = entrypoint.includes("hooks") ? "hooks" : "plugins";
      process.argv = [process.execPath, "openclaw", command, "update", "--all", "--dry-run"];
      if (missingInclude) {
        const { runMainOrRootHelp } = await import("../entry.js");
        await runMainOrRootHelp(process.argv);
        assert.equal(process.exitCode, 1);
        process.exitCode = 0;
      } else {
        const program = new Command().name("openclaw").exitOverride();
        const { registerPreActionHooks } = await import("./program/preaction.js");
        registerPreActionHooks(program, "0.0.0-test");
        if (command === "hooks") {
          const { registerHooksCli } = await import("./hooks-cli.js");
          registerHooksCli(program);
        } else {
          const { registerPluginsCli } = await import("./plugins-cli.js");
          registerPluginsCli(program);
        }
        let refused = false;
        try {
          await program.parseAsync(process.argv);
        } catch (error) {
          if (!invalid || !(error instanceof ExitError)) {
            throw error;
          }
          assert.equal(error.code, 1);
          refused = true;
        }
        assert.equal(refused, invalid);
      }
    } else {
      const { runPluginUpdateCommand } = await import("./plugins-update-command.js");
      await runPluginUpdateCommand({ ids: [], opts: { all: true, dryRun: true } });
    }
    await closeOpenClawStateDatabaseAsync();
    await flushLogger();
    assert.equal(fs.readFileSync(logPath, "utf8"), logBytes, "preview changed configured log");
    assert.deepEqual(stateBytes(copied.stateDir), before, "preview changed copied state");
  });
}
