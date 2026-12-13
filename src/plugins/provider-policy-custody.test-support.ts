import fs from "node:fs";
import path from "node:path";
import { withEnvAsync } from "../test-utils/env.js";
import { withPluginMetadataSnapshotScope } from "./current-plugin-metadata-snapshot.js";
import { loadPluginManifest } from "./manifest.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { writeArtifacts } from "./public-surface.test-support.js";

/** Direct and OpenRouter wire ids identify the same logical Arcee catalog model. */
export function writeArceePolicyPlugin(pluginRoot: string) {
  writeArtifacts(pluginRoot, {
    "provider-policy-api.ts": `export function normalizeModelCatalogId({ provider, modelId }) {
  if (provider.trim().toLowerCase() !== "arcee") return undefined;
  const id = modelId.trim();
  return id.startsWith("arcee-ai/") ? id.slice("arcee-ai/".length) : id;
}
`,
    "package.json": {
      name: "@openclaw/arcee-provider",
      version: "2026.11.10",
      type: "module",
      openclaw: { extensions: ["./index.ts"] },
    },
    "openclaw.plugin.json": {
      id: "arcee",
      providers: ["arcee"],
      providerAuthAliases: {
        arcee: {
          provider: "openrouter",
          baseUrls: ["https://openrouter.ai/api/v1", "https://openrouter.ai/v1"],
        },
      },
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    },
  });
}

/** Doctor reads model identity under source custody; an official npm provider owns that policy. */
export async function withInstalledOfficialProviderCustody<T>(
  root: string,
  run: (snapshot: PluginMetadataSnapshot) => Promise<T>,
): Promise<T> {
  const bundled = path.join(root, "bundled");
  const pluginRoot = path.join(root, "installed", "arcee");
  fs.mkdirSync(bundled, { recursive: true });
  writeArceePolicyPlugin(pluginRoot);
  const loaded = loadPluginManifest(pluginRoot);
  if (!loaded.ok) {
    throw new Error(loaded.error);
  }
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "arcee",
        origin: "global",
        rootDir: pluginRoot,
        providers: ["arcee"],
        providerAuthAliases: loaded.manifest.providerAuthAliases,
        trustedOfficialInstall: true,
      },
    ],
  });
  return await withEnvAsync(
    { OPENCLAW_BUNDLED_PLUGINS_DIR: bundled, OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1" },
    () =>
      withPluginMetadataSnapshotScope(snapshot, () =>
        withPluginGenerationSourceCustody(() => run(snapshot)),
      ),
  );
}
