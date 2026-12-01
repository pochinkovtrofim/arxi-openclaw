import path from "node:path";
import { resolveRuntimeAuthLeaseDir } from "../../agents/auth-profiles/shared-main-dir.js";
import type { OpenClawStateDatabaseOptions } from "../../state/openclaw-state-db.js";
import { resolveUserPath } from "../../utils.js";

const ARXI_SECRET_STORE_DATABASE = "openclaw-secrets.sqlite";

export function resolveSecretStoreDatabase(
  database?: OpenClawStateDatabaseOptions,
  env: NodeJS.ProcessEnv = process.env,
): OpenClawStateDatabaseOptions {
  if (database) {
    return database;
  }
  const credentialLease = resolveRuntimeAuthLeaseDir(env);
  return credentialLease
    ? { path: path.join(resolveUserPath(credentialLease, env), ARXI_SECRET_STORE_DATABASE), env }
    : {};
}
