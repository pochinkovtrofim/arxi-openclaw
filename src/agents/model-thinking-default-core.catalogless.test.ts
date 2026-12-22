import { expect, it } from "vitest";
import { resolveThinkingDefaultWithRuntimeCatalogCore } from "./model-thinking-default.js";

it("lets the selected runtime row win over the bundled fallback", async () => {
  const loadRuntimeCatalog = async () => [
    { provider: "deepseek", id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", reasoning: false },
  ];
  await expect(
    resolveThinkingDefaultWithRuntimeCatalogCore({
      cfg: {},
      provider: "deepseek",
      model: "deepseek-v4-pro",
      loadRuntimeCatalog,
    }),
  ).resolves.toBe("off");
});
