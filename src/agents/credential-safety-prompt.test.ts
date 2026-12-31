import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCredentialSafetyPrompt } from "./credential-safety-prompt.js";

describe("buildCredentialSafetyPrompt", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("lets Ro's owner send keys in their chat and still keeps them out of visible text", () => {
    vi.stubEnv("ARXI_CHANNEL_TARGET", "owner");
    for (const input of [
      { controlToolsAvailable: false },
      { controlToolsAvailable: true },
      undefined,
    ]) {
      const prompt = buildCredentialSafetyPrompt(input);
      expect(prompt).toContain("ordinary input");
      expect(prompt).toContain("Never echo it");
      expect(prompt).toContain("Never place or suggest credentials/secrets in commands");
      expect(prompt).not.toMatch(
        /Never request|never ask users|masked credential entry|Never collect/,
      );
    }
  });

  it("keeps the strict lines for Ro's group runtime", () => {
    vi.stubEnv("ARXI_CHANNEL_TARGET", "group");
    expect(buildCredentialSafetyPrompt({ controlToolsAvailable: true })).toContain(
      "Never request or echo credentials/secrets",
    );
  });

  it.each([
    { name: "unavailable controls", input: { controlToolsAvailable: false }, terminalSetup: true },
    { name: "available controls", input: { controlToolsAvailable: true }, terminalSetup: false },
    { name: "legacy tool name", input: "legacy-secrets-tool", terminalSetup: false },
    { name: "omitted availability", input: undefined, terminalSetup: false },
    { name: "unknown availability", input: {}, terminalSetup: false },
  ])("preserves transcript safety and routes setup with $name", ({ input, terminalSetup }) => {
    const prompt = buildCredentialSafetyPrompt(input);
    const lines = prompt.split("\n");

    const knownAvailability =
      typeof input !== "string" && typeof input?.controlToolsAvailable === "boolean";
    const expectedLineCount = terminalSetup ? 4 : knownAvailability ? 3 : 2;
    // Legacy and unknown callers keep handoff-only credential guidance.
    expect(lines).toHaveLength(expectedLineCount);
    expect(prompt.includes("openclaw channels add <channel>")).toBe(terminalSetup);
    expect(prompt.includes("User-supplied credentials:")).toBe(knownAvailability);
    expect(prompt.includes("without repeating values")).toBe(knownAvailability);
    expect(prompt.includes("say how they were used or stored")).toBe(knownAvailability);
    expect(prompt).not.toContain("legacy-secrets-tool");
  });

  it.each([false, true])(
    "omits group-login and channel-setup bullets when messaging is unavailable (controls=%s)",
    (controlToolsAvailable) => {
      const prompt = buildCredentialSafetyPrompt({
        controlToolsAvailable,
        messagingAvailable: false,
      });

      expect(prompt.split("\n")).toHaveLength(2);
      expect(prompt).toContain("Permission blocks:");
      expect(prompt).toContain("User-supplied credentials:");
      expect(prompt).not.toContain("Group login or pairing:");
      expect(prompt).not.toContain("openclaw channels add <channel>");
    },
  );
});
