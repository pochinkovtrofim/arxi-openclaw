import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithSsrFGuard, GUARDED_FETCH_MODE } from "../../infra/net/fetch-guard.js";
import {
  withArxiExaWebToolsEndpoint,
  withArxiOctenWebToolsEndpoint,
  withSelfHostedWebToolsEndpoint,
  withStrictWebToolsEndpoint,
  withTrustedWebToolsEndpoint,
} from "./web-guarded-fetch.js";

vi.mock("../../infra/net/fetch-guard.js", () => {
  const GUARDED_FETCH_MODELocal = {
    STRICT: "strict",
    TRUSTED_ENV_PROXY: "trusted_env_proxy",
  } as const;
  return {
    GUARDED_FETCH_MODE: GUARDED_FETCH_MODELocal,
    fetchWithSsrFGuard: vi.fn(),
    withStrictGuardedFetchMode: (params: Record<string, unknown>) => ({
      ...params,
      mode: GUARDED_FETCH_MODELocal.STRICT,
    }),
    withTrustedEnvProxyGuardedFetchMode: (params: Record<string, unknown>) => ({
      ...params,
      mode: GUARDED_FETCH_MODELocal.TRUSTED_ENV_PROXY,
    }),
  };
});

const firstFetchCall = () =>
  expectDefined(vi.mocked(fetchWithSsrFGuard).mock.calls[0]?.[0], "guarded fetch call");

const strictFetch = (params: Parameters<typeof withStrictWebToolsEndpoint>[0]) =>
  withStrictWebToolsEndpoint(params, async () => undefined);

describe("web-guarded-fetch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWithSsrFGuard).mockResolvedValue({
      response: new Response("ok", { status: 200 }),
      finalUrl: "https://example.com",
      release: async () => {},
    });
  });

  it("uses a host-scoped fake-IP SSRF policy for trusted web tools endpoints", async () => {
    await withTrustedWebToolsEndpoint({ url: "https://example.com" }, async () => undefined);
    expect(firstFetchCall()).toMatchObject({
      url: "https://example.com",
      mode: GUARDED_FETCH_MODE.TRUSTED_ENV_PROXY,
    });
    expect(firstFetchCall().policy).toEqual({
      allowRfc2544BenchmarkRange: true,
      allowIpv6UniqueLocalRange: true,
      hostnameAllowlist: ["example.com"],
    });
  });

  it("confines self-hosted private-network policy to the configured hostname", async () => {
    await withSelfHostedWebToolsEndpoint({ url: "http://127.0.0.1:8080" }, async () => undefined);
    expect(firstFetchCall()).toMatchObject({
      url: "http://127.0.0.1:8080",
      policy: {
        dangerouslyAllowPrivateNetwork: true,
        hostnameAllowlist: ["127.0.0.1"],
        allowRfc2544BenchmarkRange: true,
        allowIpv6UniqueLocalRange: true,
      },
      mode: GUARDED_FETCH_MODE.TRUSTED_ENV_PROXY,
    });
  });

  it("pins an exact origin without trusting environment proxies", async () => {
    vi.mocked(fetchWithSsrFGuard).mockResolvedValue({
      response: new Response("ok", { status: 200 }),
      finalUrl: "http://127.0.0.1:18080/search",
      release: async () => {},
    });

    await withArxiExaWebToolsEndpoint(
      { url: "http://127.0.0.1:18080/search" },
      async () => undefined,
    );

    const call = firstFetchCall();
    expect(call.policy).toEqual({
      allowedOrigins: ["http://127.0.0.1:18080"],
      hostnameAllowlist: ["127.0.0.1"],
    });
    expect(call.maxRedirects).toBe(0);
    expect(call.mode).toBe(GUARDED_FETCH_MODE.STRICT);
  });

  it.each([
    "http://127.0.0.1:18081/search",
    "http://127.0.0.1:18080/other",
    "http://localhost:18080/search",
  ])("rejects non-literal Ro Exa routes: %s", async (url) => {
    await expect(withArxiExaWebToolsEndpoint({ url }, async () => undefined)).rejects.toThrow(
      "literal loopback route",
    );
    expect(fetchWithSsrFGuard).not.toHaveBeenCalled();
  });

  it("pins the Octen route without redirects or environment proxies", async () => {
    vi.mocked(fetchWithSsrFGuard).mockResolvedValue({
      response: new Response("ok", { status: 200 }),
      finalUrl: "http://127.0.0.1:18080/octen/search",
      release: async () => {},
    });
    await withArxiOctenWebToolsEndpoint(
      { url: "http://127.0.0.1:18080/octen/search" },
      async () => undefined,
    );
    const call = firstFetchCall();
    expect(call.policy).toEqual({
      allowedOrigins: ["http://127.0.0.1:18080"],
      hostnameAllowlist: ["127.0.0.1"],
    });
    expect(call.maxRedirects).toBe(0);
    expect(call.mode).toBe(GUARDED_FETCH_MODE.STRICT);
    await expect(
      withArxiOctenWebToolsEndpoint(
        { url: "http://127.0.0.1:18080/search" },
        async () => undefined,
      ),
    ).rejects.toThrow("literal loopback route");
  });

  it("keeps strict endpoint policy unchanged", async () => {
    await strictFetch({ url: "https://example.com" });
    expect(firstFetchCall()).toMatchObject({
      url: "https://example.com",
      mode: GUARDED_FETCH_MODE.STRICT,
    });
    expect(firstFetchCall().policy).toBeUndefined();
  });

  it.each([
    { timeouts: { timeoutSeconds: "7" as never }, expected: 7000 },
    { timeouts: { timeoutMs: "2500" as never, timeoutSeconds: "7" as never }, expected: 2500 },
  ])("normalizes string timeouts to $expected milliseconds", async ({ timeouts, expected }) => {
    await strictFetch({ url: "https://example.com", ...timeouts });
    expect(firstFetchCall().timeoutMs).toBe(expected);
  });

  it.each([
    { timeouts: { timeoutMs: "2.5" as never }, field: "timeoutMs" },
    { timeouts: { timeoutSeconds: -1 }, field: "timeoutSeconds" },
  ])("rejects malformed $field before dispatch", async ({ timeouts, field }) => {
    await expect(strictFetch({ url: "https://example.com", ...timeouts })).rejects.toThrow(
      `${field} must be a positive integer`,
    );
    expect(fetchWithSsrFGuard).not.toHaveBeenCalled();
  });
});
