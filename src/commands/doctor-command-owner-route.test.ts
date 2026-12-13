import { afterEach, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { migrateLegacyCommandOwners } from "./doctor-command-owner.js";

const { telegramSetupPlugin } = await loadBundledPluginFacade<{
  telegramSetupPlugin: ChannelPlugin;
}>({ pluginId: "telegram", artifactBasename: "api.ts" });
const registrySnapshot = captureActivePluginRegistrySnapshot();
afterEach(() => restoreActivePluginRegistrySnapshot(registrySnapshot));

it("normalizes a legacy owner using the unambiguous Telegram setup contract", () => {
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "telegram", plugin: telegramSetupPlugin, source: "test" }]),
  );
  const migrated = migrateLegacyCommandOwners(
    { commands: { ownerAllowFrom: ["telegram:user:123"] } },
    [],
  );
  expect(migrated.commands?.ownerAllowFrom).toEqual(["telegram:123"]);
});
