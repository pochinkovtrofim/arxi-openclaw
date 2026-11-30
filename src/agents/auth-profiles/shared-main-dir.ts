import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";

/**
 * Ro's host imports every model login of an Owner VM into one process-wide lease directory.
 * That lease is the shared-main store; durable state never owns logins there. Worker
 * contexts carry a reduced environment, so the process environment also counts: the lease
 * is process-scoped, and an explicit environment in a leased process cannot opt out of it.
 */
export function resolveRuntimeAuthLeaseDir(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.ARXI_AUTH_AGENT_DIR?.trim() || process.env.ARXI_AUTH_AGENT_DIR?.trim() || undefined;
}

/** Resolve the shipped shared-main auth store, including its supported relocation. */
export function resolveSharedMainAuthAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = resolveRuntimeAuthLeaseDir(env) || env.OPENCLAW_AGENT_DIR?.trim();
  return configured
    ? resolveUserPath(configured, env)
    : path.join(resolveStateDir(env), "agents", LEGACY_IMPLICIT_AGENT_ID, "agent");
}
