import { expect, it, vi } from "vitest";
import { getCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { normalizeLegacySessionEntryDelivery } from "../../infra/state-migrations.legacy-session-store.js";
import { expectObjectFields } from "../../test-utils/mock-call-assertions.js";
import type { projectSessionDeliveryFields } from "../../utils/delivery-context.shared.js";

vi.mock("../../config/sessions/paths.js", () => ({
  resolveSessionStorePathCore: vi.fn().mockReturnValue("/tmp/test-store.json"),
  resolveSessionFilePathOptions: vi.fn().mockReturnValue({ sessionsDir: "/tmp" }),
  resolveSessionFilePathCore: vi.fn((sessionId: string) => `/tmp/${sessionId}.jsonl`),
}));
vi.mock("../../config/sessions/reset-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/reset-policy.js")>()),
  evaluateSessionFreshness: vi.fn().mockReturnValue({ fresh: true }),
}));

import { evaluateSessionFreshness } from "../../config/sessions/reset-policy.js";
import { FRESH_CONTEXT_GENERATION_MS, resolveCronSession } from "./session.js";

const NOW_MS = 1_737_600_000_000;
type MockSessionStoreEntry = Partial<
  SessionEntry & ReturnType<typeof projectSessionDeliveryFields>
>;

function resolveWithStoredEntry(params?: {
  sessionKey?: string;
  sourceSessionKey?: string;
  entry?: MockSessionStoreEntry;
  targetEntry?: SessionEntry;
  forceNew?: boolean;
  fresh?: boolean;
  freshContext?: boolean;
  exactRunSession?: boolean;
  inferenceCaptured?: boolean;
}) {
  const sessionKey = params?.sessionKey ?? "webhook:stable-key";
  const sourceSessionKey = params?.sourceSessionKey;
  const store: Record<string, SessionEntry> = {};
  if (params?.entry) {
    store[sourceSessionKey ?? sessionKey] = normalizeLegacySessionEntryDelivery({
      sessionId: "old-session",
      updatedAt: NOW_MS - 1_000,
      ...params.entry,
    });
  }
  if (params?.targetEntry) {
    store[sessionKey] = params.targetEntry;
  }
  vi.mocked(evaluateSessionFreshness).mockReturnValue({ fresh: params?.fresh ?? true });
  return resolveCronSession({
    cfg: {},
    sessionKey,
    sourceSessionKey,
    agentId: "main",
    nowMs: NOW_MS,
    forceNew: params?.forceNew,
    freshContext: params?.freshContext,
    exactRunSession: params?.exactRunSession,
    inferenceCaptured: params?.inferenceCaptured,
    store,
    lifecycleTimestamps: {},
  });
}

const boundContext = {
  spawnedBy: "agent:main:parent",
  spawnedCwd: "/repo/task",
  spawnedWorkspaceDir: "/repo/task",
  sessionRoot: "/repo/task",
  permissionMode: "read-only",
  sandboxMode: "off",
  inheritedToolPolicyVersion: 1,
  inheritedToolAllow: ["read"],
  inheritedToolDeny: ["exec"],
  spawnDepth: 2,
  subagentRole: "leaf",
  subagentControlScope: "none",
  worktree: { id: "worktree-1", branch: "task", repoRoot: "/repo" },
  projectId: "project",
} satisfies Partial<SessionEntry>;

it.each([
  { name: "new session", existing: false, keeps: false },
  { name: "in-place reuse", existing: true, keeps: true },
  { name: "exact-run reuse", existing: true, exactRunSession: true, keeps: false },
])(
  "preserves recency and mints only new run revisions ($name)",
  ({ keeps, existing, ...params }) => {
    const result = resolveWithStoredEntry({
      sessionKey: "agent:main:dashboard:chat",
      ...params,
      entry: existing ? { lifecycleRevision: "existing-revision", systemSent: true } : undefined,
    });
    expect(result.sessionEntry.updatedAt).toBe(existing ? NOW_MS - 1_000 : NOW_MS);
    expect(result.sessionEntry.lifecycleRevision).toBe(result.lifecycleRevision);
    if (keeps) {
      expect(result.lifecycleRevision).toBe("existing-revision");
    } else {
      expect(result.lifecycleRevision).not.toBe("existing-revision");
      expect(result.lifecycleRevision).toEqual(expect.any(String));
    }
  },
);

it.each([false, true])(
  "guards archived sessions before forced rollover (initializing=%s)",
  (initializing) => {
    const sessionKey = "agent:main:cron:test";
    const resolve = () =>
      resolveWithStoredEntry({
        sessionKey,
        forceNew: true,
        entry: {
          sessionId: "archived-session",
          archivedAt: NOW_MS,
          ...(initializing ? { initializationPending: true as const } : {}),
        },
      });
    const error = initializing
      ? "is still initializing. Retry after initialization completes."
      : "is archived. Restore it before starting new work.";
    expect(resolve).toThrow(`Session "${sessionKey}" ${error}`);
  },
);

it.each([
  { forceNew: false, existingTarget: false },
  { forceNew: true, existingTarget: true },
])(
  "keeps usage with its target (forced=$forceNew, existing=$existingTarget)",
  ({ forceNew, existingTarget }) => {
    const sessionKey = "agent:main:cron:target";
    const sourceSessionKey = "agent:main:chat";
    const result = resolveWithStoredEntry({
      sessionKey,
      sourceSessionKey,
      forceNew,
      entry: {
        sessionId: "source-last",
        lifecycleRevision: "source-revision",
        updatedAt: NOW_MS,
        usageFamilyKey: sourceSessionKey,
        usageFamilySessionIds: ["source-first", "source-last"],
      },
      targetEntry: existingTarget
        ? {
            sessionId: "target-last",
            updatedAt: NOW_MS,
            usageFamilySessionIds: ["target-first", "target-last"],
          }
        : undefined,
    });
    expect(result.sessionEntry.usageFamilyKey).toBe(existingTarget ? sessionKey : undefined);
    expect(result.sessionEntry.usageFamilySessionIds).toEqual(
      existingTarget ? ["target-first", "target-last", result.sessionEntry.sessionId] : undefined,
    );
    expect(result.sessionEntry.createdActor).toBeUndefined();
    expect(result.lifecycleRevision).not.toBe("source-revision");
  },
);

it.each([true, false])("resets routing and runtime handles (forced=$0)", (forceNew) => {
  const preferences = {
    pinnedAt: NOW_MS - 500,
    sidebarRoot: true,
    label: "Scheduled check",
    displayName: "My scheduled check",
    category: "Automations",
    icon: "🤖",
    color: "purple",
    boardFace: "dashboard" as const,
    boardPresentation: "expanded" as const,
    modelOverride: "claude-sonnet-4-6",
    providerOverride: "anthropic",
    modelOverrideSource: "user" as const,
    agentRuntimeOverride: "openclaw",
    authProfileOverride: "work-profile",
    authProfileOverrideSource: "user" as const,
    authProfileOverrideCompactionCount: 3,
  };
  const ambient = {
    ...boundContext,
    elevatedLevel: "full",
    sendPolicy: "deny",
    queueMode: "collect",
  } as const;
  const stalePreferences = { modelOverride: "gpt-4.1-mini", providerOverride: "openai" };
  const result = resolveWithStoredEntry({
    forceNew,
    fresh: forceNew,
    entry: {
      lifecycleRevision: "old-revision",
      updatedAt: NOW_MS - (forceNew ? 1_000 : 86_400_000),
      systemSent: true,
      sessionFile: forceNew ? "/tmp/stale-session.jsonl" : "/tmp/legacy-session.jsonl",
      agentHarnessId: "codex",
      ...boundContext,
      lastChannel: "slack",
      lastTo: "channel:C0XXXXXXXXX",
      lastThreadId: "1737500000.123456",
      deliveryContext: {
        channel: "slack",
        to: "channel:C0XXXXXXXXX",
        threadId: "1737500000.123456",
      },
      ...(forceNew
        ? { lastAccountId: "acct-123", ...preferences }
        : {
            ...ambient,
            ...stalePreferences,
            claudeCliSessionId: "native-before-boundary",
            compactionCount: 9,
            channel: "discord",
            origin: { provider: "discord", to: "old-channel" },
          }),
    },
  });
  expect(result).toMatchObject({ isNewSession: true, systemSent: false });
  expect(result.previousSessionId).toBe(forceNew ? "old-session" : undefined);
  expect(result.lifecycleRevision).not.toBe("old-revision");
  expectObjectFields(result.sessionEntry, { agentHarnessId: undefined, delivery: undefined });
  const gone = ["channel", "origin", "sessionFile", ...Object.keys(forceNew ? boundContext : {})];
  for (const field of gone) {
    expect(result.sessionEntry).not.toHaveProperty(field);
  }
  if (forceNew) {
    expect(result.sessionEntry.sessionId).not.toBe("old-session");
    expect(result.sessionEntry).toMatchObject(preferences);
  } else {
    expect(result.sessionEntry).toMatchObject({
      sessionId: "old-session",
      ...ambient,
      ...stalePreferences,
      compactionCount: 0,
    });
    expect(result.sessionEntry.claudeCliSessionId).toBeUndefined();
    expect(result.resetBoundaryPending).toMatchObject({ reason: "cron-stale" });
  }
});

it("keeps a provider-owned CLI session with the default reset policy", () => {
  const result = resolveWithStoredEntry({
    sessionKey: "agent:main:cron:daily-job",
    fresh: false,
    entry: {
      sessionId: "old-session-id",
      updatedAt: NOW_MS - 86_400_000,
      modelProvider: "claude-cli",
      cliSessionBindings: { "claude-cli": { sessionId: "cli-conversation-xyz" } },
    },
  });
  expect(result.isNewSession).toBe(false);
  expect(result.sessionEntry.sessionId).toBe("old-session-id");
  expect(getCliSessionBinding(result.sessionEntry, "claude-cli")).toEqual({
    sessionId: "cli-conversation-xyz",
  });
});

it.each([
  [
    "configured model default",
    {
      modelOverrideSource: "default",
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      modelOverrideFallbackOriginProvider: "openai",
      modelOverrideFallbackOriginModel: "gpt-5.4",
    },
    { modelOverrideSource: "default", modelOverride: undefined },
  ],
  [
    "legacy user auth",
    { authProfileOverride: "work-profile" },
    {
      authProfileOverride: "work-profile",
      authProfileOverrideSource: "user",
      authProfileOverrideCompactionCount: undefined,
    },
  ],
] satisfies [string, MockSessionStoreEntry, Partial<SessionEntry>][])(
  "preserves %s policy during forced rollover",
  (_name, entry, expected) => {
    const result = resolveWithStoredEntry({ forceNew: true, entry });
    expect(result.isNewSession).toBe(true);
    expectObjectFields(result.sessionEntry, expected);
  },
);

it.each([
  { name: "a captured job copying its conversation", source: true, captured: true, carries: false },
  {
    name: "an uncaptured job copying its conversation",
    source: true,
    captured: false,
    carries: true,
  },
  { name: "a captured job rolling its own row", source: false, captured: true, carries: true },
])(
  "seeds inference selection only when it is not captured ($name)",
  ({ source, captured, carries }) => {
    const selection = {
      modelOverride: "gpt-4.1",
      providerOverride: "openai",
      modelOverrideSource: "user" as const,
      agentRuntimeOverride: "codex",
      authProfileOverride: "work-profile",
      authProfileOverrideSource: "user" as const,
    };
    const result = resolveWithStoredEntry({
      sessionKey: "agent:main:cron:job-1",
      ...(source ? { sourceSessionKey: "agent:main:dashboard:parent" } : {}),
      forceNew: true,
      inferenceCaptured: captured,
      entry: { thinkingLevel: "high", ...selection },
    });
    // Preferences other than inference keep following the copied row.
    expect(result.sessionEntry.thinkingLevel).toBe("high");
    if (carries) {
      expect(result.sessionEntry).toMatchObject(selection);
    } else {
      for (const field of Object.keys(selection)) {
        expect(result.sessionEntry).not.toHaveProperty(field);
      }
    }
  },
);

it("clears a fresh-context session's model context on every run, even while fresh", () => {
  const entry = {
    sessionId: "steward-session",
    lifecycleRevision: "previous-run",
    updatedAt: NOW_MS - 30 * 60_000,
    sessionStartedAt: NOW_MS - 3 * 60 * 60_000,
    systemSent: true,
    modelOverride: "claude-sonnet-5-5",
    compactionCount: 2,
  };

  const kept = resolveWithStoredEntry({ entry });
  const cleared = resolveWithStoredEntry({ entry, freshContext: true });

  expect(kept.isNewSession).toBe(false);
  expect(kept.resetBoundaryPending).toBeUndefined();
  expect(cleared.sessionEntry.sessionId).toBe("steward-session");
  expect(cleared.isNewSession).toBe(true);
  expect(cleared.lifecycleRevision).not.toBe("previous-run");
  expect(cleared.sessionEntry).toMatchObject({
    modelOverride: "claude-sonnet-5-5",
    compactionCount: 0,
  });
  expect(cleared.resetBoundaryPending).toEqual({
    reason: "cron-stale",
    context: "clear",
    sessionFile: "webhook:stable-key",
  });
});

it("starts a fresh-context session's next transcript generation once the current one is a day old", () => {
  const entry = {
    sessionId: "steward-session",
    lifecycleRevision: "previous-run",
    updatedAt: NOW_MS - 30 * 60_000,
    systemSent: true,
    modelOverride: "claude-sonnet-5-5",
    cliSessionBindings: { "claude-cli": { sessionId: "cli-resume" } },
  } satisfies Partial<SessionEntry>;
  const generationStartedAt = NOW_MS - FRESH_CONTEXT_GENERATION_MS + 60_000;

  const sameDay = resolveWithStoredEntry({
    entry: { ...entry, sessionStartedAt: generationStartedAt },
    freshContext: true,
  });
  const nextDay = resolveWithStoredEntry({
    entry: { ...entry, sessionStartedAt: NOW_MS - FRESH_CONTEXT_GENERATION_MS },
    freshContext: true,
  });
  const unknownStart = resolveWithStoredEntry({ entry, freshContext: true });

  // Within the day the run clears its context on the same transcript, which keeps its start.
  expect(sameDay.sessionEntry.sessionId).toBe("steward-session");
  expect(sameDay.sessionEntry.sessionStartedAt).toBe(generationStartedAt);
  expect(sameDay.resetBoundaryPending).toMatchObject({ context: "clear" });
  // A day later the run writes a new transcript; the old one stays in the lineage.
  for (const rolled of [nextDay, unknownStart]) {
    expect(rolled.isNewSession).toBe(true);
    expect(rolled.sessionEntry.sessionId).not.toBe("steward-session");
    expect(rolled.sessionEntry.sessionStartedAt).toBe(NOW_MS);
    expect(rolled.resetBoundaryPending).toBeUndefined();
    expect(rolled.previousSessionId).toBe("steward-session");
    expect(rolled.sessionEntry).toMatchObject({
      modelOverride: "claude-sonnet-5-5",
      previousSessionId: "steward-session",
    });
    expect(getCliSessionBinding(rolled.sessionEntry, "claude-cli")).toBeUndefined();
  }
});

it("keeps an ordinary named cron session's transcript generation across stale runs", () => {
  const result = resolveWithStoredEntry({
    entry: { sessionId: "named-session", sessionStartedAt: NOW_MS - 30 * 24 * 60 * 60_000 },
    fresh: false,
  });

  expect(result.sessionEntry.sessionId).toBe("named-session");
  expect(result.resetBoundaryPending).toEqual({
    reason: "cron-stale",
    sessionFile: "webhook:stable-key",
  });
});
