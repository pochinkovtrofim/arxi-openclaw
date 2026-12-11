import { describe, expect, it } from "vitest";
import { promptDelta } from "./session-prompt-delta.js";

function skillBlock(name: string, description: string, location: string): string {
  return [
    "  <skill>",
    `    <name>${name}</name>`,
    `    <description>${description}</description>`,
    `    <location>${location}</location>`,
    "  </skill>",
  ].join("\n");
}

function renderPrompt(skills: string[]): string {
  return [
    "## Tooling",
    "Read and exec are available.",
    "",
    "## Skills",
    "Before replying: scan <available_skills> and read the matching SKILL.md.",
    "<available_skills>",
    ...skills,
    "</available_skills>",
  ].join("\n");
}

describe("promptDelta", () => {
  const alpha = skillBlock("alpha", "First workflow", "/skills/alpha/SKILL.md");
  const beta = skillBlock("beta", "Second workflow", "/skills/beta/SKILL.md");
  const gamma = skillBlock("gamma", "Third workflow", "/skills/gamma/SKILL.md");

  it("emits only added/updated and removed skill blocks when skills prose is unchanged", () => {
    const before = renderPrompt([alpha, beta]);
    const betaUpdated = skillBlock("beta", "Updated second workflow", "/skills/beta/SKILL.md");
    const after = renderPrompt([betaUpdated, gamma]);

    const delta = promptDelta(before, after);
    expect(delta).toHaveLength(1);
    expect(delta[0]).toContain("## Skills (delta)");
    expect(delta[0]).toContain("Added or updated skills:");
    expect(delta[0]).toContain("<name>beta</name>");
    expect(delta[0]).toContain("Updated second workflow");
    expect(delta[0]).toContain("<name>gamma</name>");
    expect(delta[0]).toContain("Removed skills: alpha");
    expect(delta[0]).not.toContain("/skills/alpha/SKILL.md");
  });

  it("produces no delta when the rendered skills catalog is identical", () => {
    const prompt = renderPrompt([alpha, beta]);
    expect(promptDelta(prompt, prompt)).toEqual([]);
  });

  it("falls back to the full ## Skills section when surrounding instructions change", () => {
    const before = renderPrompt([alpha, beta]);
    const after = [
      "## Tooling",
      "Read and exec are available.",
      "",
      "## Skills",
      "Use skills_read to inspect the matching SKILL.md.",
      "<available_skills>",
      alpha,
      beta,
      gamma,
      "</available_skills>",
    ].join("\n");

    const delta = promptDelta(before, after);
    expect(delta).toHaveLength(1);
    expect(delta[0]).toContain("Use skills_read");
    expect(delta[0]).toContain("<name>alpha</name>");
    expect(delta[0]).toContain("<name>gamma</name>");
    expect(delta[0]).not.toContain("## Skills (delta)");
  });
});
