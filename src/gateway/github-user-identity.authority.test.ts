import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  linkEmail,
  setUserProfileRole,
  syncGitHubIdentity,
} from "../state/user-profile-writes.worker.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { authorizeWsControlUiGatewayConnect, resolveGatewayAuth } from "./auth.js";
import { createAuthenticatedGitHubIdentitySync } from "./github-user-identity.js";
import { githubCfg } from "./github-user-identity.oidc.test-support.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { createRequest } from "./server-http.test-harness.js";
import { resolveGatewayConnectProfileAdmission } from "./server/ws-connection/connect-user-profile.js";
import { withTempConfig } from "./test-temp-config.js";

// The fork ships without the GitHub library, so nobody gets a profile, and with it a role, through these sign-ins.
it.each([
  ["tailscale", "GitHub support is not part of this build."],
  ["onetimepin", "Cloudflare Access identity lookup failed"],
  ["oidc", "Cloudflare Access identity lookup failed"],
])("admits nobody through %s, not even a maintainer", async (provider, reason) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const owner = syncGitHubIdentity({
      identity: { accountId: 9001, login: "bob" },
      authenticationAlias: { kind: "github-login", login: "bob" },
    });
    linkEmail("bob@example.test", owner.id);
    setUserProfileRole(owner.id, "maintainer");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const cfg: OpenClawConfig = {
      gateway: {
        auth:
          provider !== "tailscale"
            ? {
                mode: "trusted-proxy",
                trustedProxy: {
                  ...(provider === "oidc" ? githubCfg.gateway?.auth?.trustedProxy : {}),
                  allowLoopback: true,
                  userHeader: "cf-access-authenticated-user-email",
                  requiredHeaders: ["cf-access-jwt-assertion"],
                },
              }
            : { mode: "token", token: "synthetic-gateway-token", allowTailscale: true },
        trustedProxies: ["127.0.0.1"],
        roles: {
          default: "guest",
          definitions: {
            guest: { sessions: { others: "none" }, agents: [], scopes: [] },
            maintainer: { sessions: { others: "view" }, agents: "*", scopes: ["operator.admin"] },
          },
        },
      },
    };
    const lookups = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("no lookup expected"));
    try {
      await withTempConfig({
        cfg,
        run: async () => {
          const claims = {
            iss: "https://team.cloudflareaccess.com",
            exp: Math.floor(Date.now() / 1_000) + 600,
            email: "bob@example.test",
          };
          const req = createRequest({
            path: "/",
            remoteAddress: "127.0.0.1",
            headers: {
              host: "gateway.local",
              "x-forwarded-for": "100.64.0.10",
              "x-forwarded-proto": "https",
              "x-forwarded-host": "gateway.example.ts.net",
              "tailscale-user-login": "bob@github",
              "tailscale-user-name": "bob",
              "cf-access-authenticated-user-email": "bob@example.test",
              "cf-access-jwt-assertion": `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
            },
          });
          if (provider === "tailscale") {
            markGatewayIngressTransport(req, { kind: "managed-tailscale", mode: "serve" });
          }
          const authResult = await authorizeWsControlUiGatewayConnect({
            auth: resolveGatewayAuth({ authConfig: cfg.gateway?.auth }),
            trustedProxies: cfg.gateway?.trustedProxies,
            connectAuth: null,
            req,
            tailscaleWhois: async () => ({ login: "bob@github", name: "bob" }),
          });
          expect(authResult).toMatchObject({
            ok: true,
            method: provider === "tailscale" ? "tailscale" : "trusted-proxy",
          });
          const logWsControl = createSubsystemLogger("test/issuer");
          const warnings = vi.spyOn(logWsControl, "warn");
          const admission = await resolveGatewayConnectProfileAdmission({
            context: {
              configSnapshot: cfg,
              handler: { connId: "bob", logWsControl, close: vi.fn() },
              markHandshakeFailure: vi.fn(),
              sendHandshakeErrorResponse: vi.fn(),
              releasePendingNodePairingCleanup: async () => {},
            },
            state: { authResult, authMethod: authResult.method, role: "operator" },
            ownerProfileExpected: false,
            connectionScopes: ["operator.read"],
            authenticatedUserId: authResult.user,
            resolveAuthenticatedGitHubIdentity: createAuthenticatedGitHubIdentitySync({
              authResult,
              authConfig: cfg.gateway?.auth,
              requestHeaders: req.headers,
            }),
          });
          expect(admission).toEqual({ ok: false });
          expect(warnings.mock.calls.map(([message]) => message).join("\n")).toContain(reason);
          expect(lookups).not.toHaveBeenCalled();
          req.destroy();
        },
      });
    } finally {
      lookups.mockRestore();
    }
  });
});
