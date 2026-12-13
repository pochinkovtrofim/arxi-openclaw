import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coercePluginDoctorContractModule,
  type PluginDoctorContractModule,
} from "../plugins/doctor-contract-module.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import {
  createLegacyStateMigrationStepReceipt,
  throwIfDoctorStateMigrationRefused,
} from "./state-migrations.messages.js";
import { createPluginDoctorStateMigrationContext } from "./state-migrations.plugin-doctor-context.js";

const tempDirs = createTrackedTempDirs();

afterEach(async () => {
  vi.restoreAllMocks();
  await tempDirs.cleanup();
});

it("continues Doctor when the retired Memory Core QMD workspace cleanup fails", async () => {
  const pluginId = "memory-core";
  const migrationId = "memory-core-qmd-workspace-retired";
  const { stateMigrations } = coercePluginDoctorContractModule(
    await vi.importActual<PluginDoctorContractModule>(
      path.resolve("extensions", "memory-core", "doctor-contract-api.ts"),
    ),
  );
  const stateDir = await tempDirs.make("openclaw-derived-cleanup-");
  const artifactPath = path.join(stateDir, "agents", "main", "qmd");
  await fs.mkdir(artifactPath, { recursive: true });
  const config: OpenClawConfig = {};
  const env = { ...process.env, HOME: stateDir, OPENCLAW_STATE_DIR: stateDir };
  const params = {
    config,
    env,
    stateDir,
    oauthDir: path.join(stateDir, "credentials"),
    context: createPluginDoctorStateMigrationContext({ pluginId, env, config }),
  };
  const migration = expectDefined(
    stateMigrations?.find((entry) => entry.id === migrationId),
    migrationId,
  );
  const removalError = new Error("synthetic cleanup permission denied");
  const remove = fs.rmdir;
  vi.spyOn(fs, "rmdir").mockImplementation(async (target) => {
    if (target === artifactPath) {
      throw removalError;
    }
    return remove(target);
  });

  const receipt = createLegacyStateMigrationStepReceipt(
    {
      id: migrationId,
      phase: "final",
      source: [{ kind: "path", path: artifactPath }],
      target: [],
      requiredness: "required",
      reversibility: "not-applicable",
    },
    await migration.migrateLegacyState(params),
  );

  await expect(fs.readdir(artifactPath)).resolves.toEqual([]);
  const warnings = receipt.warnings.join("\n");
  expect(warnings).toContain("retired Memory Core QMD workspace");
  expect(warnings).toContain(removalError.message);
  expect(() => throwIfDoctorStateMigrationRefused([receipt])).not.toThrow();
  expect(receipt.outcome).toBe("warning");
  expect(warnings).toContain("openclaw doctor --fix");

  vi.restoreAllMocks();
  expect((await migration.migrateLegacyState(params)).warnings).toEqual([]);
  await expect(fs.stat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
});
