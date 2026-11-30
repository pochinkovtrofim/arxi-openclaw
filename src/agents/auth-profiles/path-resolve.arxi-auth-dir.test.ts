import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { withEnvAsync } from "../../test-utils/env.js";
import * as pathResolve from "./path-resolve.js";
import {
  getPreparedSharedAuthStoreOwnership,
  noteCommittedSharedAuthStoreOwnership,
  inspectSharedAuthStoreOwnership,
  prepareSharedAuthStoreOwnership,
  reloadSharedAuthStoreOwnership,
  resolveSharedAuthStoreOwnership,
  resolveSharedAuthStoreOwnershipAsync,
  resolveSharedAuthStorePath,
} from "./path-resolve.js";
import * as nativeResolve from "./path-resolve.native.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const legacyMain = { location: "legacy-main" };

/**
 * An Owner whose durable state recorded "state-db" (a runtime before the lease fix flipped it on
 * the first login write) while the host's credential lease holds the only login.
 */
function leaseRoot() {
  const stateDir = tempDirs.make("openclaw-shared-auth-store-");
  const leaseDir = tempDirs.make("openclaw-runtime-auth-");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_AGENT_DIR: undefined,
    ARXI_AUTH_AGENT_DIR: leaseDir,
  };
  return { stateDir, leaseDir, env };
}

describe("Ro auth directory relocation", () => {
  it("keeps an explicit agent directory outside durable shared state", () => {
    const { stateDir, leaseDir, env } = leaseRoot();
    writeConfigMachineState("auth.sharedStore", { location: "state-db" }, { env });

    expect(resolveSharedAuthStoreOwnership(env)).toEqual(legacyMain);
    expect(resolveSharedAuthStorePath(env)).toBe(path.join(leaseDir, "openclaw-agent.sqlite"));
    expect(resolveSharedAuthStorePath(env)).not.toContain(stateDir);
  });

  it("answers every ownership question with the lease, whatever durable state recorded", async () => {
    const { env } = leaseRoot();
    writeConfigMachineState("auth.sharedStore", { location: "state-db" }, { env });
    await withEnvAsync(env, async () => {
      // Worker contexts drop ARXI_AUTH_AGENT_DIR from their environment; the process keeps it.
      const context = captureOpenClawStateWorkerContext({ env });
      const answers = [
        resolveSharedAuthStoreOwnership(env),
        getPreparedSharedAuthStoreOwnership(env),
        inspectSharedAuthStoreOwnership(env),
        prepareSharedAuthStoreOwnershipForNative(env),
        await prepareSharedAuthStoreOwnership(env),
        await resolveSharedAuthStoreOwnershipAsync(context),
        await reloadSharedAuthStoreOwnership(env),
      ];
      // A stale publication cannot outvote the lease either.
      noteCommittedSharedAuthStoreOwnership({ location: "state-db" }, env);
      answers.push(getPreparedSharedAuthStoreOwnership(env)!, resolveSharedAuthStoreOwnership(env));
      for (const answer of answers) {
        expect(answer).toEqual(legacyMain);
      }
      // Bootstrap and binding checks compare prepared ownership by identity.
      expect(new Set(answers).size).toBe(1);
    });
  });

  it("names every ownership export in the lease test above", () => {
    // A new resolver must answer for the lease too: add it to the test above, then here.
    const covered = [
      "getPreparedSharedAuthStoreOwnership",
      "inspectSharedAuthStoreOwnership",
      "noteCommittedSharedAuthStoreOwnership",
      "prepareSharedAuthStoreOwnership",
      "prepareSharedAuthStoreOwnershipForNative",
      "reloadSharedAuthStoreOwnership",
      "resolveSharedAuthStoreOwnership",
      "resolveSharedAuthStoreOwnershipAsync",
    ];
    // Pure value parsing; every caller above answers for the lease before it parses.
    const parsers = ["parseSharedAuthStoreOwnership"];
    const exported = [...Object.keys(pathResolve), ...Object.keys(nativeResolve)].filter((name) =>
      /Ownership/.test(name),
    );
    expect(exported.toSorted()).toEqual([...covered, ...parsers].toSorted());
  });
});
