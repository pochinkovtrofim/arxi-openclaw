// Byte snapshots and budgets of the prompt the fork puts around Ro's own files, so an upstream
// bump that rewrites or restores text shows it in its diff.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAgentHarnessBasePrompt } from "./system-prompt-harness-base.js";
import { PROMPT_BUDGET_BYTES } from "./system-prompt-manifest.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";

const SNAPSHOT_DIR = "../../test/fixtures/agents/prompt-snapshots/system-prompt";

const directTools = ["read", "edit", "write", "exec", "message", "web_fetch", "web_search"];
const deferredTools = ["agents_list", "ask_user", "browser", "process", "sessions_spawn"];

const shapes = {
  owner: {
    capabilityTools: [...deferredTools, "openclaw", "session_status"],
    chatType: "direct",
    bridge: "Channel: the Owner's private chat with you.",
    budget: PROMPT_BUDGET_BYTES.roOwnerSystemPrompt,
    baseBudget: PROMPT_BUDGET_BYTES.roOwnerHarnessBase,
  },
  group: {
    capabilityTools: deferredTools,
    chatType: "group",
    bridge: "Ro is participating in this group.",
    budget: PROMPT_BUDGET_BYTES.roGroupSystemPrompt,
    baseBudget: PROMPT_BUDGET_BYTES.roGroupHarnessBase,
  },
} as const;

describe.each(["owner", "group"] as const)("Ro's %s prompt", (target) => {
  const shape = shapes[target];
  beforeEach(() => vi.stubEnv("ARXI_CHANNEL_TARGET", target));
  afterEach(() => vi.unstubAllEnvs());

  const renderPrompt = () =>
    buildAgentSystemPrompt({
      workspaceDir: "/workspace",
      toolNames: [...directTools, "dispatch_action", "tool_describe", "tool_search"],
      capabilityToolNames: [...shape.capabilityTools],
      extraSystemPrompt: shape.bridge,
      docsPath: "/app/docs",
      runtimeInfo: {
        agentId: "main",
        sessionKey: "agent:main:inventory",
        host: "inventory-host",
        os: "Linux",
        arch: "x64",
        node: "v24.0.0",
        model: "fake/fake-model",
        defaultModel: "fake/fake-model",
        shell: "bash",
        channel: "arxi",
        chatType: shape.chatType,
      },
    });
  const renderBase = () =>
    buildAgentHarnessBasePrompt({ toolNames: [...directTools, ...shape.capabilityTools] });

  it("matches its snapshot and budget", async () => {
    const prompt = renderPrompt();
    await expect(prompt).toMatchFileSnapshot(`${SNAPSHOT_DIR}/ro-${target}.txt`);
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(shape.budget);
  });

  it("matches the snapshot and budget of the base Codex pins", async () => {
    const base = renderBase();
    await expect(base).toMatchFileSnapshot(`${SNAPSHOT_DIR}/ro-${target}-harness-base.txt`);
    expect(Buffer.byteLength(base, "utf8")).toBeLessThanOrEqual(shape.baseBudget);
  });

  it("leaves progress updates to the channel for routine tools", () => {
    for (const text of [renderPrompt(), renderBase()]) {
      expect(text).toContain("Run routine tools silently");
      expect(text).not.toContain("Before each tool batch");
    }
  });

  it("carries no guidance written for an OpenClaw operator", () => {
    for (const text of [renderPrompt(), renderBase()]) {
      expect(text).toContain("the host installs and restarts this runtime by itself");
      for (const operatorText of [
        "personal assistant",
        "Control UI",
        "/update",
        "`/openclaw` rescue",
        "community.openclaw.ai",
        "update.run",
      ]) {
        expect(text).not.toContain(operatorText);
      }
    }
  });
});
