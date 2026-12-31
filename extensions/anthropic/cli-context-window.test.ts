import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";

describe("Claude CLI context-window selection", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lets Claude Code compact later than the budget, on the 1M window only", () => {
    const backend = buildAnthropicCliBackend();
    const window = (contextTokenBudget: number, contextWindow: "200k" | "1m") => {
      const prepared = backend.prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId: "claude-opus-5-6",
        contextWindow,
        contextTokenBudget,
      });
      return (prepared as { env?: Record<string, string> }).env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    };
    expect(window(400_000, "1m")).toBe("400000");
    vi.stubEnv("OPENCLAW_CLAUDE_NATIVE_WINDOW_TOKENS", "600000");
    expect(window(400_000, "1m")).toBe("600000");
    expect(window(300_000, "1m")).toBe("600000");
    expect(window(1_000_000, "1m")).toBe("1000000");
    expect(window(200_000, "200k")).toBe("200000");
    vi.stubEnv("OPENCLAW_CLAUDE_NATIVE_WINDOW_TOKENS", "wide");
    expect(window(400_000, "1m")).toBe("400000");
  });

  it.each(["claude-fable-5-1", "claude-opus-5-6", "claude-sonnet-5-6"])(
    "maps %s selectable windows to native model ids and process env",
    (modelId) => {
      const backend = buildAnthropicCliBackend();
      const resolveModelId = backend.resolveModelId;
      const prepareExecution = backend.prepareExecution;

      expect(resolveModelId?.({ modelId })).toBe(modelId);
      expect(resolveModelId?.({ modelId, contextWindow: "200k" })).toBe(modelId);
      expect(
        prepareExecution?.({
          workspaceDir: "/tmp/openclaw-claude-cli",
          provider: "claude-cli",
          modelId,
          contextWindow: "200k",
          contextTokenBudget: 200_000,
        }),
      ).toEqual({
        env: {
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
          CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
          CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
          CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
        },
      });
      expect(resolveModelId?.({ modelId, contextWindow: "1m" })).toBe(`${modelId}[1m]`);
      expect(
        prepareExecution?.({
          workspaceDir: "/tmp/openclaw-claude-cli",
          provider: "claude-cli",
          modelId,
          contextWindow: "1m",
          contextTokenBudget: 1_000_000,
        }),
      ).toEqual({
        env: {
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
          CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
          CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
        },
      });
      expect(backend.config.clearEnv).toContain("CLAUDE_CODE_DISABLE_1M_CONTEXT");
      expect(resolveModelId?.({ modelId: "claude-opus-4-8" })).toBe("claude-opus-4-8");
    },
  );

  it("applies configured defaultContextWindow when a session makes no explicit selection", () => {
    const backend = buildAnthropicCliBackend();
    const config = {
      plugins: { entries: { anthropic: { config: { defaultContextWindow: "200k" } } } },
    };

    expect(backend.resolveDefaultContextWindow?.({ config, modelId: "claude-opus-5-5" })).toBe(
      "200k",
    );
    expect(backend.resolveDefaultContextWindow?.({ modelId: "claude-opus-5-5" })).toBeUndefined();
    expect(
      backend.prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId: "claude-opus-5-5",
        contextTokenBudget: 1_000_000,
        config,
      }),
    ).toEqual({
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
        CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      },
    });
    expect(
      backend.prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId: "claude-opus-5-5",
        contextWindow: "1m",
        contextTokenBudget: 1_000_000,
        config,
      }),
    ).toEqual({
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      },
    });
  });

  it("fails closed to 200k on unexpected defaultContextWindow values", () => {
    const backend = buildAnthropicCliBackend();
    const invalidConfig = {
      plugins: {
        entries: { anthropic: { config: { defaultContextWindow: "400k" } } },
      },
    };
    const emptyConfig = {
      plugins: {
        entries: { anthropic: { config: { defaultContextWindow: "" } } },
      },
    };
    expect(
      backend.resolveDefaultContextWindow?.({ config: invalidConfig, modelId: "claude-opus-5-5" }),
    ).toBe("200k");
    expect(
      backend.resolveDefaultContextWindow?.({ config: emptyConfig, modelId: "claude-opus-5-5" }),
    ).toBe("200k");
  });

  it("caps auto-compaction via contextTokenBudget without disabling 1M on Max plans", () => {
    const backend = buildAnthropicCliBackend();
    const max5xConfig = {
      plugins: {
        entries: {
          anthropic: { config: { defaultContextWindow: "1m", contextTokenBudget: 300_000 } },
        },
      },
    };
    const proConfig = {
      plugins: {
        entries: {
          anthropic: { config: { defaultContextWindow: "200k", contextTokenBudget: 200_000 } },
        },
      },
    };

    expect(
      backend.resolveContextTokenBudget?.({ config: max5xConfig, modelId: "claude-opus-5-5" }),
    ).toBe(300_000);
    expect(
      backend.resolveContextTokenBudget?.({
        config: {
          plugins: { entries: { anthropic: { config: { contextTokenBudget: 0 } } } },
        },
        modelId: "claude-opus-5-5",
      }),
    ).toBeUndefined();
    expect(
      backend.prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId: "claude-opus-5-5",
        contextTokenBudget: 1_000_000,
        config: max5xConfig,
      }),
    ).toEqual({
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000",
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      },
    });
    expect(
      backend.prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId: "claude-opus-5-5",
        contextWindow: "200k",
        contextTokenBudget: 200_000,
        config: max5xConfig,
      }),
    ).toEqual({
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
        CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      },
    });
    expect(
      backend.prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId: "claude-opus-5-5",
        contextWindow: "1m",
        contextTokenBudget: 1_000_000,
        config: proConfig,
      }),
    ).toEqual({
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      },
    });
  });
});
