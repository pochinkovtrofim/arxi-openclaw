import { describe, expect, it } from "vitest";
import {
  getBundledChannelGatewayAuthArtifactAsync,
  listBundledChannelPluginIds,
} from "./test-helpers/bundled-channel-plugin-loader.js";

describe("bundled channel gateway-auth artifact parity", () => {
  it("ships no gateway authentication bypass paths for Telegram", async () => {
    const channels = listBundledChannelPluginIds();
    expect([...channels]).toContain("telegram");
    for (const id of channels) {
      expect(await getBundledChannelGatewayAuthArtifactAsync(id), id).toBeFalsy();
    }
  });
});
