import { describe, expect, it } from "vitest";
import { shouldCompactColdCache } from "./cold-cache-compaction.js";

describe("cold cache compaction at the request boundary", () => {
  const policy = { minTokens: 100, ttlMs: 200 };
  const messages = [
    { role: "assistant", timestamp: 100 },
    { role: "user", timestamp: 300 },
  ];
  it("only compacts a large expired prefix when enabled for this request", () => {
    expect(shouldCompactColdCache(policy, 100, messages, 300)).toBe(true);
    expect(shouldCompactColdCache(undefined, 100, messages, 300)).toBe(false);
    expect(shouldCompactColdCache(policy, 99, messages, 300)).toBe(false);
    expect(shouldCompactColdCache(policy, 100, messages, 299)).toBe(false);
    expect(shouldCompactColdCache(policy, 100, [], 300)).toBe(false);
    expect(
      shouldCompactColdCache(
        policy,
        100,
        [...messages, { role: "assistant", timestamp: 300 }],
        300,
      ),
    ).toBe(false);
  });
});
