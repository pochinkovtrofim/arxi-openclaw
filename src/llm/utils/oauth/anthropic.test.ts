import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type * as Loopback from "../../../infra/oauth-loopback-callback.js";

const startOAuthLoopbackCallbackServer = vi.hoisted(() =>
  vi.fn<typeof Loopback.startOAuthLoopbackCallbackServer>(),
);

const facadeProofMarker = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("../../../shared/arxi-facade-proof.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/arxi-facade-proof.js")>();
  return {
    arxiFacadeProofHeaders: (
      url: string,
      body: string,
      options: Parameters<typeof actual.arxiFacadeProofHeaders>[2] = {},
    ) =>
      actual.arxiFacadeProofHeaders(url, body, {
        ...options,
        socketPath: "/nonexistent/arxi-admission.sock",
        markerPath: facadeProofMarker.path ?? "/nonexistent/facade-proof-v1.json",
      }),
  };
});

vi.mock("../../../infra/oauth-loopback-callback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Loopback>();
  startOAuthLoopbackCallbackServer.mockImplementation(actual.startOAuthLoopbackCallbackServer);
  return { ...actual, startOAuthLoopbackCallbackServer };
});

import { isRecoverableOAuthRefreshFailure } from "../../../shared/oauth-refresh-outcome.js";
import { anthropicOAuthProvider } from "./anthropic.js";
import type { OAuthLoginCallbacks } from "./types.js";

const ANTHROPIC_REDIRECT_URI = "http://localhost:53692/callback";
const login = (options: Partial<OAuthLoginCallbacks> = {}) =>
  anthropicOAuthProvider.login({
    onAuth: vi.fn(),
    onPrompt: async () => {
      throw new Error("callback server did not settle the login");
    },
    ...options,
  });
const callbackServer = (
  waitForCallback: Loopback.OAuthLoopbackCallbackServer["waitForCallback"] = vi.fn(),
) => ({
  redirectUrl: "http://localhost:53692/callback",
  waitForCallback,
  complete: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
});
function stubResponse(body: BodyInit) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const tokenResponse = '{"access_token":"access","refresh_token":"refresh","expires_in":3600}';
function exchangeBody(fetch: ReturnType<typeof stubResponse>) {
  const body = fetch.mock.calls[0]?.[1]?.body;
  if (typeof body !== "string") {
    throw new Error("token exchange did not send a JSON string body");
  }
  return JSON.parse(body);
}
const refresh = () =>
  anthropicOAuthProvider.refreshToken({ access: "expired", refresh: "old", expires: 0 });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  facadeProofMarker.path = undefined;
});

describe("Anthropic OAuth", () => {
  it.each([
    ["manual", "manual-code", null],
    ["timeout", "manual-code", null],
    ["empty", "", null],
    ["wrong state", "manual-code#wrong", "OAuth state mismatch"],
    ["empty state", "manual-code#", "Missing OAuth state"],
    ["rejection", "", "manual entry failed"],
    ["no manual", "manual-code", null],
  ] as const)(
    "settles %s input through one prompt and closes the callback",
    async (entry, input, expectedError) => {
      const manual = createDeferred<string>();
      const auth = createDeferred<URL>();
      const callback =
        createDeferred<
          Awaited<ReturnType<Loopback.OAuthLoopbackCallbackServer["waitForCallback"]>>
        >();
      const close = vi.fn(async () => callback.reject(new Error("OAuth callback cancelled")));
      startOAuthLoopbackCallbackServer.mockResolvedValueOnce({
        ...callbackServer(() => callback.promise),
        close,
      });
      const tokenExchange = stubResponse(tokenResponse);
      const onPrompt = vi.fn(async () => "fallback-code");
      const outcome = login({
        onAuth: ({ url }) => auth.resolve(new URL(url)),
        onPrompt,
        ...(entry === "no manual" ? {} : { onManualCodeInput: () => manual.promise }),
      }).catch((error: unknown) => error);
      const expectedState = (await auth.promise).searchParams.get("state");
      if (entry === "timeout" || entry === "no manual") {
        callback.reject(new Error("OAuth callback timeout"));
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        if (entry === "timeout") {
          expect(onPrompt).not.toHaveBeenCalled();
        }
      }
      if (entry === "rejection") {
        manual.reject("manual entry failed");
      } else {
        manual.resolve(input);
      }
      const result = await outcome;
      expect(close).toHaveBeenCalled();
      if (expectedError) {
        expect(result).toMatchObject({ message: expectedError });
        expect(tokenExchange).not.toHaveBeenCalled();
        expect(onPrompt).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ access: "access", refresh: "refresh" });
        const fallback = entry === "empty" || entry === "no manual";
        expect(onPrompt).toHaveBeenCalledTimes(fallback ? 1 : 0);
        expect(tokenExchange).toHaveBeenCalledOnce();
        expect(exchangeBody(tokenExchange)).toMatchObject({
          code: fallback ? "fallback-code" : "manual-code",
          state: expectedState,
          redirect_uri: ANTHROPIC_REDIRECT_URI,
        });
      }
    },
  );

  it("cancels provider login before opening the OAuth flow", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(login({ signal: controller.signal })).rejects.toThrow("Login cancelled");
  });

  it("does not open the OAuth flow after cancellation during setup", async () => {
    const controller = new AbortController();
    const onAuth = vi.fn();
    const server = callbackServer();
    startOAuthLoopbackCallbackServer.mockResolvedValueOnce(server);
    const loginPromise = login({ onAuth, signal: controller.signal });
    controller.abort();
    await expect(loginPromise).rejects.toThrow("Login cancelled");
    expect(onAuth).not.toHaveBeenCalled();
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("does not echo token payload values when refresh JSON parsing fails", async () => {
    stubResponse('{"access_token":"secret-access-token","refresh_token":"secret-refresh"');
    const error: unknown = await refresh().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain("Anthropic token refresh returned invalid JSON.");
    expect(message).not.toMatch(/secret-access-token|secret-refresh|access_token|refresh_token/);
    expect(message).toContain("bodyBytes=");
  });
  it("rejects unsafe token lifetimes from refresh responses", async () => {
    stubResponse(
      '{"access_token":"new-access-token","refresh_token":"new-refresh-token","expires_in":1e309}',
    );
    await expect(refresh()).rejects.toThrow(
      "Anthropic token refresh returned invalid token fields.",
    );
  });

  it("rejects an oversized Anthropic token refresh response", async () => {
    let pullCount = 0;
    const cancel = vi.fn(async () => undefined);
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(new Uint8Array(pullCount === 1 ? 16 * 1024 * 1024 + 1 : 1));
      },
      cancel,
    });
    stubResponse(oversizedStream);
    await expect(refresh()).rejects.toThrow("too large");
    expect(pullCount).toBeLessThanOrEqual(2);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("refreshes at the host facade the Arxi guest names", async () => {
    vi.stubEnv("ARXI_ANTHROPIC_OAUTH_TOKEN_URL", "http://127.0.0.1:18080/anthropic/oauth/token");
    const fetchMock = stubResponse(
      '{"access_token":"new-access-token","refresh_token":"arxi-host-login-v1","expires_in":3600}',
    );

    const refreshed = await anthropicOAuthProvider.refreshToken({
      access: "expired",
      refresh: "arxi-host-login-v1",
      expires: 0,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:18080/anthropic/oauth/token");
    expect(refreshed.access).toBe("new-access-token");
    expect(refreshed.refresh).toBe("arxi-host-login-v1");
  });

  it("keeps the login when the host facade asks to try later", async () => {
    vi.stubEnv("ARXI_ANTHROPIC_OAUTH_TOKEN_URL", "http://127.0.0.1:18080/anthropic/oauth/token");
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"error":"temporarily_unavailable"}', { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const error: unknown = await refresh().catch((cause: unknown) => cause);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(isRecoverableOAuthRefreshFailure(error)).toBe(true);
  });

  it("does not send a refresh without the proof a declaring Owner build requires", async () => {
    vi.stubEnv("ARXI_ANTHROPIC_OAUTH_TOKEN_URL", "http://127.0.0.1:18080/anthropic/oauth/token");
    const dir = await mkdtemp(join(tmpdir(), "arxi-marker-"));
    try {
      facadeProofMarker.path = join(dir, "facade-proof-v1.json");
      await writeFile(facadeProofMarker.path, "{}");
      const fetchMock = stubResponse(tokenResponse);

      const error: unknown = await refresh().catch((cause: unknown) => cause);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(error).toMatchObject({
        oauthRefreshOutcome: { phase: "before-dispatch", outcome: "not-attempted" },
      });
      expect(isRecoverableOAuthRefreshFailure(error)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still treats a dead login at the host facade as final", async () => {
    vi.stubEnv("ARXI_ANTHROPIC_OAUTH_TOKEN_URL", "http://127.0.0.1:18080/anthropic/oauth/token");
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response('{"error":"invalid_grant"}', { status: 400 })),
    );

    const error: unknown = await refresh().catch((cause: unknown) => cause);

    expect(isRecoverableOAuthRefreshFailure(error)).toBe(false);
  });

  it("rejects non-loopback callback bind hosts", async () => {
    vi.stubEnv("OPENCLAW_OAUTH_CALLBACK_HOST", "0.0.0.0");
    await expect(login()).rejects.toThrow(
      "Anthropic OAuth callback host must be localhost, 127.0.0.1, or ::1",
    );
  });

  it("binds IPv4 loopback while keeping Anthropic's registered localhost redirect", async () => {
    vi.stubEnv("OPENCLAW_OAUTH_CALLBACK_HOST", "127.0.0.1");
    startOAuthLoopbackCallbackServer.mockImplementationOnce(async (params) =>
      callbackServer(async () => ({
        type: "authorization_code" as const,
        code: "authorization-code",
        state: params.expectedState,
        parameters: new URLSearchParams({
          code: "authorization-code",
          state: params.expectedState,
        }),
      })),
    );
    const tokenExchange = stubResponse(tokenResponse);
    const credentials = await login({
      onAuth: ({ url }) => {
        const authorizationUrl = new URL(url);
        expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(ANTHROPIC_REDIRECT_URI);
        expect(authorizationUrl.searchParams.get("state")).toBeTruthy();
      },
    });
    expect(startOAuthLoopbackCallbackServer).toHaveBeenCalledWith(
      expect.objectContaining({ redirectUrl: ANTHROPIC_REDIRECT_URI, bindHostname: "127.0.0.1" }),
    );
    expect(credentials).toMatchObject({ access: "access", refresh: "refresh" });
    expect(tokenExchange).toHaveBeenCalledOnce();
    expect(exchangeBody(tokenExchange).redirect_uri).toBe(ANTHROPIC_REDIRECT_URI);
  });

  it("settles an OAuth error callback immediately", async () => {
    startOAuthLoopbackCallbackServer.mockResolvedValueOnce(
      callbackServer(async () => ({ type: "oauth_error", error: "access_denied" })),
    );
    await expect(login()).rejects.toThrow("Anthropic OAuth error: access_denied");
  });
});
