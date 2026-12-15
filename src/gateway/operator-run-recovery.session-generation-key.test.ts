import { describe, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuthForConfig } from "./auth-resolve.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import {
  createOperatorRecoveryFixture,
  expectCurrent,
} from "./operator-run-recovery.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { SharedGatewaySessionGenerationState } from "./server-shared-auth-generation.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

function tokenConfig(token: string, sessionGenerationKey?: string): OpenClawConfig {
  return {
    gateway: {
      auth: { mode: "token", token, ...(sessionGenerationKey ? { sessionGenerationKey } : {}) },
    },
  };
}

function generation(config: OpenClawConfig) {
  return resolveSharedGatewaySessionGeneration(
    resolveGatewayAuthForConfig({ config }),
    config.gateway?.trustedProxies,
  );
}

describe("shared session generation key", () => {
  it("keeps the generation across token changes and changes it with the key", () => {
    const keyed = generation(tokenConfig("first-start-token", "owner-key"));
    expect(keyed).toBeDefined();
    expect(generation(tokenConfig("second-start-token", "owner-key"))).toBe(keyed);
    expect(generation(tokenConfig("first-start-token", "other-key"))).not.toBe(keyed);
    expect(generation(tokenConfig("first-start-token"))).not.toBe(keyed);
    expect(generation(tokenConfig("owner-key"))).not.toBe(keyed);
  });

  it("derives the generation from the secret when no key is set", () => {
    expect(generation(tokenConfig("first-start-token"))).toBe(
      generation(tokenConfig("first-start-token")),
    );
    expect(generation(tokenConfig("second-start-token"))).not.toBe(
      generation(tokenConfig("first-start-token")),
    );
    expect(generation({ gateway: { auth: { mode: "token", sessionGenerationKey: "k" } } })).toBe(
      undefined,
    );
  });

  /** A shared-token automation saved before a restart, restored by a Gateway with `next`. */
  async function restoreAfterRestart(saved: OpenClawConfig, next: OpenClawConfig) {
    return withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const profile = ensureProfileForEmail("keyed-automation@example.test");
      setRuntimeConfigSnapshot(saved);
      const before = createContext();
      before.sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState({
        current: generation(saved),
        required: null,
      });
      const fixture = await createOperatorRecoveryFixture({
        stateDir: state.stateDir,
        context: before,
        profileId: profile.id,
        config: saved,
        sharedGeneration: generation(saved),
      });
      expect(fixture.snapshot.sharedGeneration).toBe(generation(saved));
      const source = decodeQueuedOperatorRecoverySource({
        kind: "gateway",
        snapshot: structuredClone(fixture.snapshot),
      });

      setRuntimeConfigSnapshot(next);
      const after = createContext();
      after.getRuntimeConfig = () => next;
      after.resolveGatewayContext = () => after;
      after.sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState({
        current: generation(next),
        required: null,
      });
      const restored = await restoreGatewayQueuedOperatorRecovery({
        source,
        context: after,
        assertCurrent: () => {},
      });
      try {
        expectCurrent(restored.authority);
      } finally {
        restored.release();
      }
      return "admitted";
    });
  }

  it("admits a saved shared-token source after a restart with a new token and the same key", async () => {
    await expect(
      restoreAfterRestart(
        tokenConfig("first-start-token", "owner-key"),
        tokenConfig("second-start-token", "owner-key"),
      ),
    ).resolves.toBe("admitted");
  });

  it.each([
    { change: "key", next: tokenConfig("first-start-token", "other-key") },
    { change: "token without a key", next: tokenConfig("second-start-token") },
  ])("refuses a saved shared-token source after a $change change", async ({ next }) => {
    const saved =
      next.gateway?.auth?.sessionGenerationKey === undefined
        ? tokenConfig("first-start-token")
        : tokenConfig("first-start-token", "owner-key");
    await expect(restoreAfterRestart(saved, next)).rejects.toThrow(OperatorRefusalError);
  });
});
