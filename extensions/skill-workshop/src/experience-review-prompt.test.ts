import type { WorkshopChange } from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { describe, expect, it } from "vitest";
import { buildSkillExperienceReviewPrompt } from "./experience-review-prompt.js";
import { SKILL_LEARNING_METHOD_PROMPT } from "./skill-authoring-standards.js";

describe("buildSkillExperienceReviewPrompt", () => {
  it("applies the shared learning method with the background one-change limit", () => {
    const prompt = buildSkillExperienceReviewPrompt({});

    expect(prompt).toContain(SKILL_LEARNING_METHOD_PROMPT);
    expect(prompt).toContain("Make at most one change.");
    expect(prompt).toContain("NO_REPLY");
  });

  it("shows the review this conversation's earlier saves", () => {
    const earlier: WorkshopChange = {
      id: "c0",
      agentId: "main",
      skillName: "job-opportunity-verification",
      action: "patch",
      actor: "review",
      summary: "Added a step that verifies the vacancy",
      sessionKey: "agent:main:telegram:direct:42",
      createdAtMs: Date.UTC(2026, 9, 21, 14, 22),
    };
    const prompt = buildSkillExperienceReviewPrompt({ earlierChanges: [earlier] });

    expect(prompt).toContain("Already saved from this conversation");
    expect(prompt).toContain(
      "patch job-opportunity-verification: Added a step that verifies the vacancy",
    );
    expect(buildSkillExperienceReviewPrompt({})).not.toContain("Already saved");
  });
});
