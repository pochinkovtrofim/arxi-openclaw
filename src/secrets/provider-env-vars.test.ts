import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeCliPluginFixture } from "../cli/cli-fixtures.test-support.js";
import {
  getProviderEnvVarsCore,
  listKnownProviderAuthEnvVarNamesCore,
  listKnownSecretEnvVarNames,
  omitEnvKeysCaseInsensitive,
} from "./provider-env-vars.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

describe("provider env vars", () => {
  it.each(["GITHUB_TOKEN"])("audits %s without activating a provider", (name) => {
    expect(listKnownSecretEnvVarNames()).toContain(name);
    expect(listKnownProviderAuthEnvVarNamesCore()).not.toContain(name);
    expect(getProviderEnvVarsCore("github-copilot")).not.toContain(name);
  });

  it("omits env keys case-insensitively", () => {
    const env = omitEnvKeysCaseInsensitive(
      {
        OpenAI_Api_Key: "openai-secret",
        Github_Token: "gh-secret",
        OPENCLAW_API_KEY: "keep-me",
      },
      ["OPENAI_API_KEY", "GITHUB_TOKEN"],
    );

    expect(env.OpenAI_Api_Key).toBeUndefined();
    expect(env.Github_Token).toBeUndefined();
    expect(env.OPENCLAW_API_KEY).toBe("keep-me");
  });

  it("ignores prototype-chain keys when resolving provider env vars", () => {
    expect(getProviderEnvVarsCore("__proto__")).toStrictEqual([]);
    expect(getProviderEnvVarsCore("constructor")).toStrictEqual([]);
    expect(getProviderEnvVarsCore("openai")).toEqual(["CODEX_API_KEY", "OPENAI_API_KEY"]);
    expect(getProviderEnvVarsCore("anthropic")).toEqual([
      "ANTHROPIC_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
    ]);
  });

  it("uses the credential names declared by an installed provider", async () => {
    const root = directories.make("provider-env-");
    const keys = ["FAL_KEY", "FAL_API_KEY"];
    await writeCliPluginFixture(
      path.join(root, "fal"),
      "fixture-fal",
      {
        id: "fal",
        providers: ["fal"],
        setup: { providers: [{ id: "fal", envVars: keys }] },
      },
      'export default { id: "fal", register() {} };',
    );
    const env = {
      OPENCLAW_BUNDLED_PLUGINS_DIR: root,
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    };
    expect(getProviderEnvVarsCore("fal", { config: {}, env })).toEqual(keys);
    expect(getProviderEnvVarsCore("fal")).toEqual([]);
  });
});
