import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../types.js";
import type { SessionTreeEntry } from "../types.js";
import {
  collectCompactionPreparationEntryFact,
  prepareCompactionEntryFacts,
} from "./compaction-preparation.js";
import { compactWithoutSummary, prepareCompaction } from "./compaction.js";
import {
  createContextUsage,
  createMessageEntry as messageEntry,
} from "./compaction.test-support.js";
import { formatPinnedInitialBriefSection } from "./utils.js";
import { assistant as assistantMessage, user } from "./shard-fixtures.test-support.js";
import { compactionEntry } from "./summary-capture.test-support.js";

const settings = { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 };
const assistant = (text: string, timestamp: number): AgentMessage =>
  assistantMessage(text, { model: "summary-model", usage: createContextUsage(1), timestamp });

describe("subagent initial brief pinning", () => {
  it("pins the first user turn verbatim across repeated compactions without duplicating it", () => {
    const initialBrief = "Subagent mission: audit SQLite locking and keep PR minimal.";
    const entries: SessionTreeEntry[] = [
      messageEntry(user(initialBrief, 1), 0),
      messageEntry(assistant("Starting initial scan.", 2), 1),
      messageEntry(user("Follow-up step two", 3), 2),
      messageEntry(assistant("Step two complete.", 4), 3),
    ];

    const firstPrep = prepareCompaction(entries, settings, undefined, { pinFirstUserTurn: true });
    expect(firstPrep.ok).toBe(true);
    if (!firstPrep.ok || !firstPrep.value) {
      throw new Error("expected first preparation");
    }
    expect(firstPrep.value.pinnedInitialBrief).toBe(initialBrief);

    // Array vs fact parity.
    const facts = entries.map((entry, idx) => collectCompactionPreparationEntryFact(entry, idx));
    const factPrep = prepareCompactionEntryFacts(facts, settings, undefined, {
      pinFirstUserTurn: true,
    });
    expect(factPrep.ok && factPrep.value?.pinnedInitialBrief).toBe(initialBrief);

    const firstCompact = compactWithoutSummary(firstPrep.value);
    expect(firstCompact.ok).toBe(true);
    if (!firstCompact.ok) {
      throw new Error("expected first compaction result");
    }
    const pinnedBlock = formatPinnedInitialBriefSection(initialBrief);
    expect(firstCompact.value.summary).toContain(pinnedBlock);
    expect(firstCompact.value.details?.pinnedInitialBrief).toBe(initialBrief);

    // Second compaction: first brief is no longer in raw uncompacted turns, stays pinned once.
    const secondEntries: SessionTreeEntry[] = [
      compactionEntry(4, firstCompact.value.summary, firstCompact.value.firstKeptEntryId, {
        id: "compaction-1",
        fromHook: true,
        tokensBefore: firstCompact.value.tokensBefore,
        details: firstCompact.value.details,
      }),
      messageEntry(user("Follow-up step three", 5), 5),
      messageEntry(assistant("Step three complete.", 6), 6),
    ];
    const secondPrep = prepareCompaction(secondEntries, settings, undefined, {
      pinFirstUserTurn: true,
    });
    expect(secondPrep.ok).toBe(true);
    if (!secondPrep.ok || !secondPrep.value) {
      throw new Error("expected second preparation");
    }
    expect(secondPrep.value.pinnedInitialBrief).toBe(initialBrief);
    const secondCompact = compactWithoutSummary(secondPrep.value);
    expect(secondCompact.ok).toBe(true);
    if (!secondCompact.ok) {
      throw new Error("expected second compaction result");
    }
    expect(secondCompact.value.details?.pinnedInitialBrief).toBe(initialBrief);
    expect(secondCompact.value.summary.split(pinnedBlock)).toHaveLength(2);
  });

  it("omits pinnedInitialBrief when disabled or when first user turn stays in kept tail", () => {
    const entries: SessionTreeEntry[] = [
      messageEntry(user("Initial brief", 1), 0),
      messageEntry(assistant("Done.", 2), 1),
      messageEntry(user("Second ask", 3), 2),
      messageEntry(assistant("Reply two.", 4), 3),
    ];

    const disabledPrep = prepareCompaction(entries, settings, undefined, {});
    expect(disabledPrep.ok && disabledPrep.value?.pinnedInitialBrief).toBeUndefined();

    // Large keepRecentTokens keeps the initial user message in the retained tail.
    const keptTailPrep = prepareCompaction(
      entries,
      { enabled: true, reserveTokens: 1_000, keepRecentTokens: 100_000 },
      undefined,
      { pinFirstUserTurn: true },
    );
    expect(keptTailPrep.ok).toBe(true);
    if (keptTailPrep.ok && keptTailPrep.value) {
      expect(keptTailPrep.value.pinnedInitialBrief).toBeUndefined();
    }
  });
});
