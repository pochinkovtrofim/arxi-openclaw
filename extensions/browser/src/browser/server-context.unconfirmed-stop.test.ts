import http from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";

const fixture = vi.hoisted(() => ({ root: "", cfg: {} as OpenClawConfig }));

vi.mock("openclaw/plugin-sdk/text-utility-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/text-utility-runtime")>()),
  get CONFIG_DIR() {
    return fixture.root;
  },
}));
vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-config-snapshot")>()),
  captureRuntimeConfigAsyncReader: () => async () => fixture.cfg,
  readRuntimeConfig: () => fixture.cfg,
  getRuntimeConfigSourceSnapshot: () => fixture.cfg,
}));
vi.mock("./config-refresh-source.js", () => ({
  loadBrowserConfigForRuntimeRefresh: () => fixture.cfg,
}));

const {
  createBrowserControlContext,
  startBrowserControlServiceFromConfig,
  stopBrowserControlService,
} = await import("../control-service.js");

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

/** A foreign process on the profile's CDP port: no stop can confirm the managed Chrome gone. */
describe("a browser stop nobody could confirm", () => {
  let occupant: http.Server;
  let cdpPort: number;

  const useProfiles = (work?: { attachOnly?: boolean }) => {
    fixture.cfg = {
      browser: {
        enabled: true,
        defaultProfile: "openclaw",
        profiles: {
          openclaw: { cdpPort: 18892, color: "#FF4500" },
          ...(work ? { work: { cdpPort, color: "#0066CC", ...work } } : {}),
        },
      },
    };
  };

  const refusedStop = async () => {
    await startBrowserControlServiceFromConfig();
    const ctx = createBrowserControlContext();
    await expect(ctx.forProfile("work").stopRunningBrowser()).rejects.toThrow(
      /still occupied|could not be verified free/i,
    );
    return ctx;
  };

  beforeEach(async () => {
    fixture.root = tempDirs.make("openclaw-unconfirmed-stop-");
    occupant = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(req.url === "/json/list" ? "[]" : JSON.stringify({ Browser: "Foreign/1.0" }));
    });
    await new Promise<void>((resolve) => {
      occupant.listen(0, "127.0.0.1", resolve);
    });
    cdpPort = (occupant.address() as AddressInfo).port;
    useProfiles({});
  });

  afterEach(async () => {
    await stopBrowserControlService();
    occupant.closeAllConnections();
    await new Promise<void>((resolve) => {
      occupant.close(() => resolve());
    });
  });

  it("does not keep the browser service from stopping and starting again", async () => {
    await refusedStop();
    await stopBrowserControlService();
    await expect(startBrowserControlServiceFromConfig()).resolves.not.toBeNull();
  });

  it("lets go of a profile removed from the config, so its name works again", async () => {
    const ctx = await refusedStop();
    useProfiles();
    await vi.waitFor(() => expect(ctx.state().profiles.has("work")).toBe(false));
    useProfiles({ attachOnly: true });
    await expect(ctx.forProfile("work").listTabs()).resolves.toEqual([]);
  });

  it("ends with the config change that repairs the profile", async () => {
    const ctx = await refusedStop();
    useProfiles({ attachOnly: true });
    await expect(ctx.forProfile("work").listTabs()).resolves.toEqual([]);
  });
});
