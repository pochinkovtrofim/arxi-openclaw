/** Verifies the before_agent_run gate's block, hold, and lazy isolation results. */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AgentRunBlockedError,
  resolveAgentRunHeldReason,
  runBeforeAgentRunGate,
} from "./before-agent-run.js";

const event = { prompt: "check the news", messages: [] };
const gate = (decision: Record<string, unknown>) =>
  runBeforeAgentRunGate(
    {
      hasHooks: () => true,
      runBeforeAgentRun: async () => ({ pluginId: "policy", decision }) as never,
    },
    event as never,
    {} as never,
  );

describe("runBeforeAgentRunGate", () => {
  it("carries a held run's reason next to the refusal text", async () => {
    const block = await gate({
      outcome: "block",
      reason: "internal",
      message: "Waiting",
      hold: true,
    });
    expect(block).toEqual({
      blockedBy: "policy",
      message: "Your message could not be sent: Waiting (blocked by policy)",
      heldReason: "Waiting (held by policy)",
    });
    expect(resolveAgentRunHeldReason(new AgentRunBlockedError(block!))).toBe(
      "Waiting (held by policy)",
    );
  });

  it("gives a refusal no held reason", async () => {
    const block = await gate({ outcome: "block", reason: "internal" });
    expect(block).toEqual({
      blockedBy: "policy",
      message: "Your message could not be sent: blocked by policy",
    });
    expect(resolveAgentRunHeldReason(new AgentRunBlockedError(block!))).toBeUndefined();
    expect(resolveAgentRunHeldReason(new Error("other"))).toBeUndefined();
  });

  it("copies the history and images only for a hook that reads them and allows strict delete", async () => {
    const run = {
      prompt: "check the news",
      systemPrompt: "system",
      messages: [{ role: "user", content: [{ type: "text", text: "earlier" }] }],
      images: [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }],
      senderIsOwner: true,
    };
    const clone = vi.spyOn(globalThis, "structuredClone");
    onTestFinished(() => clone.mockRestore());
    const dispatch = (handler: (seen: typeof run) => void) =>
      runBeforeAgentRunGate(
        {
          hasHooks: () => true,
          runBeforeAgentRun: async (seen) => {
            handler(seen as typeof run);
            return undefined;
          },
        },
        run,
        {},
      );

    // A gate that decides from scalar fields pays zero cloning cost.
    await dispatch((seen) => {
      expect(seen).toMatchObject({ prompt: "check the news", senderIsOwner: true });
      expect(Object.keys(seen)).toEqual(Object.keys(run));
      delete (seen as { images?: unknown }).images;
      expect(Object.hasOwn(seen, "images")).toBe(false);
    });
    expect(clone).not.toHaveBeenCalled();
    expect(run.images[0]!.data).toBe("aGVsbG8=");

    // A gate that reads them gets its own copy: its writes never reach the run.
    await dispatch((seen) => {
      expect(seen.messages).toEqual(run.messages);
      expect(seen.messages).toBe(seen.messages);
      seen.messages[0]!.content[0]!.text = "hook mutation";
      seen.images[0]!.data = "hook mutation";
    });
    expect(clone).toHaveBeenCalledTimes(2);
    expect(run.messages[0]!.content[0]!.text).toBe("earlier");
    expect(run.images[0]!.data).toBe("aGVsbG8=");
  });

  it("blocks the run when its history cannot be copied for a hook", async () => {
    const block = await runBeforeAgentRunGate(
      {
        hasHooks: () => true,
        runBeforeAgentRun: async (seen) => {
          void seen.messages;
          return undefined;
        },
      },
      { prompt: "check the news", messages: [() => undefined] },
      {},
    );
    expect(block).toMatchObject({ blockedBy: "before_agent_run" });
  });
});
