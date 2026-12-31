import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import { collectEnabledInsecureOrDangerousFlagsFromContracts } from "./dangerous-config-flags-core.js";
import { collectEnabledInsecureOrDangerousFlags } from "./dangerous-config-flags.js";

const dangerousFlags = [{ path: "mode", equals: "danger" }];
const pluginEntries = { "workspace-danger": { config: { mode: "danger" } } };

function writeDangerousPlugin(
  root: string,
  id: string,
  flags: { path: string; equals: string | boolean }[],
) {
  const pluginDir = path.join(root, id);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "index.js"), "export default {};\n");
  fs.writeFileSync(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify({
      id,
      configSchema: { type: "object", additionalProperties: true },
      configContracts: { dangerousFlags: flags },
    }),
  );
}

describe("collectEnabledInsecureOrDangerousFlags", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.unstubAllEnvs());

  // Ro omits these bundles. Let discovery read their original flag declarations.
  function installBundledFlag(id: string, field: string, equals: string | boolean) {
    const root = tempDirs.make("openclaw-dangerous-bundled-");
    writeDangerousPlugin(root, id, [{ path: field, equals }]);
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
    vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", root);
  }

  it.each([true, false, undefined])(
    "reports the bundled voice-call signature override only when enabled (%s)",
    (skipSignatureVerification) => {
      installBundledFlag("voice-call", "skipSignatureVerification", true);
      const flags = collectEnabledInsecureOrDangerousFlags({
        plugins: {
          entries: {
            "voice-call": {
              config: skipSignatureVerification === undefined ? {} : { skipSignatureVerification },
            },
          },
        },
      });
      expect(
        flags.includes("plugins.entries.voice-call.config.skipSignatureVerification=true"),
      ).toBe(skipSignatureVerification === true);
    },
  );

  it.each(["malformed", "rosterless"])(
    "finds workspace plugin flags with a %s roster",
    (roster) => {
      const workspace = tempDirs.make("openclaw-dangerous-workspace-");
      writeDangerousPlugin(
        path.join(workspace, ".openclaw", "extensions"),
        "workspace-danger",
        dangerousFlags,
      );
      const malformed = roster === "malformed";
      const agents: OpenClawConfig["agents"] = { defaults: { workspace } };
      if (malformed) {
        installBundledFlag("acpx", "permissionMode", "approve-all");
        agents.entries = {
          alpha: { workspace: tempDirs.make("openclaw-dangerous-explicit-workspace-") },
          beta: {},
        };
      }
      const flags = collectEnabledInsecureOrDangerousFlags({
        agents,
        plugins: {
          entries: {
            ...pluginEntries,
            ...(malformed ? { acpx: { config: { permissionMode: "approve-all" } } } : {}),
          },
        },
      });
      expect(flags).toContain("plugins.entries.workspace-danger.config.mode=danger");
      if (malformed) {
        expect(flags).toContain("plugins.entries.acpx.config.permissionMode=approve-all");
      }
    },
  );

  it("ignores plugin config values that are not declared as dangerous", () => {
    const configContractsById = new Map([["other", { configContracts: { dangerousFlags } }]]);
    expect(
      collectEnabledInsecureOrDangerousFlagsFromContracts(
        { plugins: { entries: { other: { config: { mode: "safe" } } } } },
        { configContractsById },
      ),
    ).toStrictEqual([]);
  });

  it("collects dangerous sandbox, hook, browser, and fs flags", () => {
    const flags = collectEnabledInsecureOrDangerousFlagsFromContracts({
      agents: {
        defaults: {
          sandbox: {
            docker: {
              dangerouslyAllowReservedContainerTargets: true,
              dangerouslyAllowContainerNamespaceJoin: true,
            },
          },
        },
        entries: { worker: { sandbox: { docker: { dangerouslyAllowExternalBindSources: true } } } },
      },
      hooks: { allowRequestSessionKey: true },
      browser: { ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } },
      tools: { fs: { workspaceOnly: false } },
    });

    expect(flags).toStrictEqual([
      "hooks.allowRequestSessionKey=true",
      "browser.ssrfPolicy.dangerouslyAllowPrivateNetwork=true",
      "tools.fs.workspaceOnly=false",
      "agents.defaults.sandbox.docker.dangerouslyAllowReservedContainerTargets=true",
      "agents.defaults.sandbox.docker.dangerouslyAllowContainerNamespaceJoin=true",
      "agents.entries.worker.sandbox.docker.dangerouslyAllowExternalBindSources=true",
    ]);
  });

  it("keeps legacy list indices for id-less dangerous sandbox rows", () => {
    const cfg: Omit<OpenClawConfig, "agents"> & {
      agents?: NonNullable<OpenClawConfig["agents"]> & { list?: Record<string, unknown>[] };
    } = {
      agents: {
        list: [
          { id: "worker" },
          { sandbox: { docker: { dangerouslyAllowContainerNamespaceJoin: true } } },
        ],
      },
    };
    expect(collectEnabledInsecureOrDangerousFlagsFromContracts(cfg)).toContain(
      "agents.list.1.sandbox.docker.dangerouslyAllowContainerNamespaceJoin=true",
    );
  });
});
