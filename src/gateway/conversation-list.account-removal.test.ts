import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { buildConversationIdentity } from "../config/sessions/conversation-identity.js";
import {
  listConversations,
  registerConversationAddresses,
  prepareConversationRegistryScope,
} from "../config/sessions/conversation-registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as channelResolution from "../infra/outbound/channel-resolution.js";
import {
  registerSessionBindingAdapter,
  testing as sessionBindingTesting,
} from "../infra/outbound/session-binding-service.js";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugin-sdk/plugin-test-runtime.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { runGatewayConversationList } from "./conversation-list.js";

const LIVE_ACCOUNT_ID = "default";
const CHANNEL = "telegram";
const PEER = "-1001234567890";

let plugin: ChannelPlugin;
const unboundAdapter = { listBySession: () => [], resolveByConversation: () => null };
beforeAll(async () => {
  ({ telegramPlugin: plugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
    pluginId: "telegram",
    artifactBasename: "api.js",
  }));
});

beforeEach(() => {
  vi.spyOn(channelResolution, "resolveOutboundChannelPlugin").mockReturnValue(undefined);
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]));
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
  // Only the live account still has a running monitor, so only it registers an adapter.
  registerSessionBindingAdapter({
    channel: CHANNEL,
    accountId: LIVE_ACCOUNT_ID,
    ...unboundAdapter,
  });
});

const tempDirs = useSessionStoreTempDirs(afterEach, "channel-conversation-list-");
afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
  vi.unstubAllEnvs();
});

async function createConversationStore() {
  const stateDir = tempDirs.make();
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const storePath = path.join(stateDir, "main.sqlite");
  openOpenClawAgentDatabase({ agentId: "main", path: storePath });
  const config: OpenClawConfig = {
    agents: { entries: { main: {} } },
    channels: { [CHANNEL]: { accounts: { [LIVE_ACCOUNT_ID]: {} } } },
    session: { store: storePath },
  };
  return { config, scope: await prepareConversationRegistryScope({ config, agentId: "main" }) };
}

it.each([false, true])("preserves retired history (search: %s)", async (search) => {
  const { config, scope } = await createConversationStore();
  const identities = ["retired-one", "retired-two", LIVE_ACCOUNT_ID].map((accountId) =>
    expectDefined(
      buildConversationIdentity({
        kind: "channel",
        channel: CHANNEL,
        peerId: PEER,
        deliveryTarget: PEER,
        accountId,
      }),
      "synthetic Telegram identity",
    ),
  );
  await registerConversationAddresses(scope, identities);
  const before = await listConversations(scope);
  expect(before).toHaveLength(3);
  const { conversations } = await runGatewayConversationList({
    config,
    agentId: "main",
    limit: 10,
    ...(search ? { channel: CHANNEL, query: PEER } : {}),
  });
  expect(conversations).toEqual([
    expect.objectContaining({
      conversationRef: expectDefined(identities[2], "active account identity").conversationRef,
      channel: CHANNEL,
      accountId: LIVE_ACCOUNT_ID,
    }),
  ]);
  expect(await listConversations(scope)).toEqual(before);
});
