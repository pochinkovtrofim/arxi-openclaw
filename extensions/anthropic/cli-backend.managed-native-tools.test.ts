import fs from "node:fs";
import {
  type JsonSchemaObject,
  validateJsonSchemaValue,
} from "openclaw/plugin-sdk/json-schema-runtime";
import { describe, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";

const manifest = JSON.parse(
  fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf-8"),
) as { configSchema: JsonSchemaObject };

function resolve(managedNativeTools: unknown, agentId = "main") {
  return buildAnthropicCliBackend().resolveManagedNativeTools?.({
    config: { plugins: { entries: { anthropic: { config: { managedNativeTools } } } } },
    agentId,
  });
}

describe("Claude CLI managed native tools", () => {
  it("keeps native WebSearch unless an explicit list replaces it", () => {
    expect(buildAnthropicCliBackend().resolveManagedNativeTools?.({ agentId: "main" })).toEqual([
      "WebSearch",
    ]);
    expect(resolve(undefined)).toEqual(["WebSearch"]);
    expect(resolve({ agents: { ops: [] } })).toEqual(["WebSearch"]);
    expect(resolve({ agents: { ops: [] } }, "ops")).toEqual([]);
    expect(resolve({ default: [] })).toEqual([]);
    expect(resolve({ default: ["Agent"] })).toEqual(["Agent"]);
  });

  it("applies the default, replaced by an agent's own list", () => {
    const selection = { default: ["Workflow", "Agent"], agents: { research: ["Agent"], ops: [] } };
    expect(resolve(selection, "main")).toEqual(["Agent", "Workflow"]);
    expect(resolve(selection, "research")).toEqual(["Agent"]);
    expect(resolve(selection, "ops")).toEqual([]);
  });

  it("keeps file, shell and web tools by their projected capability, never scheduling", () => {
    const backend = buildAnthropicCliBackend();
    const selected = resolve({
      default: ["WebSearch", "Read", "Bash", "Agent", "Monitor", "CronCreate"],
    });
    expect(selected).toEqual(["Agent", "Bash", "Read", "WebSearch"]);
    expect(backend.projectNativeToolAuthority?.(selected ?? [])).toEqual([
      "read",
      "exec",
      "web_search",
    ]);
    expect(backend.projectNativeToolAuthority?.(["Agent", "Workflow"])).toEqual([]);
    expect(backend.projectNativeToolAuthority?.(["WebSearch"])).toEqual(["web_search"]);
  });

  it('"all" keeps every Claude Code tool a managed turn may hold', () => {
    const all = resolve({ default: "all", agents: { ops: ["Agent"] } });
    expect(all).toEqual([
      "Agent",
      "Workflow",
      "Bash",
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "NotebookEdit",
      "WebFetch",
      "WebSearch",
    ]);
    expect(resolve({ default: "all", agents: { ops: ["Agent"] } }, "ops")).toEqual(["Agent"]);
    expect(resolve({ agents: { ops: "all" } }, "ops")).toEqual(all);
  });

  it("runs every model call of the program on the turn's model when the operator asks", () => {
    const prepare = (turnModelOnly: unknown, modelId = "claude-opus-5-5") =>
      buildAnthropicCliBackend().prepareExecution?.({
        workspaceDir: "/tmp/openclaw-claude-cli",
        provider: "claude-cli",
        modelId,
        config: { plugins: { entries: { anthropic: { config: { turnModelOnly } } } } },
      }) as { env: Record<string, string> };
    const pinned = prepare(true).env;
    expect(pinned.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
    expect(pinned.CLAUDE_CODE_NO_MODEL_FALLBACK).toBe("1");
    for (const name of [
      "CLAUDE_CODE_SUBAGENT_MODEL",
      "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
    ]) {
      expect(pinned[name]).toBe("claude-opus-5-5");
    }
    expect(Object.keys(prepare(undefined).env)).not.toContain("CLAUDE_CODE_SUBAGENT_MODEL");
    expect(Object.keys(prepare(true, "default").env)).not.toContain("CLAUDE_CODE_SUBAGENT_MODEL");
  });

  it("lets a subagent that names haiku or sonnet run on the configured model", () => {
    const prepare = (subagentModels: unknown) =>
      (
        buildAnthropicCliBackend().prepareExecution?.({
          workspaceDir: "/tmp/openclaw-claude-cli",
          provider: "claude-cli",
          modelId: "claude-opus-5-5",
          config: {
            plugins: {
              entries: { anthropic: { config: { turnModelOnly: true, subagentModels } } },
            },
          },
        }) as { env: Record<string, string> }
      ).env;
    const tiered = prepare({ haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" });
    expect(tiered).not.toHaveProperty("CLAUDE_CODE_SUBAGENT_MODEL_FORCE");
    expect(tiered).toMatchObject({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
      // Small fast utility calls follow the lightest configured subagent model.
      ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-5-5",
      // No model named and other aliases stay on the turn's model.
      CLAUDE_CODE_SUBAGENT_MODEL: "claude-opus-5-5",
      CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-opus-5-5",
      CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
    });
    expect(prepare({ sonnet: "claude-sonnet-5-5" }).ANTHROPIC_SMALL_FAST_MODEL).toBe(
      "claude-sonnet-5-5",
    );
    // Nothing usable keeps the subagent forced to the turn's model.
    for (const selection of [{}, { haiku: "gpt-6-luna" }, "claude-haiku-5-5"]) {
      const forced = prepare(selection);
      expect(forced.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
      expect(forced.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-opus-5-5");
    }
  });

  it("names only orchestration tools as delegation", () => {
    expect(buildAnthropicCliBackend().nativeDelegationTools).toEqual(["Agent", "Workflow"]);
  });

  it.each<[unknown, boolean]>([
    [{ default: ["Agent", "Workflow"], agents: { ops: [] } }, true],
    [{ default: "all", agents: { ops: ["Bash", "WebSearch"] } }, true],
    [{ agents: { ops: "all" } }, true],
    [{ default: ["Skill"] }, false],
    [{ agents: { ops: ["Monitor"] } }, false],
    [{ default: "everything" }, false],
    [{ default: ["Agent", "Agent"] }, false],
    [{ allow: ["Agent"] }, false],
  ])("validates managedNativeTools config %j", (managedNativeTools, expected) => {
    const result = validateJsonSchemaValue({
      schema: manifest.configSchema,
      value: { managedNativeTools },
    });
    expect(result.ok).toBe(expected);
  });

  it("accepts the dedicated owner host's managed Claude Code settings together", () => {
    const result = validateJsonSchemaValue({
      schema: manifest.configSchema,
      value: {
        managedNativeTools: {
          default: [
            "Agent",
            "Bash",
            "Read",
            "Write",
            "Edit",
            "Glob",
            "Grep",
            "WebFetch",
            "WebSearch",
          ],
        },
        deferredTools: ["sessions_spawn", "browser", "apps__*"],
        defaultContextWindow: "1m",
        contextTokenBudget: 300_000,
        turnModelOnly: true,
        subagentModels: { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-6" },
        historyRecovery: { trustSingleOwnerHost: true },
      },
    });
    expect(result.ok).toBe(true);
  });

  it.each<[unknown, boolean]>([
    ["200k", true],
    ["1m", true],
    ["500k", false],
    [200000, false],
  ])("validates defaultContextWindow config %j", (defaultContextWindow, expected) => {
    const result = validateJsonSchemaValue({
      schema: manifest.configSchema,
      value: { defaultContextWindow },
    });
    expect(result.ok).toBe(expected);
  });
});
