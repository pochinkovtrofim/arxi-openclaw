// Verifies the talk silence timeout help text states the platform defaults.
import { describe, expect, it } from "vitest";
import { FIELD_HELP } from "./schema.help.js";
import { describeTalkSilenceTimeoutDefaults } from "./talk-defaults.js";

describe("talk silence timeout defaults", () => {
  it("keeps help text aligned with the policy", () => {
    const defaultsDescription = describeTalkSilenceTimeoutDefaults();
    expect(defaultsDescription).toContain("700 ms on macOS and Android");
    expect(defaultsDescription).toContain("900 ms on iOS");
    expect(FIELD_HELP["talk.silenceTimeoutMs"]).toContain(defaultsDescription);
  });
});
