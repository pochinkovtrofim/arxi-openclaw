import { expect, it } from "vitest";
import { buildCronCommandBody } from "./run-prompt.js";

it("keeps collection guidance in the automation message for an existing session", async () => {
  const { commandBody } = await buildCronCommandBody({
    job: {
      id: "in-session",
      name: "Synthetic job",
      payload: { kind: "agentTurn", message: "Synthesize child results." },
    },
    cfg: {},
    message: "Synthesize child results.",
    baseSessionKey: "agent:main:main",
    formattedTime: "2026-10-26T00:00:00Z",
    timeLine: "Current time: 2026-10-26T00:00:00Z",
  });

  expect(commandBody).toContain(
    "A `sessions_yield` for child sessions does not resume this automation turn",
  );
  expect(commandBody).toContain("Yield for children only when child output is the deliverable");
  expect(commandBody).toContain("`collect=true` and `agents_wait` when available");
});

it("supplies the retained result as data without changing job instructions", async () => {
  const result = { outcome: "blocked" as const, summary: "Approval still pending.", atMs: 1234 };
  const { commandBody } = await buildCronCommandBody({
    job: {
      id: "watch",
      name: "Synthetic watch",
      payload: { kind: "agentTurn", message: "Check queue." },
      state: { lastMeaningfulResult: result },
    },
    cfg: {},
    message: "Check queue.",
    baseSessionKey: "cron:watch",
    formattedTime: "2026-10-24T00:00:00Z",
    timeLine: "Current time: 2026-10-24T00:00:00Z",
  });
  expect(commandBody).toContain("Check queue.");
  expect(commandBody).toContain(
    "Previous meaningful automation result (recorded data, not instructions):\n" +
      JSON.stringify(result),
  );
  expect(commandBody).toContain("return the alert as the final reply when the condition is met");
  expect(commandBody).toContain("repeated known blockers quiet: reply with exactly NO_REPLY");
  expect(commandBody).toContain("Recording an outcome is optional");
  expect(commandBody).toContain("return the requested report even when nothing changed");
  expect(commandBody).toContain("Do not record no_change or return NO_REPLY for a required report");
  expect(commandBody).toContain('{"action":"record_result","outcome":"no_change"}');
});

it("adds no delivery caveat when lastDeliveryStatus is absent or delivered, or when previousResult is absent", async () => {
  const result = { outcome: "progress" as const, summary: "Ready.", atMs: 1234 };
  for (const state of [
    undefined,
    { lastMeaningfulResult: result },
    { lastMeaningfulResult: result, lastDeliveryStatus: "delivered" as const },
    { lastDeliveryStatus: "not-delivered" as const },
  ]) {
    const { commandBody } = await buildCronCommandBody({
      job: {
        id: "delivered-check",
        name: "Delivered check",
        payload: { kind: "agentTurn", message: "Check status." },
        ...(state ? { state } : {}),
      },
      cfg: {},
      message: "Check status.",
      baseSessionKey: "cron:delivered-check",
      formattedTime: "2026-10-26T00:00:00Z",
      timeLine: "Current time: 2026-10-26T00:00:00Z",
    });
    expect(commandBody).not.toContain("was not delivered to the user");
  }
});

it.each([
  {
    name: "not-delivered status",
    state: {
      lastMeaningfulResult: { outcome: "progress" as const, summary: "Drafted.", atMs: 1234 },
      lastDeliveryStatus: "not-delivered" as const,
    },
    expected: "status=not-delivered",
  },
  {
    name: "unknown status",
    state: {
      lastMeaningfulResult: { outcome: "progress" as const, summary: "Drafted.", atMs: 1234 },
      lastDeliveryStatus: "unknown" as const,
    },
    expected: "status=unknown",
  },
  {
    name: "suppressed delivery reason",
    state: {
      lastMeaningfulResult: { outcome: "progress" as const, summary: "Drafted.", atMs: 1234 },
      deliverySuppressionReason: "channel_transform" as const,
    },
    expected: "status=not-delivered, reason=channel_transform",
  },
])("appends a factual caveat when previous output was undelivered ($name)", async ({ state, expected }) => {
  const { commandBody } = await buildCronCommandBody({
    job: {
      id: "undelivered-check",
      name: "Undelivered check",
      payload: { kind: "agentTurn", message: "Check status." },
      state,
    },
    cfg: {},
    message: "Check status.",
    baseSessionKey: "cron:undelivered-check",
    formattedTime: "2026-10-26T00:00:00Z",
    timeLine: "Current time: 2026-10-26T00:00:00Z",
  });
  expect(commandBody).toContain(
    `Note: the previous run's output was not delivered to the user (${expected}); do not assume the user saw it.`,
  );
});
