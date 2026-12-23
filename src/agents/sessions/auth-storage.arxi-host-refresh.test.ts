import { expect, it, vi } from "vitest";
import type { OAuthCredential } from "../auth-profiles/types.js";

const refresh = vi.hoisted(() => vi.fn<() => Promise<OAuthCredential>>());

// mock-isolation: Synthetic credentials must not enter real provider discovery or network OAuth.
vi.mock("../../plugins/provider-runtime.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.runtime.js")>()),
  refreshProviderOAuthCredentialWithPlugin: refresh,
}));
vi.mock("../auth-profiles/arxi-host-refresh.constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/arxi-host-refresh.constants.js")>()),
  ARXI_HOST_REFRESH_DEADLINE_MS: 1_000,
}));

import { AuthStorage } from "./auth-storage.core.js";

it("the built-in OpenAI refresh frees the login when the host never answers", async () => {
  const credential = {
    type: "oauth" as const,
    provider: "openai",
    refresh: "arxi-host-refresh-v1",
    accountId: "acct-1",
  };
  refresh.mockImplementation(async () => ({
    ...credential,
    access: "rotated-access",
    expires: Date.now() + 10 * 24 * 3600 * 1000,
  }));
  refresh.mockImplementationOnce(async () => await new Promise<never>(() => {}));
  const storage = AuthStorage.inMemory({
    openai: { ...credential, access: "expired-access", expires: Date.now() - 60_000 },
  });
  await storage.getApiKey("openai").catch(() => undefined);
  expect(refresh).toHaveBeenCalledTimes(1);
  await expect(storage.getApiKey("openai")).resolves.toBe("rotated-access");
});
