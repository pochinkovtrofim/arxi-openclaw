import { describe, expect, it } from "vitest";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { retainOwnedTranscriptPayload } from "./transcript-json.js";
import { cloneTranscriptView } from "./transcript-snapshot.js";

describe("cloneTranscriptView", () => {
  it("preserves own symbol metadata on detached clones of owned and deeply-frozen messages", () => {
    const metadata = Symbol("toolResultProjectionKey");
    const owned = Object.freeze({
      role: "toolResult",
      toolCallId: "call_1",
      content: Object.freeze([{ type: "text", text: "ok" }]),
      [metadata]: "tool:call_1:123",
    });
    retainOwnedTranscriptPayload(owned);

    const frozen = freezeJsonSnapshot({
      role: "toolResult",
      toolCallId: "call_2",
      content: [{ type: "text", text: "done" }],
      [metadata]: "tool:call_2:124",
    });

    for (const freeze of [false, true]) {
      const cloned = cloneTranscriptView([owned, frozen], {
        shareImmutablePayloads: false,
        freeze,
      });
      expect(cloned[0]).not.toBe(owned);
      expect(cloned[1]).not.toBe(frozen);
      expect(cloned[0][metadata]).toBe("tool:call_1:123");
      expect(cloned[1][metadata]).toBe("tool:call_2:124");
      expect(Object.isFrozen(cloned[0])).toBe(freeze);
      expect(Object.isFrozen(cloned[1])).toBe(freeze);
    }
  });

  it("falls back to structuredClone when a deeply-frozen object holds a symbol value", () => {
    const frozenWithSymbolValue = freezeJsonSnapshot({
      tag: Symbol("uncloneable"),
    });
    expect(() =>
      cloneTranscriptView(frozenWithSymbolValue, { shareImmutablePayloads: false }),
    ).toThrow();
  });
});
