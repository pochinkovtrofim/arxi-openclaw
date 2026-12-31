import { createTestEntrypoint } from "./runtime-entrypoint.test-support.ts";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.ts";
export { nativeWorkerLifecycleEntrypoint } from "./worker-native-lifecycle.runtime.test-support.ts";

const entrypoint = createTestEntrypoint(import.meta.url, "infra");

export const nativeProcessTestEntrypoints = {
  acpClient: entrypoint("../acp/client", "acp/client.js"),
  backupDatabaseDiscovery: runtimeProcessEntrypoints.backupDatabaseDiscovery,
  databaseBackup: runtimeProcessEntrypoints.databaseBackup,
  updatePostgresState: runtimeProcessEntrypoints.updatePostgresState,
  tailscale: entrypoint("tailscale"),
  diagnosticsTimeline: entrypoint("diagnostics-timeline"),
  managedCommandCustody: entrypoint("update-managed-command-custody"),
  outboundCustody: entrypoint("state-migrations.outbound-custody.child.test-support"),
  turnObjectCensus: entrypoint("turn-object-census.test-support"),
  fsSafeCore: entrypoint("fs-safe"),
  fsSafeEnv: entrypoint("fs-safe-env"),
  configEnvVars: entrypoint("../config/config-env-vars", "config/config-env-vars.js"),
  memoryFsUtils: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../packages/memory-host-sdk/src/host/fs-utils",
    distWorkerPath: "test-support/memory-fs-utils.js",
  },
  toolsServePostgresState: entrypoint(
    "../mcp/tools-serve-engine-selection.postgres.test-support",
    "mcp/tools-serve-engine-selection.postgres.test-support.js",
  ),
} as const;
