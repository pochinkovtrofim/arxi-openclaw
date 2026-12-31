import fs from "node:fs";
import {
  type JsonSchemaObject,
  validateJsonSchemaValue,
} from "openclaw/plugin-sdk/json-schema-runtime";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf-8"),
) as { configSchema: JsonSchemaObject };

describe("memory-core manifest config schema", () => {
  it.each([
    [{ debounceMs: 60_000, startupCatchupDelayMs: 0 }, true],
    [{ debounceMs: 999 }, false],
    [{ startupCatchupDelayMs: -1 }, false],
  ])("validates the session index settings %j", (sessionSync, expected) => {
    const result = validateJsonSchemaValue({
      schema: manifest.configSchema,
      value: { sessionSync },
    });
    expect(result.ok).toBe(expected);
  });

  it("rejects unsupported session admission chat types", () => {
    const result = validateJsonSchemaValue({
      schema: manifest.configSchema,
      cacheKey: "memory-core.manifest.session-admission-chat-types",
      value: { memoryPolicy: { excludeSessions: { chatTypes: ["broadcast"] } } },
    });

    expect(result.ok).toBe(false);
  });
});
