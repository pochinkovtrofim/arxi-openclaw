import { loadWebFetchToolFactoryForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { SKILL_AUTHORING_STANDARDS_PROMPT } from "./skill-authoring-standards.js";

describe("skill authoring standards", () => {
  it("point JSON API steps at a web_fetch mode the tool accepts", async () => {
    expect(SKILL_AUTHORING_STANDARDS_PROMPT).toContain('web_fetch({url, extractMode: "json"})');
    const createWebFetchTool = await loadWebFetchToolFactoryForTest();
    const tool = createWebFetchTool({ config: {}, sandboxed: false });
    expect(tool?.parameters).toBeDefined();
    const args = { url: "https://api.example.com/items", extractMode: "json" };
    expect(Value.Check(tool!.parameters, args)).toBe(true);
  });
});
