import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildAgentHarnessSupportContext } from "./support.js";

it("asks provider policy with the API the user configured, not an assumed one", () => {
  const config: OpenClawConfig = {
    models: {
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", apiKey: "synthetic-key", models: [] },
      },
    },
  };
  const context = buildAgentHarnessSupportContext({
    provider: "openai",
    modelId: "gpt-5.4",
    requestedRuntime: "codex",
    config,
  });
  expect(context.modelProvider?.runtimePolicy?.compatibleIds).toContain("codex");
});
