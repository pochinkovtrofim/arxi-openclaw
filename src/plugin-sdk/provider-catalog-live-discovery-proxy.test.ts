import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearLiveCatalogCacheForTests,
  fetchLiveProviderModelRows,
  type LiveModelCatalogFetchGuard,
} from "./provider-catalog-live-runtime.js";

const fetchGuard = vi.fn<LiveModelCatalogFetchGuard>();

type DiscoveryParams = Parameters<typeof fetchLiveProviderModelRows>[0];

const discover = (endpoint: string, extra: Partial<DiscoveryParams> = {}) =>
  fetchLiveProviderModelRows({
    providerId: "openai",
    endpoint,
    discoveryApiKey: "synthetic-key",
    fetchGuard,
    readRows: (body) => (body as { models: unknown[] }).models,
    ...extra,
  });

const sentMode = () => fetchGuard.mock.calls[0]![0].mode;

beforeEach(() => {
  fetchGuard.mockImplementation(async ({ url }) => ({
    response: Response.json({ models: [{ id: "gpt-6.1-sol" }] }),
    finalUrl: url,
    release: async () => {},
  }));
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
    vi.stubEnv(key, "");
    vi.stubEnv(key.toLowerCase(), undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearLiveCatalogCacheForTests();
  fetchGuard.mockReset();
});

it("lets the env proxy resolve a provider endpoint for a host without a resolver", async () => {
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:18081");
  vi.stubEnv("NO_PROXY", "127.0.0.1,localhost");
  await expect(discover("https://chatgpt.com/backend-api/codex/models")).resolves.toEqual([
    { id: "gpt-6.1-sol" },
  ]);
  expect(sentMode()).toBe("trusted_env_proxy");
});

it("keeps pinned DNS without a proxy, for exempt endpoints, and for a caller's lookup", async () => {
  await discover("https://chatgpt.com/backend-api/codex/models");
  vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:18081");
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:18081");
  vi.stubEnv("NO_PROXY", "127.0.0.1,localhost");
  await discover("http://127.0.0.1:18080/anthropic/v1/models", { requireHttps: false });
  await discover("https://api.openai.com/v1/models", { lookupFn: vi.fn() });
  expect(fetchGuard.mock.calls.map(([request]) => request.mode)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});
