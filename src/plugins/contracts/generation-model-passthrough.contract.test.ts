import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { capturePluginRegistration } from "../../plugin-sdk/plugin-test-runtime.js";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "../../plugin-sdk/provider-http-test-mocks.js";

const UNLISTED_MODEL = "openclaw-unlisted-model-7";
const sentinel = new Error("provider request intercepted");
const { postJsonRequestMock, postMultipartRequestMock, fetchWithTimeoutMock } =
  getProviderHttpMocks();
installProviderHttpMockCleanup();
afterEach(() => vi.unstubAllGlobals());

const extensions = fileURLToPath(new URL("../../../extensions/", import.meta.url));
const fixtures = fs.readdirSync(extensions).flatMap((dir) => {
  const manifestPath = path.join(extensions, dir, "openclaw.plugin.json");
  if (!fs.existsSync(manifestPath)) {
    return [];
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  return (["image", "video"] as const).flatMap((kind) => {
    const ids: string[] = manifest.contracts?.[`${kind}GenerationProviders`] ?? [];
    return ids.length && dir !== "comfy" ? [{ dir, ids, kind }] : [];
  });
});

it.each(fixtures)("$dir forwards an unlisted $kind model id", async ({ dir, ids, kind }) => {
  const requests: string[] = [];
  const record = (...args: unknown[]) => {
    requests.push(
      JSON.stringify(args, (_key, value) => {
        if (value instanceof ArrayBuffer) {
          return new TextDecoder().decode(value);
        }
        return value instanceof URL ? value.href : value;
      }),
    );
    throw sentinel;
  };
  postJsonRequestMock.mockImplementation(record);
  postMultipartRequestMock.mockImplementation(record);
  fetchWithTimeoutMock.mockImplementation(record);
  vi.stubGlobal("fetch", vi.fn(record));
  const { default: plugin } = await import(
    pathToFileURL(path.join(extensions, dir, "index.ts")).href
  );
  const registered = capturePluginRegistration(plugin);
  const providers = registered[`${kind}GenerationProviders`].filter((entry) =>
    ids.includes(entry.id),
  );
  expect(providers.map((provider) => provider.id).toSorted()).toEqual(ids.toSorted());
  for (const provider of providers) {
    requests.length = 0;
    const endpoint = { baseUrl: "https://example.invalid", models: [] };
    const req = {
      provider: provider.id,
      model: UNLISTED_MODEL,
      prompt: "a lobster on a beach",
      cfg: kind === "image" ? { models: { providers: { [provider.id]: endpoint } } } : {},
    };
    const result =
      "generateImage" in provider ? provider.generateImage(req) : provider.generateVideo(req);
    await expect(result).rejects.toThrow(sentinel.message);
    expect(requests.join("\n")).toContain(UNLISTED_MODEL);
  }
});
