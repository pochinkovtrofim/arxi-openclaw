import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { resolveSharedAuthStoreOwnership, resolveSharedAuthStorePath } from "./path-resolve.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Ro auth directory relocation", () => {
  it("keeps an explicit agent directory outside durable shared state", () => {
    const stateDir = tempDirs.make("openclaw-shared-auth-store-");
    const runtimeAgentDir = tempDirs.make("openclaw-runtime-auth-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_AGENT_DIR: undefined,
      ARXI_AUTH_AGENT_DIR: runtimeAgentDir,
    };
    writeConfigMachineState("auth.sharedStore", { location: "state-db" }, { env });

    expect(resolveSharedAuthStoreOwnership(env)).toEqual({ location: "legacy-main" });
    expect(resolveSharedAuthStorePath(env)).toBe(
      path.join(runtimeAgentDir, "openclaw-agent.sqlite"),
    );
    expect(resolveSharedAuthStorePath(env)).not.toContain(stateDir);
  });
});
