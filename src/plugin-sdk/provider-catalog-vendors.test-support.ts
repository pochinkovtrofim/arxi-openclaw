import path from "node:path";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeArtifacts } from "../plugins/public-surface.test-support.js";
import { buildCatalogModel } from "./provider-catalog.test-support.js";

// Ro omits these plugins. Discover their metadata through real manifests so both
// the live listing and saved model defaults see the same vendor capabilities.
export function useVendorCatalogs() {
  const root = useAutoCleanupTempDirTracker(afterAll).make("openclaw-vendor-catalogs-");
  const mistral = ["mistral-5-nano", "mistral-5-flash"].map((id) =>
    buildCatalogModel(id, {
      input: ["text", "image"],
      reasoning: true,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_048_576,
      maxTokens: 16_384,
      thinkingLevelMap: {
        off: "low",
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
      compat: {
        defaultThinkingLevel: "high",
        thinkingRequired: true,
        thinkingLevels: ["low", "high", "max"],
        supportsTemperature: false,
      },
    }),
  );
  const deepseek = [buildCatalogModel("deepseek-v4-pro", { reasoning: true })];
  for (const [id, models] of Object.entries({ mistral, deepseek })) {
    writeArtifacts(path.join(root, id), {
      "package.json": {
        name: `@fixture/${id}`,
        version: "1.0.0",
        openclaw: { extensions: ["./index.ts"] },
      },
      "index.ts": 'throw new Error("Vendor discovery must read metadata only");\n',
      "openclaw.plugin.json": {
        id,
        configSchema: { type: "object" },
        providers: [id],
        modelCatalog: {
          discovery: { [id]: "static" },
          providers: {
            [id]: {
              api: "openai-completions",
              baseUrl: `https://${id}.example/v1`,
              family: id,
              models,
            },
          },
        },
      },
    });
  }
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", root);
    vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS", "1");
  });
  afterEach(() => vi.unstubAllEnvs());
}
